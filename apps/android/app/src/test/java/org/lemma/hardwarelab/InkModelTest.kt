package org.lemma.hardwarelab

import org.junit.Assert.*
import org.json.JSONObject
import org.junit.Test

class InkModelTest {
    private val page = PageKey("fourier", "r1", "portrait-520x740-v1", "overview")
    private val sample = Sample(Point(.3f, .4f), 1234L, .7f)
    private fun stroke(id: String, x: Float, y: Float, tool: Tool = Tool.PEN) =
        Stroke(id, tool, listOf(sample.copy(point = Point(x, y)), sample.copy(point = Point(x + .01f, y + .02f))))

    @Test fun cssTransformsAccountForIndependentOffsetsAndScale() {
        val view = Bounds(17f, 29f, 617f, 829f)
        val result = PageGeometry.cssToView(Bounds(10f, 20f, 110f, 220f), Point(300f, 400f), view)
        assertEquals(37f, result.left, .001f)
        assertEquals(69f, result.top, .001f)
        assertEquals(237f, result.right, .001f)
        assertEquals(469f, result.bottom, .001f)
        val geometry = PageGeometry(Bounds(17f, 29f, 617f, 829f))
        val local = Point(.3f, .7f)
        val back = geometry.normalize(geometry.pixel(local))
        assertEquals(local.x, back.x, .0001f)
        assertEquals(local.y, back.y, .0001f)
    }

    @Test fun geometryRejectsZeroOrNonFiniteViewports() {
        assertThrows(IllegalArgumentException::class.java) { PageGeometry(Bounds(0f, 0f, Float.NaN, 5f)) }
        assertThrows(IllegalArgumentException::class.java) { PageGeometry.cssToView(Bounds(0f, 0f, 1f, 1f), Point(0f, 1f), Bounds(0f, 0f, 1f, 1f)) }
        assertThrows(IllegalArgumentException::class.java) { PageKey("bad/escape", "r1", "l1", "p1") }
    }

    @Test fun eraserRemovesOnlyIntersectingOriginalVectorStroke() {
        val original = stroke("ink", .2f, .2f)
        val distant = stroke("other", .8f, .8f)
        val sheet = Sheet()
        sheet.append(original)
        sheet.append(distant)
        sheet.append(stroke("erase", .205f, .21f, Tool.ERASER))
        assertEquals(listOf(distant), sheet.visible)
        assertEquals(3, sheet.strokes.size)
        assertEquals(original, sheet.strokes.first())
    }

    @Test fun semanticSelectionIgnoresStrokesErasedFromVisibleInk() {
        val sheet = Sheet()
        sheet.append(stroke("ink", .2f, .2f))
        sheet.append(Stroke("eraser", Tool.ERASER, listOf(
            sample.copy(point = Point(.2f, .2f)), sample.copy(point = Point(.8f, .8f)))))
        val blocks = listOf(
            Block("a", "first", Bounds(.15f, .15f, .25f, .25f)),
            Block("b", "second", Bounds(.7f, .7f, .9f, .9f)),
        )
        assertTrue(sheet.visible.isEmpty())
        assertTrue(select(sheet, blocks, 1f).blocks.isEmpty())
        assertTrue(select(sheet, blocks, 1f).strokes.isEmpty())
        assertEquals(2, sheet.strokes.size)
    }

    @Test fun askScopesDistantAnnotationsWithoutDroppingVectorHistory() {
        val sheet = Sheet()
        val earlier = stroke("earlier", .2f, .2f)
        val later = stroke("later", .8f, .8f)
        sheet.append(earlier)
        sheet.append(later)
        val groups = questionGroups(sheet.questionStrokes)
        assertEquals(2, groups.size)
        assertEquals(listOf(later), groups.first())
        val selection = select(sheet, emptyList(), 1f, groups.first().mapTo(hashSetOf(), Stroke::id))
        assertEquals(listOf(later), selection.strokes)
        sheet.consumeQuestion(selection.strokes.map(Stroke::id))
        assertEquals(listOf(earlier), sheet.questionStrokes)
        assertEquals(listOf(earlier, later), sheet.strokes)
    }

    @Test fun semanticAnchorReturnsSingleAmbiguousAndNoMatch() {
        val blockA = Block("a", "equation", Bounds(.1f, .1f, .4f, .2f))
        val blockB = Block("b", "paragraph", Bounds(.1f, .3f, .4f, .4f))
        val single = select(Sheet(mutableListOf(stroke("a", .2f, .15f))), listOf(blockA, blockB), .8f)
        assertEquals(listOf(blockA), single.blocks)
        val ambiguous = select(Sheet(mutableListOf(stroke("top", .2f, .15f), stroke("bottom", .2f, .35f))),
            listOf(blockA, blockB), .8f)
        assertEquals(listOf(blockA, blockB), ambiguous.blocks)
        assertTrue(select(Sheet(mutableListOf(stroke("none", .9f, .9f))), listOf(blockA, blockB), .8f).blocks.isEmpty())
        val margin = select(Sheet(mutableListOf(stroke("note", .95f, .15f))), listOf(blockA, blockB), .8f)
        assertEquals(listOf(blockA), margin.blocks)

    }
    @Test fun jsonRoundTripPreservesAllRawPointsAndAnnotationAndRejectsOtherRevision() {
        val sheet = Sheet(mutableListOf(stroke("ink", .3f, .4f)))
        sheet.annotation = Annotation("basis", listOf("ink"), Bounds(.1f, .2f, .5f, .8f), 7L, "answer")
        val encoded = SheetCodec.encode(page, sheet)
        val decoded = SheetCodec.decode(page, encoded)
        assertEquals(sheet.strokes, decoded.strokes)
        assertEquals(sheet.questionStrokes, decoded.questionStrokes)
        assertEquals(sheet.strokes.single().samples.first().timeMs, decoded.strokes.single().samples.first().timeMs)
        assertEquals(sheet.strokes.single().samples.first().pressure, decoded.strokes.single().samples.first().pressure)
        assertEquals(sheet.annotation, decoded.annotation)
        val legacy = JSONObject(encoded).put("format", 1).apply { remove("questionStrokes") }.toString()
        assertTrue(SheetCodec.decode(page, legacy).questionStrokes.isEmpty())
        assertThrows(IllegalArgumentException::class.java) {
            SheetCodec.decode(page.copy(revision = "r2"), encoded)
        }
        assertThrows(IllegalArgumentException::class.java) {
            SheetCodec.decode(page, encoded.replace("r1", "r2"))
        }
    }
    @Test fun malformedSheetIsRejectedRatherThanDefaulted() {
        assertThrows(RuntimeException::class.java) { SheetCodec.decode(page, "{malformed") }
    }


    @Test fun cannedAnswerIsDeterministicAndUsesSemanticBlock() {
        val block = Block("definition", "X(f) = …", Bounds(.1f, .2f, .5f, .3f))
        val question = Question(page, block, listOf(stroke("ink", .3f, .25f)))
        assertEquals(answer(question), answer(question))
        assertTrue(answer(question).contains("integrand"))
    }
}
