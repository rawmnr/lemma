package org.lemma.app

import android.database.sqlite.SQLiteDatabase
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.util.UUID
import java.util.concurrent.Executor
import junit.framework.TestCase
import org.json.JSONArray
import org.json.JSONObject
import org.lemma.hardwarelab.AtomicPageWriter
import org.lemma.hardwarelab.Block
import org.lemma.hardwarelab.Bounds
import org.lemma.hardwarelab.PageKey
import org.lemma.hardwarelab.Point
import org.lemma.hardwarelab.Sample
import org.lemma.hardwarelab.Sheet
import org.lemma.hardwarelab.SheetCodec
import org.lemma.hardwarelab.Stroke
import org.lemma.hardwarelab.Tool

/**
 * On-device tests for the P1.2-D1 v2 native authoritative store: the REAL
 * SQLite database in a real scope dir, exercised through the production
 * [InkSyncStore] and [InkSyncCoordinator]. "Crash" is simulated by abandoning
 * the database without close() and reopening the same file — exactly what
 * SQLite journal/WAL recovery sees after process death.
 */
class InkSyncStoreInstrumentedTest : TestCase() {

    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private lateinit var root: File
    private val direct = Executor { it.run() }
    private val main = { r: Runnable -> r.run() }

    override fun setUp() {
        super.setUp()
        root = File(context.cacheDir, "ink-sync-it-${System.nanoTime()}").apply { mkdirs() }
    }

    override fun tearDown() {
        root.deleteRecursively()
        super.tearDown()
    }

    private fun scopeDir(account: String = "acct-1") = File(root, account).apply { mkdirs() }

    private fun openStore(account: String = "acct-1"): InkSyncStore =
        InkSyncStore.open(scopeDir(account), "https://lemma.example", account, direct, main)

    private val key = PageKey("doc-1", "rev-1", "layout-a", "page-1")
    private val blocks = listOf(Block("b1", "one", Bounds(0.1f, 0.1f, 0.4f, 0.3f)))

    private fun stroke(id: String, x: Float, y: Float, tool: Tool = Tool.PEN): Stroke =
        Stroke(id, tool, listOf(
            Sample(Point(x, y), 0L, 0.5f),
            Sample(Point(x + 0.01f, y + 0.01f), 8L, 0.6f),
        ))

    private fun sheetOf(vararg strokes: Stroke): Sheet {
        val s = Sheet()
        strokes.forEach(s::append)
        return s
    }

    private fun ack(opId: String, annId: String, outcome: String, seq: Long) =
        JSONObject().put("acks", JSONArray().put(JSONObject()
            .put("opId", opId).put("annotationId", annId).put("outcome", outcome)
            .put("seq", seq).put("reason", JSONObject.NULL).put("replayed", false))).toString()

    // ---- I1: local durability ---------------------------------------------------

    fun testCaptureSurvivesAbandonedDatabaseAndReopen() {
        val store = openStore()
        store.commitPage(key, Sheet.Snapshot(sheetOf(stroke("s1", 0.2f, 0.2f))), blocks, 1000L)
        // "Crash": abandon without close; reopen the same file.
        val reopened = openStore()
        val sheet = reopened.loadSheet(key)
        assertNotNull(sheet)
        assertEquals(listOf("s1"), sheet!!.strokes.map { it.id })
        // samples/pressure/time preserved losslessly
        val s = sheet.strokes[0].samples
        assertEquals(0.5f, s[0].pressure!!, 0.0001f)
        assertEquals(8L, s[1].timeMs)
    }

    fun testLegacyPageStoreFileIsMigratedNonDestructivelyAndIdempotently() {
        // A P1.2-C PageStore file exists in the scope dir before the first open.
        val dir = scopeDir()
        val writer = AtomicPageWriter(dir)
        writer.save(key, Sheet.Snapshot(sheetOf(stroke("legacy-1", 0.2f, 0.2f))))
        val legacyFile = File(dir, key.fileName())
        assertTrue(legacyFile.exists())

        val store = openStore()
        val sheet = store.loadSheet(key)
        assertNotNull(sheet)
        assertEquals(listOf("legacy-1"), sheet!!.strokes.map { it.id })
        // The original file is still there, untouched.
        assertTrue(legacyFile.exists())
        // Reopening does not duplicate or destroy anything.
        val reopened = openStore()
        assertEquals(listOf("legacy-1"), reopened.loadSheet(key)!!.strokes.map { it.id })
        assertTrue(legacyFile.exists())
    }

    fun testCorruptLocalStateIsRefusedNotReplacedWithEmpty() {
        val store = openStore()
        store.commitPage(key, Sheet.Snapshot(sheetOf(stroke("s1", 0.2f, 0.2f))), blocks, 1000L)
        // Corrupt the durable sheet bytes directly in the DB row.
        val db = SQLiteDatabase.openDatabase(File(scopeDir(), InkSyncStore.DB_NAME).path, null, SQLiteDatabase.OPEN_READWRITE)
        db.execSQL("UPDATE pages SET sheet_json='{not json' WHERE page_id=?", arrayOf("page-1"))
        db.close()
        val reopened = openStore()
        assertNull(reopened.loadSheet(key)) // refused
        // The row still exists; nothing was silently replaced by an empty sheet.
        assertEquals(1L, reopened.localRevision(key))
    }

    // ---- I2/I3: immutable frozen ops + idempotent ack ---------------------------

    fun testFrozenOpSurvivesCrashBeforeSendAndIsResentVerbatim() {
        val store = openStore()
        store.commitPage(key, Sheet.Snapshot(sheetOf(stroke("s1", 0.2f, 0.2f))), blocks, 1000L)
        val frozen = store.freezeOps(key, 32, 2000L)
        assertEquals(1, frozen.size)
        val original = frozen[0].requestJson
        // Crash after freezing, before any send.
        val reopened = openStore()
        assertEquals(listOf(frozen[0].opId), reopened.pendingOpsFor(key).map { it.opId })
        assertEquals(original, reopened.pendingOpsFor(key)[0].requestJson)
        // markInFlight then crash before the ack: still recoverable as pending after reset.
        reopened.markInFlight(listOf(frozen[0].opId), "req-1")
        val crashed = openStore()
        assertEquals(listOf(frozen[0].opId), crashed.opsInFlight("req-1"))
        crashed.resetInflight()
        assertEquals(original, crashed.pendingOpsFor(key)[0].requestJson)
    }

    fun testAppliedAckAdvancesBaseAtomicallyAndReplayedRefusalStaysRefusal() {
        val store = openStore()
        store.commitPage(key, Sheet.Snapshot(sheetOf(stroke("s1", 0.2f, 0.2f))), blocks, 1000L)
        val frozen = store.freezeOps(key, 32, 2000L)
        val op = JSONObject(frozen[0].requestJson)
        store.markInFlight(listOf(frozen[0].opId), "req-1")
        val results = store.applyAck("req-1", ack(op.getString("opId"), op.getString("annotationId"), "applied", 1), 3000L)
        assertEquals(1, results.size)
        assertTrue(results[0].applied)
        var ann = store.annotations(key).single()
        assertEquals(1L, ann.baseSeq)
        assertFalse(ann.dirty)
        assertEquals("synced", ann.state)

        // A stale outcome on a fresh op marks conflict and never advances the base.
        store.commitPage(key, Sheet.Snapshot(sheetOf(stroke("s1", 0.2f, 0.2f), stroke("s2", 0.25f, 0.25f))), blocks, 4000L)
        val frozen2 = store.freezeOps(key, 32, 5000L)
        val op2 = JSONObject(frozen2[0].requestJson)
        assertEquals(1L, op2.getLong("baseSeq"))
        store.markInFlight(listOf(frozen2[0].opId), "req-2")
        store.applyAck("req-2", ack(op2.getString("opId"), op2.getString("annotationId"), "stale", 9), 6000L)
        ann = store.annotations(key).single()
        assertEquals("conflict", ann.state)
        assertEquals(1L, ann.baseSeq)
        // Conflicted annotations are not auto-retried by freezeOps.
        assertTrue(store.freezeOps(key, 32, 7000L).isEmpty())
    }

    fun testAckForUnknownOrMismatchedOpIsIgnored() {
        val store = openStore()
        store.commitPage(key, Sheet.Snapshot(sheetOf(stroke("s1", 0.2f, 0.2f))), blocks, 1000L)
        val frozen = store.freezeOps(key, 32, 2000L)
        store.markInFlight(listOf(frozen[0].opId), "req-1")
        val results = store.applyAck("req-1", ack(UUID.randomUUID().toString(), "other", "applied", 5), 3000L)
        assertTrue(results.isEmpty())
        assertEquals(0L, store.annotations(key).single().baseSeq)
        // Wrong reqId: not this transport request.
        val results2 = store.applyAck("req-other", ack(frozen[0].opId, JSONObject(frozen[0].requestJson).getString("annotationId"), "applied", 5), 3000L)
        assertTrue(results2.isEmpty())
    }

    // ---- I5/I6: concurrent edit + explicit clear ---------------------------------

    fun testEditDuringInFlightKeepsNewerStateAndNextOpUsesNewBase() {
        val store = openStore()
        store.commitPage(key, Sheet.Snapshot(sheetOf(stroke("s1", 0.2f, 0.2f))), blocks, 1000L)
        val frozen1 = store.freezeOps(key, 32, 2000L)
        val op1 = JSONObject(frozen1[0].requestJson)
        store.markInFlight(listOf(frozen1[0].opId), "req-1")
        // New local edit while the op is in flight.
        store.commitPage(key, Sheet.Snapshot(sheetOf(stroke("s1", 0.2f, 0.2f), stroke("s2", 0.25f, 0.25f))), blocks, 2500L)
        // No new op is frozen while the earlier one is in flight (serialized dependents).
        assertTrue(store.freezeOps(key, 32, 2600L).isEmpty())
        assertEquals(listOf(frozen1[0].opId), store.opsInFlight("req-1"))
        store.applyAck("req-1", ack(op1.getString("opId"), op1.getString("annotationId"), "applied", 1), 3000L)
        val ann = store.annotations(key).single()
        assertEquals(1L, ann.baseSeq)
        assertTrue(ann.dirty) // newer content preserved
        val frozen2 = store.freezeOps(key, 32, 3500L)
        assertEquals(1, frozen2.size)
        val op2 = JSONObject(frozen2[0].requestJson)
        assertEquals(1L, op2.getLong("baseSeq"))
        assertTrue(op2.getString("opId") != op1.getString("opId"))
        assertEquals(2, op2.getJSONObject("payload").getJSONArray("strokes").length())
    }

    fun testClearWhilePutUnresolvedDefersDeleteUntilAck() {
        val store = openStore()
        store.commitPage(key, Sheet.Snapshot(sheetOf(stroke("s1", 0.2f, 0.2f))), blocks, 1000L)
        val frozen1 = store.freezeOps(key, 32, 2000L)
        val op1 = JSONObject(frozen1[0].requestJson)
        store.markInFlight(listOf(frozen1[0].opId), "req-1")
        // Explicit Clear while the put is in flight.
        store.clearPage(key, 2500L)
        assertTrue(store.loadSheet(key)!!.strokes.isEmpty())
        // No delete op may be frozen while the put is unresolved.
        assertTrue(store.freezeOps(key, 32, 2600L).isEmpty())
        // Crash between Clear and the ack: obligations survive reopen.
        val reopened = openStore()
        assertTrue(reopened.annotations(key).single().deleted)
        assertTrue(reopened.annotations(key).single().dirty)
        // Ack the put: base becomes known; the delete is then frozen against it.
        reopened.applyAck("req-1", ack(op1.getString("opId"), op1.getString("annotationId"), "applied", 3), 3000L)
        val frozen2 = reopened.freezeOps(key, 32, 3500L)
        assertEquals(1, frozen2.size)
        val op2 = JSONObject(frozen2[0].requestJson)
        assertEquals("delete", op2.getString("kind"))
        assertEquals(3L, op2.getLong("baseSeq"))
    }

    /**
     * Review-mandated dependency-defect scenario: frozen put → server commit →
     * lost ACK → restart → Clear → exact put replay → delete using the
     * acknowledged base. While the put is unresolved (pending after the lost
     * ACK), no delete may be frozen for the same annotation.
     */
    fun testLostAckRestartClearReplaysPutVerbatimThenDeletesOnAckedBase() {
        val store = openStore()
        store.commitPage(key, Sheet.Snapshot(sheetOf(stroke("s1", 0.2f, 0.2f))), blocks, 1000L)
        val frozen1 = store.freezeOps(key, 32, 2000L)
        assertEquals(1, frozen1.size)
        val op1 = JSONObject(frozen1[0].requestJson)
        assertEquals("put", op1.getString("kind"))
        store.markInFlight(listOf(frozen1[0].opId), "req-1")
        // Server commits the op, the ACK is lost: transport failure, not permanent.
        val failed = store.transportFailed("req-1", "lost ack")
        assertEquals(1, failed.size)
        assertFalse(failed[0].second)
        // "Restart": abandon + reopen the same database file, then reset in-flight.
        val reopened = openStore()
        reopened.resetInflight()
        // Explicit Clear after the restart.
        reopened.clearPage(key, 2500L)
        assertTrue(reopened.loadSheet(key)!!.strokes.isEmpty())
        // No delete (and no second put) may be frozen while the put is unresolved.
        assertTrue(reopened.freezeOps(key, 32, 2600L).isEmpty())
        // The pending put is replayed with EXACTLY the frozen bytes.
        val replay = reopened.pendingOpsFor(key)
        assertEquals(1, replay.size)
        assertEquals(frozen1[0].opId, replay[0].opId)
        assertEquals(frozen1[0].requestJson, replay[0].requestJson)
        // The replay is acknowledged with the server's recorded sequence.
        reopened.markInFlight(listOf(replay[0].opId), "req-2")
        reopened.applyAck("req-2", ack(op1.getString("opId"), op1.getString("annotationId"), "applied", 3), 3000L)
        val ann = reopened.annotations(key).single()
        assertEquals(3L, ann.baseSeq)
        assertTrue(ann.deleted)
        assertTrue(ann.dirty) // tombstone not yet acknowledged
        // Now the delete is frozen against the ACKNOWLEDGED base.
        val frozen2 = reopened.freezeOps(key, 32, 3500L)
        assertEquals(1, frozen2.size)
        val op2 = JSONObject(frozen2[0].requestJson)
        assertEquals("delete", op2.getString("kind"))
        assertEquals(3L, op2.getLong("baseSeq"))
        assertEquals(op1.getString("annotationId"), op2.getString("annotationId"))
        // Ack the delete: settled tombstone.
        reopened.markInFlight(listOf(frozen2[0].opId), "req-3")
        reopened.applyAck("req-3", ack(op2.getString("opId"), op2.getString("annotationId"), "applied", 4), 4000L)
        val settled = reopened.annotations(key).single()
        assertTrue(settled.deleted)
        assertFalse(settled.dirty)
        assertEquals(4L, settled.baseSeq)
    }

    fun testClearThenNewInkGetsNewIdentityNoResurrection() {
        val store = openStore()
        store.commitPage(key, Sheet.Snapshot(sheetOf(stroke("s1", 0.2f, 0.2f))), blocks, 1000L)
        val firstId = store.annotations(key).single().annotationId
        store.clearPage(key, 2000L)
        store.commitPage(key, Sheet.Snapshot(sheetOf(stroke("s2", 0.3f, 0.3f))), blocks, 3000L)
        val anns = store.annotations(key)
        assertEquals(2, anns.size)
        val tombstone = anns.single { it.deleted }
        val fresh = anns.single { !it.deleted }
        assertEquals(firstId, tombstone.annotationId)
        assertTrue(fresh.annotationId != firstId)
    }

    // ---- I10: restore -------------------------------------------------------------

    fun testRestoreAppliesOnlyToCleanPageFencedByLocalRevision() {
        val store = openStore()
        val remote = JSONArray().put(JSONObject()
            .put("id", "remote-1").put("seq", 4).put("deleted", false)
            .put("payload", JSONObject()
                .put("version", 1).put("anchor", JSONObject().put("kind", "page"))
                .put("strokes", JSONArray().put(JSONObject()
                    .put("id", "rs1").put("tool", "pen").put("order", 0)
                    .put("samples", JSONArray().put(JSONArray(listOf(0.3, 0.3, 0, 0.5))))))
                .put("createdAtMs", 10L).put("updatedAtMs", 20L)))
        // Clean, never-synced page: restore applies.
        val rev = store.localRevision(key)
        val result = store.applyRestore(key, remote.toString(), rev, 5000L)
        assertTrue(result is RestoreResult.Applied)
        assertEquals(listOf("rs1"), store.loadSheet(key)!!.strokes.map { it.id })
        assertEquals(4L, store.annotations(key).single().baseSeq)

        // Dirty page: restore is refused, local ink preserved.
        store.commitPage(key, Sheet.Snapshot(sheetOf(stroke("s1", 0.2f, 0.2f), stroke("rs1", 0.3f, 0.3f))), blocks, 6000L)
        val rev2 = store.localRevision(key)
        val refused = store.applyRestore(key, JSONArray().toString(), rev2, 7000L)
        assertTrue(refused is RestoreResult.Conflict)
        assertTrue(store.loadSheet(key)!!.strokes.any { it.id == "s1" })
        // Wrong fence revision (local edit during fetch): refused even if clean.
        store.commitPage(key, Sheet.Snapshot(sheetOf(stroke("s1", 0.2f, 0.2f))), blocks, 8000L)
        val conflict = store.applyRestore(key, remote.toString(), rev2 + 100, 9000L)
        assertTrue(conflict is RestoreResult.Conflict)
    }

    fun testCompleteEmptyRemotePageIsValidAndClearsAcknowledgedInk() {
        val store = openStore()
        val remote = JSONArray().put(JSONObject()
            .put("id", "old-1").put("seq", 2).put("deleted", false)
            .put("payload", JSONObject()
                .put("version", 1).put("anchor", JSONObject().put("kind", "page"))
                .put("strokes", JSONArray().put(JSONObject()
                    .put("id", "rs1").put("tool", "pen").put("order", 0)
                    .put("samples", JSONArray().put(JSONArray(listOf(0.3, 0.3, 0, 0.5))))))
                .put("createdAtMs", 10L).put("updatedAtMs", 20L)))
        store.applyRestore(key, remote.toString(), store.localRevision(key), 1000L)
        assertEquals(1, store.loadSheet(key)!!.strokes.size)
        // A complete empty remote page (no annotations at all) is a valid state.
        val empty = JSONArray()
        val result = store.applyRestore(key, empty.toString(), store.localRevision(key), 2000L)
        assertTrue(result is RestoreResult.Applied)
        assertTrue(store.loadSheet(key)!!.strokes.isEmpty())
        assertTrue(store.annotations(key).isEmpty())
    }

    // ---- I8/I11/I12: scope isolation, oversized refusal ---------------------------

    fun testScopesAreIsolatedPerAccount() {
        val a = openStore("acct-a")
        val b = openStore("acct-b")
        a.commitPage(key, Sheet.Snapshot(sheetOf(stroke("s1", 0.2f, 0.2f))), blocks, 1000L)
        assertNotNull(a.loadSheet(key))
        assertNull(b.loadSheet(key))
        assertTrue(b.annotations(key).isEmpty())
        // Separate database files per scope.
        assertTrue(
            File(scopeDir("acct-a"), InkSyncStore.DB_NAME).path !=
                File(scopeDir("acct-b"), InkSyncStore.DB_NAME).path,
        )
    }

    fun testOversizedPageStaysDurableWithVisibleErrorAndNoOps() {
        val store = openStore()
        val manyBlocks = (0 until InkAnnotationCodec.MAX_PAGE_ANNOTATIONS + 1).map { i ->
            Block("blk-$i", "t", Bounds(i * 0.03f, 0.0f, i * 0.03f + 0.01f, 0.05f))
        }
        val sheet = Sheet()
        for (i in 0 until InkAnnotationCodec.MAX_PAGE_ANNOTATIONS + 1) {
            sheet.append(stroke("t$i", i * 0.03f + 0.005f, 0.02f))
        }
        val outcome = store.commitPage(key, Sheet.Snapshot(sheet), manyBlocks, 1000L)
        assertNotNull(outcome.syncError)
        // Ink remains durably available locally.
        assertEquals(InkAnnotationCodec.MAX_PAGE_ANNOTATIONS + 1, store.loadSheet(key)!!.strokes.size)
        assertEquals(outcome.syncError, store.pageSyncError(key))
        // No operations are frozen for an inexpressible page.
        assertTrue(store.freezeOps(key, 32, 2000L).isEmpty())
    }

    // ---- coordinator over the real store -------------------------------------------

    fun testCoordinatorEndToEndOverRealStore() {
        val store = openStore()
        val submitted = mutableListOf<Pair<String, String>>()
        val statuses = mutableListOf<Pair<String, String>>()
        val transport = object : InkSyncCoordinator.Transport {
            override fun submitOps(reqId: String, requestJson: String) { submitted.add(reqId to requestJson) }
            override fun fetchPage(reqId: String, queryJson: String) {}
        }
        val coordinator = InkSyncCoordinator(store, direct, transport,
            { page, state, _ -> statuses.add((page ?: "?") to state) }) { }
        coordinator.setEnabled(true)
        // Capture through the production path shape: commitPage then drain via page accept.
        store.commitPage(key, Sheet.Snapshot(sheetOf(stroke("s1", 0.2f, 0.2f))), blocks, 1000L)
        coordinator.onPageAccepted(key, blocks)
        assertEquals(1, submitted.size)
        val (reqId, requestJson) = submitted[0]
        val op = JSONObject(requestJson).getJSONArray("ops").getJSONObject(0)
        assertEquals("put", op.getString("kind"))
        // Simulate a lost response after server commit: replay returns the recorded outcome once.
        coordinator.onTransportResponse(reqId, true, ack(op.getString("opId"), op.getString("annotationId"), "applied", 1))
        val ann = store.annotations(key).single()
        assertEquals(1L, ann.baseSeq)
        assertEquals("synced", ann.state)
        // Second submission of the same op id (replayed) keeps seq 1.
        coordinator.onTransportResponse(reqId, true, ack(op.getString("opId"), op.getString("annotationId"), "applied", 1).replace("\"replayed\":false", "\"replayed\":true"))
        assertEquals(1L, store.annotations(key).single().baseSeq)
        assertTrue(statuses.any { it.second == "synced" })
    }
}
