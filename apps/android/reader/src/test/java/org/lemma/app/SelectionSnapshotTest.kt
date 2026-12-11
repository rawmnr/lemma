package org.lemma.app

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.lemma.hardwarelab.PageKey
import org.lemma.hardwarelab.Point
import org.lemma.hardwarelab.Sample
import org.lemma.hardwarelab.Sheet
import org.lemma.hardwarelab.Stroke
import org.lemma.hardwarelab.Tool

class SelectionSnapshotTest {

    private val key = PageKey("doc-1", "rev-1", "layout-1", "page-1")

    private fun stroke(id: String, tool: Tool = Tool.PEN, samples: Int = 2): Stroke =
        Stroke(
            id,
            tool,
            List(samples) { index ->
                // Keep page-normalized coordinates inside 0..1 even for large samples.
                Sample(
                    Point(0.1f + (index % 50) * 0.01f, 0.2f + (index % 50) * 0.01f),
                    index.toLong() * 8,
                    0.5f,
                )
            },
        )

    @Test
    fun buildsSnapshotWithPageKeyBlocksAndOrderedPageNormalizedStrokes() {
        val sheet = Sheet()
        sheet.append(stroke("s1"))
        sheet.append(stroke("s2", Tool.ERASER, 3))
        val selected = listOf(sheet.strokes[0]!!, sheet.strokes[1]!!)
        val snapshot = SelectionSnapshotCodec.build(key, listOf("b1"), selected, sheet)
        assertNotNull(snapshot)
        snapshot!!
        assertEquals("doc-1", snapshot.pageKey.document)
        assertEquals("rev-1", snapshot.pageKey.revision)
        assertEquals("layout-1", snapshot.pageKey.layout)
        assertEquals("page-1", snapshot.pageKey.page)
        assertEquals(listOf("b1"), snapshot.blocks)
        assertEquals(2, snapshot.strokes.size)
        assertEquals("s1", snapshot.strokes[0].id)
        assertEquals("pen", snapshot.strokes[0].tool)
        assertEquals(0, snapshot.strokes[0].order)
        assertEquals("eraser", snapshot.strokes[1].tool)
        assertEquals(1, snapshot.strokes[1].order)
        val row = snapshot.strokes[0].samples.getJSONArray(1)
        assertEquals(4, row.length())
        assertEquals(0.11, row.getDouble(0), 1e-6)
        assertEquals(0.21, row.getDouble(1), 1e-6)
        assertEquals(8.0, row.getDouble(2), 1e-9)
        assertEquals(0.5, row.getDouble(3), 1e-6)
    }

    @Test
    fun refusesEmptySelectionTooManyStrokesAndTooManyBlocks() {
        val sheet = Sheet()
        sheet.append(stroke("s1"))
        assertNull(SelectionSnapshotCodec.build(key, listOf("b1"), emptyList(), sheet))
        val many = List(InkMessages.MAX_SNAPSHOT_STROKES + 1) { index -> stroke("s$index") }
        assertNull(SelectionSnapshotCodec.build(key, listOf("b1"), many, sheet))
        val manyBlocks = List(InkMessages.MAX_SNAPSHOT_BLOCKS + 1) { "b$it" }
        assertNull(SelectionSnapshotCodec.build(key, manyBlocks, listOf(sheet.strokes[0]!!), sheet))
    }

    @Test
    fun encodesSelectionWithSnapshotAndFallsBackWhenOversized() {
        val sheet = Sheet()
        sheet.append(stroke("s1"))
        val snapshot = SelectionSnapshotCodec.build(key, listOf("b1"), listOf(sheet.strokes[0]!!), sheet)!!
        val encoded = JSONObject(InkMessages.encodeOut(InkMessages.Out.Selection(listOf("b1"), 1, snapshot)))
        assertEquals("selection", encoded.getString("type"))
        val snapJson = encoded.getJSONObject("snapshot")
        assertEquals("doc-1", snapJson.getJSONObject("pageKey").getString("documentId"))
        assertEquals("b1", snapJson.getJSONArray("blocks").getString(0))
        val strokeJson = snapJson.getJSONArray("strokes").getJSONObject(0)
        assertEquals("s1", strokeJson.getString("id"))
        assertEquals("pen", strokeJson.getString("tool"))
        assertEquals(0, strokeJson.getInt("order"))
        assertEquals(2, strokeJson.getJSONArray("samples").length())

        // A snapshot that would exceed the byte cap is dropped whole, never
        // truncated: the bare legacy form is sent instead.
        val bigRows = JSONArray().also { rows ->
            repeat(4_096) {
                rows.put(JSONArray(listOf(0.123456, 0.654321, 123456789, 0.987654)))
            }
        }
        val big = InkMessages.SelectionSnapshot(
            pageKey = InkMessages.SnapshotPageKey("doc-1", "rev-1", "layout-1", "page-1"),
            blocks = listOf("b1"),
            strokes = listOf(InkMessages.SnapshotStroke("s1", "pen", 0, bigRows)),
        )
        val encodedBig = JSONObject(InkMessages.encodeOut(InkMessages.Out.Selection(listOf("b1"), 1, big)))
        assertFalse(encodedBig.has("snapshot"))
        assertEquals(1, encodedBig.getInt("strokes"))

        // Bare selection still encodes without a snapshot key.
        val bare = JSONObject(InkMessages.encodeOut(InkMessages.Out.Selection(listOf("a"), 1)))
        assertFalse(bare.has("snapshot"))
    }
}
