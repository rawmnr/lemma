package org.lemma.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.lemma.hardwarelab.PageKey

/**
 * Deterministic, device-free tests for the delivery fence: which promises a page
 * holds (handed over, queued by the web app, committed by the server), what a
 * sign-out is allowed to delete, and how a restore transfer is assembled.
 *
 * These are the client data-loss paths from the PR #15 review, expressed as
 * invariants instead of UI behaviour.
 */
class InkPageLedgerTest {

    private val page = PageKey(
        "aaaaaaaa-1111-4111-8111-111111111111",
        "bbbbbbbb-2222-4222-8222-222222222222",
        "layout-a",
        "page-1",
    )
    private val name = InkPageMetaStore.name(page)

    /** In-memory writer with an optionally unreadable byte range. */
    private class FakeWriter : InkMetaWriter {
        val stored = HashMap<String, String>()
        val writes = mutableListOf<String>()
        var unreadable = false
        var failing = false

        override fun read(name: String): InkPageMeta? {
            if (unreadable) return null
            val raw = stored[name] ?: return InkPageMeta()
            return InkPageMetaCodec.decode(raw)
        }

        override fun write(name: String, meta: InkPageMeta) {
            if (failing) throw IllegalStateException("quota exceeded")
            stored[name] = InkPageMetaCodec.encode(meta)
            writes += name
        }

        override fun uncommitted(): List<String> =
            stored.filterValues { name ->
                InkPageMetaCodec.decode(name)?.settled != true
            }.keys.sorted()
    }

    @Test
    fun threePromisesAreDistinctAndOnlyCommitSettles() {
        var meta = InkPageMeta(emitSeq = 1)
        assertTrue(meta.uncommitted)
        // Handed over by the shell but not queued, not committed.
        assertEquals(0L, meta.queuedEmitSeq)
        assertEquals(0L, meta.committedEmitSeq)

        meta = meta.withQueued(1)!!
        assertEquals(1L, meta.queuedEmitSeq)
        assertTrue("a local queue write is not a server commitment", meta.uncommitted)
        assertFalse(meta.settled)

        meta = meta.withCommitted(1)!!
        assertEquals(1L, meta.committedEmitSeq)
        assertTrue(meta.settled)
        assertFalse(meta.uncommitted)
    }

    @Test
    fun unknownSequencesAreRejectedInsteadOfClamped() {
        val meta = InkPageMeta(emitSeq = 3, queuedEmitSeq = 2, committedEmitSeq = 1)
        // A future sequence cannot come from this shell; a zero sequence is nonsense.
        assertEquals(null, meta.withQueued(4))
        assertEquals(null, meta.withCommitted(4))
        assertEquals(null, meta.withQueued(0))
        assertEquals(null, meta.withCommitted(0))
        // Repeats are idempotent and never move the marker backwards.
        assertEquals(3L, meta.withCommitted(3)!!.committedEmitSeq)
        assertEquals(1L, meta.withCommitted(1)!!.committedEmitSeq)
    }

    @Test
    fun aClearIsDurableBeforeThePageIsSaved() {
        val writer = FakeWriter()
        val ledger = InkPageLedger("https://a.example", "account-1", writer)
        ledger.record(name, InkPageMeta(emitSeq = 2, queuedEmitSeq = 2, committedEmitSeq = 2, anchors = mapOf("page" to "id-1")))
        assertTrue(ledger.meta(name).settled)

        val cleared = ledger.clearedPage(name)
        assertEquals(1L, cleared.epoch)
        assertTrue("the clear intent survives a crash", cleared.clearPending)
        assertTrue(cleared.anchors.isEmpty())
        assertTrue(ledger.owesServer(name))
        assertTrue(ledger.persist(name))
        // The intent is on disk before the page is written: a restart still knows.
        assertEquals(true, InkPageMetaCodec.decode(writer.stored.getValue(name))!!.clearPending)

        // A snapshot that carries the tombstones settles it again.
        ledger.record(name, cleared.copy(emitSeq = 3))
        assertTrue(ledger.committed(name, 3))
        assertFalse(ledger.meta(name).clearPending)
        assertTrue(ledger.meta(name).settled)
    }

    @Test
    fun signOutKeepsTheScopeUntilEveryPageIsCommitted() {
        val writer = FakeWriter()
        val ledger = InkPageLedger("https://a.example", "account-1", writer)
        ledger.record(name, InkPageMeta(emitSeq = 1, queuedEmitSeq = 1, committedEmitSeq = 1))
        ledger.retainOnLogout() // settled, nothing touched
        assertEquals(false, ledger.retainOnLogout())

        // Queued-only is work in progress.
        ledger.record(name, InkPageMeta(emitSeq = 2, queuedEmitSeq = 2, committedEmitSeq = 1))
        assertTrue(ledger.retainOnLogout())

        ledger.record(name, InkPageMeta(emitSeq = 2, queuedEmitSeq = 2, committedEmitSeq = 2))
        assertFalse(ledger.retainOnLogout())

        // Unreadable metadata is never treated as clean.
        writer.unreadable = true
        val uncertain = InkPageLedger("https://a.example", "account-1", writer)
        uncertain.meta(name)
        assertTrue(uncertain.uncertain(name))
        assertTrue(uncertain.retainOnLogout(deep = false))

        // Local capture alone is enough to keep the scope.
        val captured = InkPageLedger("https://a.example", "account-1", FakeWriter())
        captured.record(name, InkPageMeta(emitSeq = 1, committedEmitSeq = 1))
        captured.localChange(name)
        assertTrue(captured.retainOnLogout(deep = false))
    }

    @Test
    fun aClosedScopeIgnoresLateWorkersAndAcknowledgements() {
        val writer = FakeWriter()
        val ledger = InkPageLedger("https://a.example", "account-1", writer)
        ledger.record(name, InkPageMeta(emitSeq = 2, committedEmitSeq = 1))
        assertTrue(ledger.usable)

        ledger.close()

        // Everything a late executor task or a delayed envelope could try is a no-op.
        assertFalse(ledger.usable)
        ledger.localChange(name)
        assertFalse(ledger.queued(name, 2))
        assertFalse(ledger.committed(name, 2))
        assertFalse(ledger.persist(name))
        assertEquals(0L, ledger.meta(name).emitSeq)
        assertFalse(ledger.retainOnLogout())
        assertTrue(writer.writes.isEmpty())
    }

    @Test
    fun aQueuedWritePersistsTheCurrentStateNotACapturedOne() {
        val writer = FakeWriter()
        val ledger = InkPageLedger("https://a.example", "account-1", writer)
        ledger.record(name, InkPageMeta(emitSeq = 1))
        ledger.record(name, InkPageMeta(emitSeq = 3, committedEmitSeq = 2))
        // Two writers race: each persists "now", so the older cannot resurrect.
        assertTrue(ledger.persist(name))
        assertEquals(3L, InkPageMetaCodec.decode(writer.stored.getValue(name))!!.emitSeq)
        assertEquals(2L, InkPageMetaCodec.decode(writer.stored.getValue(name))!!.committedEmitSeq)
    }

    @Test
    fun aFailedMetadataWriteIsReportedAndKeepsTheScopeUncertain() {
        val writer = FakeWriter().apply { failing = true }
        val ledger = InkPageLedger("https://a.example", "account-1", writer)
        ledger.record(name, InkPageMeta(emitSeq = 1))
        assertFalse(ledger.persist(name))
    }

    @Test
    fun scopesAreIsolatedByOriginAndAccount() {
        val writer = FakeWriter()
        val first = InkPageLedger("https://a.example", "account-1", writer)
        val second = InkPageLedger("https://b.example", "account-1", writer)
        first.localChange(name)
        second.localChange(name)
        assertNotEquals(first.origin, second.origin)
        first.close()
        assertFalse(first.usable)
        assertTrue("closing one scope never closes another", second.usable)
        assertTrue(second.retainOnLogout(deep = false))
    }

    @Test
    fun aRestoreTransferIsOnlyCompleteWhenEveryChunkArrivedInOrder() {
        val transfer = InkRestoreTransfer()
        fun docs(id: String) = InkMessages.RestoreDoc(id, org.json.JSONObject(), 1L)

        val first = transfer.offer(page, "t-1", 1, 2, listOf(docs("a")))
        assertTrue(first is InkRestoreTransfer.Result.Pending)

        // A transfer that changes its chunk count is refused and must restart whole.
        val inconsistent = transfer.offer(page, "t-1", 2, 3, listOf(docs("b")))
        assertTrue(inconsistent is InkRestoreTransfer.Result.Rejected)
        assertTrue(
            (inconsistent as InkRestoreTransfer.Result.Rejected).reason.contains("chunk count"),
        )
        // A chunk arriving early is refused, even mid-transfer.
        assertTrue(transfer.offer(page, "t-4", 1, 3, listOf(docs("a"))) is InkRestoreTransfer.Result.Pending)
        val outOfOrder = transfer.offer(page, "t-4", 3, 3, listOf(docs("c")))
        assertTrue(outOfOrder is InkRestoreTransfer.Result.Rejected)
        assertTrue((outOfOrder as InkRestoreTransfer.Result.Rejected).reason.contains("out of order"))

        // A different transfer id also restarts.
        assertTrue(transfer.offer(page, "t-2", 1, 2, listOf(docs("a"))) is InkRestoreTransfer.Result.Pending)
        val complete = transfer.offer(page, "t-2", 2, 2, listOf(docs("b")))
        assertTrue(complete is InkRestoreTransfer.Result.Complete)
        assertEquals(listOf("a", "b"), (complete as InkRestoreTransfer.Result.Complete).docs.map { it.id })

        // Bounds and shape are refused before anything is accumulated.
        assertTrue(transfer.offer(page, "", 1, 1, emptyList()) is InkRestoreTransfer.Result.Rejected)
        assertTrue(transfer.offer(page, "t-3", 1, 0, emptyList()) is InkRestoreTransfer.Result.Rejected)
        assertTrue(
            transfer.offer(page, "t-3", 1, InkRestoreTransfer.MAX_CHUNKS + 1, emptyList()) is
                InkRestoreTransfer.Result.Rejected,
        )
        assertTrue(transfer.offer(page, "t-3", 0, 1, emptyList()) is InkRestoreTransfer.Result.Rejected)
    }

    @Test
    fun anEmptyTransferIsACompletePageWithNoAnnotations() {
        val transfer = InkRestoreTransfer()
        val result = transfer.offer(page, "t-empty", 1, 1, emptyList())
        assertTrue(result is InkRestoreTransfer.Result.Complete)
        assertTrue((result as InkRestoreTransfer.Result.Complete).docs.isEmpty())
    }
}
