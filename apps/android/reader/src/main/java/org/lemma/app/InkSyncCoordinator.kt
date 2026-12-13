package org.lemma.app

import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import org.json.JSONArray
import org.json.JSONObject
import org.lemma.hardwarelab.Block
import org.lemma.hardwarelab.PageKey

/**
 * P1.2-D1 v2 native synchronization coordinator.
 *
 * Android owns ALL durable sync state (in [InkSyncStore]) and this state
 * machine; the WebView is only a stateless transport. The coordinator runs
 * entirely on the store's single worker thread, so freeze/send/acknowledge
 * are naturally serialized per store.
 *
 * Flow per page with local work: freeze immutable ops (one store transaction)
 * → mark in-flight → transport submit → on response, apply the ack (one store
 * transaction; only `applied` advances the base) → drain again for newer
 * local edits. Restore: fetch the complete remote page → validate whole →
 * apply to a clean page only, fenced by the local revision captured when the
 * fetch started. Conflicts are preserved and visible; nothing is merged or
 * rebased automatically.
 */
internal class InkSyncCoordinator(
    private val store: InkSyncStoreApi,
    private val executor: java.util.concurrent.Executor,
    private val transport: Transport,
    private val onStatus: (page: String?, state: String, message: String?) -> Unit,
    private val log: (String) -> Unit,
) {

    /** The stateless WebView transport: native-prepared requests out, responses in. */
    internal interface Transport {
        fun submitOps(reqId: String, requestJson: String)
        fun fetchPage(reqId: String, queryJson: String)
    }

    @Volatile private var enabled = false

    /** reqId → page being restored, with the local revision the fetch was fenced against. */
    private val restores = ConcurrentHashMap<String, Pair<PageKey, Long>>()
    /** reqId → accumulated restore chunks. */
    private val restoreChunks = ConcurrentHashMap<String, MutableList<JSONArray>>()

    fun setEnabled(value: Boolean) {
        enabled = value
        if (value) {
            executor.execute {
                // A previous process may have died with ops marked in-flight;
                // no response can still arrive for them after a restart.
                store.resetInflight()
                drainLocked()
            }
        }
    }

    fun onPageAccepted(key: PageKey, pageBlocks: List<Block>) {
        // Block geometry is persisted with the ink at capture time; the
        // coordinator only needs the page identity here.
        if (!enabled) return
        executor.execute {
            if (store.pageNeedsRestore(key)) {
                val reqId = UUID.randomUUID().toString()
                restores[reqId] = key to store.localRevision(key)
                restoreChunks[reqId] = mutableListOf()
                transport.fetchPage(
                    reqId,
                    JSONObject()
                        .put("documentId", key.document)
                        .put("revisionId", key.revision)
                        .put("layoutId", key.layout)
                        .put("pageId", key.page)
                        .toString(),
                )
                onStatus(key.page, "syncing", "Fetching remote annotations…")
            }
            drainLocked()
        }
    }

    fun onPageLeft(key: PageKey) {
        // Nothing to clear: all durable state lives in the store.
    }

    /** Explicit retry control from the UI: reset failed ops of the current page and re-drain. */
    fun onRetry(key: PageKey) {
        if (!enabled) return
        executor.execute {
            store.resetFailedOps(key)
            if (store.pageNeedsRestore(key)) {
                val reqId = UUID.randomUUID().toString()
                restores[reqId] = key to store.localRevision(key)
                restoreChunks[reqId] = mutableListOf()
                transport.fetchPage(
                    reqId,
                    JSONObject()
                        .put("documentId", key.document)
                        .put("revisionId", key.revision)
                        .put("layoutId", key.layout)
                        .put("pageId", key.page)
                        .toString(),
                )
            }
            drainLocked()
        }
    }

    /** Transport response for a submit or fetch request (web → native). */
    fun onTransportResponse(reqId: String, ok: Boolean, body: String?) {
        if (!enabled) return
        executor.execute {
            val restore = restores[reqId]
            if (restore != null) {
                handleFetchResponse(reqId, restore, ok, body)
            } else if (store.opsInFlight(reqId).isNotEmpty()) {
                if (ok && body != null) {
                    val results = try {
                        store.applyAck(reqId, body, System.currentTimeMillis())
                    } catch (e: org.json.JSONException) {
                        log("Malformed sync ack for $reqId: ${e.message}")
                        val failed = store.transportFailed(reqId, "malformed ack")
                        if (failed.any { it.second }) {
                            onStatus(null, "error", "Synchronization failed after repeated attempts; use Retry.")
                        } else {
                            onStatus(null, "error", "Synchronization received an unreadable server response; will retry.")
                        }
                        drainLocked()
                        return@execute
                    }
                    for (r in results) {
                        if (r.applied) onStatus(null, "synced", "Annotations synchronized.")
                        else onStatus(null, "conflict", "Server refused an operation (${r.outcome}); both versions are preserved.")
                    }
                    // A response that is missing or malformed for some ops of this
                    // request must not strand them in-flight forever: send them
                    // back to pending so the next drain replays them verbatim.
                    if (store.opsInFlight(reqId).isNotEmpty()) {
                        val failed = store.transportFailed(reqId, "missing or malformed ack")
                        for ((_, nowFailed) in failed) {
                            if (nowFailed) onStatus(null, "error", "Synchronization failed after repeated attempts; use Retry.")
                        }
                    }
                } else {
                    val failed = store.transportFailed(reqId, "transport")
                    for ((_, nowFailed) in failed) {
                        if (nowFailed) onStatus(null, "error", "Synchronization failed after repeated attempts; use Retry.")
                    }
                }
            }
            // Unknown reqIds (stale responses after a restart or navigation) are ignored:
            // the frozen ops stay pending and are re-sent with a fresh reqId.
            drainLocked()
        }
    }

    private fun handleFetchResponse(reqId: String, restore: Pair<PageKey, Long>, ok: Boolean, body: String?) {
        val (key, expectedRev) = restore
        if (!ok || body == null) {
            restores.remove(reqId)
            restoreChunks.remove(reqId)
            onStatus(key.page, "error", "Could not fetch remote annotations.")
            return
        }
        // Chunked transfer: {transferId, index, count, annotations:[...]}; the whole
        // transfer is validated before anything is applied.
        val envelope = try {
            JSONObject(body)
        } catch (e: org.json.JSONException) {
            log("Malformed restore payload for ${key.page} ($reqId): ${e.message}")
            restores.remove(reqId)
            restoreChunks.remove(reqId)
            onStatus(key.page, "error", "Remote page response was malformed JSON.")
            return
        }
        val count = envelope.optInt("count", 1)
        val index = envelope.optInt("index", 0)
        val annotations = envelope.optJSONArray("annotations") ?: JSONArray()
        if (envelope.toString().length > MAX_RESTORE_CHUNK_BYTES || count > MAX_TRANSFER_CHUNKS) {
            restores.remove(reqId)
            restoreChunks.remove(reqId)
            onStatus(key.page, "error", "Remote page transfer exceeds the size limit.")
            return
        }
        // The channel preserves order; anything else is a malformed transfer.
        val chunks = restoreChunks.getOrPut(reqId) { mutableListOf() }
        if (index != chunks.size || count < 1) {
            restores.remove(reqId)
            restoreChunks.remove(reqId)
            onStatus(key.page, "error", "Remote page transfer chunks are out of order.")
            return
        }
        chunks.add(annotations)
        if (chunks.size < count) return
        restores.remove(reqId)
        restoreChunks.remove(reqId)
        val all = JSONArray()
        for (chunk in chunks) for (i in 0 until chunk.length()) all.put(chunk.get(i))
        when (val result = store.applyRestore(key, all.toString(), expectedRev, System.currentTimeMillis())) {
            is RestoreResult.Applied -> onStatus(key.page, "synced", "Remote annotations restored.")
            is RestoreResult.Conflict -> onStatus(key.page, "conflict", result.reason)
            is RestoreResult.Refused -> onStatus(key.page, "error", result.reason)
        }
    }

    /** Freezes and sends pending operations for every page with local work. */
    private fun drainLocked() {
        if (!enabled) return
        for (key in store.allPagesWithWork()) {
            val err = store.pageSyncError(key)
            if (err != null) {
                onStatus(key.page, "error", err)
                continue
            }
            store.freezeOps(key, MAX_OPS_PER_BATCH, System.currentTimeMillis())
            val pending = store.pendingOpsFor(key)
            if (pending.isEmpty()) continue
            val reqId = UUID.randomUUID().toString()
            val ops = JSONArray()
            for (op in pending) ops.put(JSONObject(op.requestJson))
            store.markInFlight(pending.map { it.opId }, reqId)
            log("Submitting ${pending.size} frozen ink operation(s) for ${key.page} as $reqId")
            transport.submitOps(reqId, JSONObject().put("ops", ops).toString())
            onStatus(key.page, "syncing", "Uploading annotations…")
        }
    }

    companion object {
        const val MAX_OPS_PER_BATCH = 32
        const val MAX_RESTORE_CHUNK_BYTES = 160 * 1024
        const val MAX_TRANSFER_CHUNKS = 64
    }
}
