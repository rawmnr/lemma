package org.lemma.hardwarelab

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.AtomicFile
import java.io.File
import java.io.FileInputStream
import java.io.IOException
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executor
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/** Wall-clock timings of one completed (or failed) background write. Snapshot preparation by the
 *  caller and the reader-side checks are outside the store clock; [e2eNanos] spans submit→durable. */
internal data class SaveTiming(
    val queueNanos: Long,      // store-side enqueue cost inside submit()
    val waitNanos: Long,       // submission → write start
    val byteCount: Int,
    val serializeNanos: Long,  // background SheetCodec.encode
    val openNanos: Long,
    val writeNanos: Long,
    val syncNanos: Long,
    val finishNanos: Long,     // includes Android-12 replacement verification
    val e2eNanos: Long,        // submission → durable completion
)

internal enum class SavePhase { SAVED, PENDING, SAVING, FAILED }

internal data class SaveState(
    val phase: SavePhase,
    val requestedRevision: Long,
    val durableRevision: Long,
    val error: Throwable? = null,
    val timing: SaveTiming? = null,
) {
    val dirty get() = requestedRevision != durableRevision
    val saved get() = phase == SavePhase.SAVED
    val pending get() = phase == SavePhase.PENDING
    val saving get() = phase == SavePhase.SAVING
    val failed get() = phase == SavePhase.FAILED
}

/** A base file or a legacy `.bak` both contain durable bytes and let [AtomicFile] recover on read; a
 *  lone `.new` does not (an interrupted write left no durable base, so prior data is absent). */
internal fun hasRecoverableBase(dir: File, name: String): Boolean =
    File(dir, name).exists() || File(dir, "$name.bak").exists()

/** Duration of the file-level portion of a write, produced by the writer seam. */
internal data class WriteTiming(
    val byteCount: Int,
    val serializeNanos: Long,
    val openNanos: Long,
    val writeNanos: Long,
    val syncNanos: Long,
    val finishNanos: Long,
)

/**
 * Durable-persistence seam. The production implementation wraps Android's AtomicFile; tests inject a
 * fake. Only immutable [PageKey] + [Sheet.Snapshot] cross it — never a live [Sheet] or UI reference.
 */
internal interface PageWriter {
    /** True when durable storage already holds a base file for [key]. */
    fun exists(key: PageKey): Boolean
    /** Read the durable sheet for [key]; empty [Sheet] when none exists. */
    fun load(key: PageKey): Sheet
    /** Durably persist [snapshot] under [key]; throws on any failure. */
    fun save(key: PageKey, snapshot: Sheet.Snapshot): WriteTiming
}

/**
 * Smallest robust sequential async persistence.
 *
 * One process-wide store, one sequential writer. Each [PageKey] keeps monotonic per-key revisions;
 * [submit] coalesces so only the latest queued snapshot is ever written (no stale commits) and the
 * newest snapshot eventually completes. State is exposed as [SaveState] and, on transition, posted to
 * the main thread via [toMain]; the store never holds UI references and never touches a live [Sheet].
 *
 * The worker executor is process-owned: it is created once and never shut down on activity destroy.
 */
internal class PageStore(
    private val writer: PageWriter,
    private val worker: Executor,
    private val toMain: (Runnable) -> Unit,
) {
    private val lock = ReentrantLock()
    private val entries = HashMap<PageKey, Entry>()
    private val listeners = HashMap<PageKey, CopyOnWriteArrayList<(SaveState) -> Unit>>()
    private var drainScheduled = false

    private class Pending(
        val snapshot: Sheet.Snapshot,
        val revision: Long,
        val enqueueNanos: Long,
        val queuedAtNanos: Long,
    )

    private class Job(val key: PageKey, val pending: Pending)

    private class Entry {
        var pending: Pending? = null   // latest not-yet-durable snapshot (kept to serve load())
        var saving: Pending? = null    // snapshot captured for the in-flight write
        var durableRevision: Long = 0
        var durableSnapshot: Sheet.Snapshot? = null
        var nextRevision: Long = 1     // per-key monotonic, starts at 1
        var lastError: Throwable? = null
        var lastTiming: SaveTiming? = null

        fun state(): SaveState {
            val requested = pending?.revision ?: durableRevision
            val phase = when {
                lastError != null -> SavePhase.FAILED
                saving != null -> SavePhase.SAVING
                pending != null -> SavePhase.PENDING
                else -> SavePhase.SAVED
            }
            return SaveState(phase, requested, durableRevision, lastError, lastTiming)
        }
    }

    private sealed interface Run {
        data class Ok(val write: WriteTiming) : Run
        data class Fail(val error: Throwable) : Run
    }

    private fun entry(key: PageKey) = entries.getOrPut(key, ::Entry)

    /** Enqueue [snapshot] for [key]; returns the new per-key monotonic revision. */
    fun submit(key: PageKey, snapshot: Sheet.Snapshot): Long {
        val submittedAt = System.nanoTime()
        val revision = lock.withLock {
            val e = entry(key)
            val r = e.nextRevision++
            e.pending = Pending(snapshot, r, System.nanoTime() - submittedAt, submittedAt)
            e.lastError = null
            postLocked(key, e.state())
            r
        }
        scheduleDrain()
        return revision
    }

    /** Requeue the preserved FAILED snapshot, if any. Returns true when one was retried. */
    fun retry(key: PageKey): Boolean {
        val retried = lock.withLock {
            val e = entries[key] ?: return false
            if (e.lastError == null || e.pending == null) return false
            e.lastError = null
            postLocked(key, e.state())
            true
        }
        if (retried) scheduleDrain()
        return retried
    }

    /** Latest persisted or pending state. */
    fun status(key: PageKey): SaveState = lock.withLock { entries[key]?.state() ?: stateOfNothing() }

    /** Subscribe to main-thread status transitions; returns an idempotent unsubscribe. The listener is
     *  invoked once immediately with the current state and then on every transition. The initial state
     *  is captured, registered, and posted while holding the same lock used for every state change, so
     *  per-listener delivery follows the transition order exactly (no race, no reordering). */
    fun observe(key: PageKey, listener: (SaveState) -> Unit): () -> Unit {
        lock.withLock {
            listeners.getOrPut(key, ::CopyOnWriteArrayList).add(listener)
            postLocked(key, entries[key]?.state() ?: stateOfNothing())
        }
        return { lock.withLock { listeners[key]?.remove(listener) } }
    }

    /** Synchronous read for non-UI callers; activities use [loadAsync] so file I/O stays off-main. */
    fun load(key: PageKey): Sheet {
        val known = lock.withLock {
            val e = entries[key]
            e?.pending?.snapshot ?: e?.durableSnapshot
        }
        if (known != null) return known.toSheet()
        if (!writer.exists(key)) return Sheet()
        return writer.load(key)
    }

    /**
     * Restore a page without doing file I/O on the caller thread. Reads share the sequential worker
     * with writes. At delivery time, prefer the latest pending or newly durable snapshot so a save
     * that completed while the main-thread callback was queued cannot be replaced by stale disk data.
     */
    fun loadAsync(key: PageKey, complete: (Result<Sheet>) -> Unit) {
        val known = lock.withLock {
            val e = entries[key]
            e?.pending?.snapshot ?: e?.durableSnapshot
        }
        worker.execute {
            val disk = try {
                Result.success(known ?: if (writer.exists(key)) Sheet.Snapshot(writer.load(key)) else Sheet.Snapshot(Sheet()))
            } catch (e: Exception) {
                Result.failure(e)
            }
            toMain(Runnable {
                val latest = lock.withLock {
                    val e = entry(key)
                    e.pending?.snapshot ?: e.durableSnapshot ?: disk.getOrNull()?.also {
                        e.durableSnapshot = it
                    }
                }
                val latestResult = latest?.let {
                    try { Result.success(it.toSheet()) } catch (e: Exception) { Result.failure(e) }
                }
                val result = latestResult ?: Result.failure<Sheet>(checkNotNull(disk.exceptionOrNull()))
                complete(result)
            })
        }
    }

    // ---- worker loop -------------------------------------------------------------

    private fun scheduleDrain() {
        var run = false
        lock.withLock {
            if (!drainScheduled) {
                drainScheduled = true
                run = true
            }
        }
        if (run) worker.execute(::drain)
    }

    private fun drain() {
        while (true) {
            val job = lock.withLock {
                nextWriteLocked()?.also { postLocked(it.key, entries.getValue(it.key).state()) }
            } ?: break
            performWrite(job)
        }
        var rerun = false
        lock.withLock {
            drainScheduled = false
            if (hasDirtyLocked()) {
                drainScheduled = true
                rerun = true
            }
        }
        if (rerun) worker.execute(::drain)
    }

    /** Grabs (into `saving`) one writable key's latest snapshot, or null when nothing is due. Entries
     *  whose last attempt failed are skipped — they await an explicit [retry] or a fresh [submit]. */
    private fun nextWriteLocked(): Job? {
        for ((key, e) in entries) {
            val pending = e.pending ?: continue
            if (e.lastError == null && e.saving == null && pending.revision > e.durableRevision) {
                e.saving = pending
                return Job(key, pending)
            }
        }
        return null
    }

    private fun hasDirtyLocked() = entries.values.any { e ->
        val pending = e.pending
        e.lastError == null && e.saving == null && pending != null &&
            pending.revision > e.durableRevision
    }

    private fun performWrite(job: Job) {
        val start = System.nanoTime()
        val run = try {
            Run.Ok(writer.save(job.key, job.pending.snapshot))
        } catch (e: Exception) {
            Run.Fail(e)
        }
        lock.withLock {
            val e = entries[job.key] ?: return@withLock
            val end = System.nanoTime()
            when (run) {
                is Run.Ok -> {
                    if (job.pending.revision > e.durableRevision) {
                        e.durableRevision = job.pending.revision
                        e.durableSnapshot = job.pending.snapshot
                    }
                    e.lastError = null
                    e.lastTiming = SaveTiming(
                        job.pending.enqueueNanos,
                        (start - job.pending.queuedAtNanos).coerceAtLeast(0),
                        run.write.byteCount,
                        run.write.serializeNanos,
                        run.write.openNanos,
                        run.write.writeNanos,
                        run.write.syncNanos,
                        run.write.finishNanos,
                        (end - job.pending.queuedAtNanos).coerceAtLeast(0),
                    )
                    val latest = e.pending
                    if (latest != null && latest.revision <= e.durableRevision) e.pending = null
                }
                is Run.Fail -> {
                    // If a newer submission superseded the in-flight failure, that error is stale for the
                    // latest requested revision: drop it and let the drain continue with the newer snapshot.
                    val latest = e.pending
                    if (latest == null || latest.revision > job.pending.revision) e.lastError = null
                    else e.lastError = run.error
                }
            }
            e.saving = null
            postLocked(job.key, e.state())
        }
    }

    /** Post a status transition on the main channel; MUST be called while holding [lock] so that post
     *  order equals lock order and every listener observes the same, ordered transition sequence. */
    private fun postLocked(key: PageKey, state: SaveState) {
        val list = listeners[key] ?: return
        if (list.isEmpty()) return
        toMain(Runnable { list.forEach { it(state) } })
    }

    private fun stateOfNothing() = SaveState(SavePhase.SAVED, 0, 0, null, null)

    companion object {
        @Volatile private var instance: PageStore? = null

        /** Process singleton, keyed off the application context. */
        fun get(context: Context): PageStore = instance ?: synchronized(this) {
            instance ?: PageStore(
                AtomicPageWriter(context.applicationContext),
                defaultWorker(),
                mainPoster(),
            ).also { instance = it }
        }

        /** Single sequential daemon writer, created once and never shut down (process-owned). */
        private fun defaultWorker(): ExecutorService = Executors.newSingleThreadExecutor { r ->
            Thread(r, "lemma-page-writer").also { it.isDaemon = true }
        }

        private fun mainPoster(): (Runnable) -> Unit {
            val handler = Handler(Looper.getMainLooper())
            return { handler.post(it) }
        }
    }
}

/**
 * Production [PageWriter] over Android's [AtomicFile].
 *
 * Reader: `readFully` recovers a stale `.bak`, and drops a stale `.new` when the base exists; an
 * interrupted `.new` with no base means the prior durable data is gone (new recovery is all-or-nothing).
 *
 * Writer: `startWrite` restores a legacy `.bak` before rewriting. On Android 12+ `finishWrite` swallows
 * FileUtils.sync, close and renameTo failures after logging, so the stream's [FileOutputStream.fd] is
 * synced explicitly and, after [android.util.AtomicFile.finishWrite], replacement is verified by checking
 * the `.new` is absent and the base bytes equal what was written. Any failure calls
 * [android.util.AtomicFile.failWrite] and surfaces as an exception — never a silent loss.
 */
internal class AtomicPageWriter private constructor(private val dir: File) : PageWriter {
    constructor(context: Context) : this(context.applicationContext.filesDir)

    private fun file(key: PageKey) = AtomicFile(File(dir, key.fileName()))
    private fun contentMatches(file: File, expected: ByteArray): Boolean {
        if (file.length() != expected.size.toLong()) return false
        return FileInputStream(file).use { input ->
            val buffer = ByteArray(8 * 1024)
            var offset = 0
            var matches = true
            while (matches && offset < expected.size) {
                val count = input.read(buffer, 0, minOf(buffer.size, expected.size - offset))
                if (count <= 0) {
                    matches = false
                } else {
                    for (index in 0 until count) {
                        if (buffer[index] != expected[offset + index]) {
                            matches = false
                            break
                        }
                    }
                    offset += count
                }
            }
            matches && input.read() == -1
        }
    }


    /** True when a base file or a legacy backup exists — either lets [AtomicFile] recover on read. */
    override fun exists(key: PageKey): Boolean = hasRecoverableBase(dir, key.fileName())

    override fun load(key: PageKey): Sheet {
        val name = key.fileName()
        if (!hasRecoverableBase(dir, name)) return Sheet()
        // readFully recovers a stale .bak and drops a stale .new while the base exists.
        val bytes = file(key).readFully()
        return SheetCodec.decode(key, bytes.toString(Charsets.UTF_8))
    }

    override fun save(key: PageKey, snapshot: Sheet.Snapshot): WriteTiming {
        val serializeStart = System.nanoTime()
        val bytes = SheetCodec.encode(key, snapshot).toByteArray(Charsets.UTF_8)
        val serializeNanos = System.nanoTime() - serializeStart
        val file = file(key)
        val name = key.fileName()
        val base = File(dir, name)
        val new = File(dir, "$name.new")
        val backup = File(dir, "$name.bak")
        val openStart = System.nanoTime()
        val stream = file.startWrite() // restores legacy .bak and creates .new
        val openNanos = System.nanoTime() - openStart
        try {
            val writeStart = System.nanoTime()
            stream.write(bytes)
            val writeNanos = System.nanoTime() - writeStart

            val syncStart = System.nanoTime()
            stream.fd.sync() // explicit sync so fsync failure is observable
            val syncNanos = System.nanoTime() - syncStart

            val finishStart = System.nanoTime()
            file.finishWrite(stream)
            // A leftover .bak makes AtomicFile restore the old base on next openRead; do not report the new revision durable.
            val verified = base.exists() && !new.exists() && !backup.exists() && contentMatches(base, bytes)
            if (!verified) throw IOException("AtomicFile replacement not verified for $name")
            val finishNanos = System.nanoTime() - finishStart
            return WriteTiming(bytes.size, serializeNanos, openNanos, writeNanos, syncNanos, finishNanos)
        } catch (e: Exception) {
            try {
                file.failWrite(stream)
            } catch (cleanup: Exception) {
                if (cleanup !== e) e.addSuppressed(cleanup)
            }
            throw e
        }
    }
}