package org.lemma.hardwarelab

import kotlin.math.max
import kotlin.math.min

internal data class Point(val x: Float, val y: Float)
internal data class Bounds(val left: Float, val top: Float, val right: Float, val bottom: Float) {
    val width get() = right - left
    val height get() = bottom - top
    fun contains(p: Point) = p.x >= left && p.x <= right && p.y >= top && p.y <= bottom
    fun intersects(other: Bounds) = left <= other.right && right >= other.left &&
        top <= other.bottom && bottom >= other.top
    fun expand(d: Float) = Bounds(left - d, top - d, right + d, bottom + d)
    fun union(other: Bounds) = Bounds(min(left, other.left), min(top, other.top),
        max(right, other.right), max(bottom, other.bottom))
}

// Both native views share a parent. WebView DOM coordinates are viewport-relative CSS pixels.
internal class PageGeometry(val page: Bounds) {
    init { require(page.width.isFinite() && page.height.isFinite() && page.width > 0 && page.height > 0) }

    fun normalize(p: Point) = Point((p.x - page.left) / page.width, (p.y - page.top) / page.height)
    fun pixel(p: Point) = Point(page.left + p.x * page.width, page.top + p.y * page.height)

    companion object {
        fun cssToView(css: Bounds, viewportCss: Point, view: Bounds): Bounds {
            require(viewportCss.x.isFinite() && viewportCss.y.isFinite() && viewportCss.x > 0 && viewportCss.y > 0)
            val x = view.width / viewportCss.x
            val y = view.height / viewportCss.y
            return Bounds(view.left + css.left * x, view.top + css.top * y,
                view.left + css.right * x, view.top + css.bottom * y)
        }
    }
}

internal enum class Tool { PEN, ERASER }
internal data class Sample(val point: Point, val timeMs: Long?, val pressure: Float?)
internal data class Stroke(val id: String, val tool: Tool, val samples: List<Sample>) {
    init { require(samples.isNotEmpty()) }
    val bounds = samples.fold(samples.first().point.let { Bounds(it.x, it.y, it.x, it.y) }) { b, s ->
        val p = s.point
        Bounds(min(b.left, p.x), min(b.top, p.y), max(b.right, p.x), max(b.bottom, p.y))
    }
}

internal data class PageKey(val document: String, val revision: String, val layout: String, val page: String) {
    init { require(listOf(document, revision, layout, page).all { it.matches(Regex("[a-z0-9-]+")) }) }
    fun fileName() = listOf(document, revision, layout, page).joinToString("_") + ".json"
}
internal data class Block(val id: String, val text: String, val bounds: Bounds)
internal data class Selection(val blocks: List<Block>, val bounds: Bounds?, val strokes: List<Stroke>)
internal data class Question(val key: PageKey, val block: Block, val ink: List<Stroke>)
internal data class Annotation(val blockId: String, val strokeIds: List<String>, val bounds: Bounds,
                               val createdAtMs: Long, val answer: String)
internal class Sheet(
    val strokes: MutableList<Stroke> = mutableListOf(),
    var annotation: Annotation? = null,
    questionSelection: Collection<String>? = null,
) {
    val visible = mutableListOf<Stroke>()
    private val questionIds = linkedSetOf<String>()
    val questionStrokes get() = visible.filter { it.id in questionIds }

    init {
        strokes.forEach { stroke ->
            if (stroke.tool == Tool.PEN) visible.add(stroke)
            else visible.removeAll { erases(stroke, it) }
        }
        val selected = questionSelection ?: visible.filter { it.id !in annotation?.strokeIds.orEmpty() }.map(Stroke::id)
        val visibleIds = visible.mapTo(hashSetOf(), Stroke::id)
        require(selected.all { it in visibleIds }) { "Question selection must reference visible pen strokes" }
        questionIds.addAll(selected)
    }

    fun append(stroke: Stroke) {
        strokes.add(stroke)
        if (stroke.tool == Tool.PEN) {
            visible.add(stroke)
            questionIds.add(stroke.id)
        } else {
            visible.removeAll { erases(stroke, it) }
            questionIds.retainAll(visible.mapTo(hashSetOf(), Stroke::id))
        }
    }

    fun consumeQuestion(ids: Collection<String>) { questionIds.removeAll(ids.toSet()) }
    fun clear() { strokes.clear(); visible.clear(); questionIds.clear(); annotation = null }
}

/** Groups selected pen strokes within a 3.5%-of-page normalized proximity; distinct groups require explicit Ask selection. */
internal fun questionGroups(strokes: List<Stroke>, proximity: Float = .035f): List<List<Stroke>> {
    val order = strokes.withIndex().associate { it.value.id to it.index }
    val remaining = strokes.toMutableList()
    val groups = mutableListOf<List<Stroke>>()
    while (remaining.isNotEmpty()) {
        val group = mutableListOf(remaining.removeAt(remaining.lastIndex))
        var bounds = group.single().bounds
        while (true) {
            val index = remaining.indexOfFirst { bounds.expand(proximity).intersects(it.bounds) }
            if (index < 0) break
            val next = remaining.removeAt(index)
            group += next
            bounds = bounds.union(next.bounds)
        }
        groups += group.sortedBy { order[it.id] }
    }
    return groups
}

internal fun select(
    sheet: Sheet,
    blocks: List<Block>,
    marginLeft: Float,
    selectedStrokeIds: Set<String> = sheet.questionStrokes.mapTo(hashSetOf(), Stroke::id),
): Selection {
    val strokes = sheet.questionStrokes.filter { it.id in selectedStrokeIds }
    val bounds = strokes.map(Stroke::bounds).reduceOrNull(Bounds::union)
        ?: return Selection(emptyList(), null, emptyList())
    val blocksHit = if (bounds.left >= marginLeft) {
        // Margin notes have no horizontal intersection. Keep all nearby rows as choices.
        blocks.filter { it.bounds.top <= bounds.bottom + .035f && it.bounds.bottom >= bounds.top - .035f }
    } else blocks.filter { it.bounds.intersects(bounds) }
    return Selection(blocksHit, bounds, strokes)
}


internal fun answer(question: Question): String = when (question.block.id) {
    "spectrum", "basis", "lesson" -> "A Fourier transform measures how much of each frequency is present, and its phase tells you how that component is shifted."
    "definition" -> "The exponential compares the signal with a sinusoid. At a matching frequency, the integrand adds coherently instead of canceling."
    "example", "example-title", "peaks" -> "A real cosine has two complex exponential components, so its ideal spectrum has equal peaks at positive and negative frequency."
    "window" -> "A finite observation spreads the ideal peaks. A longer observation makes the main lobes narrower, but the window shape still matters."
    else -> error("Unknown fixture block: ${question.block.id}")
}

private fun erases(eraser: Stroke, ink: Stroke): Boolean {
    val radius = .012f
    if (!eraser.bounds.expand(radius).intersects(ink.bounds)) return false
    for (i in eraser.samples.indices) {
        val a = eraser.samples[i].point
        val b = eraser.samples.getOrNull(i - 1)?.point ?: a
        for (j in ink.samples.indices) {
            val c = ink.samples[j].point
            val d = ink.samples.getOrNull(j - 1)?.point ?: c
            if (segmentsTouch(a, b, c, d, radius)) return true
        }
    }
    return false
}

private fun segmentsTouch(a: Point, b: Point, c: Point, d: Point, radius: Float): Boolean {
    fun cross(p: Point, q: Point, r: Point) = (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x)
    if (cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0) return true
    fun near(p: Point, u: Point, v: Point): Boolean {
        val x = v.x - u.x
        val y = v.y - u.y
        val length = x * x + y * y
        val t = if (length == 0f) 0f else (((p.x - u.x) * x + (p.y - u.y) * y) / length).coerceIn(0f, 1f)
        val dx = p.x - u.x - x * t
        val dy = p.y - u.y - y * t
        return dx * dx + dy * dy <= radius * radius
    }
    return near(a, c, d) || near(b, c, d) || near(c, a, b) || near(d, a, b)
}
