package org.lemma.app

import org.json.JSONArray
import org.json.JSONObject

/**
 * Typed, versioned envelopes for the narrow reader↔web channel.
 *
 * The channel itself is a single WebMessageListener port (`window.lemmaInk`)
 * injected only into frames whose origin matches the configured server
 * origin. Everything crossing it is one JSON object with `v` and `type`;
 * [parseIn] is the only admission point on the native side and rejects
 * anything that is not a well-formed, bounded message of a known type.
 * There is no unrestricted JavaScript bridge: the web app cannot call
 * native methods, only post these envelopes.
 */
internal object InkMessages {

    const val VERSION = 1

    /** Mirrors the web bridge limit: one page snapshot or restore chunk always fits. */
    const val MAX_MESSAGE_BYTES = 192 * 1024
    const val MAX_BLOCKS = 512
    const val MAX_ID_CHARS = 128
    const val MAX_TEXT_CHARS = 200
    const val MAX_RESTORE_ANNOTATIONS = InkAnnotationSync.MAX_RESTORE_ANNOTATIONS

    /** Ceiling on the mirrored web outbox, so one bridge message always fits. */
    const val MAX_OUTBOX_CHARS = 128 * 1024

    /** Block box is page-normalized [left, top, right, bottom] in 0..1. */
    data class BlockMsg(val id: String, val text: String, val box: List<Double>)

    sealed interface In {

        /** Reading scope: account + immutable document identity. Null account = signed out. */
        data class Hello(val accountId: String?, val documentId: String, val revisionId: String) : In

        /** Current page geometry. `page` is the page element rect in viewport-relative CSS
         *  pixels (getBoundingClientRect, so scroll offsets are already included); `scrollX/Y`
         *  are reported for cross-checks only and are never added again natively. */
        data class Page(
            val layoutId: String,
            val pageId: String,
            val viewportW: Double,
            val viewportH: Double,
            val page: List<Double>,
            val scrollX: Double,
            val scrollY: Double,
            val blocks: List<BlockMsg>,
        ) : In

        /** The reader left the document view. */
        object Leave : In

        /** Explicit user action: erase all ink on the current page. */
        object Clear : In

        /** The Ask panel opened/closed over the page: the native ink overlay must not cover it. */
        data class Panel(val open: Boolean) : In

        /** Explicit sign-out: the scoped local ink is wiped (mirrors browser-storage cleanup). */
        data class Logout(val accountId: String? = null) : In

        /** P1.2-D1: acknowledged server annotations for one exact page identity, as an
         *  identified transfer. Nothing is applied until every chunk of the transfer
         *  arrived, in order, for this page. */
        data class Restore(
            val documentId: String,
            val revisionId: String,
            val layoutId: String,
            val pageId: String,
            val docs: List<RestoreDoc>,
            val transfer: String,
            val index: Int,
            val of: Int,
        ) : In

        /** P1.2-D1: the web app durably queued native snapshot [emitSeq] of this page. */
        data class Synced(
            val accountId: String,
            val documentId: String,
            val revisionId: String,
            val layoutId: String,
            val pageId: String,
            val emitSeq: Long,
        ) : In

        /** P1.2-D1: the server committed everything derived from snapshot [emitSeq]. */
        data class Committed(
            val accountId: String,
            val documentId: String,
            val revisionId: String,
            val layoutId: String,
            val pageId: String,
            val emitSeq: Long,
        ) : In

        /** P1.2-D1: mirrors the web outbox into native storage, so losing browser
         *  storage (server switch, eviction) cannot destroy the only unsent copy. */
        data class OutboxStash(val accountId: String, val json: String) : In

        /** P1.2-D1: asks native for the last mirrored outbox of this account. */
        data class OutboxRequest(val accountId: String) : In
    }

    /** One server-acknowledged annotation payload; parsed by InkAnnotationSync. */
    data class RestoreDoc(val id: String, val payload: JSONObject, val createdAtMs: Long)

    sealed interface Out {

        data class Ready(val onyxAvailable: Boolean) : Out
        data class PageAccepted(val page: String) : Out
        data class Selection(val blocks: List<String>, val strokes: Int) : Out
        data class InkState(val enabled: Boolean, val reason: String?) : Out
        data class Error(val message: String) : Out

        /** P1.2-D1: local annotation payloads of the current page. [complete] is true
         *  only when the shell encoded the whole page, so the receiver never infers a
         *  deletion from a partial snapshot; [emitSeq] is echoed back as `synced`. */
        data class Annotations(
            val documentId: String,
            val revisionId: String,
            val layoutId: String,
            val pageId: String,
            val complete: Boolean,
            val emitSeq: Long,
            val docs: List<Doc>,
        ) : Out

        data class Doc(val id: String, val payload: JSONObject)

        /** P1.2-D1: native applied (or refused) one restore transfer. */
        data class Restored(
            val documentId: String,
            val revisionId: String,
            val layoutId: String,
            val pageId: String,
            val transfer: String,
            val accepted: Boolean,
            val reason: String?,
        ) : Out

        data class OutboxStashed(val ok: Boolean) : Out

        /** The mirrored outbox of one account, or null when native has none. */
        data class Outbox(val json: String?) : Out
    }

    private class Reject(message: String) : Exception(message)

    fun parseIn(raw: String): Result<In> = try {
        Result.success(parse(raw))
    } catch (e: Reject) {
        Result.failure(IllegalArgumentException(e.message))
    } catch (e: Exception) {
        Result.failure(e)
    }

    private fun parse(raw: String): In {
        if (raw.isEmpty()) throw Reject("empty message")
        if (raw.length > MAX_MESSAGE_BYTES) throw Reject("message exceeds $MAX_MESSAGE_BYTES bytes")
        val root = try {
            JSONObject(raw)
        } catch (e: Exception) {
            throw Reject("not a JSON object: ${e.message}")
        }
        if (root.optInt("v", -1) != VERSION) throw Reject("unsupported version")
        return when (root.optString("type")) {
            "hello" -> parseHello(root)
            "page" -> parsePage(root)
            "leave" -> In.Leave
            "clear" -> In.Clear
            "panel" -> In.Panel(root.optBoolean("open", false))
            "logout" -> In.Logout(if (root.isNull("accountId")) null else id(root, "accountId"))
            "restore" -> parseRestore(root)
            "synced" -> parseSynced(root)
            "committed" -> parseCommitted(root)
            "outboxStash" -> In.OutboxStash(id(root, "accountId"), text(root, "json", MAX_OUTBOX_CHARS))
            "outboxRequest" -> In.OutboxRequest(id(root, "accountId"))
            else -> throw Reject("unknown type '${root.optString("type")}'")
        }
    }

    /** Bounded, typed restore envelope: unknown shapes never reach the engine. */
    private fun parseRestore(root: JSONObject): In {
        val array = root.optJSONArray("annotations") ?: throw Reject("annotations missing")
        if (array.length() > MAX_RESTORE_ANNOTATIONS) {
            throw Reject("more than $MAX_RESTORE_ANNOTATIONS annotations in one chunk")
        }
        val docs = (0 until array.length()).map { index ->
            val entry = array.optJSONObject(index) ?: throw Reject("annotation $index is not an object")
            val payload = entry.optJSONObject("payload")
                ?: throw Reject("annotation $index has no payload")
            if (payload.optInt("version", -1) != InkAnnotationSync.VERSION) {
                throw Reject("annotation $index has an unsupported version")
            }
            val strokes = payload.optJSONArray("strokes") ?: throw Reject("annotation $index has no strokes")
            if (strokes.length() > InkAnnotationSync.MAX_STROKES_PER_ANNOTATION) {
                throw Reject("annotation $index has too many strokes")
            }
            RestoreDoc(
                id(entry, "id"),
                payload,
                payload.optLong("createdAtMs", 0L).coerceAtLeast(0L),
            )
        }
        val transfer = id(root, "transfer")
        val index = root.optInt("index", -1)
        val of = root.optInt("of", -1)
        if (of < 1 || of > InkRestoreTransfer.MAX_CHUNKS) throw Reject("restore chunk count $of is out of range")
        if (index < 1 || index > of) throw Reject("restore chunk index $index is out of range")
        if (root.optBoolean("last", false) != (index == of)) throw Reject("restore chunk $index of $of is inconsistent")
        return In.Restore(
            id(root, "documentId"),
            id(root, "revisionId"),
            id(root, "layoutId"),
            id(root, "pageId"),
            docs,
            transfer,
            index,
            of,
        )
    }

    /** One fence envelope: account + exact page identity + the snapshot number. */
    private fun parseCommitted(root: JSONObject): In {
        val emitSeq = root.optLong("emitSeq", -1L)
        if (emitSeq < 0) throw Reject("emitSeq missing or negative")
        return In.Committed(
            id(root, "accountId"),
            id(root, "documentId"),
            id(root, "revisionId"),
            id(root, "layoutId"),
            id(root, "pageId"),
            emitSeq,
        )
    }

    /** Bounded confirmation envelope: echoes back the snapshot number it accepted. */
    private fun parseSynced(root: JSONObject): In {
        val emitSeq = root.optLong("emitSeq", -1L)
        if (emitSeq < 0) throw Reject("emitSeq missing or negative")
        return In.Synced(
            id(root, "accountId"),
            id(root, "documentId"),
            id(root, "revisionId"),
            id(root, "layoutId"),
            id(root, "pageId"),
            emitSeq,
        )
    }

    private fun id(root: JSONObject, field: String): String {
        val value = root.optString(field)
        if (value.isBlank()) throw Reject("field '$field' missing or blank")
        if (value.length > MAX_ID_CHARS) throw Reject("field '$field' longer than $MAX_ID_CHARS chars")
        if (value.any { it < ' ' }) throw Reject("field '$field' contains control characters")
        return value
    }

    /** Bounded opaque text field (the mirrored outbox). */
    private fun text(root: JSONObject, field: String, limit: Int): String {
        val value = root.optString(field)
        if (value.length > limit) throw Reject("field '$field' exceeds $limit chars")
        return value
    }

    private fun number(root: JSONObject, field: String): Double {
        val value = root.optDouble(field)
        if (!value.isFinite()) throw Reject("field '$field' missing or non-finite")
        return value
    }

    private fun rect(root: JSONObject, field: String, normalized: Boolean): List<Double> {
        val array = root.optJSONArray(field) ?: throw Reject("field '$field' missing")
        if (array.length() != 4) throw Reject("field '$field' must have 4 numbers")
        val values = (0 until 4).map { index ->
            val v = array.optDouble(index)
            if (!v.isFinite()) throw Reject("field '$field' has a non-finite entry")
            v
        }
        val (l, t, r, b) = values
        if (r <= l || b <= t) throw Reject("field '$field' is empty or unordered")
        if (normalized && (l < 0.0 || t < 0.0 || r > 1.0 || b > 1.0)) {
            throw Reject("field '$field' is not page-normalized (0..1)")
        }
        return values
    }

    private fun parseHello(root: JSONObject): In {
        val accountId = if (root.isNull("accountId")) null else id(root, "accountId")
        return In.Hello(accountId, id(root, "documentId"), id(root, "revisionId"))
    }

    private fun parsePage(root: JSONObject): In {
        val layoutId = id(root, "layoutId")
        val pageId = id(root, "pageId")
        val w = number(root, "viewportW")
        val h = number(root, "viewportH")
        if (w <= 0.0 || h <= 0.0) throw Reject("viewport must be positive")
        val page = rect(root, "page", normalized = false)
        val sx = number(root, "scrollX")
        val sy = number(root, "scrollY")
        val array = root.optJSONArray("blocks") ?: throw Reject("blocks missing")
        if (array.length() > MAX_BLOCKS) throw Reject("more than $MAX_BLOCKS blocks")
        val blocks = (0 until array.length()).map { index ->
            val entry = array.optJSONObject(index) ?: throw Reject("block $index is not an object")
            BlockMsg(id(entry, "id"), entry.optString("text").take(MAX_TEXT_CHARS), rect(entry, "box", normalized = true))
        }
        return In.Page(layoutId, pageId, w, h, page, sx, sy, blocks)
    }

    fun encodeOut(out: Out): String = when (out) {
        is Out.Ready -> JSONObject()
            .put("v", VERSION).put("type", "ready").put("onyxAvailable", out.onyxAvailable)
        is Out.PageAccepted -> JSONObject()
            .put("v", VERSION).put("type", "pageAccepted").put("page", out.page)
        is Out.Selection -> JSONObject()
            .put("v", VERSION).put("type", "selection")
            .put("blocks", JSONArray(out.blocks)).put("strokes", out.strokes)
        is Out.InkState -> JSONObject()
            .put("v", VERSION).put("type", "inkState")
            .put("enabled", out.enabled)
            .put("reason", out.reason ?: JSONObject.NULL)
        is Out.Error -> JSONObject()
            .put("v", VERSION).put("type", "error").put("message", out.message.take(500))
        is Out.Restored -> JSONObject()
            .put("v", VERSION).put("type", "restored")
            .put("documentId", out.documentId).put("revisionId", out.revisionId)
            .put("layoutId", out.layoutId).put("pageId", out.pageId)
            .put("transfer", out.transfer)
            .put("accepted", out.accepted)
            .put("reason", out.reason ?: JSONObject.NULL)
        is Out.OutboxStashed -> JSONObject()
            .put("v", VERSION).put("type", "outboxStashed").put("ok", out.ok)
        is Out.Outbox -> JSONObject()
            .put("v", VERSION).put("type", "outbox").put("json", out.json ?: JSONObject.NULL)
        is Out.Annotations -> JSONObject()
            .put("v", VERSION).put("type", "annotations")
            .put("documentId", out.documentId).put("revisionId", out.revisionId)
            .put("layoutId", out.layoutId).put("pageId", out.pageId)
            .put("complete", out.complete)
            .put("emitSeq", out.emitSeq)
            .put("annotations", JSONArray(out.docs.map { doc ->
                JSONObject().put("id", doc.id).put("payload", doc.payload)
            }))
    }.toString()
}
