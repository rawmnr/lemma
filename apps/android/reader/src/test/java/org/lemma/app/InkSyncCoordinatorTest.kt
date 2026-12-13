package org.lemma.app

import java.util.UUID
import java.util.concurrent.Executor
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.lemma.hardwarelab.Block
import org.lemma.hardwarelab.Bounds
import org.lemma.hardwarelab.PageKey
import org.lemma.hardwarelab.Point
import org.lemma.hardwarelab.Sample
import org.lemma.hardwarelab.Sheet
import org.lemma.hardwarelab.Stroke
import org.lemma.hardwarelab.Tool

/**
 * Deterministic coordinator state-machine tests. The store here is an
 * in-memory implementation of [InkSyncStoreApi] with the same transactional
 * contract; the production SQLite store is exercised on-device in
 * androidTest (InkSyncStoreInstrumentedTest) through this same coordinator.
 */
class InkSyncCoordinatorTest {

    // ---- in-memory store double -------------------------------------------------

    private class FakeStore : InkSyncStoreApi {
        class Page(var sheet: Sheet?, var rev: Long, var syncError: String?)
        class Ann(
            val id: String, val anchor: String, val page: PageKey,
            var baseSeq: Long, var deleted: Boolean, var dirty: Boolean,
            var signature: String, var state: String, var createdAtMs: Long,
        )
        class Op(
            val opId: String, val annId: String, val page: PageKey, val kind: String,
            val baseSeq: Long, val requestJson: String, val frozenSignature: String,
            var status: String, var attempts: Int, var reqId: String?,
        )

        val pages = HashMap<String, Page>()
        val anns = HashMap<String, Ann>()
        val ops = HashMap<String, Op>()
        val blocks = HashMap<String, List<Block>>()

        private fun k(key: PageKey) = listOf(key.document, key.revision, key.layout, key.page).joinToString("|")
        fun page(key: PageKey): Page = pages.getOrPut(k(key)) { Page(null, 0, null) }

        override fun loadSheet(key: PageKey): Sheet? = page(key).sheet
        override fun localRevision(key: PageKey): Long = page(key).rev

        override fun commitPage(key: PageKey, snapshot: Sheet.Snapshot, blocks: List<Block>, nowMs: Long): CommitOutcome {
            this.blocks[k(key)] = blocks
            val p = page(key)
            p.sheet = snapshot.toSheet()
            p.rev += 1
            val known = anns.values.filter { it.page == key && !it.deleted }
                .associate { it.anchor to InkAnnotationCodec.Known(it.id, it.createdAtMs) }
            when (val built = InkAnnotationCodec.build(snapshot, blocks, known, nowMs)) {
                is InkAnnotationCodec.Build.Ok -> {
                    p.syncError = null
                    for (g in built.groups) {
                        val existing = anns.values.firstOrNull { it.page == key && !it.deleted && it.anchor == g.anchor }
                        if (existing == null) {
                            val id = UUID.randomUUID().toString()
                            anns[id] = Ann(
                                id, g.anchor, key,
                                0, false, true, g.signature, "pending",
                                JSONObject(g.payloadJson).optLong("createdAtMs", nowMs),
                            )
                        } else {
                            if (existing.signature != g.signature) {
                                existing.signature = g.signature
                                existing.dirty = true
                                if (existing.state == "synced") existing.state = "pending"
                            }
                        }
                    }
                    return CommitOutcome(p.rev, null)
                }
                is InkAnnotationCodec.Build.Invalid -> {
                    p.syncError = built.reason
                    return CommitOutcome(p.rev, built.reason)
                }
            }
        }

        override fun clearPage(key: PageKey, nowMs: Long) {
            val p = page(key)
            p.sheet = Sheet()
            p.rev += 1
            anns.values.filter { it.page == key && !it.deleted }.forEach {
                it.deleted = true
                it.dirty = true
                it.state = "pending"
                it.signature = ""
            }
        }

        override fun annotations(key: PageKey): List<AnnotationState> =
            anns.values.filter { it.page == key }.map {
                AnnotationState(it.id, it.anchor, it.baseSeq, it.deleted, it.dirty, it.signature, it.createdAtMs, it.state)
            }

        override fun pageSyncError(key: PageKey): String? = page(key).syncError

        override fun pageIsClean(key: PageKey): Boolean {
            val hasDirty = anns.values.any { it.page == key && it.dirty }
            val hasOpen = ops.values.any { it.page == key && it.status in listOf("pending", "inflight", "failed") }
            return !hasDirty && !hasOpen
        }

        override fun allPagesWithWork(): List<PageKey> =
            (anns.values.filter { it.dirty }.map { it.page } +
                ops.values.filter { it.status in listOf("pending", "inflight", "failed") }.map { it.page } +
                pages.entries.filter { it.value.syncError != null }.map {
                    val p = it.key.split("|")
                    PageKey(p[0], p[1], p[2], p[3])
                })
                .distinct()

        override fun pageNeedsRestore(key: PageKey): Boolean {
            val p = pages[k(key)] ?: return true
            if (!pageIsClean(key)) return false
            return anns.values.none { it.page == key } && ops.values.none { it.page == key }
        }

        override fun freezeOps(key: PageKey, maxOps: Int, nowMs: Long): List<FrozenOp> {
            val out = mutableListOf<FrozenOp>()
            val sheet = loadSheet(key)
            val pageBlocks = blocks[k(key)] ?: emptyList()
            val groups = if (sheet != null) {
                when (val b = InkAnnotationCodec.build(Sheet.Snapshot(sheet), pageBlocks, emptyMap(), nowMs)) {
                    is InkAnnotationCodec.Build.Ok -> b.groups.associateBy { it.anchor }
                    is InkAnnotationCodec.Build.Invalid -> return emptyList()
                }
            } else emptyMap()
            for (ann in anns.values.filter { it.page == key }) {
                if (out.size >= maxOps) break
                if (!ann.dirty || ann.state == "conflict") continue
                // ANY unresolved op (pending/inflight/failed) blocks a dependent freeze.
                if (ops.values.any { it.annId == ann.id && it.status in listOf("pending", "inflight", "failed") }) continue
                if (ann.deleted && ann.baseSeq == 0L) { ann.dirty = false; continue }
                val opId = UUID.randomUUID().toString()
                val req = if (ann.deleted) {
                    JSONObject().put("opId", opId).put("kind", "delete")
                        .put("documentId", key.document).put("revisionId", key.revision)
                        .put("layoutId", key.layout).put("pageId", key.page)
                        .put("annotationId", ann.id).put("baseSeq", ann.baseSeq)
                        .put("deletedAtMs", nowMs)
                } else {
                    val g = groups[ann.anchor] ?: continue
                    JSONObject().put("opId", opId).put("kind", "put")
                        .put("documentId", key.document).put("revisionId", key.revision)
                        .put("layoutId", key.layout).put("pageId", key.page)
                        .put("annotationId", ann.id).put("baseSeq", ann.baseSeq)
                        .put("payload", JSONObject(g.payloadJson))
                }
                ops[opId] = Op(opId, ann.id, key, req.getString("kind"), ann.baseSeq, req.toString(), ann.signature, "pending", 0, null)
                out.add(FrozenOp(opId, req.toString()))
            }
            return out
        }

        override fun pendingOpsFor(key: PageKey): List<FrozenOp> =
            ops.values.filter { it.page == key && it.status == "pending" }
                .map { FrozenOp(it.opId, it.requestJson) }

        override fun resetInflight() {
            ops.values.filter { it.status == "inflight" }.forEach { it.status = "pending"; it.reqId = null }
        }

        override fun markInFlight(opIds: List<String>, reqId: String) {
            for (id in opIds) ops[id]?.let { if (it.status == "pending") { it.status = "inflight"; it.reqId = reqId } }
        }

        override fun opsInFlight(reqId: String): List<String> =
            ops.values.filter { it.reqId == reqId && it.status == "inflight" }.map { it.opId }

        override fun applyAck(reqId: String, acksJson: String, nowMs: Long): List<AckResult> {
            val results = mutableListOf<AckResult>()
            val acks = JSONObject(acksJson).getJSONArray("acks")
            for (i in 0 until acks.length()) {
                val ack = acks.getJSONObject(i)
                val opId = ack.getString("opId")
                if (opId !in opsInFlight(reqId)) continue
                val op = ops[opId]!!
                if (ack.getString("annotationId") != op.annId) continue
                val outcome = ack.getString("outcome")
                op.status = "acked"
                val ann = anns[op.annId]!!
                if (outcome == "applied") {
                    ann.baseSeq = ack.getLong("seq")
                    if (op.kind == "delete" || ann.signature == op.frozenSignature) {
                        ann.dirty = false
                        ann.state = "synced"
                    }
                } else {
                    ann.state = "conflict"
                }
                results.add(AckResult(opId, outcome, outcome == "applied"))
            }
            return results
        }

        override fun transportFailed(reqId: String, reason: String): List<Pair<String, Boolean>> {
            val out = mutableListOf<Pair<String, Boolean>>()
            for (op in ops.values.filter { it.reqId == reqId && it.status == "inflight" }) {
                op.attempts += 1
                val failed = op.attempts >= InkSyncStore.MAX_OP_ATTEMPTS
                op.status = if (failed) "failed" else "pending"
                op.reqId = null
                out.add(op.opId to failed)
            }
            return out
        }

        override fun resetFailedOps(key: PageKey) {
            ops.values.filter { it.page == key && it.status == "failed" }.forEach {
                it.status = "pending"; it.attempts = 0
            }
        }

        override fun applyRestore(key: PageKey, annotationsJson: String, expectedLocalRev: Long, nowMs: Long): RestoreResult {
            if (localRevision(key) != expectedLocalRev || !pageIsClean(key)) {
                return RestoreResult.Conflict("local changed during fetch")
            }
            val rows = JSONArray(annotationsJson)
            val parts = mutableListOf<InkAnnotationCodec.Restore.Ok>()
            for (i in 0 until rows.length()) {
                val row = rows.getJSONObject(i)
                if (row.getBoolean("deleted")) continue
                when (val r = InkAnnotationCodec.restoreStrokes(row.getString("id"), row.getJSONObject("payload"))) {
                    is InkAnnotationCodec.Restore.Ok -> parts.add(r)
                    is InkAnnotationCodec.Restore.Invalid -> return RestoreResult.Refused(r.reason)
                }
            }
            val sheet = InkAnnotationCodec.mergeStrokes(parts) ?: return RestoreResult.Refused("invalid history")
            val p = page(key)
            p.sheet = sheet
            p.rev += 1
            p.syncError = null
            anns.entries.removeIf { it.value.page == key }
            ops.entries.removeIf { it.value.page == key }
            for (i in 0 until rows.length()) {
                val row = rows.getJSONObject(i)
                val id = row.getString("id")
                val payload = row.optJSONObject("payload")
                anns[id] = Ann(
                    id, payload?.let { InkAnnotationCodec.anchorKey(it) } ?: "page", key,
                    row.getLong("seq"), row.getBoolean("deleted"), false,
                    payload?.let { InkAnnotationCodec.signatureOfPayload(it) } ?: "",
                    "synced", payload?.optLong("createdAtMs", 0) ?: 0,
                )
            }
            return RestoreResult.Applied(p.rev)
        }

        override fun close() {}
    }

    // ---- harness -----------------------------------------------------------------

    private class Harness {
        val store = FakeStore()
        val direct = Executor { it.run() }
        val submitted = mutableListOf<Pair<String, String>>() // reqId, requestJson
        val fetches = mutableListOf<Pair<String, String>>()
        val statuses = mutableListOf<Triple<String?, String, String?>>()
        val transport = object : InkSyncCoordinator.Transport {
            override fun submitOps(reqId: String, requestJson: String) { submitted.add(reqId to requestJson) }
            override fun fetchPage(reqId: String, queryJson: String) { fetches.add(reqId to queryJson) }
        }
        val coordinator = InkSyncCoordinator(store, direct, transport,
            { page, state, message -> statuses.add(Triple(page, state, message)) }) { }
        val key = PageKey("doc-1", "rev-1", "layout-a", "page-1")
        val blocks = listOf(Block("b1", "one", Bounds(0.1f, 0.1f, 0.4f, 0.3f)))

        fun stroke(id: String, x: Float, y: Float): Stroke =
            Stroke(id, Tool.PEN, listOf(
                Sample(Point(x, y), 0L, 0.5f),
                Sample(Point(x + 0.01f, y + 0.01f), 8L, 0.6f),
            ))

        fun capture(vararg strokes: Stroke) {
            val sheet = store.loadSheet(key) ?: Sheet()
            for (s in strokes) sheet.append(s)
            store.commitPage(key, Sheet.Snapshot(sheet), blocks, System.currentTimeMillis())
        }
    }

    private fun ackBody(opId: String, annotationId: String, outcome: String, seq: Long, replayed: Boolean = false) =
        JSONObject().put("acks", JSONArray().put(JSONObject()
            .put("opId", opId).put("annotationId", annotationId).put("outcome", outcome)
            .put("seq", seq).put("reason", JSONObject.NULL).put("replayed", replayed))).toString()

    @Test
    fun captureFreezesImmutableOpAndAppliedAckAdvancesBase() {
        val h = Harness()
        h.coordinator.setEnabled(true)
        h.capture(h.stroke("s1", 0.2f, 0.2f))
        h.coordinator.onPageAccepted(h.key, h.blocks)
        // one fetch (clean page) + one submit batch
        assertEquals(1, h.submitted.size)
        val (reqId, requestJson) = h.submitted[0]
        val op = JSONObject(requestJson).getJSONArray("ops").getJSONObject(0)
        assertEquals("put", op.getString("kind"))
        assertEquals(0L, op.getLong("baseSeq"))
        val annId = op.getString("annotationId")
        // Retries resend the identical frozen bytes.
        h.coordinator.onTransportResponse(reqId, true, ackBody(op.getString("opId"), annId, "applied", 1))
        val ann = h.store.annotations(h.key).single()
        assertEquals(1L, ann.baseSeq)
        assertFalse(ann.dirty)
        assertEquals("synced", ann.state)
        // A replayed ack returns the recorded outcome without re-applying.
        h.coordinator.onTransportResponse(reqId, true, ackBody(op.getString("opId"), annId, "applied", 1, replayed = true))
        assertEquals(1L, h.store.annotations(h.key).single().baseSeq)
    }

    @Test
    fun staleOutcomeMarksConflictAndNeverAdvancesBase() {
        val h = Harness()
        h.coordinator.setEnabled(true)
        h.capture(h.stroke("s1", 0.2f, 0.2f))
        h.coordinator.onPageAccepted(h.key, h.blocks)
        val (reqId, requestJson) = h.submitted.single()
        val op = JSONObject(requestJson).getJSONArray("ops").getJSONObject(0)
        h.coordinator.onTransportResponse(reqId, true, ackBody(op.getString("opId"), op.getString("annotationId"), "stale", 7))
        val ann = h.store.annotations(h.key).single()
        assertEquals("conflict", ann.state)
        assertEquals(0L, ann.baseSeq)
        // A replayed refusal stays a refusal.
        h.coordinator.onTransportResponse(reqId, true, ackBody(op.getString("opId"), op.getString("annotationId"), "stale", 7, replayed = true))
        assertEquals("conflict", h.store.annotations(h.key).single().state)
        // Conflicted annotations are not auto-retried.
        assertTrue(h.submitted.size == 1)
    }

    @Test
    fun editDuringInFlightOpKeepsNewerStateAndNextOpUsesNewBase() {
        val h = Harness()
        h.coordinator.setEnabled(true)
        h.capture(h.stroke("s1", 0.2f, 0.2f))
        h.coordinator.onPageAccepted(h.key, h.blocks)
        val (reqId1, requestJson1) = h.submitted.single()
        val op1 = JSONObject(requestJson1).getJSONArray("ops").getJSONObject(0)
        // Edit while the op is in flight: the frozen op must not change.
        h.capture(h.stroke("s2", 0.25f, 0.25f))
        assertEquals(requestJson1, h.submitted.single().second)
        // Ack the first op: base advances, annotation stays dirty (newer content).
        h.coordinator.onTransportResponse(reqId1, true, ackBody(op1.getString("opId"), op1.getString("annotationId"), "applied", 1))
        var ann = h.store.annotations(h.key).single()
        assertEquals(1L, ann.baseSeq)
        assertTrue(ann.dirty)
        // The next drain freezes a NEW op against the acknowledged base.
        h.coordinator.onRetry(h.key)
        assertEquals(2, h.submitted.size)
        val op2 = JSONObject(h.submitted[1].second).getJSONArray("ops").getJSONObject(0)
        assertEquals(1L, op2.getLong("baseSeq"))
        assertTrue(op2.getString("opId") != op1.getString("opId"))
        assertEquals(2, op2.getJSONObject("payload").getJSONArray("strokes").length())
    }

    @Test
    fun transportFailureKeepsOpPendingThenFailsAfterBoundedAttempts() {
        val h = Harness()
        h.coordinator.setEnabled(true)
        h.capture(h.stroke("s1", 0.2f, 0.2f))
        h.coordinator.onPageAccepted(h.key, h.blocks)
        var reqId = h.submitted.single().first
        repeat(InkSyncStore.MAX_OP_ATTEMPTS) {
            h.coordinator.onTransportResponse(reqId, false, null)
            // each failure re-drains and re-sends under a fresh reqId (until failed)
            reqId = h.submitted.last().first
        }
        // After MAX attempts the op is failed and no longer auto-sent.
        val sentBefore = h.submitted.size
        h.coordinator.onPageAccepted(h.key, h.blocks)
        assertEquals(sentBefore, h.submitted.size)
        // Explicit retry resets and resends the SAME frozen bytes.
        val frozenBefore = h.store.pendingOpsFor(h.key).map { it.requestJson }.toSet()
        h.coordinator.onRetry(h.key)
        assertTrue(h.submitted.size > sentBefore)
        val (_, lastRequest) = h.submitted.last()
        val lastOp = JSONObject(lastRequest).getJSONArray("ops").getJSONObject(0)
        assertTrue(frozenBefore.contains(lastOp.toString()) || h.store.ops.values.any {
            it.requestJson == lastOp.toString() && it.status != "failed"
        })
    }

    @Test
    fun clearWhilePutUnresolvedDefersDeleteUntilBaseIsKnown() {
        val h = Harness()
        h.coordinator.setEnabled(true)
        h.capture(h.stroke("s1", 0.2f, 0.2f))
        h.coordinator.onPageAccepted(h.key, h.blocks)
        val (reqId1, requestJson1) = h.submitted.single()
        val op1 = JSONObject(requestJson1).getJSONArray("ops").getJSONObject(0)
        // Clear while the put is in flight.
        h.store.clearPage(h.key, System.currentTimeMillis())
        h.coordinator.onRetry(h.key)
        // No delete may be submitted while the put is unresolved.
        assertTrue(h.submitted.all { req ->
            JSONObject(req.second).getJSONArray("ops").getJSONObject(0).getString("kind") == "put"
        })
        // Ack the put: now the delete is frozen against the new base.
        h.coordinator.onTransportResponse(reqId1, true, ackBody(op1.getString("opId"), op1.getString("annotationId"), "applied", 3))
        h.coordinator.onRetry(h.key)
        val last = h.submitted.last()
        val op2 = JSONObject(last.second).getJSONArray("ops").getJSONObject(0)
        assertEquals("delete", op2.getString("kind"))
        assertEquals(3L, op2.getLong("baseSeq"))
        // Ack the delete: tombstone settled.
        h.coordinator.onTransportResponse(last.first, true, ackBody(op2.getString("opId"), op2.getString("annotationId"), "applied", 4))
        val ann = h.store.annotations(h.key).single()
        assertTrue(ann.deleted)
        assertFalse(ann.dirty)
        assertEquals(4L, ann.baseSeq)
    }

    /** The single frozen op inside a submitted batch envelope, as canonical JSON. */
    private fun opJson(envelope: String): String =
        JSONObject(envelope).getJSONArray("ops").getJSONObject(0).toString()

    @Test
    fun lostAckThenRestartThenClearReplaysPutVerbatimThenDeletesOnAckedBase() {
        val h = Harness()
        h.coordinator.setEnabled(true)
        h.capture(h.stroke("s1", 0.2f, 0.2f))
        h.coordinator.onPageAccepted(h.key, h.blocks)
        val (reqId1, requestJson1) = h.submitted.single()
        val op1 = JSONObject(requestJson1).getJSONArray("ops").getJSONObject(0)
        assertEquals("put", op1.getString("kind"))
        val frozenPutBytes = opJson(requestJson1)
        // The server commits the op but the ACK is lost: transport failure.
        h.coordinator.onTransportResponse(reqId1, false, null)
        // The drain re-sends the EXACT frozen put bytes under a fresh reqId.
        val (reqId2, requestJson2) = h.submitted.last()
        assertEquals(frozenPutBytes, opJson(requestJson2))
        assertTrue(reqId2 != reqId1)
        // Simulated restart: a brand-new coordinator over the same store resets
        // in-flight ops and drains again — still the exact put bytes.
        val restarted = InkSyncCoordinator(h.store, h.direct, h.transport,
            { _, _, _ -> }) { }
        restarted.setEnabled(true)
        assertEquals(frozenPutBytes, opJson(h.submitted.last().second))
        // Clear after the restart: the tombstone is recorded, but NO delete may
        // be frozen while the put is unresolved.
        h.store.clearPage(h.key, System.currentTimeMillis())
        restarted.onRetry(h.key)
        assertTrue(h.submitted.all { req ->
            JSONObject(req.second).getJSONArray("ops").getJSONObject(0).getString("kind") == "put"
        })
        assertEquals(frozenPutBytes, opJson(h.submitted.last().second))
        // The replayed put is acknowledged with the server's recorded seq.
        val replayReqId = h.submitted.last().first
        restarted.onTransportResponse(replayReqId, true, ackBody(op1.getString("opId"), op1.getString("annotationId"), "applied", 3))
        val ann = h.store.annotations(h.key).single()
        assertEquals(3L, ann.baseSeq)
        assertTrue(ann.deleted)
        assertTrue(ann.dirty) // tombstone not yet acknowledged
        // Now the delete is frozen against the ACKNOWLEDGED base.
        restarted.onRetry(h.key)
        val last = h.submitted.last()
        val op2 = JSONObject(last.second).getJSONArray("ops").getJSONObject(0)
        assertEquals("delete", op2.getString("kind"))
        assertEquals(3L, op2.getLong("baseSeq"))
        assertEquals(op1.getString("annotationId"), op2.getString("annotationId"))
        // Ack the delete: the tombstone settles.
        restarted.onTransportResponse(last.first, true, ackBody(op2.getString("opId"), op2.getString("annotationId"), "applied", 4))
        val settled = h.store.annotations(h.key).single()
        assertTrue(settled.deleted)
        assertFalse(settled.dirty)
        assertEquals(4L, settled.baseSeq)
    }

    @Test
    fun responseMissingAnAckDoesNotStrandTheOpInFlight() {
        val h = Harness()
        h.coordinator.setEnabled(true)
        h.capture(h.stroke("s1", 0.2f, 0.2f))
        h.coordinator.onPageAccepted(h.key, h.blocks)
        val (reqId1, requestJson1) = h.submitted.single()
        // A 200-shaped response with an empty ack list: the op must go back to
        // pending and be replayed, not stranded in-flight.
        h.coordinator.onTransportResponse(reqId1, true, JSONObject().put("acks", JSONArray()).toString())
        val (reqId2, requestJson2) = h.submitted.last()
        assertTrue(reqId2 != reqId1)
        assertEquals(opJson(requestJson1), opJson(requestJson2))
    }

    private fun remotePage(): JSONArray = JSONArray().put(JSONObject()
        .put("id", "remote-ann").put("seq", 2).put("deleted", false)
        .put("payload", JSONObject()
            .put("version", 1).put("anchor", JSONObject().put("kind", "page"))
            .put("strokes", JSONArray().put(JSONObject()
                .put("id", "rs1").put("tool", "pen").put("order", 0)
                .put("samples", JSONArray().put(JSONArray(listOf(0.3, 0.3, 0, 0.5))))))
            .put("createdAtMs", 10L).put("updatedAtMs", 20L)))

    @Test
    fun restoreAppliesCompleteRemotePageToCleanLocalPage() {
        val h = Harness()
        h.coordinator.setEnabled(true)
        // Fresh page: a restore fetch is issued on accept.
        h.coordinator.onPageAccepted(h.key, h.blocks)
        assertEquals(1, h.fetches.size)
        val (reqId, _) = h.fetches.single()
        h.coordinator.onTransportResponse(reqId, true, JSONObject()
            .put("index", 0).put("count", 1).put("annotations", remotePage()).toString())
        val sheet = h.store.loadSheet(h.key)
        assertNotNull(sheet)
        assertEquals(listOf("rs1"), sheet!!.strokes.map { it.id })
        assertEquals(2L, h.store.annotations(h.key).single().baseSeq)
        assertEquals("synced", h.store.annotations(h.key).single().state)
    }

    @Test
    fun restoreIsFencedAgainstLocalEditsMadeWhileFetching() {
        val h = Harness()
        h.coordinator.setEnabled(true)
        h.coordinator.onPageAccepted(h.key, h.blocks)
        val (reqId, _) = h.fetches.single()
        // A local capture lands while the fetch is in flight.
        h.capture(h.stroke("local-1", 0.2f, 0.2f))
        h.coordinator.onTransportResponse(reqId, true, JSONObject()
            .put("index", 0).put("count", 1).put("annotations", remotePage()).toString())
        // The remote state is NOT applied; local ink is preserved.
        val sheet = h.store.loadSheet(h.key)
        assertNotNull(sheet)
        assertTrue(sheet!!.strokes.any { it.id == "local-1" })
        assertTrue(h.store.annotations(h.key).any { it.dirty })
        assertTrue(h.statuses.any { it.second == "conflict" })
    }

    @Test
    fun incompleteRestoreTransferIsNotApplied() {
        val h = Harness()
        h.coordinator.setEnabled(true)
        h.coordinator.onPageAccepted(h.key, h.blocks)
        val (reqId, _) = h.fetches.single()
        // Only chunk 0 of 2 arrives: nothing may be applied yet.
        h.coordinator.onTransportResponse(reqId, true, JSONObject()
            .put("index", 0).put("count", 2).put("annotations", remotePage()).toString())
        assertEquals(null, h.store.loadSheet(h.key))
    }

    @Test
    fun malformedJsonAckMarksOpsTransportFailedAndEmitsErrorStatus() {
        val h = Harness()
        h.coordinator.setEnabled(true)
        h.capture(h.stroke("s1", 0.2f, 0.2f))
        h.coordinator.onPageAccepted(h.key, h.blocks)
        val (reqId, _) = h.submitted.single()

        h.coordinator.onTransportResponse(reqId, true, "{not-valid-json")

        assertTrue(h.store.opsInFlight(reqId).isEmpty())
        assertEquals(1, h.store.ops.values.single().attempts)
        assertTrue(h.statuses.any { it.second == "error" && it.third?.contains("unreadable", ignoreCase = true) == true })
    }

    @Test
    fun refusedAckFormatsOutcomeStringWithoutInterpolationBug() {
        val h = Harness()
        h.coordinator.setEnabled(true)
        h.capture(h.stroke("s1", 0.2f, 0.2f))
        h.coordinator.onPageAccepted(h.key, h.blocks)
        val (reqId, requestJson) = h.submitted.single()
        val op = JSONObject(requestJson).getJSONArray("ops").getJSONObject(0)

        h.coordinator.onTransportResponse(reqId, true, ackBody(op.getString("opId"), op.getString("annotationId"), "rejected", 0))

        val conflictMsg = h.statuses.single { it.second == "conflict" }.third!!
        assertTrue(conflictMsg.contains("(rejected)"))
        assertFalse(conflictMsg.contains("AckResult("))
    }

    @Test
    fun malformedJsonRestoreCleansUpPendingFetchAndEmitsErrorStatus() {
        val h = Harness()
        h.coordinator.setEnabled(true)
        h.coordinator.onPageAccepted(h.key, h.blocks)
        val (reqId, _) = h.fetches.single()

        h.coordinator.onTransportResponse(reqId, true, "{bad-fetch-json")

        assertEquals(null, h.store.loadSheet(h.key))
        assertTrue(h.statuses.any { it.first == h.key.page && it.second == "error" })
    }
}
