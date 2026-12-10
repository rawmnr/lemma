package org.lemma.app

import java.security.MessageDigest
import java.util.UUID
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
 * Identity comes from [InkPageMeta]: an anchor keeps the annotation id it was
 * first published with (so a restored server id is never re-derived into a
 * duplicate), a fresh anchor is derived from
 * (origin, account, document, revision, layout, page, anchor, epoch), and an
 * explicit Clear bumps the epoch so new ink is a new identity. Groups are
 * semantic anchors: pen strokes that resolve to exactly one block form that
 * block's annotation, and unanchored pen strokes plus every eraser stroke form
 * the page annotation. Erasers stay ordinary strokes in the ordered history, so
 * a restoring client replays the same history through the same deterministic
 * erase rule.
 *
 * Every limit is a hard failure, never a silent truncation: a client that cannot
 * express a page within the transport budget must see [Build.Invalid] and keep
 * the device copy, because a clipped snapshot would read as a partial deletion.
 */
internal object InkAnnotationSync {

    const val VERSION = 1

    /** Per-page ceiling on annotation groups: matches the web bridge and one operation batch. */
    const val MAX_PAGE_ANNOTATIONS = 32

    /** Ceiling on one restore message; the web app chunks a page to fit. */
    const val MAX_RESTORE_ANNOTATIONS = 16

    const val MAX_STROKES_PER_ANNOTATION = 256
    const val MAX_SAMPLES_PER_STROKE = 4_096
    const val MAX_SAMPLES_PER_ANNOTATION = 24_000
    const val MAX_ANNOTATION_BYTES = 128 * 1024
    const val MAX_PAGE_SNAPSHOT_BYTES = 192 * 1024

    private val STROKE_ID = Regex("[A-Za-z0-9_-]{1,64}")

    /** One annotation payload, ready to post to the web app. */
    data class Doc(val id: String, val payload: JSONObject)

    /** Outcome of encoding one page: either every annotation, or nothing plus a reason. */
    sealed interface Build {
        data class Ok(val docs: List<Doc>, val meta: InkPageMeta) : Build
        data class Invalid(val reason: String) : Build
    }

    /** Outcome of rebuilding a page from server payloads: all-or-nothing. */
    sealed interface Restore {
        data class Ok(val sheet: Sheet, val meta: InkPageMeta) : Restore
        data class Invalid(val reason: String) : Restore
    }

    /** Stable annotation id for one anchor of one page identity and epoch. */
    fun annotationId(
        origin: String,
        accountId: String,
        page: PageKey,
        anchor: String,
        epoch: Long,
    ): String {
        val raw = listOf(
            "lemma-ink", VERSION.toString(), origin, accountId,
            page.document, page.revision, page.layout, page.page, anchor, epoch.toString(),
        ).joinToString("|")
        return UUID.nameUUIDFromBytes(raw.toByteArray(Charsets.UTF_8)).toString()
    }

    fun pageAnchor(): String = "page"

    fun blockAnchor(blockId: String): String = "block:$blockId"

    /** Anchor key of an encoded payload, or null when the payload carries no usable anchor. */
    fun anchorKey(payload: JSONObject): String? {
        val anchor = payload.optJSONObject("anchor") ?: return null
        return when (anchor.optString("kind")) {
            "page" -> pageAnchor()
            "block" -> anchor.optString("blockId").takeIf { it.isNotEmpty() }?.let(::blockAnchor)
            else -> null
        }
    }

    /**
     * Groups the sheet's ordered history by semantic anchor and encodes every
     * group as one bounded payload. Anchors already published for this page are
     * always included, even when they now hold no stroke: an emptied anchor must
     * stay an empty payload, because a snapshot that merely omits it would be
     * read as an explicit deletion.
     */
    fun build(
        page: PageKey,
        accountId: String,
        origin: String,
        snapshot: Sheet.Snapshot,
        blocks: List<Block>,
        meta: InkPageMeta,
        nowMs: Long,
    ): Build {
        val groups = linkedMapOf<String, MutableList<Stroke>>()
        for (stroke in snapshot.strokes) {
            groups.getOrPut(anchorOf(stroke, blocks), ::mutableListOf).add(stroke)
        }
        for (anchor in meta.anchors.keys) {
            groups.getOrPut(anchor, ::mutableListOf)
        }
        if (groups.size > MAX_PAGE_ANNOTATIONS) {
            return Build.Invalid(
                "This page spans ${groups.size} annotations, more than the $MAX_PAGE_ANNOTATIONS one page can synchronize.",
            )
        }

        val order = snapshot.strokes.withIndex().associate { it.value.id to it.index }
        val content = linkedMapOf<String, String>()
        for ((anchor, strokes) in groups) {
            when (val encoded = contentOf(anchor, strokes, order)) {
                is Content.Encoded -> content[anchor] = encoded.json
                is Content.Failed -> return Build.Invalid(encoded.reason)
            }
        }
        val signature = signatureOf(content)
        val createdAtMs = if (meta.createdAtMs > 0) meta.createdAtMs else nowMs.coerceAtLeast(0L)
        val unchanged = signature == meta.signature && meta.updatedAtMs > 0
        val updatedAtMs = if (unchanged) meta.updatedAtMs else maxOf(nowMs.coerceAtLeast(0L), createdAtMs)

        val docs = mutableListOf<Doc>()
        var total = 0
        for ((anchor, json) in content) {
            val id = meta.anchors[anchor]
                ?: annotationId(origin, accountId, page, anchor, meta.epoch)
            val payload = JSONObject(json)
                .put("createdAtMs", createdAtMs)
                .put("updatedAtMs", updatedAtMs)
            val size = payload.toString().length
            if (size > MAX_ANNOTATION_BYTES) {
                return Build.Invalid(
                    "Annotation '$anchor' is $size bytes, more than the $MAX_ANNOTATION_BYTES byte limit.",
                )
            }
            total += size
            docs.add(Doc(id, payload))
        }
        if (total > MAX_PAGE_SNAPSHOT_BYTES) {
            return Build.Invalid(
                "This page is $total bytes of ink, more than the $MAX_PAGE_SNAPSHOT_BYTES byte bridge limit.",
            )
        }
        return Build.Ok(
            docs,
            meta.copy(
                createdAtMs = createdAtMs,
                updatedAtMs = updatedAtMs,
                signature = signature,
                emitSeq = meta.emitSeq + 1,
                anchors = docs.associate { doc -> (anchorKey(doc.payload) ?: pageAnchor()) to doc.id },
            ),
        )
    }

    /**
     * Encodes one annotation group, or fails: an invalid stroke id, an
     * over-long stroke/sample list or a non-finite sample is a refusal, never a
     * silently shorter payload.
     */
    private fun contentOf(
        anchor: String,
        strokes: List<Stroke>,
        order: Map<String, Int>,
    ): Content {
        if (strokes.size > MAX_STROKES_PER_ANNOTATION) {
            return Content.Failed(
                "Annotation '$anchor' has ${strokes.size} strokes, more than the $MAX_STROKES_PER_ANNOTATION limit.",
            )
        }
        val encoded = JSONArray()
        var samples = 0
        val ids = hashSetOf<String>()
        for (stroke in strokes) {
            if (!STROKE_ID.matches(stroke.id)) {
                return Content.Failed("Stroke id '${stroke.id.take(24)}' is not a valid annotation stroke id.")
            }
            if (!ids.add(stroke.id)) {
                return Content.Failed("Stroke '${stroke.id}' appears twice in one annotation.")
            }
            if (stroke.samples.size > MAX_SAMPLES_PER_STROKE) {
                return Content.Failed(
                    "Stroke '${stroke.id}' has ${stroke.samples.size} samples, more than the $MAX_SAMPLES_PER_STROKE limit.",
                )
            }
            samples += stroke.samples.size
            if (samples > MAX_SAMPLES_PER_ANNOTATION) {
                return Content.Failed(
                    "Annotation '$anchor' exceeds the $MAX_SAMPLES_PER_ANNOTATION sample limit.",
                )
            }
            val row = JSONArray()
            for (sample in stroke.samples) {
                row.put(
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
                    // Page-history position: erasing is order-dependent, so a
                    // restoring client replays strokes by this index.
                    .put("order", order[stroke.id] ?: 0)
                    .put("samples", row),
            )
        }
        val anchorJson = if (anchor == pageAnchor()) {
            JSONObject().put("kind", "page")
        } else {
            JSONObject().put("kind", "block").put("blockId", anchor.removePrefix("block:"))
        }
        return Content.Encoded(
            JSONObject()
                .put("version", VERSION)
                .put("anchor", anchorJson)
                .put("strokes", encoded)
                .toString(),
        )
    }

    private sealed interface Content {
        data class Encoded(val json: String) : Content
        data class Failed(val reason: String) : Content
    }

    /** Content fingerprint: anchors plus strokes only, so timestamps never make a page "changed". */
    private fun signatureOf(content: Map<String, String>): String {
        val digest = MessageDigest.getInstance("SHA-256")
        for (anchor in content.keys.sorted()) {
            digest.update(anchor.toByteArray(Charsets.UTF_8))
            digest.update(0)
            digest.update(content.getValue(anchor).toByteArray(Charsets.UTF_8))
            digest.update(0)
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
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

    /**
     * Rebuilds an engine sheet from server-acknowledged payloads, oldest first.
     * Malformed input is refused as a whole ([Restore.Invalid]) rather than
     * partially applied: a page that lost one annotation is a page whose next
     * snapshot would delete it.
     */
    fun restore(docs: List<InkMessages.RestoreDoc>, meta: InkPageMeta, nowMs: Long): Restore {
        if (docs.size > MAX_PAGE_ANNOTATIONS) {
            return Restore.Invalid("Restore carried ${docs.size} annotations, more than $MAX_PAGE_ANNOTATIONS.")
        }
        val collected = mutableListOf<Pair<Int, Stroke>>()
        val anchors = LinkedHashMap<String, String>()
        val seen = hashSetOf<String>()
        var earliest = 0L
        for (doc in docs) {
            val anchor = anchorKey(doc.payload)
                ?: return Restore.Invalid("Annotation ${doc.id} carries no usable anchor.")
            anchors[anchor] = doc.id
            val strokes = doc.payload.optJSONArray("strokes")
                ?: return Restore.Invalid("Annotation ${doc.id} carries no strokes array.")
            if (strokes.length() > MAX_STROKES_PER_ANNOTATION) {
                return Restore.Invalid("Annotation ${doc.id} carries more than $MAX_STROKES_PER_ANNOTATION strokes.")
            }
            for (index in 0 until strokes.length()) {
                val entry = strokes.optJSONObject(index)
                    ?: return Restore.Invalid("Annotation ${doc.id} stroke $index is not an object.")
                val stroke = stroke(entry)
                    ?: return Restore.Invalid("Annotation ${doc.id} stroke $index is not a valid stroke.")
                if (!seen.add(stroke.id)) {
                    return Restore.Invalid("Stroke '${stroke.id}' appears in more than one annotation.")
                }
                val order = entry.optInt("order", index).coerceAtLeast(0)
                collected.add(order to stroke)
            }
            if (doc.createdAtMs > 0) {
                earliest = if (earliest == 0L) doc.createdAtMs else minOf(earliest, doc.createdAtMs)
            }
        }
        if (collected.isEmpty()) {
            // A complete, empty transfer is a real page state: the server holds no
            // annotation for it. It is applied so a clean cached page can be
            // reconciled with a remote deletion instead of resurrecting its ink.
            val emptyAt = if (earliest > 0) earliest else nowMs.coerceAtLeast(0L)
            return Restore.Ok(
                Sheet(),
                meta.copy(anchors = anchors, createdAtMs = emptyAt, updatedAtMs = emptyAt, signature = ""),
            )
        }
        val history = collected
            .sortedWith(compareBy({ it.first }, { it.second.id }))
            .map { it.second }
        val sheet = try {
            Sheet(history, emptyList(), emptySet())
        } catch (e: Exception) {
            return Restore.Invalid("Restored strokes do not form a valid page: ${e.message}")
        }
        val createdAtMs = if (earliest > 0) earliest else nowMs.coerceAtLeast(0L)
        return Restore.Ok(
            sheet,
            meta.copy(
                anchors = anchors,
                createdAtMs = createdAtMs,
                updatedAtMs = createdAtMs,
                signature = "",
            ),
        )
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
        if (rows.length() > MAX_SAMPLES_PER_STROKE) return null
        val samples = mutableListOf<Sample>()
        for (index in 0 until rows.length()) {
            val row = rows.optJSONArray(index) ?: return null
            if (row.length() < 2) return null
            val x = row.optDouble(0)
            val y = row.optDouble(1)
            if (!x.isFinite() || !y.isFinite() || x !in 0.0..1.0 || y !in 0.0..1.0) return null
            val timeMs = if (row.length() > 2 && !row.isNull(2)) row.optLong(2) else null
            val pressure = if (row.length() > 3 && !row.isNull(3)) row.optDouble(3).toFloat() else null
            if (pressure != null && (!pressure.isFinite() || pressure !in 0f..1f)) return null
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
