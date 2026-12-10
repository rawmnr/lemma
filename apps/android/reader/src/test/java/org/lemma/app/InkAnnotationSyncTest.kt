package org.lemma.app

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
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
 * No device, no timing: samples are built by hand so grouping, bounds and the
 * restore path are asserted exactly.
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

    @Test
    fun groupsBySemanticAnchorAndKeepsErasersOnThePage() {
        val sheet = Sheet(listOf(pen("s1", 0.15f, 0.15f), pen("s2", 0.15f, 0.65f), pen("s3", 0.8f, 0.9f), eraser("e1", 0.15f, 0.15f)))
        val docs = InkAnnotationSync.build(page, account, origin, Sheet.Snapshot(sheet), listOf(blockA, blockB), 1_000L)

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
        val sheet = Sheet(listOf(pen("s1", 0.15f, 0.15f, timeMs = 12L, pressure = 0.75f)))
        val doc = InkAnnotationSync.build(page, account, origin, Sheet.Snapshot(sheet), listOf(blockA), 1_000L).single()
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
        val first = InkAnnotationSync.build(page, account, origin, Sheet.Snapshot(sheet), listOf(blockA), 1_000L).single()
        val again = InkAnnotationSync.build(page, account, origin, Sheet.Snapshot(sheet), listOf(blockA), 5_000L).single()
        assertEquals(first.id, again.id)

        // A different layout, revision, page, account or origin is a different identity.
        val otherLayout = page.copy(layout = "layout-b")
        val moved = InkAnnotationSync.build(otherLayout, account, origin, Sheet.Snapshot(sheet), listOf(blockA), 1_000L).single()
        val otherAccount = InkAnnotationSync.build(page, "account-2", origin, Sheet.Snapshot(sheet), listOf(blockA), 1_000L).single()
        val otherOrigin = InkAnnotationSync.build(page, account, "https://other.example", Sheet.Snapshot(sheet), listOf(blockA), 1_000L).single()
        assertNotEquals(first.id, moved.id)
        assertNotEquals(first.id, otherAccount.id)
        assertNotEquals(first.id, otherOrigin.id)
        // Ids must remain valid payload identifiers for the server contract.
        assertTrue(first.id.matches(Regex("[A-Za-z0-9_-]{1,64}")))
    }

    @Test
    fun anEmptySheetProducesNoPayload() {
        assertTrue(InkAnnotationSync.build(page, account, origin, Sheet.Snapshot(Sheet()), listOf(blockA), 1_000L).isEmpty())
    }

    @Test
    fun ambiguousOrMissingBlocksStayOnThePageAnnotation() {
        val overlapping = listOf(
            Block("block-a", "A", Bounds(0.1f, 0.1f, 0.4f, 0.3f)),
            Block("block-c", "C", Bounds(0.2f, 0.15f, 0.5f, 0.35f)),
        )
        val docs = InkAnnotationSync.build(page, account, origin, Sheet.Snapshot(Sheet(listOf(pen("s1", 0.3f, 0.2f)))), overlapping, 1_000L)
        val anchor = docs.single().payload.getJSONObject("anchor")
        assertEquals("page", anchor.getString("kind"))
    }

    @Test
    fun boundsThePayloadToTheContractCeilings() {
        val many = (1..InkAnnotationSync.MAX_STROKES_PER_ANNOTATION + 40).map { pen("s$it", 0.8f, 0.9f) }
        val doc = InkAnnotationSync.build(page, account, origin, Sheet.Snapshot(Sheet(many)), emptyList(), 1_000L).single()
        assertEquals(InkAnnotationSync.MAX_STROKES_PER_ANNOTATION, doc.payload.getJSONArray("strokes").length())
        // The newest strokes are the ones kept, so recent ink is never dropped.
        val last = doc.payload.getJSONArray("strokes").getJSONObject(InkAnnotationSync.MAX_STROKES_PER_ANNOTATION - 1)
        assertEquals("s${InkAnnotationSync.MAX_STROKES_PER_ANNOTATION + 40}", last.getString("id"))
    }

    @Test
    fun restoresAHistoryThroughTheSameEraseRule() {
        val original = Sheet(listOf(pen("s1", 0.15f, 0.15f), pen("s2", 0.8f, 0.9f), eraser("e1", 0.15f, 0.15f)))
        val now = 2_000L
        val docs = InkAnnotationSync.build(page, account, origin, Sheet.Snapshot(original), listOf(blockA), now)
        val restoreDocs = docs.map {
            InkMessages.RestoreDoc(it.id, it.payload, it.payload.getLong("createdAtMs"))
        }
        val restored = InkAnnotationSync.restore(restoreDocs)
        assertNotNull(restored)
        // Same ordered history, same deterministic visibility: the eraser removed s1.
        assertEquals(3, restored!!.strokes.size)
        assertEquals(1, restored.visible.size)
        assertEquals("s2", restored.visible.single().id)
    }

    @Test
    fun restoresAcrossAnnotationsInPageHistoryOrder() {
        // A page-level eraser and a block-anchored stroke arrive as separate
        // annotations; only the recorded history order can reproduce the result.
        fun doc(id: String, createdAtMs: Long, strokes: JSONArray) = InkMessages.RestoreDoc(
            id,
            JSONObject().put("version", 1).put("anchor", JSONObject().put("kind", "page"))
                .put("strokes", strokes).put("createdAtMs", createdAtMs).put("updatedAtMs", createdAtMs),
            createdAtMs,
        )
        fun stroke(id: String, tool: String, order: Int, x: Double, y: Double) = JSONObject()
            .put("id", id).put("tool", tool).put("order", order)
            .put("samples", JSONArray().put(JSONArray().put(x).put(y).put(0).put(JSONObject.NULL)))
        val eraserDoc = doc("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", 9_000L,
            JSONArray().put(stroke("e1", "eraser", 2, 0.15, 0.15)))
        val penDoc = doc("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", 1_000L, JSONArray()
            .put(stroke("s1", "pen", 0, 0.15, 0.15))
            .put(stroke("s2", "pen", 1, 0.8, 0.9)))
        val restored = InkAnnotationSync.restore(listOf(eraserDoc, penDoc))
        assertNotNull(restored)
        assertEquals(listOf("s1", "s2", "e1"), restored!!.strokes.map { it.id })
        assertEquals(listOf("s2"), restored.visible.map { it.id })
    }

    @Test
    fun dropsMalformedRestoredStrokesInsteadOfTrustingThem() {
        val payload = JSONObject()
            .put("version", 1)
            .put("anchor", JSONObject().put("kind", "page"))
            .put("strokes", JSONArray().also { strokes ->
                strokes.put(JSONObject().put("id", "good").put("tool", "pen").put("order", 1)
                    .put("samples", JSONArray().put(JSONArray().put(0.2).put(0.3).put(4).put(0.5))))
                strokes.put(JSONObject().put("id", "outside").put("tool", "pen").put("order", 2)
                    .put("samples", JSONArray().put(JSONArray().put(1.5).put(0.3).put(4).put(0.5))))
                strokes.put(JSONObject().put("id", "bad-tool").put("tool", "brush").put("order", 3)
                    .put("samples", JSONArray().put(JSONArray().put(0.2).put(0.3))))
                strokes.put(JSONObject().put("id", "no-samples").put("tool", "pen").put("order", 4)
                    .put("samples", JSONArray()))
            })
            .put("createdAtMs", 1L)
            .put("updatedAtMs", 1L)
        val restored = InkAnnotationSync.restore(listOf(InkMessages.RestoreDoc("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", payload, 1L)))
        assertNotNull(restored)
        assertEquals(listOf("good"), restored!!.strokes.map { it.id })
    }

    @Test
    fun returnsNullWhenNothingUsableCanBeRestored() {
        assertNull(InkAnnotationSync.restore(emptyList()))
        val empty = JSONObject().put("version", 1).put("strokes", JSONArray())
        assertNull(InkAnnotationSync.restore(listOf(InkMessages.RestoreDoc("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", empty, 0L))))
    }

    @Test
    fun restoreEnvelopeIsTypedAndBounded() {
        val payload = JSONObject()
            .put("version", 1)
            .put("anchor", JSONObject().put("kind", "page"))
            .put("strokes", JSONArray().put(JSONObject().put("id", "s1").put("tool", "pen").put("order", 0)
                .put("samples", JSONArray().put(JSONArray().put(0.1).put(0.2).put(0).put(0.5)))))
            .put("createdAtMs", 5L).put("updatedAtMs", 6L)
        val message = JSONObject().put("v", 1).put("type", "restore")
            .put("documentId", "doc1").put("revisionId", "rev1")
            .put("layoutId", "layout-a").put("pageId", "page-1")
            .put("annotations", JSONArray().put(JSONObject()
                .put("id", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa").put("payload", payload)))
            .toString()
        val parsed = InkMessages.parseIn(message).getOrThrow()
        assertTrue(parsed is InkMessages.In.Restore)
        parsed as InkMessages.In.Restore
        assertEquals("page-1", parsed.pageId)
        assertEquals(1, parsed.docs.size)
        assertEquals(5L, parsed.docs.single().createdAtMs)

        // Unknown version, a missing payload and an unknown type never reach the engine.
        assertTrue(InkMessages.parseIn(message.replace("\"version\":1", "\"version\":9")).isFailure)
        val missingPayload = JSONObject().put("v", 1).put("type", "restore")
            .put("documentId", "doc1").put("revisionId", "rev1")
            .put("layoutId", "layout-a").put("pageId", "page-1")
            .put("annotations", JSONArray().put(JSONObject().put("id", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")))
        assertTrue(InkMessages.parseIn(missingPayload.toString()).isFailure)
        val tooMany = JSONObject().put("v", 1).put("type", "restore")
            .put("documentId", "doc1").put("revisionId", "rev1")
            .put("layoutId", "layout-a").put("pageId", "page-1")
            .put("annotations", JSONArray().also { array ->
                repeat(InkMessages.MAX_ANNOTATIONS + 1) {
                    array.put(JSONObject().put("id", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa").put("payload", payload))
                }
            })
        assertTrue(InkMessages.parseIn(tooMany.toString()).isFailure)
    }

    @Test
    fun encodesTheAnnotationsEnvelopeForTheWebApp() {
        val doc = InkAnnotationSync.build(page, account, origin, Sheet.Snapshot(Sheet(listOf(pen("s1", 0.15f, 0.15f)))), listOf(blockA), 1_000L).single()
        val encoded = InkMessages.encodeOut(
            InkMessages.Out.Annotations("doc1", "rev1", "layout-a", "page-1", listOf(InkMessages.Out.Doc(doc.id, doc.payload))),
        )
        val root = JSONObject(encoded)
        assertEquals("annotations", root.getString("type"))
        assertEquals("page-1", root.getString("pageId"))
        val entry = root.getJSONArray("annotations").getJSONObject(0)
        assertEquals(doc.id, entry.getString("id"))
        assertEquals(1, entry.getJSONObject("payload").getInt("version"))

        // An empty page is still reported so an explicit Clear becomes tombstones.
        val cleared = JSONObject(InkMessages.encodeOut(InkMessages.Out.Annotations("doc1", "rev1", "layout-a", "page-1", emptyList())))
        assertEquals(0, cleared.getJSONArray("annotations").length())
    }
}
