package org.lemma.app

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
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

class InkAnnotationCodecTest {

    private fun stroke(id: String, tool: Tool, x: Float, y: Float): Stroke =
        Stroke(id, tool, listOf(
            Sample(Point(x, y), 0L, 0.5f),
            Sample(Point(x + 0.01f, y + 0.01f), 8L, 0.6f),
        ))

    private val blocks = listOf(
        Block("b1", "one", Bounds(0.1f, 0.1f, 0.4f, 0.3f)),
        Block("b2", "two", Bounds(0.5f, 0.5f, 0.8f, 0.7f)),
    )

    @Test
    fun groupsPenStrokesByExactlyOneIntersectingBlockAndErasersByPage() {
        val sheet = Sheet()
        sheet.append(stroke("s1", Tool.PEN, 0.2f, 0.2f)) // inside b1 only
        sheet.append(stroke("s2", Tool.PEN, 0.45f, 0.4f)) // between blocks -> page
        sheet.append(stroke("s3", Tool.ERASER, 0.2f, 0.2f))
        val built = InkAnnotationCodec.build(Sheet.Snapshot(sheet), blocks, emptyMap(), 1000L)
        assertTrue(built is InkAnnotationCodec.Build.Ok)
        val groups = (built as InkAnnotationCodec.Build.Ok).groups.associateBy { it.anchor }
        assertEquals(2, groups.size)
        val b1 = JSONObject(groups[InkAnnotationCodec.blockAnchor("b1")]!!.payloadJson)
        assertEquals("block", b1.getJSONObject("anchor").getString("kind"))
        assertEquals("b1", b1.getJSONObject("anchor").getString("blockId"))
        assertEquals(1, b1.getJSONArray("strokes").length())
        assertEquals(0, b1.getJSONArray("strokes").getJSONObject(0).getInt("order"))
        val page = JSONObject(groups[InkAnnotationCodec.pageAnchor()]!!.payloadJson)
        assertEquals(2, page.getJSONArray("strokes").length())
        // Orders reflect the page-wide history positions.
        val orders = page.getJSONArray("strokes").let { arr ->
            (0 until arr.length()).map { arr.getJSONObject(it).getInt("order") }.sorted()
        }
        assertEquals(listOf(1, 2), orders)
        // Eraser is preserved as an ordered stroke, not dropped.
        assertEquals("eraser", page.getJSONArray("strokes").let { arr ->
            (0 until arr.length()).first { arr.getJSONObject(it).getInt("order") == 2 }
                .let { arr.getJSONObject(it).getString("tool") }
        })
    }

    @Test
    fun knownAnchorsAreEmittedEvenWhenEmpty() {
        val known = mapOf(
            InkAnnotationCodec.blockAnchor("b1") to InkAnnotationCodec.Known("ann-1", 500L),
        )
        val built = InkAnnotationCodec.build(Sheet.Snapshot(Sheet()), blocks, known, 1000L)
        assertTrue(built is InkAnnotationCodec.Build.Ok)
        val group = (built as InkAnnotationCodec.Build.Ok).groups.single()
        val payload = JSONObject(group.payloadJson)
        assertEquals(0, payload.getJSONArray("strokes").length())
        assertEquals(500L, payload.getLong("createdAtMs"))
        assertEquals(1000L, payload.getLong("updatedAtMs"))
    }

    @Test
    fun oversizedPagesAreRefusedWholeNeverTruncated() {
        // Distinct anchors: many blocks, one stroke each, exceeding the page cap.
        val manyBlocks = (0 until InkAnnotationCodec.MAX_PAGE_ANNOTATIONS + 1).map { i ->
            Block("blk-$i", "t", Bounds(i * 0.03f, 0.0f, i * 0.03f + 0.01f, 0.05f))
        }
        val sheet = Sheet()
        for (i in 0 until InkAnnotationCodec.MAX_PAGE_ANNOTATIONS + 1) {
            sheet.append(stroke("t$i", Tool.PEN, i * 0.03f + 0.005f, 0.02f))
        }
        val built = InkAnnotationCodec.build(Sheet.Snapshot(sheet), manyBlocks, emptyMap(), 1L)
        assertTrue(built is InkAnnotationCodec.Build.Invalid)
    }

    @Test
    fun signatureIsStableAcrossReparse() {
        val sheet = Sheet()
        sheet.append(stroke("s1", Tool.PEN, 0.2f, 0.2f))
        val built = InkAnnotationCodec.build(Sheet.Snapshot(sheet), blocks, emptyMap(), 1000L)
        val group = (built as InkAnnotationCodec.Build.Ok).groups.single { it.anchor == InkAnnotationCodec.blockAnchor("b1") }
        val reparsed = JSONObject(group.payloadJson)
        val sig2 = InkAnnotationCodec.signatureOfPayload(reparsed)
        assertEquals(group.signature, sig2)
    }

    @Test
    fun restoreDecodesStrokesAndMergesByOrder() {
        val sheet = Sheet()
        sheet.append(stroke("a", Tool.PEN, 0.2f, 0.2f))
        sheet.append(stroke("b", Tool.PEN, 0.6f, 0.6f))
        sheet.append(stroke("e", Tool.ERASER, 0.2f, 0.2f))
        val built = InkAnnotationCodec.build(Sheet.Snapshot(sheet), blocks, emptyMap(), 5L)
        val groups = (built as InkAnnotationCodec.Build.Ok).groups
        val parts = groups.map { g ->
            val r = InkAnnotationCodec.restoreStrokes("id", JSONObject(g.payloadJson))
            assertTrue(r is InkAnnotationCodec.Restore.Ok)
            r as InkAnnotationCodec.Restore.Ok
        }
        val merged = InkAnnotationCodec.mergeStrokes(parts)
        assertNotNull(merged)
        assertEquals(listOf("a", "b", "e"), merged!!.strokes.map { it.id })
        // Erasing visibility is derived by the engine from the ordered history.
        assertEquals(listOf("b"), merged.visible.map { it.id })
    }

    @Test
    fun restoreRefusesMalformedPayloads() {
        val bad = JSONObject().put("strokes", JSONArray().put(
            JSONObject().put("id", "x").put("tool", "pen").put("order", 0)
                .put("samples", JSONArray().put(JSONArray(listOf(2.0, 0.5, 0, 0.5)))),
        ))
        val r = InkAnnotationCodec.restoreStrokes("id", bad)
        assertTrue(r is InkAnnotationCodec.Restore.Invalid)
        val strokeJson = JSONObject().put("id", "x").put("tool", "pen")
            .put("samples", JSONArray().put(JSONArray(listOf(0.1, 0.1, 0, 0.5))))
        val dup = JSONObject().put("strokes", JSONArray().put(strokeJson))
        val merged = InkAnnotationCodec.mergeStrokes(listOf(
            InkAnnotationCodec.restoreStrokes("a", dup) as InkAnnotationCodec.Restore.Ok,
            InkAnnotationCodec.restoreStrokes("b", dup) as InkAnnotationCodec.Restore.Ok,
        ))
        assertNull(merged) // duplicate stroke id across annotations refused
    }
}
