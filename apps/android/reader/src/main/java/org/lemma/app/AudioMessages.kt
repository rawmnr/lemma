package org.lemma.app

import org.json.JSONObject

/**
 * Typed, versioned envelopes for the native audio capture channel (P1.3-B).
 *
 * The channel is a second origin-restricted WebMessageListener port
 * (`window.lemmaAudio`, see [AudioBridge]): the page can only post the small
 * control envelopes below, and the shell answers with capture lifecycle
 * events. Recorded audio never becomes a file the page can read or a URL it
 * can fetch: the shell deletes the temporary recording and hands the bytes to
 * the page as bounded base64 chunks, which the page uploads to the existing
 * transcription endpoint.
 *
 * [parseIn] is the only admission point and rejects anything that is not a
 * well-formed, bounded control message of a known type. Request ids are
 * page-generated operation tokens restricted to `[A-Za-z0-9_-]` so they are
 * safe as a filename suffix and can be echoed verbatim.
 */
internal object AudioMessages {

    const val VERSION = 1

    /** Control envelopes are tiny; anything larger is not a valid request. */
    const val MAX_MESSAGE_BYTES = 512
    const val MAX_REQUEST_ID_CHARS = 64

    /** Request-id alphabet: safe for the temporary recording filename. */
    private val REQUEST_ID = Regex("[A-Za-z0-9_-]{1,$MAX_REQUEST_ID_CHARS}")

    /** Why a capture ended: learner stop or the automatic duration cap. */
    const val REASON_MANUAL = "manual"
    const val REASON_AUTO = "auto"

    /** Failure codes the page maps back onto its voice error states. */
    enum class Code(val wire: String) {
        DENIED("denied"),
        UNSUPPORTED("unsupported"),
        BUSY("busy"),
        FAILED("failed"),
        CANCELLED("cancelled"),
        TOO_LARGE("too_large"),

        /** The reader was not in the foreground when the capture was asked for. */
        INACTIVE("inactive"),
    }

    sealed interface In {
        /** Begin a capture for the operation token [requestId]. */
        data class Start(val requestId: String) : In

        /** Learner stop; the capture is delivered with [REASON_MANUAL]. */
        data class Stop(val requestId: String) : In

        /** Discard the capture for [requestId] (panel close, switch, navigation). */
        data class Cancel(val requestId: String) : In
    }

    sealed interface Out {
        /** The microphone is live; recording has actually started. */
        data class Started(val requestId: String) : Out

        /** One bounded slice of the finished recording, base64-encoded. */
        data class Chunk(val requestId: String, val seq: Int, val data: String) : Out

        /** The capture finished; [bytes] is the total decoded size. */
        data class Ended(
            val requestId: String,
            val mimeType: String,
            val durationMs: Long,
            val bytes: Int,
            val reason: String,
        ) : Out

        /** The capture produced nothing; [code] says why. */
        data class Failed(val requestId: String, val code: Code) : Out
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
        if (raw.length > MAX_MESSAGE_BYTES) throw Reject("message exceeds $MAX_MESSAGE_BYTES chars")
        val root = try {
            JSONObject(raw)
        } catch (e: Exception) {
            throw Reject("not a JSON object: ${e.message}")
        }
        if (root.optInt("v", -1) != VERSION) throw Reject("unsupported version")
        val requestId = root.optString("requestId")
        if (!REQUEST_ID.matches(requestId)) throw Reject("invalid requestId")
        return when (root.optString("type")) {
            "start" -> In.Start(requestId)
            "stop" -> In.Stop(requestId)
            "cancel" -> In.Cancel(requestId)
            else -> throw Reject("unknown type '${root.optString("type")}'")
        }
    }

    fun encodeOut(out: Out): String = when (out) {
        is Out.Started -> JSONObject()
            .put("v", VERSION).put("type", "started").put("requestId", out.requestId)
        is Out.Chunk -> JSONObject()
            .put("v", VERSION).put("type", "chunk")
            .put("requestId", out.requestId).put("seq", out.seq).put("data", out.data)
        is Out.Ended -> JSONObject()
            .put("v", VERSION).put("type", "ended")
            .put("requestId", out.requestId)
            .put("mimeType", out.mimeType)
            .put("durationMs", out.durationMs)
            .put("bytes", out.bytes)
            .put("reason", out.reason)
        is Out.Failed -> JSONObject()
            .put("v", VERSION).put("type", "failed")
            .put("requestId", out.requestId).put("code", out.code.wire)
    }.toString()
}
