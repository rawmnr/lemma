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
        sheet.recordAnswer("spectrum", selection.strokes.map(Stroke::id), checkNotNull(selection.bounds), 1L, "answer")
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
    @Test fun multipleAnswersAndHistorySurviveErasureAndCodecRoundTrip() {
        val sheet = Sheet()
        val first = stroke("ink", .2f, .2f)
        val second = stroke("later", .8f, .8f)
        sheet.append(first)
        sheet.append(second)
        val answer1 = sheet.recordAnswer("basis", listOf("ink"), first.bounds, 7L, "first answer")
        val answer2 = sheet.recordAnswer("phase", listOf("later"), second.bounds, 8L, "second answer")
        assertNotEquals(answer1.id, answer2.id)
        val encoded = SheetCodec.encode(page, sheet)
        val decoded = SheetCodec.decode(page, encoded)
        assertEquals(listOf(answer1, answer2), decoded.annotations)
        assertEquals(listOf(first, second), decoded.strokes)
        assertTrue(decoded.questionStrokes.isEmpty())

        sheet.append(stroke("erase", .205f, .21f, Tool.ERASER))
        assertEquals(listOf(second), sheet.visible)
        assertEquals(listOf(first, second, sheet.strokes.last()), sheet.strokes)
        assertEquals(listOf(answer1, answer2), sheet.annotations)
        assertTrue(sheet.questionStrokes.isEmpty())
        val persisted = SheetCodec.decode(page, SheetCodec.encode(page, sheet))
        assertEquals(listOf(answer1, answer2), persisted.annotations)
        assertEquals(3, persisted.strokes.size)
        assertEquals(listOf(second), persisted.visible)
    }

    @Test fun erasingAnAnsweredAnnotationLeavesOtherQuestionsUnansweredAndClearRemovesAnswers() {
        val sheet = Sheet()
        val answered = stroke("answered", .2f, .2f)
        val unanswered = stroke("unanswered", .8f, .8f)
        sheet.append(answered)
        sheet.append(unanswered)
        val annotation = sheet.recordAnswer("basis", listOf(answered.id), answered.bounds, 7L, "answer")
        sheet.append(stroke("erase", .205f, .21f, Tool.ERASER))
        assertEquals(listOf(unanswered), sheet.questionStrokes)
        assertEquals(listOf(annotation), sheet.annotations)
        assertEquals(3, sheet.strokes.size)

        sheet.clear()
        assertTrue(sheet.strokes.isEmpty())
        assertTrue(sheet.visible.isEmpty())
        assertTrue(sheet.questionStrokes.isEmpty())
        assertTrue(sheet.annotations.isEmpty())
    }

    @Test fun invalidAnnotationReferencesAreRejected() {
        val sheet = Sheet()
        val ink = stroke("ink", .2f, .2f)
        sheet.append(ink)
        sheet.recordAnswer("basis", listOf(ink.id), ink.bounds, 7L, "answer")
        val corrupt = JSONObject(SheetCodec.encode(page, sheet))
        corrupt.getJSONArray("annotations").getJSONObject(0).put("strokes", org.json.JSONArray(listOf("missing")))
        assertThrows(IllegalArgumentException::class.java) { SheetCodec.decode(page, corrupt.toString()) }
        assertThrows(IllegalArgumentException::class.java) {
            Sheet(listOf(ink), listOf(Annotation("a", "basis", listOf("missing"), ink.bounds, 7L, "answer")))
        }
    }

    @Test fun formatOneAndTwoMigrateTheirSingleAnswerDeterministically() {
        val sheet = Sheet()
        val ink = stroke("ink", .2f, .2f)
        sheet.append(ink)
        sheet.recordAnswer("basis", listOf(ink.id), ink.bounds, 7L, "answer")
        val oldAnswer = JSONObject().put("block", "basis").put("strokes", org.json.JSONArray(listOf("ink")))
            .put("bounds", org.json.JSONArray(listOf(ink.bounds.left, ink.bounds.top, ink.bounds.right, ink.bounds.bottom)))
            .put("createdAtMs", 7L).put("answer", "answer")
        val v2 = JSONObject(SheetCodec.encode(page, sheet)).put("format", 2)
        v2.remove("annotations")
        v2.put("annotation", oldAnswer)
        val decodedV2 = SheetCodec.decode(page, v2.toString())
        val decodedV2Again = SheetCodec.decode(page, v2.toString())
        assertEquals(decodedV2.annotations, decodedV2Again.annotations)
        assertEquals("answer", decodedV2.annotations.single().answer)
        assertEquals(listOf(ink), decodedV2.strokes)
        assertTrue(decodedV2.questionStrokes.isEmpty())

        val v1 = JSONObject(v2.toString()).put("format", 1)
        v1.remove("questionStrokes")
        val decodedV1 = SheetCodec.decode(page, v1.toString())
        assertEquals(decodedV2.annotations, decodedV1.annotations)
        assertEquals(listOf(ink), decodedV1.strokes)
        assertTrue(decodedV1.questionStrokes.isEmpty())
        assertEquals(sheet.annotations.single(), SheetCodec.decode(page, SheetCodec.encode(page, sheet)).annotations.single())
    }

    @Test fun oneSampleAndSourceCoordinatesArePreservedInImmutableStrokeAndSnapshot() {
        val source = mutableListOf(Sample(Point(0f, 1f), 3L, .4f, Point(10f, 20f)))
        val single = Stroke("single", Tool.PEN, source)
        source.clear()
        val sheet = Sheet(listOf(single))
        val snapshot = Sheet.Snapshot(sheet)
        sheet.append(stroke("later", .5f, .5f))
        assertEquals(1, snapshot.strokes.single().samples.size)
        assertEquals(Point(10f, 20f), snapshot.strokes.single().samples.single().sourcePoint)
        assertEquals(1, snapshot.toSheet().strokes.size)
        assertEquals(2, sheet.strokes.size)
        assertThrows(UnsupportedOperationException::class.java) {
            @Suppress("UNCHECKED_CAST")
            (single.samples as MutableList<Sample>).add(sample)
        }
    }

    @Test fun nonFiniteOrOutOfPageSamplesAreRejectedButInclusiveBoundariesAreValid() {
        assertEquals(Point(0f, 1f), Sample(Point(0f, 1f), null, null).point)
        assertThrows(IllegalArgumentException::class.java) { Sample(Point(Float.NaN, 0f), null, null) }
        assertThrows(IllegalArgumentException::class.java) { Sample(Point(1.001f, .5f), null, null) }
        assertThrows(IllegalArgumentException::class.java) {
            Block("invalid", "text", Bounds(0f, 0f, Float.POSITIVE_INFINITY, .5f))
        }
    }


    @Test fun cannedAnswerIsDeterministicAndUsesSemanticBlock() {
        val block = Block("definition", "X(f) = …", Bounds(.1f, .2f, .5f, .3f))
        val question = Question(page, block, listOf(stroke("ink", .3f, .25f)))
        assertEquals(answer(question), answer(question))
        assertTrue(answer(question).contains("integrand"))
    }
}
