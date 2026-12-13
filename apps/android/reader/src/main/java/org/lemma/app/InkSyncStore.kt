package org.lemma.app

import android.content.ContentValues
import android.database.sqlite.SQLiteDatabase
import java.io.File
import java.util.UUID
import java.util.concurrent.Executor
import java.util.concurrent.atomic.AtomicLong
import org.json.JSONArray
import org.json.JSONObject
import org.lemma.hardwarelab.Block
import org.lemma.hardwarelab.Bounds
import org.lemma.hardwarelab.PageKey
import org.lemma.hardwarelab.Sheet
import org.lemma.hardwarelab.SheetCodec

/**
 * P1.2-D1 v2 authoritative native annotation store (approach A).
 *
 * One SQLite database per (origin, account) scope — in production under the
 * ISOLATED `filesDir/ink-sync/<sha256(origin)>/<sha256(accountId)>/annotations.db`
 * tree (InkScope.syncAccountDir), outside the legacy `ink/` logout-wipe tree,
 * so experimental pending data survives enable → disable → logout — holds
 * everything the client must recover on its own:
 *
 *  - `pages`: the lossless original ink (SheetCodec format 3, including ONYX
 *    source points), a per-page local revision, and a visible sync error;
 *  - `annotations`: stable annotation identities with their anchor, last
 *    acknowledged server sequence (`base_seq`), tombstone flag, dirty flag and
 *    content signature;
 *  - `ops`: frozen, immutable synchronization operations. An operation is
 *    inserted in the SAME transaction that observes the local state it
 *    describes, and only then may it be transported; retries resend the stored
 *    bytes verbatim.
 *
 * Capture, Clear, acknowledgement and restore are each ONE SQLite
 * transaction, so there is no crash window between "ink durable" and "sync
 * obligation durable" (invariants I1, I2, I4, I5, I6). Legacy PageStore JSON
 * files are imported non-destructively on first open and are never deleted.
 *
 * All methods of [InkSyncStoreApi] are synchronous and MUST run on the
 * store's single worker thread (the coordinator and the capture path both
 * enqueue there), which is what makes each transaction single-writer.
 */
internal data class AnnotationState(
    val annotationId: String,
    val anchor: String,
    val baseSeq: Long,
    val deleted: Boolean,
    val dirty: Boolean,
    val signature: String,
    val createdAtMs: Long,
    val state: String,
)

internal data class FrozenOp(
    val opId: String,
    val requestJson: String,
)

internal data class CommitOutcome(
    val revision: Long,
    /** Non-null when the page cannot be expressed within the transport limits. */
    val syncError: String?,
)

internal data class AckResult(
    val opId: String,
    val outcome: String,
    val applied: Boolean,
)

internal sealed interface RestoreResult {
    data class Applied(val revision: Long) : RestoreResult
    data class Conflict(val reason: String) : RestoreResult
    data class Refused(val reason: String) : RestoreResult
}

/** Transaction-granular store surface the sync coordinator drives. */
internal interface InkSyncStoreApi {
    fun loadSheet(key: PageKey): Sheet?
    fun localRevision(key: PageKey): Long
    fun commitPage(key: PageKey, snapshot: Sheet.Snapshot, blocks: List<Block>, nowMs: Long): CommitOutcome
    fun clearPage(key: PageKey, nowMs: Long)
    fun annotations(key: PageKey): List<AnnotationState>
    fun pageSyncError(key: PageKey): String?
    /** Clean = nothing dirty and no pending/in-flight/failed operations: a restore may replace it. */
    fun pageIsClean(key: PageKey): Boolean
    fun allPagesWithWork(): List<PageKey>
    fun pageNeedsRestore(key: PageKey): Boolean
    fun freezeOps(key: PageKey, maxOps: Int, nowMs: Long): List<FrozenOp>
    fun pendingOpsFor(key: PageKey): List<FrozenOp>
    fun resetInflight()
    fun markInFlight(opIds: List<String>, reqId: String)
    fun opsInFlight(reqId: String): List<String>
    fun applyAck(reqId: String, acksJson: String, nowMs: Long): List<AckResult>
    /** Transport-level failure: the frozen ops go back to pending; bounded attempts. */
    fun transportFailed(reqId: String, reason: String): List<Pair<String, Boolean>> // opId, nowFailed
    fun resetFailedOps(key: PageKey)
    fun applyRestore(key: PageKey, annotationsJson: String, expectedLocalRev: Long, nowMs: Long): RestoreResult
    fun close()
}

internal class InkSyncStore private constructor(
    val scopeDir: File,
    private val db: SQLiteDatabase,
    val executor: Executor,
    private val toMain: (Runnable) -> Unit,
    private val onCommitFailed: ((PageKey, Exception) -> Unit)? = null,
) : InkSyncStoreApi {

    private val revisionCounter = AtomicLong(0)

    companion object {
        const val SCHEMA_VERSION = 1
        const val DB_NAME = "annotations.db"
        /** Bounded transport retries before an operation is marked failed (explicit retry resets). */
        const val MAX_OP_ATTEMPTS = 5

        private const val SCHEMA = """
            CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS pages(
              document_id TEXT NOT NULL, revision_id TEXT NOT NULL,
              layout_id TEXT NOT NULL, page_id TEXT NOT NULL,
              sheet_json TEXT NOT NULL, local_rev INTEGER NOT NULL DEFAULT 1,
              sync_error TEXT,
              blocks_json TEXT NOT NULL DEFAULT '[]',
              PRIMARY KEY(document_id, revision_id, layout_id, page_id)
            );
            CREATE TABLE IF NOT EXISTS annotations(
              annotation_id TEXT PRIMARY KEY,
              document_id TEXT NOT NULL, revision_id TEXT NOT NULL,
              layout_id TEXT NOT NULL, page_id TEXT NOT NULL,
              anchor TEXT NOT NULL,
              base_seq INTEGER NOT NULL DEFAULT 0,
              deleted INTEGER NOT NULL DEFAULT 0,
              dirty INTEGER NOT NULL DEFAULT 1,
              signature TEXT NOT NULL DEFAULT '',
              frozen_signature TEXT NOT NULL DEFAULT '',
              created_at_ms INTEGER NOT NULL DEFAULT 0,
              state TEXT NOT NULL DEFAULT 'pending'
            );
            CREATE INDEX IF NOT EXISTS annotations_page_idx
              ON annotations(document_id, revision_id, layout_id, page_id, deleted);
            CREATE TABLE IF NOT EXISTS ops(
              op_id TEXT PRIMARY KEY,
              req_id TEXT,
              annotation_id TEXT NOT NULL,
              document_id TEXT NOT NULL, revision_id TEXT NOT NULL,
              layout_id TEXT NOT NULL, page_id TEXT NOT NULL,
              kind TEXT NOT NULL CHECK(kind IN ('put','delete')),
              base_seq INTEGER NOT NULL,
              request_json TEXT NOT NULL,
              frozen_signature TEXT NOT NULL DEFAULT '',
              status TEXT NOT NULL DEFAULT 'pending',
              attempts INTEGER NOT NULL DEFAULT 0,
              outcome TEXT, result_seq INTEGER, reason TEXT, replayed INTEGER,
              created_at_ms INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS ops_status_idx ON ops(status);
            CREATE INDEX IF NOT EXISTS ops_page_idx
              ON ops(document_id, revision_id, layout_id, page_id);
        """

        /**
         * Opens (creating if needed) the scope's store at `scopeDir/annotations.db`
         * (production: the isolated `ink-sync` tree via InkScope.syncAccountDir,
         * OUTSIDE the legacy `ink/` logout-wipe tree), applies the schema and
         * imports any legacy PageStore JSON files from [legacyDir] (production:
         * the legacy account dir) non-destructively: each file is decoded,
         * inserted in one transaction, re-read and verified; the original file
         * is never modified or deleted. When [legacyDir] is null, [scopeDir]
         * itself is scanned (test convenience).
         */
        fun open(
            scopeDir: File,
            origin: String,
            accountId: String,
            executor: Executor,
            toMain: (Runnable) -> Unit,
            legacyDir: File? = null,
            onCommitFailed: ((PageKey, Exception) -> Unit)? = null,
        ): InkSyncStore {
            scopeDir.mkdirs()
            val db = SQLiteDatabase.openOrCreateDatabase(File(scopeDir, DB_NAME), null)
            // journal_mode returns a row, so it must go through rawQuery, not execSQL.
            db.rawQuery("PRAGMA journal_mode=WAL", null).use { it.moveToFirst() }
            db.execSQL("PRAGMA foreign_keys=ON")
            db.beginTransaction()
            try {
                for (statement in SCHEMA.trimIndent().split(";")) {
                    if (statement.isNotBlank()) db.execSQL(statement)
                }
                putMeta(db, "schema_version", SCHEMA_VERSION.toString())
                putMeta(db, "origin", origin)
                putMeta(db, "account_id", accountId)
                db.setTransactionSuccessful()
            } finally {
                db.endTransaction()
            }
            val store = InkSyncStore(scopeDir, db, executor, toMain, onCommitFailed)
            store.migrateLegacy(legacyDir ?: scopeDir)
            return store
        }

        private fun putMeta(db: SQLiteDatabase, k: String, v: String) {
            val values = ContentValues().apply { put("k", k); put("v", v) }
            db.insertWithOnConflict("meta", null, values, SQLiteDatabase.CONFLICT_REPLACE)
        }
    }

    // ---- legacy PageStore migration -------------------------------------------

    /**
     * Imports P1.2-C PageStore files (`<doc>_<rev>_<layout>_<page>.json`) from
     * [legacyDir] into `pages`. Idempotent: a page row that already exists is
     * left alone and the file is kept. The original file is only ever read,
     * never removed, so the pre-migration durable copy survives even if the
     * import is interrupted. [legacyDir] may live outside the store's own
     * directory (production: legacy `ink/` tree vs isolated `ink-sync/` tree).
     */
    private fun migrateLegacy(legacyDir: File) {
        val files = legacyDir.listFiles { f -> f.isFile && f.name.endsWith(".json") } ?: return
        for (file in files) {
            val parts = file.name.removeSuffix(".json").split("_")
            if (parts.size != 4) continue
            val key = try {
                PageKey(parts[0], parts[1], parts[2], parts[3])
            } catch (e: Exception) {
                continue
            }
            if (pageRow(key) != null) continue
            try {
                val sheet = SheetCodec.decode(key, file.readText(Charsets.UTF_8))
                db.beginTransaction()
                try {
                    insertPageRow(key, SheetCodec.encode(key, Sheet.Snapshot(sheet)), 1)
                    // Durably verify: re-read the row and decode it back.
                    val row = pageRow(key) ?: throw IllegalStateException("migrated page row missing")
                    val decoded = SheetCodec.decode(key, row)
                    if (decoded.strokes.size != sheet.strokes.size) {
                        throw IllegalStateException("migrated page did not verify")
                    }
                    db.setTransactionSuccessful()
                } finally {
                    db.endTransaction()
                }
            } catch (e: Exception) {
                // The original file is untouched; a later open retries the import.
                android.util.Log.w("InkSyncStore", "legacy import failed for ${file.name}: $e")
            }
        }
    }

    // ---- capture-path async API (mirrors PageStore's off-main pattern) -------

    /** Enqueues a durable capture commit; returns a monotonic logging revision immediately. */
    fun submit(key: PageKey, snapshot: Sheet.Snapshot, blocks: List<Block>): Long {
        val revision = revisionCounter.incrementAndGet()
        executor.execute {
            try {
                commitPage(key, snapshot, blocks, System.currentTimeMillis())
            } catch (e: Exception) {
                android.util.Log.e("InkSyncStore", "commit failed for ${key.page}", e)
                toMain(Runnable { onCommitFailed?.invoke(key, e) })
            }
        }
        return revision
    }

    fun loadAsync(key: PageKey, complete: (Result<Sheet>) -> Unit) {
        executor.execute {
            val result = runCatching {
                val raw = pageRow(key)
                if (raw == null) Sheet() else SheetCodec.decode(key, raw)
            }
            toMain(Runnable { complete(result) })
        }
    }

    // ---- InkSyncStoreApi (all on the worker thread) ---------------------------

    override fun loadSheet(key: PageKey): Sheet? {
        val json = pageRow(key) ?: return null
        return runCatching { SheetCodec.decode(key, json) }.getOrNull()
    }

    override fun localRevision(key: PageKey): Long = pageRowRev(key)

    override fun commitPage(
        key: PageKey,
        snapshot: Sheet.Snapshot,
        blocks: List<Block>,
        nowMs: Long,
    ): CommitOutcome {
        val sheetJson = SheetCodec.encode(key, snapshot)
        db.beginTransaction()
        try {
            val rev = pageRowRev(key) + 1
            val known = activeAnchors(key)
            // The block map is captured WITH the ink, so a later freeze never
            // depends on the coordinator still holding this page's geometry.
            val blocksJson = JSONArray().also { arr ->
                for (b in blocks) {
                    arr.put(JSONObject().put("id", b.id).put("bounds", JSONArray(listOf(
                        b.bounds.left.toDouble(), b.bounds.top.toDouble(),
                        b.bounds.right.toDouble(), b.bounds.bottom.toDouble(),
                    ))))
                }
            }.toString()
            when (val built = InkAnnotationCodec.build(snapshot, blocks, known, nowMs)) {
                is InkAnnotationCodec.Build.Ok -> {
                    upsertPage(key, sheetJson, rev, null, blocksJson)
                    for (group in built.groups) {
                        upsertAnnotationFromGroup(key, group, nowMs)
                    }
                    db.setTransactionSuccessful()
                    return CommitOutcome(rev, null)
                }
                is InkAnnotationCodec.Build.Invalid -> {
                    // The ink is durable; only the synchronization of this page
                    // is refused, visibly, never truncated.
                    upsertPage(key, sheetJson, rev, built.reason, blocksJson)
                    db.setTransactionSuccessful()
                    return CommitOutcome(rev, built.reason)
                }
            }
        } finally {
            db.endTransaction()
        }
    }

    override fun clearPage(key: PageKey, nowMs: Long) {
        db.beginTransaction()
        try {
            val rev = pageRowRev(key) + 1
            upsertPage(key, SheetCodec.encode(key, Sheet()), rev, null, pageRowBlocksJson(key))
            // Durable deletion intent: every active annotation of the page is
            // tombstoned in the same transaction that clears the sheet, so a
            // crash between Clear and the sheet wipe cannot lose the obligation.
            // The signature is blanked so an in-flight put's acknowledgement can
            // never be mistaken for "the tombstone is current" (dirty survives).
            db.execSQL(
                "UPDATE annotations SET deleted=1, dirty=1, state='pending', signature='' " +
                    "WHERE document_id=? AND revision_id=? AND layout_id=? AND page_id=? AND deleted=0",
                arrayOf(key.document, key.revision, key.layout, key.page),
            )
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    override fun annotations(key: PageKey): List<AnnotationState> {
        val rows = query(
            "SELECT annotation_id, anchor, base_seq, deleted, dirty, signature, created_at_ms, state " +
                "FROM annotations WHERE document_id=? AND revision_id=? AND layout_id=? AND page_id=?",
            arrayOf(key.document, key.revision, key.layout, key.page),
        )
        return rows.map {
            AnnotationState(
                it.getString(0), it.getString(1), it.getLong(2), it.getLong(3) == 1L,
                it.getLong(4) == 1L, it.getString(5), it.getLong(6), it.getString(7),
            )
        }
    }

    override fun pageSyncError(key: PageKey): String? = pageRowError(key)

    override fun pageIsClean(key: PageKey): Boolean {
        val dirty = query(
            "SELECT COUNT(*) FROM annotations WHERE document_id=? AND revision_id=? AND layout_id=? AND page_id=? AND dirty=1",
            arrayOf(key.document, key.revision, key.layout, key.page),
        ).firstOrNull()?.getLong(0) ?: 0
        val openOps = query(
            "SELECT COUNT(*) FROM ops WHERE document_id=? AND revision_id=? AND layout_id=? AND page_id=? AND status IN ('pending','inflight','failed')",
            arrayOf(key.document, key.revision, key.layout, key.page),
        ).firstOrNull()?.getLong(0) ?: 0
        return dirty == 0L && openOps == 0L
    }

    override fun allPagesWithWork(): List<PageKey> {
        val rows = query(
            "SELECT DISTINCT p.document_id, p.revision_id, p.layout_id, p.page_id FROM pages p " +
                "LEFT JOIN annotations a ON a.document_id=p.document_id AND a.revision_id=p.revision_id AND a.layout_id=p.layout_id AND a.page_id=p.page_id AND a.dirty=1 " +
                "LEFT JOIN ops o ON o.document_id=p.document_id AND o.revision_id=p.revision_id AND o.layout_id=p.layout_id AND o.page_id=p.page_id AND o.status IN ('pending','inflight','failed') " +
                "WHERE a.annotation_id IS NOT NULL OR o.op_id IS NOT NULL OR p.sync_error IS NOT NULL",
            emptyArray(),
        )
        return rows.map { pageKeyOf(it.getString(0), it.getString(1), it.getString(2), it.getString(3)) }
    }

    /**
     * Freezes pending operations for one page in a single transaction. At most
     * one operation per annotation is ever unresolved: an annotation with a
     * pending/in-flight op is skipped, and its newer local content stays
     * recoverable in `pages` until the earlier op is acknowledged and the next
     * one is frozen against the new base. Conflicted annotations are never
     * auto-retried. Returns the frozen, immutable request JSON per op.
     */
    override fun freezeOps(key: PageKey, maxOps: Int, nowMs: Long): List<FrozenOp> {
        val frozen = mutableListOf<FrozenOp>()
        db.beginTransaction()
        try {
            val sheet = loadSheet(key)
            val blocks = pageRowBlocks(key)
            val known = activeAnchors(key)
            val built = if (sheet != null) {
                InkAnnotationCodec.build(Sheet.Snapshot(sheet), blocks, known, nowMs)
            } else {
                InkAnnotationCodec.Build.Invalid("page not loaded")
            }
            val groupsByAnchor = when (built) {
                is InkAnnotationCodec.Build.Ok -> built.groups.associateBy { it.anchor }
                is InkAnnotationCodec.Build.Invalid -> {
                    upsertPageError(key, built.reason)
                    db.setTransactionSuccessful()
                    return emptyList()
                }
            }
            val anns = annotations(key)
            for (ann in anns) {
                if (frozen.size >= maxOps) break
                if (!ann.dirty || ann.state == "conflict") continue
                if (hasOpenOp(ann.annotationId)) continue
                if (ann.deleted && ann.baseSeq == 0L) {
                    // Never reached the server and no in-flight op: the local
                    // tombstone alone prevents resurrection; nothing to send.
                    setAnnotationDirty(ann.annotationId, false)
                    continue
                }
                val opId = UUID.randomUUID().toString()
                val request = if (ann.deleted) {
                    JSONObject()
                        .put("opId", opId)
                        .put("kind", "delete")
                        .put("documentId", key.document)
                        .put("revisionId", key.revision)
                        .put("layoutId", key.layout)
                        .put("pageId", key.page)
                        .put("annotationId", ann.annotationId)
                        .put("baseSeq", ann.baseSeq)
                        .put("deletedAtMs", nowMs.coerceAtLeast(0L))
                } else {
                    val group = groupsByAnchor[ann.anchor] ?: continue
                    JSONObject()
                        .put("opId", opId)
                        .put("kind", "put")
                        .put("documentId", key.document)
                        .put("revisionId", key.revision)
                        .put("layoutId", key.layout)
                        .put("pageId", key.page)
                        .put("annotationId", ann.annotationId)
                        .put("baseSeq", ann.baseSeq)
                        .put("payload", JSONObject(group.payloadJson))
                }
                insertOp(key, opId, ann.annotationId, request, ann.signature, nowMs)
                frozen.add(FrozenOp(opId, request.toString()))
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
        return frozen
    }

    override fun pageNeedsRestore(key: PageKey): Boolean {
        if (pageRow(key) == null) return true
        if (!pageIsClean(key)) return false
        val annotations = query(
            "SELECT COUNT(*) FROM annotations WHERE document_id=? AND revision_id=? AND layout_id=? AND page_id=?",
            arrayOf(key.document, key.revision, key.layout, key.page),
        ).firstOrNull()?.getLong(0) ?: 0
        val ops = query(
            "SELECT COUNT(*) FROM ops WHERE document_id=? AND revision_id=? AND layout_id=? AND page_id=?",
            arrayOf(key.document, key.revision, key.layout, key.page),
        ).firstOrNull()?.getLong(0) ?: 0
        // A clean page with no annotations and no recorded ops was never
        // synchronized: a fresh client must fetch the remote page.
        return annotations == 0L && ops == 0L
    }

    override fun pendingOpsFor(key: PageKey): List<FrozenOp> = query(
        "SELECT op_id, request_json FROM ops WHERE document_id=? AND revision_id=? AND layout_id=? AND page_id=? AND status='pending' ORDER BY created_at_ms",
        arrayOf(key.document, key.revision, key.layout, key.page),
    ).map { FrozenOp(it.getString(0), it.getString(1)) }

    override fun resetInflight() {
        db.beginTransaction()
        try {
            val values = ContentValues().apply {
                put("status", "pending")
                put("req_id", null as String?)
            }
            db.update("ops", values, "status='inflight'", null)
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    override fun markInFlight(opIds: List<String>, reqId: String) {
        db.beginTransaction()
        try {
            for (opId in opIds) {
                val values = ContentValues().apply {
                    put("status", "inflight")
                    put("req_id", reqId)
                }
                db.update("ops", values, "op_id=? AND status='pending'", arrayOf(opId))
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    override fun opsInFlight(reqId: String): List<String> =
        query("SELECT op_id FROM ops WHERE req_id=? AND status='inflight'", arrayOf(reqId))
            .map { it.getString(0) }

    /**
     * Applies server acknowledgements in one transaction. An ack is accepted
     * only when its opId belongs to this transport request, its annotationId
     * matches the persisted op, and the outcome is one of the contract's
     * verdicts. Only `applied` advances the acknowledged base; a replayed
     * refusal stays a refusal. An ack never clears a newer unsynchronized edit:
     * the dirty flag is cleared only when the frozen content is still current.
     */
    override fun applyAck(reqId: String, acksJson: String, nowMs: Long): List<AckResult> {
        val results = mutableListOf<AckResult>()
        val acks = JSONObject(acksJson).optJSONArray("acks") ?: JSONArray()
        db.beginTransaction()
        try {
            val inflight = opsInFlight(reqId).toSet()
            for (i in 0 until acks.length()) {
                val ack = acks.getJSONObject(i)
                val opId = ack.optString("opId")
                if (opId !in inflight) continue
                val op = opRow(opId) ?: continue
                if (ack.optString("annotationId") != op.annotationId) continue
                val outcome = ack.optString("outcome")
                if (outcome !in listOf("applied", "stale", "rejected")) continue
                val seq = ack.optLong("seq", 0).coerceAtLeast(0)
                val reason = if (ack.isNull("reason")) null else ack.optString("reason")
                val replayed = if (ack.optBoolean("replayed")) 1 else 0

                val values = ContentValues().apply {
                    put("status", "acked")
                    put("outcome", outcome)
                    put("result_seq", seq)
                    put("reason", reason)
                    put("replayed", replayed)
                }
                db.update("ops", values, "op_id=?", arrayOf(opId))

                val applied = outcome == "applied"
                if (applied) {
                    val annValues = ContentValues().apply {
                        put("base_seq", seq)
                    }
                    db.update("annotations", annValues, "annotation_id=?", arrayOf(op.annotationId))
                }
                // Clear dirty only when the acknowledged content is still the
                // current local content (a newer edit stays dirty).
                val ann = annotationRow(op.annotationId) ?: continue
                val stillCurrent = ann.signature == op.frozenSignature
                when {
                    outcome != "applied" -> setAnnotationState(op.annotationId, "conflict", ann.dirty)
                    op.kind == "delete" -> setAnnotationClean(op.annotationId, true)
                    stillCurrent -> setAnnotationClean(op.annotationId, false)
                    else -> Unit // newer local edit: stays dirty, next op gets the new base
                }
                results.add(AckResult(opId, outcome, applied))
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
        return results
    }

    override fun transportFailed(reqId: String, reason: String): List<Pair<String, Boolean>> {
        val out = mutableListOf<Pair<String, Boolean>>()
        db.beginTransaction()
        try {
            val rows = query(
                "SELECT op_id, attempts FROM ops WHERE req_id=? AND status='inflight'",
                arrayOf(reqId),
            )
            for (row in rows) {
                val opId = row.getString(0)
                val attempts = row.getLong(1) + 1
                val failed = attempts >= MAX_OP_ATTEMPTS
                val values = ContentValues().apply {
                    put("status", if (failed) "failed" else "pending")
                    put("req_id", null as String?)
                    put("attempts", attempts)
                    put("reason", reason.take(200))
                }
                db.update("ops", values, "op_id=?", arrayOf(opId))
                out.add(opId to failed)
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
        return out
    }

    override fun resetFailedOps(key: PageKey) {
        db.beginTransaction()
        try {
            val values = ContentValues().apply {
                put("status", "pending")
                put("attempts", 0)
                put("reason", null as String?)
            }
            db.update(
                "ops", values,
                "document_id=? AND revision_id=? AND layout_id=? AND page_id=? AND status='failed'",
                arrayOf(key.document, key.revision, key.layout, key.page),
            )
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    /**
     * Applies a complete, validated remote page to a CLEAN local page, in one
     * transaction. Refused when the local page changed while the fetch was in
     * flight (fencing by local revision) or when any local work is open, so a
     * restore can never erase unsynchronized ink. A complete empty remote
     * page is valid and clears previously acknowledged local ink.
     */
    override fun applyRestore(
        key: PageKey,
        annotationsJson: String,
        expectedLocalRev: Long,
        nowMs: Long,
    ): RestoreResult {
        if (localRevision(key) != expectedLocalRev || !pageIsClean(key)) {
            return RestoreResult.Conflict("Local ink changed while the remote page was being fetched.")
        }
        val rows = JSONArray(annotationsJson)
        if (rows.length() > InkAnnotationCodec.MAX_PAGE_ANNOTATIONS) {
            return RestoreResult.Refused("Remote page carries ${rows.length()} annotations, more than the limit.")
        }
        val parts = mutableListOf<InkAnnotationCodec.Restore.Ok>()
        val parsed = mutableListOf<Triple<String, Long, Pair<Boolean, JSONObject?>>>()
        for (i in 0 until rows.length()) {
            val row = rows.getJSONObject(i)
            val id = row.optString("id")
            val seq = row.optLong("seq", 0)
            val deleted = row.optBoolean("deleted")
            val payload = if (row.isNull("payload")) null else row.optJSONObject("payload")
            if (deleted && payload != null) return RestoreResult.Refused("Tombstone $id carries a payload.")
            if (!deleted) {
                if (payload == null) return RestoreResult.Refused("Annotation $id carries no payload.")
                val anchor = InkAnnotationCodec.anchorKey(payload)
                    ?: return RestoreResult.Refused("Annotation $id carries no usable anchor.")
                when (val r = InkAnnotationCodec.restoreStrokes(id, payload)) {
                    is InkAnnotationCodec.Restore.Ok -> parts.add(r)
                    is InkAnnotationCodec.Restore.Invalid -> return RestoreResult.Refused(r.reason)
                }
                parsed.add(Triple(id, seq, false to payload))
            } else {
                parsed.add(Triple(id, seq, true to null))
            }
        }
        val sheet = InkAnnotationCodec.mergeStrokes(parts) ?: return RestoreResult.Refused("Restored strokes do not form a valid page history.")

        db.beginTransaction()
        try {
            val rev = pageRowRev(key) + 1
            upsertPage(key, SheetCodec.encode(key, Sheet.Snapshot(sheet)), rev, null, pageRowBlocksJson(key))
            db.delete(
                "ops",
                "document_id=? AND revision_id=? AND layout_id=? AND page_id=?",
                arrayOf(key.document, key.revision, key.layout, key.page),
            )
            db.delete(
                "annotations",
                "document_id=? AND revision_id=? AND layout_id=? AND page_id=?",
                arrayOf(key.document, key.revision, key.layout, key.page),
            )
            for ((id, seq, deletedAndPayload) in parsed) {
                val (deleted, payload) = deletedAndPayload
                val anchor = payload?.let { InkAnnotationCodec.anchorKey(it) } ?: pageAnchorOf(rows, id)
                val signature = payload?.let { InkAnnotationCodec.signatureOfPayload(it) } ?: ""
                val values = ContentValues().apply {
                    put("annotation_id", id)
                    put("document_id", key.document)
                    put("revision_id", key.revision)
                    put("layout_id", key.layout)
                    put("page_id", key.page)
                    put("anchor", anchor)
                    put("base_seq", seq)
                    put("deleted", if (deleted) 1 else 0)
                    put("dirty", 0)
                    put("signature", signature)
                    put("created_at_ms", payload?.optLong("createdAtMs", 0) ?: 0)
                    put("state", "synced")
                }
                db.insert("annotations", null, values)
            }
            db.setTransactionSuccessful()
            return RestoreResult.Applied(rev)
        } finally {
            db.endTransaction()
        }
    }

    override fun close() {
        runCatching { db.close() }
    }

    // ---- internals --------------------------------------------------------------

    private fun pageAnchorOf(rows: JSONArray, id: String): String = "page"

    /** One materialized result row; typed accessors below. */
    private class Row(private val values: Array<Any?>) {
        fun getString(i: Int): String = values[i] as? String ?: (values[i]?.toString() ?: "")
        fun getLong(i: Int): Long = (values[i] as? Number)?.toLong() ?: 0L
        fun isNull(i: Int): Boolean = values[i] == null
    }

    private fun query(sql: String, args: Array<String>): List<Row> {
        val out = mutableListOf<Row>()
        db.rawQuery(sql, args).use { c ->
            val n = c.columnCount
            while (c.moveToNext()) {
                val values = arrayOfNulls<Any?>(n)
                for (i in 0 until n) {
                    values[i] = when (c.getType(i)) {
                        android.database.Cursor.FIELD_TYPE_INTEGER -> c.getLong(i)
                        android.database.Cursor.FIELD_TYPE_FLOAT -> c.getDouble(i)
                        android.database.Cursor.FIELD_TYPE_STRING -> c.getString(i)
                        else -> null
                    }
                }
                out.add(Row(values))
            }
        }
        return out
    }

    private fun pageRow(key: PageKey): String? = query(
        "SELECT sheet_json FROM pages WHERE document_id=? AND revision_id=? AND layout_id=? AND page_id=?",
        arrayOf(key.document, key.revision, key.layout, key.page),
    ).firstOrNull()?.getString(0)

    private fun pageRowRev(key: PageKey): Long = query(
        "SELECT local_rev FROM pages WHERE document_id=? AND revision_id=? AND layout_id=? AND page_id=?",
        arrayOf(key.document, key.revision, key.layout, key.page),
    ).firstOrNull()?.getLong(0) ?: 0

    private fun pageRowError(key: PageKey): String? = query(
        "SELECT sync_error FROM pages WHERE document_id=? AND revision_id=? AND layout_id=? AND page_id=?",
        arrayOf(key.document, key.revision, key.layout, key.page),
    ).firstOrNull()?.let { if (it.isNull(0)) null else it.getString(0) }

    private fun insertPageRow(key: PageKey, sheetJson: String, rev: Long, blocksJson: String = "[]") {
        val values = ContentValues().apply {
            put("document_id", key.document)
            put("revision_id", key.revision)
            put("layout_id", key.layout)
            put("page_id", key.page)
            put("sheet_json", sheetJson)
            put("local_rev", rev)
            put("blocks_json", blocksJson)
        }
        db.insert("pages", null, values)
    }

    private fun upsertPage(key: PageKey, sheetJson: String, rev: Long, syncError: String?, blocksJson: String = "[]") {
        val values = ContentValues().apply {
            put("sheet_json", sheetJson)
            put("local_rev", rev)
            put("sync_error", syncError)
            put("blocks_json", blocksJson)
        }
        val updated = db.update(
            "pages", values,
            "document_id=? AND revision_id=? AND layout_id=? AND page_id=?",
            arrayOf(key.document, key.revision, key.layout, key.page),
        )
        if (updated == 0) {
            insertPageRow(key, sheetJson, rev, blocksJson)
            if (syncError != null) upsertPageError(key, syncError)
        }
    }

    /** Raw stored block map, preserved across Clear/restore. */
    private fun pageRowBlocksJson(key: PageKey): String = query(
        "SELECT blocks_json FROM pages WHERE document_id=? AND revision_id=? AND layout_id=? AND page_id=?",
        arrayOf(key.document, key.revision, key.layout, key.page),
    ).firstOrNull()?.getString(0) ?: "[]"

    /** The block map captured with the page's ink; [] for legacy imports. */
    private fun pageRowBlocks(key: PageKey): List<Block> {
        val json = pageRowBlocksJson(key)
        val arr = JSONArray(json)
        val out = mutableListOf<Block>()
        for (i in 0 until arr.length()) {
            val entry = arr.optJSONObject(i)
                ?: throw IllegalStateException("corrupt blocks_json entry at index $i for ${key.page}")
            val bounds = entry.optJSONArray("bounds")
                ?: throw IllegalStateException("corrupt blocks_json bounds at index $i for ${key.page}")
            if (bounds.length() != 4) {
                throw IllegalStateException("corrupt blocks_json bounds length at index $i for ${key.page}")
            }
            out.add(Block(
                entry.getString("id"),
                "",
                Bounds(
                    bounds.getDouble(0).toFloat(), bounds.getDouble(1).toFloat(),
                    bounds.getDouble(2).toFloat(), bounds.getDouble(3).toFloat(),
                ),
            ))
        }
        return out
    }

    private fun upsertPageError(key: PageKey, error: String) {
        val values = ContentValues().apply { put("sync_error", error) }
        db.update(
            "pages", values,
            "document_id=? AND revision_id=? AND layout_id=? AND page_id=?",
            arrayOf(key.document, key.revision, key.layout, key.page),
        )
    }

    private fun activeAnchors(key: PageKey): Map<String, InkAnnotationCodec.Known> = query(
        "SELECT anchor, annotation_id, created_at_ms FROM annotations " +
            "WHERE document_id=? AND revision_id=? AND layout_id=? AND page_id=? AND deleted=0",
        arrayOf(key.document, key.revision, key.layout, key.page),
    ).associate { it.getString(0) to InkAnnotationCodec.Known(it.getString(1), it.getLong(2)) }

    private fun upsertAnnotationFromGroup(key: PageKey, group: InkAnnotationCodec.Group, nowMs: Long) {
        val existing = query(
            "SELECT annotation_id, signature, created_at_ms, state FROM annotations " +
                "WHERE document_id=? AND revision_id=? AND layout_id=? AND page_id=? AND anchor=? AND deleted=0",
            arrayOf(key.document, key.revision, key.layout, key.page, group.anchor),
        ).firstOrNull()
        val payload = JSONObject(group.payloadJson)
        if (existing == null) {
            val values = ContentValues().apply {
                put("annotation_id", UUID.randomUUID().toString())
                put("document_id", key.document)
                put("revision_id", key.revision)
                put("layout_id", key.layout)
                put("page_id", key.page)
                put("anchor", group.anchor)
                put("base_seq", 0)
                put("deleted", 0)
                put("dirty", 1)
                put("signature", group.signature)
                put("created_at_ms", payload.optLong("createdAtMs", nowMs))
                put("state", "pending")
            }
            db.insert("annotations", null, values)
        } else {
            val id = existing.getString(0)
            val oldSignature = existing.getString(1)
            val createdAt = existing.getLong(2)
            val state = existing.getString(3)
            val dirty = if (oldSignature != group.signature) 1L else queryDirty(id)
            val values = ContentValues().apply {
                put("signature", group.signature)
                put("dirty", dirty)
                if (state == "synced" && dirty == 1L) put("state", "pending")
                put("created_at_ms", createdAt)
            }
            db.update("annotations", values, "annotation_id=?", arrayOf(id))
        }
    }

    private fun queryDirty(annotationId: String): Long = query(
        "SELECT dirty FROM annotations WHERE annotation_id=?", arrayOf(annotationId),
    ).firstOrNull()?.getLong(0) ?: 1

    /**
     * An annotation has an UNRESOLVED operation while any op for it is
     * pending, in-flight or failed. A dependent op (e.g. a delete after a put)
     * must never be frozen while an earlier op for the same annotation is
     * unresolved: a put whose ACK was lost may already be committed remotely,
     * and a delete frozen against the stale base would be refused or, worse,
     * built on a wrong base. The unresolved op is replayed verbatim by the
     * next drain; only its acknowledgement (which advances base_seq) unlocks
     * the dependent freeze against the acknowledged base.
     */
    private fun hasOpenOp(annotationId: String): Boolean = query(
        "SELECT COUNT(*) FROM ops WHERE annotation_id=? AND status IN ('pending','inflight','failed')",
        arrayOf(annotationId),
    ).firstOrNull()?.getLong(0) ?: 0 > 0

    private fun insertOp(
        key: PageKey,
        opId: String,
        annotationId: String,
        request: JSONObject,
        frozenSignature: String,
        nowMs: Long,
    ) {
        val values = ContentValues().apply {
            put("op_id", opId)
            put("annotation_id", annotationId)
            put("document_id", key.document)
            put("revision_id", key.revision)
            put("layout_id", key.layout)
            put("page_id", key.page)
            put("kind", request.optString("kind"))
            put("base_seq", request.optLong("baseSeq", 0))
            put("request_json", request.toString())
            put("status", "pending")
            put("attempts", 0)
            put("created_at_ms", nowMs)
        }
        // frozen_signature is stored via a follow-up update to keep the op row insert simple.
        db.insert("ops", null, values)
        val sig = ContentValues().apply { put("frozen_signature", frozenSignature) }
        db.update("ops", sig, "op_id=?", arrayOf(opId))
    }

    private fun opRow(opId: String): OpRow? = query(
        "SELECT op_id, annotation_id, kind, frozen_signature FROM ops WHERE op_id=?",
        arrayOf(opId),
    ).firstOrNull()?.let {
        OpRow(it.getString(0), it.getString(1), it.getString(2), it.getString(3))
    }

    private fun annotationRow(annotationId: String): AnnotationState? = query(
        "SELECT annotation_id, anchor, base_seq, deleted, dirty, signature, created_at_ms, state FROM annotations WHERE annotation_id=?",
        arrayOf(annotationId),
    ).firstOrNull()?.let {
        AnnotationState(it.getString(0), it.getString(1), it.getLong(2), it.getLong(3) == 1L,
            it.getLong(4) == 1L, it.getString(5), it.getLong(6), it.getString(7))
    }

    private fun setAnnotationDirty(annotationId: String, dirty: Boolean) {
        val values = ContentValues().apply { put("dirty", if (dirty) 1 else 0) }
        db.update("annotations", values, "annotation_id=?", arrayOf(annotationId))
    }

    private fun setAnnotationState(annotationId: String, state: String, dirty: Boolean) {
        val values = ContentValues().apply {
            put("state", state)
            put("dirty", if (dirty) 1 else 0)
        }
        db.update("annotations", values, "annotation_id=?", arrayOf(annotationId))
    }

    private fun setAnnotationClean(annotationId: String, deleted: Boolean) {
        val values = ContentValues().apply {
            put("dirty", 0)
            put("state", "synced")
            if (deleted) put("deleted", 1)
        }
        db.update("annotations", values, "annotation_id=?", arrayOf(annotationId))
    }

    private class OpRow(
        val opId: String,
        val annotationId: String,
        val kind: String,
        val frozenSignature: String,
    )

    private fun pageKeyOf(document: String, revision: String, layout: String, page: String): PageKey =
        PageKey(document, revision, layout, page)
}
