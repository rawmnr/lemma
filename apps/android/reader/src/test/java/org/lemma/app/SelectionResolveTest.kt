package org.lemma.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.lemma.hardwarelab.Block
import org.lemma.hardwarelab.Bounds
import org.lemma.hardwarelab.Point
import org.lemma.hardwarelab.Sample
import org.lemma.hardwarelab.Sheet
import org.lemma.hardwarelab.Stroke
import org.lemma.hardwarelab.Tool
import org.lemma.hardwarelab.questionGroups
import org.lemma.hardwarelab.select

/**
 * Manuscript-selection resolution against the shared lab engine: ink strokes
 * are mapped to semantic block IDs with explicit ambiguity (0, 1, many).
 */
class SelectionResolveTest {

    private fun stroke(id: String, from: Point, to: Point) = Stroke(
        id, Tool.PEN,
        listOf(Sample(from, null, null), Sample(to, null, null)),
    )

    private val blocks = listOf(
        Block("b1", "first", Bounds(0.2f, 0.4f, 0.4f, 0.6f)),
        Block("b2", "second", Bounds(0.6f, 0.4f, 0.8f, 0.6f)),
    )

    @Test
    fun singleBlockIntersectionResolvesToThatBlock() {
        val sheet = Sheet()
        sheet.append(stroke("s1", Point(0.25f, 0.5f), Point(0.35f, 0.5f)))
        val selection = select(sheet, blocks, ReaderInk.MARGIN_LEFT)
        assertEquals(listOf("b1"), selection.blocks.map { it.id })
        assertEquals(1, selection.strokes.size)
    }

    @Test
    fun overlappingBlocksAreExplicitlyAmbiguous() {
        val sheet = Sheet()
        // crosses both b1 and b2
        sheet.append(stroke("s1", Point(0.3f, 0.5f), Point(0.7f, 0.5f)))
        val selection = select(sheet, blocks, ReaderInk.MARGIN_LEFT)
        assertEquals(2, selection.blocks.size)
        assertEquals(setOf("b1", "b2"), selection.blocks.map { it.id }.toSet())
    }

    @Test
    fun noIntersectionResolvesToNothing() {
        val sheet = Sheet()
        sheet.append(stroke("s1", Point(0.0f, 0.9f), Point(0.1f, 0.95f))) // bottom-left corner, no block
        val selection = select(sheet, blocks, ReaderInk.MARGIN_LEFT)
        assertTrue(selection.blocks.isEmpty())
    }

    @Test
    fun marginLeftOneDisablesTheMarginBranchSoWhitespaceNeverMatches() {
        val sheet = Sheet()
        // stroke left of every block, vertically aligned with b1: the lab's
        // margin-note branch would keep nearby rows; the reader must not.
        sheet.append(stroke("s1", Point(0.02f, 0.5f), Point(0.08f, 0.5f)))
        val selection = select(sheet, blocks, 1f)
        assertTrue(selection.blocks.isEmpty())
    }

    @Test
    fun distantStrokeGroupsStaySeparate() {
        val sheet = Sheet()
        sheet.append(stroke("s1", Point(0.25f, 0.5f), Point(0.35f, 0.5f)))
        sheet.append(stroke("s2", Point(0.65f, 0.5f), Point(0.75f, 0.5f)))
        assertEquals(2, questionGroups(sheet.questionStrokes).size)
        sheet.append(stroke("s3", Point(0.36f, 0.5f), Point(0.64f, 0.5f))) // bridges the gap
        assertEquals(1, questionGroups(sheet.questionStrokes).size)
    }

    @Test
    fun latestStrokeResolvesIndependentlyFromEarlierStrokes() {
        val sheet = Sheet()
        val s1 = stroke("s1", Point(0.25f, 0.5f), Point(0.35f, 0.5f))
        val s2 = stroke("s2", Point(0.65f, 0.5f), Point(0.75f, 0.5f))
        sheet.append(s1)
        sheet.append(s2)
        // Resolving only the newly committed stroke must pick b2 without merging b1.
        val selection = select(sheet, blocks, ReaderInk.MARGIN_LEFT, setOf(s2.id))
        assertEquals(listOf("b2"), selection.blocks.map { it.id })
        assertEquals(1, selection.strokes.size)
    }

    @Test
    fun eraserRemovesVisibilityAndUnselects() {
        val sheet = Sheet()
        sheet.append(stroke("s1", Point(0.25f, 0.5f), Point(0.35f, 0.5f)))
        sheet.append(Stroke("e1", Tool.ERASER, listOf(
            Sample(Point(0.24f, 0.5f), null, null), Sample(Point(0.36f, 0.5f), null, null))))
        assertTrue(sheet.visible.isEmpty())
        assertTrue(sheet.questionStrokes.isEmpty())
        val selection = select(sheet, blocks, ReaderInk.MARGIN_LEFT)
        assertTrue(selection.blocks.isEmpty())
    }
}
