package org.lemma.hardwarelab

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.util.ArrayDeque
import java.util.concurrent.Executor

class PageStoreTest {

    private val page = PageKey("fourier", "r1", "portrait-520x740-v1", "overview")
    private val other = PageKey("fourier", "r1", "portrait-520x740-v1", "example")
    private val sample = Sample(Point(.3f, .4f), 1234L, .7f)

    private fun stroke(id: String) = Stroke(id, Tool.PEN, listOf(sample, sample.copy(point = Point(.4f, .5f))))
    private fun sheet(id: String) = Sheet(listOf(stroke(id)))
    private fun snap(id: String) = Sheet.Snapshot(sheet(id))

    /** Deterministic single-thread executor: work runs only when the test pumps it. */
    private class TestExecutor : Executor {
        private val pending = ArrayDeque<Runnable>()
        override fun execute(command: Runnable) = pending.addLast(command)
        fun runAll() { while (pending.isNotEmpty()) pending.removeFirst().run() }
    }

    private open class FakeWriter(
        private var failNext: Int = 0,
        private val onSave: (() -> Unit)? = null,
    ) : PageWriter {
        val saved = mutableListOf<Pair<PageKey, Sheet.Snapshot>>()
        val durable = mutableMapOf<PageKey, Sheet.Snapshot>()
        var failures = 0
        var loads = 0
        override fun exists(key: PageKey) = durable.containsKey(key)
        override fun load(key: PageKey): Sheet {
            loads++
            val s = durable[key] ?: return Sheet()
            return Sheet(s.strokes, s.annotations, s.questionIds)
        }
        override fun save(key: PageKey, snapshot: Sheet.Snapshot): WriteTiming {
            onSave?.invoke()
            if (failNext > 0) {
                failNext--
                failures++
                throw IOException("fake failure")
            }
            durable[key] = snapshot
            saved.add(key to snapshot)
            return WriteTiming(7, 8, 9, 10, 11, 12)
        }
    }

    private fun store(
        writer: PageWriter,
        toMain: (Runnable) -> Unit = { it.run() },
    ): Pair<PageStore, TestExecutor> {
        val worker = TestExecutor()
        return PageStore(writer, worker, toMain) to worker
    }

    @Test
    fun initialLoadAndStatusAreEmptySorted() {
        val (store, _) = store(FakeWriter())
        assertEquals(0, store.load(page).strokes.size)
        assertEquals(SavePhase.SAVED, store.status(page).phase)
        assertFalse(store.retry(page))
    }

    @Test
    fun snapshotIsDeeplyImmutablePastSourceMutation() {
        val (store, worker) = store(FakeWriter())
        val source = sheet("a")
        val snapshot = Sheet.Snapshot(source)
        source.append(stroke("b")) // mutate the live Sheet after the snapshot is taken
        store.submit(page, snapshot)
        worker.runAll()
        assertEquals(listOf("a"), store.load(page).strokes.map { it.id })
    }

    @Test
    fun asyncLoadDefersDiskReadAndReturnsLatestPendingSnapshot() {
        val fake = FakeWriter()
        fake.durable[page] = snap("disk")
        val main = ArrayDeque<Runnable>()
        val (store, worker) = store(fake) { main.addLast(it) }
        var loaded: Sheet? = null
        store.loadAsync(page) { loaded = it.getOrThrow() }
        assertEquals(0, fake.loads)
        assertNull(loaded)

        store.submit(page, snap("pending"))
        worker.runAll()
        assertEquals(1, fake.loads)
        assertEquals("pending", fake.saved.single().second.strokes.single().id)
        assertNull(loaded) // main-thread delivery has not run yet
        while (main.isNotEmpty()) main.removeFirst().run()
        assertEquals("pending", loaded?.strokes?.single()?.id)
    }


    @Test
    fun rapidCoalescedSubmitsWriteOnlyTheLatest() {
        val (store, worker) = store(FakeWriter())
        assertEquals(1L, store.submit(page, snap("a")))
        assertEquals(2L, store.submit(page, snap("b")))
        assertEquals(3L, store.submit(page, snap("c")))
        worker.runAll()
        val st = store.status(page)
        assertEquals(SavePhase.SAVED, st.phase)
        assertEquals(3L, st.requestedRevision)
        assertEquals(3L, st.durableRevision)
        assertEquals(listOf("c"), store.load(page).strokes.map { it.id })
    }

    @Test
    fun coalescedSubmitsProduceExactlyOneWrite() {
        val fake = FakeWriter()
        val (store, worker) = store(fake)
        store.submit(page, snap("a"))
        store.submit(page, snap("b"))
        store.submit(page, snap("c"))
        worker.runAll()
        assertEquals(1, fake.saved.size)
        assertEquals("c", fake.saved.single().second.strokes.single().id)
    }

    @Test
    fun sameKeyWritesStayMonotonicEvenWhenSubmitsLandMidWrite() {
        val fake = object : FakeWriter() {
            var first = true
            lateinit var store: PageStore
            override fun save(key: PageKey, snapshot: Sheet.Snapshot): WriteTiming {
                val timing = super.save(key, snapshot)
                if (first) { first = false; store.submit(key, snap("v2")) }
                return timing
            }
        }
        val (store, worker) = store(fake)
        fake.store = store
        store.submit(page, snap("v1"))
        worker.runAll()
        // v1 had already started before v2 arrived, so both are legitimately persisted in order.
        assertEquals(listOf("v1", "v2"), fake.saved.map { it.second.strokes.single().id })
        assertEquals(2L, store.status(page).durableRevision)
        assertEquals("v2", store.load(page).strokes.single().id)
    }

    @Test
    fun separateKeysCoalesceAndAdvanceIndependently() {
        val (store, worker) = store(FakeWriter())
        store.submit(page, snap("a"))
        store.submit(other, snap("x"))
        worker.runAll()
        assertEquals(1L, store.status(page).durableRevision)
        assertEquals(1L, store.status(other).durableRevision)
        assertEquals("a", store.load(page).strokes.single().id)
        assertEquals("x", store.load(other).strokes.single().id)
        // New work on one key must not touch the other.
        store.submit(page, snap("a2"))
        worker.runAll()
        assertEquals(2L, store.status(page).durableRevision)
        assertEquals(1L, store.status(other).durableRevision)
        assertEquals("a2", store.load(page).strokes.single().id)
        assertEquals("x", store.load(other).strokes.single().id)
    }

    @Test
    fun saveFailureReportsErrorKeepsPendingAndIsDurableStaleUntilRetry() {
        val (store, worker) = store(FakeWriter(failNext = 1))
        val revision = store.submit(page, snap("a"))
        worker.runAll()
        val failed = store.status(page)
        assertEquals(SavePhase.FAILED, failed.phase)
        assertEquals(revision, failed.requestedRevision)
        assertEquals(0L, failed.durableRevision)
        assertTrue(failed.dirty)
        assertNotNull(failed.error)
        // The failed snapshot stays visible to load and to the retry.
        assertEquals("a", store.load(page).strokes.single().id)
        assertTrue(store.retry(page))
        worker.runAll()
        val retried = store.status(page)
        assertEquals(SavePhase.SAVED, retried.phase)
        assertEquals(1L, retried.durableRevision)
        assertEquals(1L, retried.requestedRevision)
        assertNull(retried.error)
        assertEquals("a", store.load(page).strokes.single().id)
        assertFalse(store.retry(page))
    }

    @Test
    fun freshSubmitAfterFailureClearsErrorAndBumpsDurable() {
        val (store, worker) = store(FakeWriter(failNext = 1))
        store.submit(page, snap("a"))
        worker.runAll()
        assertEquals(SavePhase.FAILED, store.status(page).phase)
        store.submit(page, snap("b"))
        assertEquals(SavePhase.PENDING, store.status(page).phase)
        assertNull(store.status(page).error)
        worker.runAll()
        assertEquals(SavePhase.SAVED, store.status(page).phase)
        assertEquals(2L, store.status(page).durableRevision)
        assertEquals("b", store.load(page).strokes.single().id)
    }

    @Test
    fun failedPendingIsNotAutoRetriedByTheDrain() {
        val fake = FakeWriter(failNext = 1)
        val (store, worker) = store(fake)
        store.submit(page, snap("a"))
        worker.runAll()
        assertEquals(1, fake.failures)
        assertEquals(SavePhase.FAILED, store.status(page).phase)
        worker.runAll() // pump again: the drain must NOT retry a failed snapshot by itself
        assertEquals(1, fake.failures)
        assertEquals(SavePhase.FAILED, store.status(page).phase)
        assertEquals("a", store.load(page).strokes.single().id) // preserved for an explicit retry
    }

    @Test
    fun staleFailureOfSupersededRevisionIsDroppedAndContinues() {
        val fake = object : FakeWriter() {
            var first = true
            lateinit var store: PageStore
            override fun save(key: PageKey, snapshot: Sheet.Snapshot): WriteTiming {
                if (first) {
                    first = false
                    store.submit(key, snap("v2")) // newer pending arrives during the in-flight write
                    throw IOException("fail superseded rev")
                }
                return super.save(key, snapshot) // v2 then succeeds
            }
        }
        val (store, worker) = store(fake)
        fake.store = store
        val phases = mutableListOf<SaveState>()
        store.observe(page) { phases += it }
        store.submit(page, snap("v1"))
        worker.runAll()
        assertTrue("FAILED must never surface for a superseded revision", phases.none { it.failed })
        val st = store.status(page)
        assertFalse(st.failed)
        assertEquals(SavePhase.SAVED, st.phase)
        assertNull(st.error)
        assertEquals(2L, st.durableRevision)
        assertEquals(listOf("v2"), fake.saved.map { it.second.strokes.single().id })
        assertEquals("v2", store.load(page).strokes.single().id)
    }

    @Test
    fun hasRecoverableBaseCountsBaseAndLegacyBackupButNotInterruptedNew() {
        val dir = Files.createTempDirectory("lemma").toFile()
        try {
            val name = page.fileName()
            assertFalse(hasRecoverableBase(dir, name)) // nothing durable yet
            assertTrue(File(dir, "$name.new").createNewFile()) // interrupted .new alone is not durable
            assertFalse(hasRecoverableBase(dir, name))
            assertTrue(File(dir, name).createNewFile()) // base present → recoverable
            assertTrue(hasRecoverableBase(dir, name))
            File(dir, name).delete()
            assertFalse(hasRecoverableBase(dir, name))
            assertTrue(File(dir, "$name.bak").createNewFile()) // legacy backup → recoverable
            assertTrue(hasRecoverableBase(dir, name))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun pendingSnapshotIsVisibleForLoadBeforeDurableCompletion() {
        val (store, worker) = store(FakeWriter())
        store.submit(page, snap("a"))
        worker.runAll()
        assertEquals("a", store.load(page).strokes.single().id)
        store.submit(page, snap("b"))
        assertEquals(SavePhase.PENDING, store.status(page).phase)
        assertEquals("b", store.load(page).strokes.single().id) // navigation sees newest, pre-write
        worker.runAll()
        assertEquals(SavePhase.SAVED, store.status(page).phase)
        assertEquals("b", store.load(page).strokes.single().id)
    }

    @Test
    fun observerReceivesOrderedTransitionsAndHonorsUnsubscribe() {
        val events = mutableListOf<SaveState>()
        val (store, worker) = store(FakeWriter())
        val unsubscribe = store.observe(page) { events += it }
        assertEquals(listOf(SavePhase.SAVED), events.map { it.phase })
        store.submit(page, snap("a"))
        worker.runAll()
        assertEquals(listOf(SavePhase.SAVED, SavePhase.PENDING, SavePhase.SAVING, SavePhase.SAVED), events.map { it.phase })
        unsubscribe()
        store.submit(page, snap("b"))
        worker.runAll()
        assertEquals(listOf(SavePhase.SAVED, SavePhase.PENDING, SavePhase.SAVING, SavePhase.SAVED), events.map { it.phase })
        // Unsubscribe is idempotent.
        unsubscribe()
    }

    @Test
    fun observerInitialStateIsOrderedBeforeASubsequentSubmit() {
        val events = mutableListOf<SaveState>()
        val (store, worker) = store(FakeWriter())
        val unsubscribe = store.observe(page) { events += it } // parent's contract: subscribe before submit
        store.submit(page, snap("a"))
        worker.runAll()
        assertEquals(listOf(SavePhase.SAVED, SavePhase.PENDING, SavePhase.SAVING, SavePhase.SAVED), events.map { it.phase })
        unsubscribe()
    }

    @Test
    fun saveTimingIsFullyPopulatedAndInternallyConsistent() {
        val (store, worker) = store(FakeWriter())
        store.submit(page, snap("a"))
        worker.runAll()
        val st = store.status(page)
        assertEquals(SavePhase.SAVED, st.phase)
        val t = requireNotNull(st.timing)
        assertEquals(7, t.byteCount)
        assertEquals(8L, t.serializeNanos)
        assertEquals(9L, t.openNanos)
        assertEquals(10L, t.writeNanos)
        assertEquals(11L, t.syncNanos)
        assertEquals(12L, t.finishNanos)
        assertTrue(t.queueNanos >= 0)
        assertTrue(t.waitNanos >= 0)
        assertTrue(t.e2eNanos >= 0)
        assertTrue(t.e2eNanos >= t.waitNanos)
    }

    @Test
    fun loadOnDurableReaderReturnsEmptySheetWhenAbsent() {
        val (store, _) = store(FakeWriter())
        assertTrue(store.load(page).strokes.isEmpty())
    }
}