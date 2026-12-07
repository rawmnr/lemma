package org.lemma.hardwarelab

import android.content.Context
import android.os.SystemClock
import android.util.AtomicFile
import android.util.Log
import androidx.test.platform.app.InstrumentationRegistry
import junit.framework.TestCase
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

class PageStoreInstrumentedTest : TestCase() {
    private val context: Context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private fun store() = PageStore.get(context)
    private fun key(page: String) = PageKey("p0-atomic-test", "r1", "test-layout", page)
    private fun atomic(page: String) = AtomicFile(File(context.filesDir, key(page).fileName()))
    private fun reopen(file: AtomicFile, key: PageKey) = file.openRead().use {
        SheetCodec.decode(key, String(it.readBytes(), Charsets.UTF_8))
    }

    private fun awaitDurable(store: PageStore, key: PageKey, revision: Long) {
        val done = CountDownLatch(1)
        val failure = AtomicReference<Throwable?>()
        val remove = store.observe(key) { state ->
            if (state.failed && state.requestedRevision >= revision) {
                failure.set(state.error ?: AssertionError("Save failed without an error"))
                done.countDown()
            } else if (state.saved && state.durableRevision >= revision) done.countDown()
        }
        try {
            assertTrue("revision $revision did not reach a terminal save state", done.await(30, TimeUnit.SECONDS))
            failure.get()?.let { throw AssertionError("revision $revision failed", it) }
            assertTrue("requested revision is not durable", store.status(key).durableRevision >= revision)
        } finally {
            remove()
        }
    }

    fun testInterruptedAtomicWriteRestoresPreviousSheet() {
        val page = "interrupted-${SystemClock.elapsedRealtime()}"
        val key = key(page)
        val file = atomic(page)
        val store = store()
        try {
            val original = Sheet(listOf(Stroke("saved", Tool.PEN, listOf(
                Sample(Point(.2f, .3f), 1L, .5f), Sample(Point(.25f, .35f), 2L, .6f)))))
            val revision = store.submit(key, Sheet.Snapshot(original))
            awaitDurable(store, key, revision)
            assertFalse(File(context.filesDir, "${key.fileName()}.bak").exists())
            assertFalse(File(context.filesDir, "${key.fileName()}.new").exists())
            var partial = file.startWrite()
            partial.write("failed".toByteArray(Charsets.UTF_8))
            file.failWrite(partial)
            assertEquals(original.strokes, reopen(file, key).strokes)

            partial = file.startWrite()
            partial.write("interrupted".toByteArray(Charsets.UTF_8))
            partial.close() // emulate process death: do not call finishWrite or failWrite
            assertEquals(original.strokes, reopen(file, key).strokes)
            assertFalse(File(context.filesDir, "${key.fileName()}.bak").exists())
            assertFalse(File(context.filesDir, "${key.fileName()}.new").exists())
        } finally {
            file.delete()
        }
    }

    fun testMalformedPageRemainsUntouchedWhenLoadRejectsIt() {
        val page = "malformed-${SystemClock.elapsedRealtime()}"
        val key = key(page)
        val file = atomic(page)
        try {
            val malformed = "{malformed".toByteArray(Charsets.UTF_8)
            file.startWrite().also { it.write(malformed); file.finishWrite(it) }
            val before = file.readFully()
            try {
                store().load(key)
                fail("Malformed page must not be accepted")
            } catch (_: Exception) {
                // Decode failure is surfaced; the source bytes must remain available for recovery.
            }
            assertTrue(before.contentEquals(file.readFully()))
        } finally {
            file.delete()
        }
    }

    fun testSyntheticFullSheetPersistenceStagesOnDevice() {
        val page = "benchmark-${SystemClock.elapsedRealtime()}"
        val key = key(page)
        val file = atomic(page)
        val store = store()
        try {
            val sheet = Sheet((0 until 500).map { stroke ->
                Stroke("s$stroke", Tool.PEN, (0 until 24).map { sample ->
                    Sample(Point((sample % 100) / 100f, (stroke % 100) / 100f),
                        stroke * 24L + sample, sample / 23f)
                })
            })
            val warmup = store.submit(key, Sheet.Snapshot(sheet))
            awaitDurable(store, key, warmup)

            val snapshotNanos = LongArray(40)
            val submitNanos = LongArray(40)
            val timing = ArrayList<SaveTiming>(40)
            repeat(40) { index ->
                var revision = 0L
                InstrumentationRegistry.getInstrumentation().runOnMainSync {
                    val snapshotStart = System.nanoTime()
                    val snapshot = Sheet.Snapshot(sheet)
                    snapshotNanos[index] = System.nanoTime() - snapshotStart
                    val submitStart = System.nanoTime()
                    revision = store.submit(key, snapshot)
                    submitNanos[index] = System.nanoTime() - submitStart
                }
                awaitDurable(store, key, revision)
                timing += checkNotNull(store.status(key).timing)
            }

            fun median(values: List<Long>): Long {
                val sorted = values.sorted()
                return (sorted[sorted.size / 2 - 1] + sorted[sorted.size / 2]) / 2
            }
            fun p95(values: List<Long>): Long = values.sorted()[(values.size * 95 + 99) / 100 - 1]
            fun stats(label: String, values: List<Long>) =
                "$label p50=${median(values) / 1_000}us p95=${p95(values) / 1_000}us"
            val backgroundWrite = timing.map { it.writeNanos + it.syncNanos + it.finishNanos }
            Log.i("LemmaLab", "Synthetic async persistence: 500 strokes × 24 samples; 40 serial saves; " +
                "${timing.last().byteCount} B; main-thread snapshot + submit; " +
                listOf(
                    stats("snapshot", snapshotNanos.toList()),
                    stats("queue-submit", submitNanos.toList()),
                    stats("store-queue", timing.map { it.queueNanos }),
                    stats("background-wait", timing.map { it.waitNanos }),
                    stats("background-serialize", timing.map { it.serializeNanos }),
                    stats("background-write", timing.map { it.writeNanos }),
                    stats("background-sync", timing.map { it.syncNanos }),
                    stats("background-finish+verify", timing.map { it.finishNanos }),
                    stats("background-write+sync+verify", backgroundWrite),
                    stats("end-to-end-durable", timing.map { it.e2eNanos }),
                ).joinToString("; "))
            assertFalse(File(context.filesDir, "${key.fileName()}.bak").exists())
            assertFalse(File(context.filesDir, "${key.fileName()}.new").exists())
            assertEquals(sheet.strokes, reopen(file, key).strokes)
        } finally {
            file.delete()
        }
    }
}
