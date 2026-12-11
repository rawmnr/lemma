package org.lemma.hardwarelab

import java.util.Collections
import java.util.UUID
import kotlin.math.max
import kotlin.math.min

internal data class Point(val x: Float, val y: Float) {
    val finite get() = x.isFinite() && y.isFinite()
}
internal data class Bounds(val left: Float, val top: Float, val right: Float, val bottom: Float) {
    val width get() = right - left
    val height get() = bottom - top
    val ordered get() = left.isFinite() && top.isFinite() && right.isFinite() && bottom.isFinite() &&
        width >= 0f && height >= 0f
    val inPage get() = ordered && left in 0f..1f && top in 0f..1f &&
        right in 0f..1f && bottom in 0f..1f
    fun contains(p: Point) = p.x >= left && p.x <= right && p.y >= top && p.y <= bottom
    fun intersects(other: Bounds) = left <= other.right && right >= other.left &&
        top <= other.bottom && bottom >= other.top
    fun expand(d: Float) = Bounds(left - d, top - d, right + d, bottom + d)
    fun union(other: Bounds) = Bounds(min(left, other.left), min(top, other.top),
        max(right, other.right), max(bottom, other.bottom))
}

// Both native views share a parent. WebView DOM coordinates are viewport-relative CSS pixels.
internal class PageGeometry(val page: Bounds) {
    init { require(page.ordered && page.width > 0 && page.height > 0) }

    fun normalize(p: Point) = Point((p.x - page.left) / page.width, (p.y - page.top) / page.height)
    fun pixel(p: Point) = Point(page.left + p.x * page.width, page.top + p.y * page.height)

    companion object {
        fun cssToView(css: Bounds, viewportCss: Point, view: Bounds): Bounds {
            require(viewportCss.x.isFinite() && viewportCss.y.isFinite() && viewportCss.x > 0 && viewportCss.y > 0)
            require(css.ordered && view.ordered && view.width > 0 && view.height > 0)
            val x = view.width / viewportCss.x
            val y = view.height / viewportCss.y
            return Bounds(view.left + css.left * x, view.top + css.top * y,
                view.left + css.right * x, view.top + css.bottom * y)
        }
    }
}

internal enum class Tool { PEN, ERASER }
// Point is layout-normalized; ONYX also retains its original view-pixel coordinates.
internal data class Sample(val point: Point, val timeMs: Long?, val pressure: Float?, val sourcePoint: Point? = null) {
    init {
        require(point.finite && point.x in 0f..1f && point.y in 0f..1f)
        require(sourcePoint?.finite != false && pressure?.isFinite() != false)
    }
}

@ConsistentCopyVisibility
internal data class Stroke private constructor(val id: String, val tool: Tool, val samples: List<Sample>) {
    companion object {
        operator fun invoke(id: String, tool: Tool, samples: List<Sample>): Stroke {
            require(id.isNotBlank() && samples.isNotEmpty())
            return Stroke(id, tool, frozen(samples))
        }
    }
    val bounds = samples.fold(samples.first().point.let { Bounds(it.x, it.y, it.x, it.y) }) { b, s ->
        val p = s.point
        Bounds(min(b.left, p.x), min(b.top, p.y), max(b.right, p.x), max(b.bottom, p.y))
    }
}

internal data class PageKey(val document: String, val revision: String, val layout: String, val page: String) {
    init { require(listOf(document, revision, layout, page).all { it.matches(Regex("[a-z0-9-]+")) }) }
    fun fileName() = listOf(document, revision, layout, page).joinToString("_") + ".json"
}
internal data class Block(val id: String, val text: String, val bounds: Bounds) {
    init { require(id.isNotBlank() && bounds.inPage && bounds.width > 0 && bounds.height > 0) }
}
internal data class Selection(val blocks: List<Block>, val bounds: Bounds?, val strokes: List<Stroke>)
internal data class Question(val key: PageKey, val block: Block, val ink: List<Stroke>)
@ConsistentCopyVisibility
internal data class Annotation private constructor(
    val id: String, val blockId: String, val strokeIds: List<String>, val bounds: Bounds,
    val createdAtMs: Long, val answer: String,
) {
    companion object {
        operator fun invoke(id: String, blockId: String, strokeIds: List<String>, bounds: Bounds,
                            createdAtMs: Long, answer: String): Annotation {
            require(id.isNotBlank() && blockId.isNotBlank() && bounds.inPage)
            require(strokeIds.isNotEmpty() && strokeIds.toSet().size == strokeIds.size)
            return Annotation(id, blockId, frozen(strokeIds), bounds, createdAtMs, answer)
        }
    }
}

private fun <T> frozen(values: Collection<T>): List<T> = Collections.unmodifiableList(ArrayList(values))

internal class Sheet(
    strokes: List<Stroke> = emptyList(),
    annotations: List<Annotation> = emptyList(),
    questionSelection: Collection<String>? = null,
) {
    private val history = strokes.toMutableList()
    private val visibleInk = mutableListOf<Stroke>()
    private val answers = annotations.toMutableList()
    private val questionIds = linkedSetOf<String>()
    val strokes: List<Stroke> = Collections.unmodifiableList(history)
    val visible: List<Stroke> = Collections.unmodifiableList(visibleInk)
    val annotations: List<Annotation> = Collections.unmodifiableList(answers)
    val questionStrokes get() = visibleInk.filter { it.id in questionIds }

    init {
        val byId = history.associateBy(Stroke::id)
        require(byId.size == history.size) { "Duplicate stroke ID" }
        require(answers.map(Annotation::id).toSet().size == answers.size) { "Duplicate annotation ID" }
        val answered = hashSetOf<String>()
        require(answers.all { a -> a.strokeIds.all { byId[it]?.tool == Tool.PEN && answered.add(it) } }) {
            "Annotation references missing, reused or non-pen strokes"
        }
        history.forEach(::updateVisible)
        val selected = questionSelection ?: visibleInk.map(Stroke::id).filterNot(answered::contains)
        val visibleIds = visibleInk.mapTo(hashSetOf(), Stroke::id)
        require(selected.all { it in visibleIds && it !in answered } && selected.toSet().size == selected.size) {
            "Question selection must reference distinct visible unanswered pen strokes"
        }
        questionIds.addAll(selected)
    }

    private fun updateVisible(stroke: Stroke) {
        if (stroke.tool == Tool.PEN) visibleInk.add(stroke)
        else visibleInk.removeAll {
            erases(stroke, it).also { erased -> if (erased) questionIds.remove(it.id) }
        }
    }

    fun append(stroke: Stroke) {
        history.add(stroke)
        updateVisible(stroke)
        if (stroke.tool == Tool.PEN) questionIds.add(stroke.id)
    }

    fun recordAnswer(blockId: String, ids: List<String>, bounds: Bounds, createdAtMs: Long, answer: String): Annotation {
        require(ids.all(questionIds::contains)) { "Only unanswered visible strokes can be answered" }
        return Annotation(UUID.randomUUID().toString(), blockId, ids, bounds, createdAtMs, answer).also {
            answers.add(it)
            questionIds.removeAll(ids.toSet())
        }
    }

    // Samples and answer references are frozen at construction; only the outer collections need copying.
    class Snapshot(sheet: Sheet) {
        val strokes = frozen(sheet.history)
        val annotations = frozen(sheet.answers)
        val questionIds = frozen(sheet.questionIds)
        fun toSheet() = Sheet(strokes, annotations, questionIds)
    }

    fun clear() { history.clear(); visibleInk.clear(); questionIds.clear(); answers.clear() }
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
    return resolveSelection(strokes, blocks, marginLeft)
}

/**
 * Explicit (marquee) selection over ALL currently visible pen strokes —
 * including previously written, already-answered ink — not just the
 * unanswered question set. Used by the P1.2-D2 multi-stroke selection mode.
 */
internal fun selectVisible(
    sheet: Sheet,
    blocks: List<Block>,
    marginLeft: Float,
    selectedStrokeIds: Set<String>,
): Selection {
    val strokes = sheet.visible.filter { it.tool == Tool.PEN && it.id in selectedStrokeIds }
    return resolveSelection(strokes, blocks, marginLeft)
}

/**
 * P1.2-D2 marquee: the visible pen strokes whose bounds intersect the marquee
 * area (a pen stroke used as the marquee itself is not in `sheet.visible`
 * while selection mode is active — it is never appended).
 */
internal fun marqueeHits(sheet: Sheet, marquee: Bounds, pad: Float): List<Stroke> =
    sheet.visible.filter { it.tool == Tool.PEN && it.bounds.intersects(marquee.expand(pad)) }

/**
 * Accumulates one marquee's hits into the selection. Atomic and bounded:
 * returns null when the result would exceed [max] (the caller refuses the whole
 * marquee with an explicit error — no silent truncation), else the new set.
 */
internal fun marqueeAccumulate(
    current: Set<String>,
    hits: List<String>,
    max: Int,
): Set<String>? {
    val next = current + hits
    return if (next.size > max) null else next
}

private fun resolveSelection(
    strokes: List<Stroke>,
    blocks: List<Block>,
    marginLeft: Float,
): Selection {
    require(marginLeft.isFinite() && marginLeft in 0f..1f)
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
