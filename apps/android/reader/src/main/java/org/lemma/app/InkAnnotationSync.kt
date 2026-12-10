package org.lemma.app

import java.util.UUID
import kotlin.math.max
import org.json.JSONArray
import org.json.JSONObject
import org.lemma.hardwarelab.Block
import org.lemma.hardwarelab.PageKey
import org.lemma.hardwarelab.Point
import org.lemma.hardwarelab.Sample
import org.lemma.hardwarelab.Sheet
import org.lemma.hardwarelab.Stroke
import org.lemma.hardwarelab.Tool

/**
 * P1.2-D1 annotation payloads: the bridge between the lab capture engine and the
 * server synchronization contract (packages/contracts/src/ink.ts, version 1).
 *
 * The engine stays untouched. This object only reads an immutable
 * [Sheet.Snapshot] and produces the versioned annotation payloads the web app
 * puts in its durable outbox, or rebuilds an engine [Sheet] from payloads the
 * server acknowledged.
 *
 * Identity: an annotation id is derived deterministically from
 * (origin, account, document, revision, layout, page, anchor), so the same ink
 * keeps the same id across restarts, page switches and re-emissions, and two
 * page identities can never share an id. Groups are semantic anchors: pen
 * strokes that resolve to exactly one block form that block's annotation, and
 * unanchored pen strokes plus every eraser stroke form the page annotation.
 * Erasers stay ordinary strokes in the ordered history, so a restoring client
 * replays the same history through the same deterministic erase rule.
 */
internal object InkAnnotationSync {

    const val VERSION = 1
    const val MAX_ANNOTATIONS = 16
    const val MAX_STROKES_PER_ANNOTATION = 200
    const val MAX_SAMPLES_PER_STROKE = 2_000
    const val MAX_SAMPLES_PER_ANNOTATION = 20_000
    private val STROKE_ID = Regex("[A-Za-z0-9_-]{1,64}")

    /** One annotation payload, ready to post to the web app. */
    data class Doc(val id: String, val payload: JSONObject)

    /** Stable annotation id for one anchor of one page identity. */
    fun annotationId(origin: String, accountId: String, page: PageKey, anchor: String): String {
        val raw = listOf(
            "lemma-ink", VERSION.toString(), origin, accountId,
            page.document, page.revision, page.layout, page.page, anchor,
        ).joinToString("|")
        return UUID.nameUUIDFromBytes(raw.toByteArray(Charsets.UTF_8)).toString()
    }

    fun pageAnchor(): String = "page"
    fun blockAnchor(blockId: String): String = "block:$blockId"

    /**
     * Groups the sheet's ordered history by semantic anchor and encodes each
     * group as a bounded payload. Returns an empty list for a cleared page, which
     * is how an explicit Clear reaches the server as tombstones.
     */
    fun build(
        page: PageKey,
        accountId: String,
        origin: String,
        snapshot: Sheet.Snapshot,
        blocks: List<Block>,
        nowMs: Long,
    ): List<Doc> {
        if (snapshot.strokes.isEmpty()) return emptyList()
        val order = snapshot.strokes.withIndex().associate { it.value.id to it.index }
        val groups = linkedMapOf<String, MutableList<Stroke>>()
        for (stroke in snapshot.strokes) {
            val anchor = anchorOf(stroke, blocks)
            groups.getOrPut(anchor, ::mutableListOf).add(stroke)
        }
        val docs = mutableListOf<Doc>()
        for ((anchor, strokes) in groups) {
            if (docs.size >= MAX_ANNOTATIONS) break
            val payload = payload(anchor, strokes.takeLast(MAX_STROKES_PER_ANNOTATION), order, nowMs)
                ?: continue
            docs.add(Doc(annotationId(origin, accountId, page, anchor), payload))
        }
        return docs
    }

    /**
     * Exactly one intersecting block anchors a pen stroke; zero or several keep
     * it on the page annotation (the same rule the reader uses at commit time
     * with `marginLeft = 1`, where the margin branch is unreachable).
     */
    private fun anchorOf(stroke: Stroke, blocks: List<Block>): String {
        if (stroke.tool == Tool.ERASER) return pageAnchor()
        val hits = blocks.filter { it.bounds.intersects(stroke.bounds) }
        return if (hits.size == 1) blockAnchor(hits.single().id) else pageAnchor()
    }

    private fun payload(
        anchor: String,
        strokes: List<Stroke>,
        order: Map<String, Int>,
        nowMs: Long,
    ): JSONObject? {
        val encoded = JSONArray()
        var samples = 0
        for (stroke in strokes) {
            if (!STROKE_ID.matches(stroke.id)) continue
            val row = JSONArray()
            for (sample in stroke.samples.take(MAX_SAMPLES_PER_STROKE)) {
                if (samples >= MAX_SAMPLES_PER_ANNOTATION) break
                row.put(
                    JSONArray()
                        .put(sample.point.x.toDouble())
                        .put(sample.point.y.toDouble())
                        .put(sample.timeMs ?: JSONObject.NULL)
                        .put(sample.pressure?.toDouble() ?: JSONObject.NULL),
                )
                samples++
            }
            if (row.length() == 0) continue
            encoded.put(
                JSONObject()
                    .put("id", stroke.id)
                    .put("tool", if (stroke.tool == Tool.PEN) "pen" else "eraser")
                    // Page-history position: erasing is order-dependent, so a
                    // restoring client replays strokes by this index.
                    .put("order", order[stroke.id] ?: 0)
                    .put("samples", row),
            )
        }
        if (encoded.length() == 0) return null
        val anchorJson = if (anchor == pageAnchor()) {
            JSONObject().put("kind", "page")
        } else {
            JSONObject().put("kind", "block").put("blockId", anchor.removePrefix("block:"))
        }
        return JSONObject()
            .put("version", VERSION)
            .put("anchor", anchorJson)
            .put("strokes", encoded)
            .put("createdAtMs", max(0L, nowMs))
            .put("updatedAtMs", max(0L, nowMs))
    }

    /**
     * Rebuilds an engine sheet from server-acknowledged payloads, oldest first.
     * Anything malformed is dropped rather than trusted: sample coordinates must
     * be page-normalized and finite, tools must be known, and stroke ids must be
     * unique. Returns null when no usable stroke remains.
     */
    fun restore(docs: List<InkMessages.RestoreDoc>): Sheet? {
        val collected = mutableListOf<Triple<Int, Long, Stroke>>()
        for (doc in docs.sortedBy { it.id }) {
            val strokes = doc.payload.optJSONArray("strokes") ?: continue
            for (index in 0 until minOf(strokes.length(), MAX_STROKES_PER_ANNOTATION)) {
                val entry = strokes.optJSONObject(index) ?: continue
                val stroke = stroke(entry) ?: continue
                val order = entry.optInt("order", index).coerceAtLeast(0)
                collected.add(Triple(order, doc.createdAtMs, stroke))
            }
            if (collected.size >= MAX_STROKES_PER_ANNOTATION * MAX_ANNOTATIONS) break
        }
        val history = mutableListOf<Stroke>()
        val seen = hashSetOf<String>()
        for ((_, _, stroke) in collected.sortedWith(
            compareBy({ it.first }, { it.second }, { it.third.id }),
        )) {
            if (!seen.add(stroke.id)) continue
            history.add(stroke)
        }
        if (history.isEmpty()) return null
        return try {
            Sheet(history, emptyList(), emptySet())
        } catch (e: Exception) {
            null
        }
    }

    private fun stroke(value: JSONObject): Stroke? {
        val id = value.optString("id")
        if (!STROKE_ID.matches(id)) return null
        val tool = when (value.optString("tool")) {
            "pen" -> Tool.PEN
            "eraser" -> Tool.ERASER
            else -> return null
        }
        val rows = value.optJSONArray("samples") ?: return null
        val samples = mutableListOf<Sample>()
        for (index in 0 until minOf(rows.length(), MAX_SAMPLES_PER_STROKE)) {
            val row = rows.optJSONArray(index) ?: continue
            if (row.length() < 2) continue
            val x = row.optDouble(0)
            val y = row.optDouble(1)
            if (!x.isFinite() || !y.isFinite() || x !in 0.0..1.0 || y !in 0.0..1.0) continue
            val timeMs = if (row.length() > 2 && !row.isNull(2)) row.optLong(2) else null
            val pressure = if (row.length() > 3 && !row.isNull(3)) row.optDouble(3).toFloat() else null
            if (pressure != null && (!pressure.isFinite() || pressure !in 0f..1f)) continue
            samples.add(Sample(Point(x.toFloat(), y.toFloat()), timeMs, pressure))
        }
        if (samples.isEmpty()) return null
        return try {
            Stroke(id, tool, samples)
        } catch (e: Exception) {
            null
        }
    }
}
