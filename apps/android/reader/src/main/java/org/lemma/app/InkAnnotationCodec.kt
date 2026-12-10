package org.lemma.app

import java.security.MessageDigest
import org.json.JSONArray
import org.json.JSONObject
import org.lemma.hardwarelab.Block
import org.lemma.hardwarelab.Sheet
import org.lemma.hardwarelab.Stroke
import org.lemma.hardwarelab.Tool
import org.lemma.hardwarelab.Point
import org.lemma.hardwarelab.Sample

/**
 * P1.2-D1 v2 annotation codec: the pure, isolated bridge between the capture
 * engine's immutable [Sheet] and the versioned server contract
 * (packages/contracts/src/ink.ts, version 1). It carries no synchronization
 * state — the [InkSyncStore] owns identity, sequences and operations.
 *
 * Grouping rule: an eraser stroke, or a pen stroke that does not intersect
 * exactly one block, belongs to the page anchor; a pen stroke intersecting
 * exactly one block anchors that block. Every stroke keeps its position in
 * the page-wide ordered history (`order`), so a restoring client replays the
 * same deterministic erase rule instead of trusting a second erase model.
 *
 * Every limit is a hard refusal, never a silent truncation: a page that cannot
 * be expressed within the transport budget fails whole ([Build.Invalid]) and
 * stays durably local with a visible error, because a clipped snapshot would
 * read as a partial deletion.
 */
internal object InkAnnotationCodec {

    const val VERSION = 1

    // Mirrors packages/contracts/src/ink.ts; the two must change together.
    const val MAX_PAGE_ANNOTATIONS = 32
    const val MAX_STROKES_PER_ANNOTATION = 256
    const val MAX_SAMPLES_PER_STROKE = 4_096
    const val MAX_SAMPLES_PER_ANNOTATION = 24_000
    const val MAX_ANNOTATION_BYTES = 128 * 1024
    const val MAX_PAGE_SNAPSHOT_BYTES = 192 * 1024

    private val STROKE_ID = Regex("[A-Za-z0-9_-]{1,64}")

    fun pageAnchor(): String = "page"

    fun blockAnchor(blockId: String): String = "block:$blockId"

    /** Anchor key of a payload, or null when the payload carries no usable anchor. */
    fun anchorKey(payload: JSONObject): String? {
        val anchor = payload.optJSONObject("anchor") ?: return null
        return when (anchor.optString("kind")) {
            "page" -> pageAnchor()
            "block" -> anchor.optString("blockId").takeIf { it.isNotEmpty() }?.let(::blockAnchor)
            else -> null
        }
    }

    /** One annotation group of a page: anchor, payload JSON and a content signature. */
    data class Group(
        val anchor: String,
        val payloadJson: String,
        /** SHA-256 over anchor+strokes only; timestamps never make a page "changed". */
        val signature: String,
    )

    /** What one anchor already knows (identity and capture time survive restarts). */
    data class Known(
        val annotationId: String,
        val createdAtMs: Long,
    )

    sealed interface Build {
        data class Ok(val groups: List<Group>) : Build
        data class Invalid(val reason: String) : Build
    }

    /**
     * Groups the sheet's ordered history by semantic anchor and encodes every
     * group as one bounded payload. Anchors that are already known are always
     * emitted, even with zero strokes: an emptied anchor must stay an empty
     * payload, because a snapshot that merely omitted it would be read as an
     * explicit deletion.
     */
    fun build(
        snapshot: Sheet.Snapshot,
        blocks: List<Block>,
        known: Map<String, Known>,
        nowMs: Long,
    ): Build {
        val grouped = linkedMapOf<String, MutableList<Stroke>>()
        for (stroke in snapshot.strokes) {
            grouped.getOrPut(anchorOf(stroke, blocks), ::mutableListOf).add(stroke)
        }
        for (anchor in known.keys) grouped.getOrPut(anchor, ::mutableListOf)
        if (grouped.size > MAX_PAGE_ANNOTATIONS) {
            return Build.Invalid(
                "This page spans ${grouped.size} annotations, more than the $MAX_PAGE_ANNOTATIONS one page can synchronize.",
            )
        }

        val order = snapshot.strokes.withIndex().associate { it.value.id to it.index }
        val groups = mutableListOf<Group>()
        var totalBytes = 0
        for ((anchor, strokes) in grouped) {
            val content = encodeContent(anchor, strokes, order)
                ?: return Build.Invalid("Annotation '$anchor' exceeds the stroke or sample limit.")
            val createdAtMs = known[anchor]?.createdAtMs ?: nowMs.coerceAtLeast(0L)
            val updatedAtMs = maxOf(nowMs.coerceAtLeast(0L), createdAtMs)
            val payload = JSONObject(content)
                .put("createdAtMs", createdAtMs)
                .put("updatedAtMs", updatedAtMs)
            val size = payload.toString().length
            if (size > MAX_ANNOTATION_BYTES) {
                return Build.Invalid(
                    "Annotation '$anchor' is $size bytes, more than the $MAX_ANNOTATION_BYTES byte limit.",
                )
            }
            totalBytes += size
            groups.add(Group(anchor, payload.toString(), signatureOf(anchor, payload.getJSONArray("strokes"))))
        }
        if (totalBytes > MAX_PAGE_SNAPSHOT_BYTES) {
            return Build.Invalid(
                "This page is $totalBytes bytes of ink, more than the $MAX_PAGE_SNAPSHOT_BYTES byte limit.",
            )
        }
        return Build.Ok(groups)
    }

    /**
     * Encodes one annotation group's content (anchor + ordered strokes), or
     * null when any stroke or the group exceeds a hard limit.
     */
    private fun encodeContent(
        anchor: String,
        strokes: List<Stroke>,
        order: Map<String, Int>,
    ): String? {
        if (strokes.size > MAX_STROKES_PER_ANNOTATION) return null
        val encoded = JSONArray()
        var samples = 0
        val ids = hashSetOf<String>()
        for (stroke in strokes) {
            if (!STROKE_ID.matches(stroke.id)) return null
            if (!ids.add(stroke.id)) return null
            if (stroke.samples.size > MAX_SAMPLES_PER_STROKE) return null
            samples += stroke.samples.size
            if (samples > MAX_SAMPLES_PER_ANNOTATION) return null
            val rows = JSONArray()
            for (sample in stroke.samples) {
                rows.put(
                    JSONArray()
                        .put(sample.point.x.toDouble())
                        .put(sample.point.y.toDouble())
                        .put(sample.timeMs ?: JSONObject.NULL)
                        .put(sample.pressure?.toDouble() ?: JSONObject.NULL),
                )
            }
            encoded.put(
                JSONObject()
                    .put("id", stroke.id)
                    .put("tool", if (stroke.tool == Tool.PEN) "pen" else "eraser")
                    .put("order", order[stroke.id] ?: 0)
                    .put("samples", rows),
            )
        }
        val anchorJson = if (anchor == pageAnchor()) {
            JSONObject().put("kind", "page")
        } else {
            JSONObject().put("kind", "block").put("blockId", anchor.removePrefix("block:"))
        }
        return JSONObject()
            .put("version", VERSION)
            .put("anchor", anchorJson)
            .put("strokes", encoded)
            .toString()
    }

    /**
     * Content signature: SHA-256 over the anchor and a canonical rendering of
     * the strokes array, so it is identical whether the strokes were just
     * encoded from a [Sheet] or re-parsed from a server payload (JSONObject
     * key order never leaks into it).
     */
    fun signatureOf(anchor: String, strokes: JSONArray): String {
        fun num(value: Any?): String = when (value) {
            null, JSONObject.NULL -> "null"
            is Double -> if (value == value.toLong().toDouble() && !value.isInfinite()) value.toLong().toString() else value.toString()
            is Float -> num(value.toDouble())
            is Number -> value.toString()
            else -> value.toString()
        }
        val canonical = StringBuilder(anchor).append('\n')
        for (i in 0 until strokes.length()) {
            val s = strokes.getJSONObject(i)
            canonical.append(s.optString("id")).append(',')
                .append(s.optString("tool")).append(',')
                .append(s.optInt("order")).append('\n')
            val samples = s.getJSONArray("samples")
            for (j in 0 until samples.length()) {
                val row = samples.getJSONArray(j)
                for (k in 0 until row.length()) canonical.append(num(row.opt(k))).append(',')
                canonical.append('\n')
            }
        }
        val digest = MessageDigest.getInstance("SHA-256")
        digest.update(canonical.toString().toByteArray(Charsets.UTF_8))
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    /** Signature of a server payload, for comparison with locally committed content. */
    fun signatureOfPayload(payload: JSONObject): String? {
        val anchor = anchorKey(payload) ?: return null
        val strokes = payload.optJSONArray("strokes") ?: return null
        return signatureOf(anchor, strokes)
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

    sealed interface Restore {
        data class Ok(val strokes: List<Pair<Int, Stroke>>) : Restore
        data class Invalid(val reason: String) : Restore
    }

    /**
     * Decodes one server annotation payload into ordered strokes. Malformed
     * input is refused as a whole ([Restore.Invalid]) rather than partially
     * applied: a page that lost one annotation is a page whose next snapshot
     * would delete it.
     */
    fun restoreStrokes(annotationId: String, payload: JSONObject): Restore {
        val strokes = payload.optJSONArray("strokes")
            ?: return Restore.Invalid("Annotation $annotationId carries no strokes array.")
        if (strokes.length() > MAX_STROKES_PER_ANNOTATION) {
            return Restore.Invalid("Annotation $annotationId carries more than $MAX_STROKES_PER_ANNOTATION strokes.")
        }
        val collected = mutableListOf<Pair<Int, Stroke>>()
        for (index in 0 until strokes.length()) {
            val entry = strokes.optJSONObject(index)
                ?: return Restore.Invalid("Annotation $annotationId stroke $index is not an object.")
            val stroke = decodeStroke(entry)
                ?: return Restore.Invalid("Annotation $annotationId stroke $index is not a valid stroke.")
            val order = entry.optInt("order", index).coerceAtLeast(0)
            collected.add(order to stroke)
        }
        return Restore.Ok(collected)
    }

    private fun decodeStroke(value: JSONObject): Stroke? {
        val id = value.optString("id")
        if (!STROKE_ID.matches(id)) return null
        val tool = when (value.optString("tool")) {
            "pen" -> Tool.PEN
            "eraser" -> Tool.ERASER
            else -> return null
        }
        val rows = value.optJSONArray("samples") ?: return null
        if (rows.length() > MAX_SAMPLES_PER_STROKE || rows.length() < 1) return null
        val samples = mutableListOf<Sample>()
        for (index in 0 until rows.length()) {
            val row = rows.optJSONArray(index) ?: return null
            if (row.length() < 2) return null
            val x = row.optDouble(0)
            val y = row.optDouble(1)
            if (!x.isFinite() || !y.isFinite() || x !in 0.0..1.0 || y !in 0.0..1.0) return null
            val timeMs = if (row.length() > 2 && !row.isNull(2)) row.optLong(2) else null
            if (timeMs != null && timeMs < 0) return null
            val pressure = if (row.length() > 3 && !row.isNull(3)) row.optDouble(3).toFloat() else null
            if (pressure != null && (!pressure.isFinite() || pressure !in 0f..1f)) return null
            samples.add(Sample(Point(x.toFloat(), y.toFloat()), timeMs, pressure))
        }
        return try {
            Stroke(id, tool, samples)
        } catch (e: Exception) {
            null
        }
    }

    /**
     * Rebuilds the page-wide ordered stroke history from all restored
     * annotations: sort by (order, id) so the replay is deterministic even
     * when several annotations contribute strokes.
     */
    fun mergeStrokes(parts: List<Restore.Ok>): Sheet? {
        val seen = hashSetOf<String>()
        val collected = mutableListOf<Pair<Int, Stroke>>()
        for (part in parts) {
            for ((order, stroke) in part.strokes) {
                if (!seen.add(stroke.id)) return null
                collected.add(order to stroke)
            }
        }
        val history = collected
            .sortedWith(compareBy({ it.first }, { it.second.id }))
            .map { it.second }
        return try {
            Sheet(history, emptyList(), emptySet())
        } catch (e: Exception) {
            null
        }
    }
}
