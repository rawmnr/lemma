package org.lemma.app

import org.junit.Assert.assertEquals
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
import org.lemma.hardwarelab.marqueeAccumulate
import org.lemma.hardwarelab.marqueeHits
import org.lemma.hardwarelab.selectVisible

/**
 * P1.2-D2 review fix: native authoritative multi-stroke (marquee) selection —
 * a mathematical expression composed of several strokes is selected as a set,
 * unrelated ink is excluded, accumulation is bounded and atomic.
 */
class InkSelectionModeTest {

    private val key = PageKey("doc-1", "rev-1", "layout-1", "page-1")

    private fun stroke(id: String, x: Float, y: Float): Stroke =
        Stroke(
            id,
            Tool.PEN,
            listOf(
                Sample(Point(x, y), 0L, 0.5f),
                Sample(Point(x + 0.05f, y + 0.02f), 8L, 0.5f),
            ),
        )

    private val blockA = Block("block-a", "E = mc^2", Bounds(0.1f, 0.1f, 0.9f, 0.2f))
    private val blockB = Block("block-b", "int", Bounds(0.1f, 0.5f, 0.9f, 0.6f))
    private val blocks = listOf(blockA, blockB)

    /** A 3-stroke "expression" near block A plus one unrelated stroke near block B. */
    private fun sheetWithExpression(): Sheet {
        val sheet = Sheet()
        sheet.append(stroke("eq-1", 0.20f, 0.12f))
        sheet.append(stroke("eq-2", 0.30f, 0.14f))
        sheet.append(stroke("eq-3", 0.40f, 0.16f))
        sheet.append(stroke("unrelated", 0.50f, 0.55f))
        return sheet
    }

    private fun marqueeOver(left: Float, top: Float, right: Float, bottom: Float) =
        Bounds(left, top, right, bottom)

    @Test
    fun marqueeSelectsWholeMultiStrokeExpressionAndExcludesUnrelatedInk() {
        val sheet = sheetWithExpression()
        // A loop around the three expression strokes only.
        val hits = marqueeHits(sheet, marqueeOver(0.15f, 0.10f, 0.50f, 0.20f), 0.01f)
        assertEquals(listOf("eq-1", "eq-2", "eq-3"), hits.map { it.id })
        // A tighter loop around one stroke selects just it.
        val one = marqueeHits(sheet, marqueeOver(0.19f, 0.11f, 0.26f, 0.15f), 0.01f)
        assertEquals(listOf("eq-1"), one.map { it.id })
    }

    @Test
    fun selectVisibleReturnsAccumulatedStrokesInSheetOrderWithHitBlocks() {
        val sheet = sheetWithExpression()
        val accumulated = marqueeAccumulate(emptySet(), listOf("eq-3", "eq-1"), 64)!!
        val more = marqueeAccumulate(accumulated, listOf("eq-2"), 64)!!
        val selection = selectVisible(sheet, blocks, 1f, more)
        // Sheet order preserved, identities kept.
        assertEquals(listOf("eq-1", "eq-2", "eq-3"), selection.strokes.map { it.id })
        assertEquals(listOf("block-a"), selection.blocks.map { it.id })
    }

    @Test
    fun marqueeSpanningTwoBlocksReportsBothAsAmbiguousCandidates() {
        val sheet = sheetWithExpression()
        // Full-page marquee catches the expression AND the unrelated stroke.
        val all = marqueeHits(sheet, marqueeOver(0.10f, 0.10f, 0.90f, 0.60f), 0.01f)
        val selection = selectVisible(sheet, blocks, 1f, all.map { it.id }.toSet())
        assertEquals(4, selection.strokes.size)
        assertEquals(listOf("block-a", "block-b"), selection.blocks.map { it.id })
    }

    @Test
    fun accumulationIsBoundedAndAtomic() {
        val current = (1..60).map { "s$it" }.toSet()
        // Would exceed 64: refused whole, not truncated.
        assertNull(marqueeAccumulate(current, listOf("n1", "n2", "n3", "n4", "n5"), 64))
        // Fits exactly: accepted.
        val ok = marqueeAccumulate(current, listOf("n1", "n2", "n3", "n4"), 64)
        assertEquals(64, ok!!.size)
        assertTrue(ok.containsAll(listOf("s1", "n4")))
    }

    @Test
    fun multiStrokeSelectionSnapshotCarriesEveryStrokeInOrder() {
        val sheet = sheetWithExpression()
        val ids = setOf("eq-1", "eq-2", "eq-3")
        val selection = selectVisible(sheet, blocks, 1f, ids)
        val snapshot = SelectionSnapshotCodec.build(
            key,
            selection.blocks.map { it.id },
            selection.strokes,
            sheet,
        )!!
        assertEquals(listOf("eq-1", "eq-2", "eq-3"), snapshot.strokes.map { it.id })
        assertEquals(listOf(0, 1, 2), snapshot.strokes.map { it.order })
        assertEquals(listOf("block-a"), snapshot.blocks)
    }

    @Test
    fun selectionModeMessageParsesAndDefaultsToOff() {
        val on = InkMessages.parseIn("""{"v":1,"type":"selectionMode","active":true}""")
        assertTrue(on.getOrThrow() is InkMessages.In.SelectionMode)
        assertTrue((on.getOrThrow() as InkMessages.In.SelectionMode).active)
        val off = InkMessages.parseIn("""{"v":1,"type":"selectionMode"}""")
        assertEquals(false, (off.getOrThrow() as InkMessages.In.SelectionMode).active)
    }
}
