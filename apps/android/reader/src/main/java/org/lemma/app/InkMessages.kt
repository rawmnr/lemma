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
    const val MAX_MESSAGE_BYTES = 256 * 1024
    const val MAX_BLOCKS = 512
    const val MAX_ID_CHARS = 128
    const val MAX_TEXT_CHARS = 200
    // P1.2-D2: caps for the selection snapshot, mirrored by the web decoder
    // (apps/web/src/inkBridge.ts) and the contract (packages/contracts/src/ask.ts).
    const val MAX_SNAPSHOT_STROKES = 64
    const val MAX_SNAPSHOT_BLOCKS = 8
    const val MAX_SNAPSHOT_BYTES = 128 * 1024

    /** Block box is page-normalized [left, top, right, bottom] in 0..1. */
    data class BlockMsg(val id: String, val text: String, val box: List<Double>)

    /** P1.2-D2: sanitized immutable page identity of the selected ink. */
    data class SnapshotPageKey(val document: String, val revision: String, val layout: String, val page: String)

    /**
     * P1.2-D2: one selected original stroke, page-normalized samples as
     * [x, y, timeMs|null, pressure|null] rows (same shape as the P1.2-D1
     * annotation codec; view-pixel source points are never included).
     */
    data class SnapshotStroke(val id: String, val tool: String, val order: Int, val samples: JSONArray)

    /**
     * P1.2-D2: bounded immutable snapshot of the selected strokes, carried by
     * the selection event so the web app can attach it to one contextual Ask.
     * The content signature is computed by the web app over the canonical JSON
     * (identical on web and server), not natively.
     */
    data class SelectionSnapshot(
        val pageKey: SnapshotPageKey,
        val blocks: List<String>,
        val strokes: List<SnapshotStroke>,
    )

    sealed interface In {

        /**
         * Reading scope: account + immutable document identity. Null account = signed out.
         * [syncEnabled] is the experimental remote-sync feature flag; when false the native
         * side never issues synchronization requests.
         */
        data class Hello(
            val accountId: String?,
            val documentId: String,
            val revisionId: String,
            val syncEnabled: Boolean = false,
        ) : In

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

        /**
         * P1.2-D2 explicit multi-stroke selection mode. While active, a committed
         * pen stroke is a marquee over previously written ink (never persisted);
         * each marquee accumulates the visible pen strokes it touches into the
         * authoritative native selection, which is posted as a Selection event
         * with the bounded immutable snapshot.
         */
        data class SelectionMode(val active: Boolean) : In

        /**
         * Explicit sign-out: synchronization stops and the scoped ink leaves the
         * visible reader. The durable native data is RETAINED in its origin/account
         * scope (P1.2-D1 v2 disables automatic destructive cleanup).
         */
        data class Logout(val accountId: String? = null) : In

        /**
         * Transport response to a native-issued [Out.SyncRequest]: the server
         * acknowledgement body (`{"acks":[…]}`, or a restore chunk
         * `{"index","count","annotations":[…]}`) when [ok], else a transport
         * failure. [reqId] correlates it; unknown ids are ignored (the frozen
         * operation stays pending and is re-sent under a fresh id).
         */
        data class SyncResponse(val reqId: String, val ok: Boolean, val body: String?) : In

        /** Explicit retry control from the reader UI. */
        object SyncRetry : In
    }

    sealed interface Out {

        data class Ready(val onyxAvailable: Boolean) : Out
        data class PageAccepted(val page: String) : Out
        data class Selection(
            val blocks: List<String>,
            val strokes: Int,
            val snapshot: SelectionSnapshot? = null,
        ) : Out
        data class InkState(val enabled: Boolean, val reason: String?) : Out
        data class Error(val message: String) : Out

        /**
         * Native→web transport request (P1.2-D1 v2): the WebView relays it with the
         * authenticated session and returns the response as [In.SyncResponse].
         * [kind] is `submitOps` (body `{"ops":[…]}`) or `fetchPage` (body the page
         * query); the web side may not choose URLs, methods or headers.
         */
        data class SyncRequest(val reqId: String, val kind: String, val body: String) : Out

        /** Native-owned synchronization status for the reader UI. */
        data class SyncStatus(val page: String?, val state: String, val message: String?) : Out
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
            "selectionMode" -> In.SelectionMode(root.optBoolean("active", false))
            "logout" -> In.Logout(if (root.isNull("accountId")) null else id(root, "accountId"))
            "syncResponse" -> {
                val body = if (root.isNull("body")) null else root.optString("body")
                if (body != null && body.length > MAX_MESSAGE_BYTES) throw Reject("sync response body too large")
                In.SyncResponse(id(root, "reqId"), root.optBoolean("ok", false), body)
            }
            "syncRetry" -> In.SyncRetry
            else -> throw Reject("unknown type '${root.optString("type")}'")
        }
    }

    private fun id(root: JSONObject, field: String): String {
        val value = root.optString(field)
        if (value.isBlank()) throw Reject("field '$field' missing or blank")
        if (value.length > MAX_ID_CHARS) throw Reject("field '$field' longer than $MAX_ID_CHARS chars")
        if (value.any { it < ' ' }) throw Reject("field '$field' contains control characters")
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
        return In.Hello(accountId, id(root, "documentId"), id(root, "revisionId"), root.optBoolean("syncEnabled", false))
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
        is Out.Selection -> {
            val base = JSONObject()
                .put("v", VERSION).put("type", "selection")
                .put("blocks", JSONArray(out.blocks)).put("strokes", out.strokes)
            val snapshot = out.snapshot
            if (snapshot == null) {
                base
            } else {
                // Self-cap: a snapshot that would exceed the budget is dropped
                // whole (never truncated) and the legacy bare form is sent.
                // (put() mutates, so remove the key again on the fallback path.)
                base.put("snapshot", encodeSnapshot(snapshot))
                if (base.toString().length <= MAX_SNAPSHOT_BYTES) {
                    base
                } else {
                    base.remove("snapshot")
                    base
                }
            }
        }
        is Out.InkState -> JSONObject()
            .put("v", VERSION).put("type", "inkState")
            .put("enabled", out.enabled)
            .put("reason", out.reason ?: JSONObject.NULL)
        is Out.Error -> JSONObject()
            .put("v", VERSION).put("type", "error").put("message", out.message.take(500))
        is Out.SyncRequest -> JSONObject()
            .put("v", VERSION).put("type", "syncRequest")
            .put("reqId", out.reqId).put("kind", out.kind).put("body", out.body)
        is Out.SyncStatus -> JSONObject()
            .put("v", VERSION).put("type", "syncStatus")
            .put("page", out.page ?: JSONObject.NULL)
            .put("state", out.state)
            .put("message", out.message ?: JSONObject.NULL)
    }.toString()

    private fun encodeSnapshot(snapshot: SelectionSnapshot): JSONObject = JSONObject()
        .put(
            "pageKey",
            JSONObject()
                .put("documentId", snapshot.pageKey.document)
                .put("revisionId", snapshot.pageKey.revision)
                .put("layoutId", snapshot.pageKey.layout)
                .put("pageId", snapshot.pageKey.page),
        )
        .put("blocks", JSONArray(snapshot.blocks))
        .put(
            "strokes",
            JSONArray().also { array ->
                for (stroke in snapshot.strokes) {
                    array.put(
                        JSONObject()
                            .put("id", stroke.id)
                            .put("tool", stroke.tool)
                            .put("order", stroke.order)
                            .put("samples", stroke.samples),
                    )
                }
            },
        )
}
