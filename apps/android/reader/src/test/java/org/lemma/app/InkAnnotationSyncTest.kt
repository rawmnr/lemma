package org.lemma.app

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import java.io.File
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
 * Deterministic synthetic-pen fixtures for the P1.2-D1 annotation payloads.
 * No device, no timing: samples are built by hand so grouping, bounds, limits,
 * identity and the restore path are asserted exactly.
 */
class InkAnnotationSyncTest {

    private val page = PageKey("aaaaaaaa-1111-4111-8111-111111111111", "bbbbbbbb-2222-4222-8222-222222222222", "layout-a", "page-1")
    private val account = "account-1"
    private val origin = "https://lemma.example"
    private val blockA = Block("block-a", "A", Bounds(0.1f, 0.1f, 0.4f, 0.2f))
    private val blockB = Block("block-b", "B", Bounds(0.1f, 0.6f, 0.4f, 0.7f))

    private fun pen(id: String, x: Float, y: Float, timeMs: Long? = 0L, pressure: Float? = 0.5f) =
        Stroke(id, Tool.PEN, listOf(
            Sample(Point(x, y), timeMs, pressure),
            Sample(Point(x + 0.02f, y + 0.02f), timeMs?.plus(8), pressure),
        ))

    private fun eraser(id: String, x: Float, y: Float) =
        Stroke(id, Tool.ERASER, listOf(Sample(Point(x, y), 0L, null), Sample(Point(x + 0.05f, y + 0.05f), 9L, null)))

    private fun build(
        sheet: Sheet,
        blocks: List<Block> = listOf(blockA, blockB),
        meta: InkPageMeta = InkPageMeta(),
        now: Long = 1_000L,
        pageKey: PageKey = page,
        accountId: String = account,
        scopeOrigin: String = origin,
    ): InkAnnotationSync.Build =
        InkAnnotationSync.build(pageKey, accountId, scopeOrigin, Sheet.Snapshot(sheet), blocks, meta, now)

    private fun ok(result: InkAnnotationSync.Build): InkAnnotationSync.Build.Ok =
        result as? InkAnnotationSync.Build.Ok
            ?: throw AssertionError("expected a complete snapshot, got $result")

    private fun invalid(result: InkAnnotationSync.Build): String =
        (result as? InkAnnotationSync.Build.Invalid)?.reason
            ?: throw AssertionError("expected a visible refusal, got $result")

    private fun restore(docs: List<InkMessages.RestoreDoc>, meta: InkPageMeta = InkPageMeta(), now: Long = 9_000L) =
        InkAnnotationSync.restore(docs, meta, now)

    private fun restoreDoc(id: String, payload: JSONObject, createdAtMs: Long = 1L) =
        InkMessages.RestoreDoc(id, payload, createdAtMs)

    private fun pagePayload(createdAtMs: Long, vararg strokes: JSONObject) = JSONObject()
        .put("version", 1)
        .put("anchor", JSONObject().put("kind", "page"))
        .put("strokes", JSONArray(strokes.toList()))
        .put("createdAtMs", createdAtMs)
        .put("updatedAtMs", createdAtMs)

    private fun restoredStroke(id: String, tool: String, order: Int, x: Double, y: Double) = JSONObject()
        .put("id", id).put("tool", tool).put("order", order)
        .put("samples", JSONArray().put(JSONArray().put(x).put(y).put(0).put(JSONObject.NULL)))

    @Test
    fun groupsBySemanticAnchorAndKeepsErasersOnThePage() {
        val sheet = Sheet(listOf(pen("s1", 0.15f, 0.15f), pen("s2", 0.15f, 0.65f), pen("s3", 0.8f, 0.9f), eraser("e1", 0.15f, 0.15f)))
        val docs = ok(build(sheet)).docs

        assertEquals(3, docs.size)
        val anchors = docs.map { it.payload.getJSONObject("anchor") }
        assertTrue(anchors.any { it.getString("kind") == "block" && it.getString("blockId") == "block-a" })
        assertTrue(anchors.any { it.getString("kind") == "block" && it.getString("blockId") == "block-b" })
        val pageDoc = docs.single { it.payload.getJSONObject("anchor").getString("kind") == "page" }
        val pageStrokes = pageDoc.payload.getJSONArray("strokes")
        assertEquals(2, pageStrokes.length())
        assertEquals("s3", pageStrokes.getJSONObject(0).getString("id"))
        assertEquals("eraser", pageStrokes.getJSONObject(1).getString("tool"))
    }

    @Test
    fun keepsVectorSamplesTimeAndPressure() {
        val doc = ok(build(Sheet(listOf(pen("s1", 0.15f, 0.15f, timeMs = 12L, pressure = 0.75f))), listOf(blockA))).docs.single()
        val stroke = doc.payload.getJSONArray("strokes").getJSONObject(0)
        assertEquals("s1", stroke.getString("id"))
        assertEquals("pen", stroke.getString("tool"))
        assertEquals(0, stroke.getInt("order"))
        val sample = stroke.getJSONArray("samples").getJSONArray(0)
        assertEquals(0.15, sample.getDouble(0), 0.0001)
        assertEquals(12L, sample.getLong(2))
        assertEquals(0.75, sample.getDouble(3), 0.0001)
        assertEquals(1, doc.payload.getInt("version"))
        assertEquals(1_000L, doc.payload.getLong("createdAtMs"))
    }

    @Test
    fun annotationIdsAreStablePerAnchorAndScopedToThePage() {
        val sheet = Sheet(listOf(pen("s1", 0.15f, 0.15f)))
        val first = ok(build(sheet, now = 1_000L)).docs.single()
        val again = ok(build(sheet, now = 5_000L)).docs.single()
        assertEquals(first.id, again.id)

        // A different layout, revision, page, account, origin or epoch is a different identity.
        assertNotEquals(first.id, ok(build(sheet, pageKey = page.copy(layout = "layout-b"))).docs.single().id)
        assertNotEquals(first.id, ok(build(sheet, accountId = "account-2")).docs.single().id)
        assertNotEquals(first.id, ok(build(sheet, scopeOrigin = "https://other.example")).docs.single().id)

        // Explicit Clear bumps the epoch: new ink on the same anchor is a new annotation,
        // so a tombstoned identity can never be resurrected by drawing again.
        val cleared = ok(build(sheet, meta = InkPageMeta(epoch = 1))).docs.single()
        assertNotEquals(first.id, cleared.id)
        assertTrue(first.id.matches(Regex("[A-Za-z0-9_-]{1,64}")))
    }

    @Test
    fun anEmptyPageIsAnEmptyButCompleteSnapshot() {
        val result = ok(build(Sheet()))
        assertTrue(result.docs.isEmpty())
        // The snapshot still carries a sequence number: an explicit Clear is delivered
        // as "complete and empty", which is what makes tombstones explicit.
        assertEquals(1L, result.meta.emitSeq)
        assertEquals(0L, result.meta.committedEmitSeq)
    }

    @Test
    fun ambiguousOrMissingBlocksStayOnThePageAnnotation() {
        val overlapping = listOf(
            Block("block-a", "A", Bounds(0.1f, 0.1f, 0.4f, 0.3f)),
            Block("block-c", "C", Bounds(0.2f, 0.15f, 0.5f, 0.35f)),
        )
        val docs = ok(build(Sheet(listOf(pen("s1", 0.3f, 0.2f))), overlapping)).docs
        assertEquals("page", docs.single().payload.getJSONObject("anchor").getString("kind"))
    }

    @Test
    fun publishedAnchorsAreReusedAndEmptiedAnchorsStayEmptyPayloads() {
        val meta = InkPageMeta(epoch = 2, createdAtMs = 4_000L, emitSeq = 3, committedEmitSeq = 3)
        val first = ok(build(Sheet(listOf(pen("s1", 0.15f, 0.15f))), listOf(blockA), meta))
        val published = first.meta.anchors.getValue(InkAnnotationSync.blockAnchor("block-a"))
        assertEquals(4L, first.meta.emitSeq)
        assertEquals(4_000L, first.docs.single().payload.getLong("createdAtMs"))

        // Re-emitting with the same ink keeps the published id and (because the content
        // is unchanged) the same timestamps.
        val second = ok(build(Sheet(listOf(pen("s1", 0.15f, 0.15f))), listOf(blockA), first.meta, now = 7_000L))
        assertEquals(published, second.docs.single().id)
        assertEquals(4_000L, second.docs.single().payload.getLong("createdAtMs"))
        assertEquals(first.meta.updatedAtMs, second.docs.single().payload.getLong("updatedAtMs"))

        // Erasing that block's ink leaves an *empty* annotation rather than a missing
        // one: a snapshot that merely dropped it would read as an explicit deletion.
        val third = ok(build(Sheet(), listOf(blockA), second.meta, now = 8_000L))
        val emptied = third.docs.single()
        assertEquals(published, emptied.id)
        assertEquals(0, emptied.payload.getJSONArray("strokes").length())
        assertEquals(8_000L, emptied.payload.getLong("updatedAtMs"))
    }

    @Test
    fun captureTimestampsStayStableAndChangedInkAdvancesThem() {
        val start = ok(build(Sheet(listOf(pen("s1", 0.15f, 0.15f))), now = 2_000L))
        assertEquals(2_000L, start.docs.single().payload.getLong("createdAtMs"))
        assertEquals(2_000L, start.docs.single().payload.getLong("updatedAtMs"))

        // A restart re-reads the same page: same content, same timestamps.
        val restarted = ok(build(Sheet(listOf(pen("s1", 0.15f, 0.15f))), meta = start.meta, now = 9_000L))
        assertEquals(2_000L, restarted.docs.single().payload.getLong("createdAtMs"))
        assertEquals(2_000L, restarted.docs.single().payload.getLong("updatedAtMs"))

        // New ink is a real change: createdAt stays, updatedAt advances.
        val extended = ok(
            build(Sheet(listOf(pen("s1", 0.15f, 0.15f), pen("s2", 0.16f, 0.16f))), meta = restarted.meta, now = 11_000L),
        )
        assertEquals(2_000L, extended.docs.single().payload.getLong("createdAtMs"))
        assertEquals(11_000L, extended.docs.single().payload.getLong("updatedAtMs"))
    }

    @Test
    fun refusesOversizedGroupsInsteadOfTruncatingThem() {
        val many = (1..InkAnnotationSync.MAX_STROKES_PER_ANNOTATION + 1).map { pen("s$it", 0.8f, 0.9f) }
        val reason = invalid(build(Sheet(many), emptyList()))
        assertTrue(reason.contains("more than the ${InkAnnotationSync.MAX_STROKES_PER_ANNOTATION} limit"))
    }

    @Test
    fun refusesOversizedSamplesInsteadOfTruncatingThem() {
        val wide = Stroke(
            "s1",
            Tool.PEN,
            (1..InkAnnotationSync.MAX_SAMPLES_PER_STROKE + 1).map { index ->
                Sample(Point(0.1f + index / 100_000f, 0.2f), index.toLong(), 0.5f)
            },
        )
        val reason = invalid(build(Sheet(listOf(wide)), emptyList()))
        assertTrue(reason.contains("more than the ${InkAnnotationSync.MAX_SAMPLES_PER_STROKE} limit"))
    }

    @Test
    fun refusesAPageWithMoreAnnotationsThanCanBeSynchronized() {
        // One stroke per block: each block is its own annotation, so the page has
        // more groups than one page can synchronize.
        val blocks = (1..InkAnnotationSync.MAX_PAGE_ANNOTATIONS + 1).map { index ->
            val column = (index - 1) % 8
            val row = (index - 1) / 8
            val left = 0.01f + column * 0.12f
            val top = 0.01f + row * 0.12f
            Block("block-$index", "B$index", Bounds(left, top, left + 0.06f, top + 0.06f))
        }
        val strokes = blocks.mapIndexed { index, block ->
            Stroke(
                "s$index",
                Tool.PEN,
                listOf(
                    Sample(Point(block.bounds.left + 0.001f, block.bounds.top + 0.001f), 0L, 0.5f),
                    Sample(Point(block.bounds.left + 0.002f, block.bounds.top + 0.002f), 8L, 0.5f),
                ),
            )
        }
        val reason = invalid(build(Sheet(strokes), blocks))
        assertTrue(reason.contains("more than the ${InkAnnotationSync.MAX_PAGE_ANNOTATIONS}"))
    }

    @Test
    fun refusesASnapshotLargerThanTheBridgeBudget() {
        // Many full-width strokes stay inside every per-annotation ceiling but not
        // inside the whole-page bridge budget: the page is refused, never clipped.
        val blocks = (1..8).map { index ->
            val left = 0.01f + (index - 1) * 0.12f
            Block("block-$index", "B$index", Bounds(left, 0.01f, left + 0.11f, 0.3f))
        }
        val strokes = (1..28).map { index ->
            val block = blocks[(index - 1) % blocks.size]
            val top = block.bounds.top + ((index - 1) / blocks.size) * 0.06f
            Stroke(
                "s$index",
                Tool.PEN,
                (1..300).map { sample ->
                    Sample(Point(block.bounds.left + sample / 3_000f, top), sample.toLong(), 0.42f)
                },
            )
        }
        val reason = invalid(build(Sheet(strokes), blocks))
        assertTrue("reason was: $reason", reason.contains("bridge limit"))
    }

    @Test
    fun restoresAHistoryThroughTheSameEraseRule() {
        val original = Sheet(listOf(pen("s1", 0.15f, 0.15f), pen("s2", 0.8f, 0.9f), eraser("e1", 0.15f, 0.15f)))
        val docs = ok(build(original, now = 2_000L)).docs
        val restored = restore(docs.map { restoreDoc(it.id, it.payload, it.payload.getLong("createdAtMs")) })
        restored as InkAnnotationSync.Restore.Ok
        assertEquals(3, restored.sheet.strokes.size)
        assertEquals(1, restored.sheet.visible.size)
        assertEquals("s2", restored.sheet.visible.single().id)
        // The restored page keeps the server ids and the original capture time, so the
        // next snapshot is the same annotation rather than a duplicate.
        assertEquals(docs.map { it.id }.toSet(), restored.meta.anchors.values.toSet())
        assertEquals(2_000L, restored.meta.createdAtMs)
    }

    @Test
    fun restoresAcrossAnnotationsInPageHistoryOrder() {
        val eraserDoc = restoreDoc(
            "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            pagePayload(9_000L, restoredStroke("e1", "eraser", 2, 0.15, 0.15)),
            9_000L,
        )
        val penDoc = restoreDoc(
            "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            pagePayload(1_000L, restoredStroke("s1", "pen", 0, 0.15, 0.15), restoredStroke("s2", "pen", 1, 0.8, 0.9)),
            1_000L,
        )
        val restored = restore(listOf(eraserDoc, penDoc))
        restored as InkAnnotationSync.Restore.Ok
        assertEquals(listOf("s1", "s2", "e1"), restored.sheet.strokes.map { it.id })
        assertEquals(listOf("s2"), restored.sheet.visible.map { it.id })
        assertEquals(1_000L, restored.meta.createdAtMs)
    }

    @Test
    fun rejectsAnInvalidRestoreWholesaleInsteadOfDroppingStrokes() {
        val payload = pagePayload(
            1L,
            restoredStroke("good", "pen", 1, 0.2, 0.3),
            restoredStroke("outside", "pen", 2, 1.5, 0.3),
            restoredStroke("bad-tool", "brush", 3, 0.2, 0.3),
        )
        val result = restore(listOf(restoreDoc("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", payload)))
        assertTrue(result is InkAnnotationSync.Restore.Invalid)
        // Nothing was applied: no partial page can be mistaken for the truth.
        assertEquals(
            "Annotation aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa stroke 1 is not a valid stroke.",
            (result as InkAnnotationSync.Restore.Invalid).reason,
        )
    }

    @Test
    fun acceptsACompleteEmptyRestoreAndRejectsDuplicates() {
        // A page the server holds no annotation for is a real state, not an error.
        assertTrue(restore(emptyList()) is InkAnnotationSync.Restore.Ok)
        val empty = restore(listOf(restoreDoc("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", pagePayload(1L))))
        assertTrue(empty is InkAnnotationSync.Restore.Ok)
        assertTrue((empty as InkAnnotationSync.Restore.Ok).sheet.strokes.isEmpty())
        val duplicate = listOf(
            restoreDoc("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", pagePayload(1L, restoredStroke("s1", "pen", 0, 0.1, 0.1))),
            restoreDoc("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", pagePayload(2L, restoredStroke("s1", "pen", 0, 0.1, 0.1))),
        )
        val result = restore(duplicate)
        assertTrue(result is InkAnnotationSync.Restore.Invalid)
    }

    /** Canonical text of a JSON value, so key order can never make two equal values differ. */
    private fun canonical(value: Any?): String = when (value) {
        is JSONObject -> value.keys().asSequence().sorted()
            .joinToString(",", "{", "}") { key -> "$key=${canonical(value.get(key))}" }
        is JSONArray -> (0 until value.length()).joinToString(",", "[", "]") { canonical(value.get(it)) }
        else -> value.toString()
    }

    @Test
    fun sharedNativeFixtureIsReproducedByThisEncoder() {
        // The fixture in fixtures/ink is the single source of truth shared with the
        // server and web suites; this test keeps it honest against the shell encoder.
        val fixture = JSONObject(File("../../../fixtures/ink/native-annotation-payload.json").readText(Charsets.UTF_8))
        val pageJson = fixture.getJSONObject("page")
        val fixturePage = PageKey(
            pageJson.getString("documentId"),
            pageJson.getString("revisionId"),
            pageJson.getString("layoutId"),
            pageJson.getString("pageId"),
        )
        val entries = fixture.getJSONArray("annotations")
        val docs = (0 until entries.length()).map { index ->
            val entry = entries.getJSONObject(index)
            val payload = entry.getJSONObject("payload")
            InkMessages.RestoreDoc(
                entry.getString("annotationId"),
                payload,
                payload.getLong("createdAtMs"),
            )
        }
        val restored = restore(docs, InkPageMeta(epoch = fixture.getLong("epoch")), now = 1_700_000_000_000L)
        restored as InkAnnotationSync.Restore.Ok
        val blockId = docs
            .map { it.payload.getJSONObject("anchor") }
            .first { it.getString("kind") == "block" }
            .getString("blockId")
        val produced = ok(
            InkAnnotationSync.build(
                fixturePage,
                fixture.getString("accountId"),
                fixture.getString("origin"),
                Sheet.Snapshot(restored.sheet),
                listOf(Block(blockId, "A", Bounds(0.1f, 0.1f, 0.4f, 0.3f))),
                restored.meta,
                1_700_000_000_000L,
            ),
        )
        assertEquals(docs.map { it.id }.toSet(), produced.docs.map { it.id }.toSet())
        for (doc in produced.docs) {
            val expected = docs.first { it.id == doc.id }.payload
            assertEquals(canonical(expected), canonical(doc.payload))
        }
    }

    @Test
    fun metaRoundTripsThroughItsCodec() {
        val meta = InkPageMeta(
            epoch = 3,
            createdAtMs = 1_000L,
            updatedAtMs = 2_000L,
            signature = "abcd",
            emitSeq = 7,
            queuedEmitSeq = 6,
            committedEmitSeq = 5,
            anchors = mapOf(InkAnnotationSync.pageAnchor() to "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"),
        )
        assertEquals(meta, InkPageMetaCodec.decode(InkPageMetaCodec.encode(meta)))
        assertNull(InkPageMetaCodec.decode("not json"))
        assertNull(InkPageMetaCodec.decode(JSONObject().put("version", 9).toString()))
        assertTrue(meta.uncommitted)
        // Queued is not committed: only the server's marker settles a page.
        assertEquals(7L, meta.withQueued(7)!!.queuedEmitSeq)
        assertEquals(5L, meta.withQueued(7)!!.committedEmitSeq)
        assertEquals(null, meta.withQueued(9))
        assertEquals(null, meta.withCommitted(0))
        assertEquals(6L, meta.withCommitted(6)!!.committedEmitSeq)
        assertTrue(meta.withCommitted(7)!!.settled)
        // A clear is still a delivery: it needs its own committed snapshot.
        val cleared = meta.cleared()
        assertTrue(cleared.clearPending)
        assertTrue(cleared.uncommitted)
        assertEquals(8L, cleared.emitSeq)
        assertEquals(4L, cleared.epoch)
        assertTrue(cleared.copy(emitSeq = 9).withCommitted(9)!!.settled)
        // A clear reserves a snapshot slot: an older acknowledgement cannot clear it.
        assertFalse(cleared.withCommitted(cleared.emitSeq - 1)!!.settled)
        assertEquals(0, meta.cleared().anchors.size)
    }

    @Test
    fun pageNamesAreScopedAndFilesystemSafe() {
        val name = InkPageMetaStore.name(page)
        assertTrue(name.matches(Regex("[0-9a-f]{64}")))
        assertNotEquals(name, InkPageMetaStore.name(page.copy(page = "page-2")))
        assertNotEquals(name, InkPageMetaStore.name(page.copy(layout = "layout-b")))
    }

    @Test
    fun restoreEnvelopeIsIdentifiedBoundedAndOrdered() {
        val payload = pagePayload(5L, restoredStroke("s1", "pen", 0, 0.1, 0.2))
        fun envelope(
            annotations: JSONArray,
            transfer: String = "transfer-1",
            index: Int = 1,
            of: Int = 1,
            last: Boolean = index == of,
        ) = JSONObject().put("v", 1).put("type", "restore")
            .put("documentId", "doc1").put("revisionId", "rev1")
            .put("layoutId", "layout-a").put("pageId", "page-1")
            .put("annotations", annotations)
            .put("transfer", transfer)
            .put("index", index)
            .put("of", of)
            .put("last", last)
            .toString()

        val chunk = JSONArray().put(
            JSONObject().put("id", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa").put("payload", payload),
        )
        val first = InkMessages.parseIn(envelope(chunk, index = 1, of = 2)).getOrThrow() as InkMessages.In.Restore
        assertEquals("transfer-1", first.transfer)
        assertEquals(1, first.index)
        assertEquals(2, first.of)
        assertEquals(5L, first.docs.single().createdAtMs)

        // A transfer must be identified, bounded and internally consistent.
        assertTrue(InkMessages.parseIn(envelope(chunk, transfer = "")).isFailure)
        assertTrue(InkMessages.parseIn(envelope(chunk, of = 0)).isFailure)
        assertTrue(InkMessages.parseIn(envelope(chunk, of = InkRestoreTransfer.MAX_CHUNKS + 1)).isFailure)
        assertTrue(InkMessages.parseIn(envelope(chunk, index = 0)).isFailure)
        assertTrue(InkMessages.parseIn(envelope(chunk, index = 2, of = 2, last = false)).isFailure)
        assertTrue(InkMessages.parseIn(envelope(chunk, index = 1, of = 2, last = true)).isFailure)
        assertTrue(
            InkMessages.parseIn(envelope(chunk).replace("\"version\":1", "\"version\":9")).isFailure,
        )
        assertTrue(
            InkMessages.parseIn(envelope(JSONArray().put(JSONObject().put("id", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")))).isFailure,
        )
        val tooMany = JSONArray().also { array ->
            repeat(InkMessages.MAX_RESTORE_ANNOTATIONS + 1) {
                array.put(JSONObject().put("id", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa").put("payload", payload))
            }
        }
        assertTrue(InkMessages.parseIn(envelope(tooMany)).isFailure)
        assertTrue(InkMessages.parseIn("{\"v\":1,\"type\":\"nope\"}").isFailure)
    }

    @Test
    fun fenceEnvelopesCarryTheAccountAndTheSnapshotNumber() {
        fun envelope(type: String, emitSeq: Long) = JSONObject().put("v", 1).put("type", type)
            .put("accountId", "account-1")
            .put("documentId", "doc1").put("revisionId", "rev1")
            .put("layoutId", "layout-a").put("pageId", "page-1")
            .put("emitSeq", emitSeq).toString()

        val synced = InkMessages.parseIn(envelope("synced", 4)).getOrThrow() as InkMessages.In.Synced
        assertEquals(4L, synced.emitSeq)
        assertEquals("account-1", synced.accountId)
        assertEquals("page-1", synced.pageId)
        val committed = InkMessages.parseIn(envelope("committed", 4)).getOrThrow() as InkMessages.In.Committed
        assertEquals(4L, committed.emitSeq)
        assertEquals("account-1", committed.accountId)
        assertTrue(InkMessages.parseIn(envelope("committed", -1)).isFailure)
        assertTrue(InkMessages.parseIn(envelope("synced", 4).replace("\"accountId\":\"account-1\",", "")).isFailure)

        // The mirrored outbox is opaque but bounded, and asks for an account.
        val stash = InkMessages.parseIn(
            JSONObject().put("v", 1).put("type", "outboxStash")
                .put("accountId", "account-1").put("json", "{\"records\":[]}").toString(),
        ).getOrThrow() as InkMessages.In.OutboxStash
        assertEquals("account-1", stash.accountId)
        assertTrue(!stash.json.isEmpty())
        assertTrue(
            InkMessages.parseIn(
                JSONObject().put("v", 1).put("type", "outboxStash")
                    .put("accountId", "account-1")
                    .put("json", "x".repeat(InkMessages.MAX_OUTBOX_CHARS + 1)).toString(),
            ).isFailure,
        )
        assertTrue(
            InkMessages.parseIn(
                JSONObject().put("v", 1).put("type", "outboxRequest").put("accountId", "account-1").toString(),
            ).getOrThrow() is InkMessages.In.OutboxRequest,
        )
    }

    @Test
    fun encodesTheRestoreAndOutboxReplies() {
        val restored = JSONObject(
            InkMessages.encodeOut(
                InkMessages.Out.Restored(
                    "doc1", "rev1", "layout-a", "page-1", "transfer-1",
                    accepted = false, reason = "this page holds ink that is not synchronized yet",
                ),
            ),
        )
        assertEquals("restored", restored.getString("type"))
        assertTrue(!restored.getBoolean("accepted"))
        assertEquals("transfer-1", restored.getString("transfer"))
        assertEquals("page-1", restored.getString("pageId"))

        val outbox = JSONObject(InkMessages.encodeOut(InkMessages.Out.Outbox(null)))
        assertEquals("outbox", outbox.getString("type"))
        assertTrue(outbox.isNull("json"))
        assertTrue(!JSONObject(InkMessages.encodeOut(InkMessages.Out.OutboxStashed(false))).getBoolean("ok"))
    }

    @Test
    fun encodesTheAnnotationsEnvelopeForTheWebApp() {
        val doc = ok(build(Sheet(listOf(pen("s1", 0.15f, 0.15f))), listOf(blockA))).docs.single()
        val encoded = InkMessages.encodeOut(
            InkMessages.Out.Annotations(
                "doc1", "rev1", "layout-a", "page-1",
                complete = true, emitSeq = 3,
                docs = listOf(InkMessages.Out.Doc(doc.id, doc.payload)),
            ),
        )
        val root = JSONObject(encoded)
        assertEquals("annotations", root.getString("type"))
        assertEquals("page-1", root.getString("pageId"))
        assertTrue(root.getBoolean("complete"))
        assertEquals(3L, root.getLong("emitSeq"))
        val entry = root.getJSONArray("annotations").getJSONObject(0)
        assertEquals(doc.id, entry.getString("id"))
        assertEquals(1, entry.getJSONObject("payload").getInt("version"))

        // An empty page is still reported, so an explicit Clear becomes tombstones.
        val cleared = JSONObject(
            InkMessages.encodeOut(
                InkMessages.Out.Annotations("doc1", "rev1", "layout-a", "page-1", complete = true, emitSeq = 4, docs = emptyList()),
            ),
        )
        assertEquals(0, cleared.getJSONArray("annotations").length())
        assertTrue(cleared.getBoolean("complete"))
    }
}
