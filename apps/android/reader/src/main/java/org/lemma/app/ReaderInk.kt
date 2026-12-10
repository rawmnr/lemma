package org.lemma.app

import android.os.Handler
import android.os.Looper
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import org.lemma.hardwarelab.AtomicPageWriter
import org.lemma.hardwarelab.Backend
import org.lemma.hardwarelab.Block
import org.lemma.hardwarelab.Bounds
import org.lemma.hardwarelab.InkView
import org.lemma.hardwarelab.LabLog
import org.lemma.hardwarelab.PageGeometry
import org.lemma.hardwarelab.PageKey
import org.lemma.hardwarelab.PageStore
import org.lemma.hardwarelab.Point
import org.lemma.hardwarelab.Sheet
import org.lemma.hardwarelab.Stroke
import org.lemma.hardwarelab.Tool
import org.lemma.hardwarelab.select

/**
 * Production-reader ink controller (P1.2-C, experimental).
 *
 * Reuses the Hardware Lab engine unchanged: [Backend]/CaptureSessions own the
 * pen capture-session lifecycle (including the ONYX raw path in the optional
 * build), [PageStore] owns durable persistence, [Sheet] owns immutable stroke
 * history. The controller adds only the production wiring:
 *
 *  - page identity comes from the trusted same-origin web app and is sanitized
 *    into an immutable [PageKey] (document/revision/layout/page);
 *  - every sheet is persisted under `filesDir/ink/<sha256(origin)>/<sha256(account)>`
 *    via [InkScope], so origins and accounts are isolated on disk;
 *  - a page switch persists the old sheet, suspends capture (stale callbacks
 *    are sealed/rejected by the engine) and asynchronously restores the new
 *    one, discarding stale loads with a generation counter;
 *  - committed pen strokes are resolved to semantic block IDs with the engine's
 *    [select] and reported to the web app, which opens the existing Ask panel.
 */
internal class ReaderInk(
    private val filesDir: File,
    private val stage: InkStage,
    private val bridge: InkBridge,
    private val log: LabLog,
    var origin: String,
) {

    private val ink: InkView get() = stage.ink
    private val backend = Backend(log) { }
    private val mainHandler = Handler(Looper.getMainLooper())
    private val executor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "lemma-ink-writer").apply { isDaemon = true }
    }

    private var accountId: String? = null
    private var documentId: String? = null
    private var revisionId: String? = null
    private var store: PageStore? = null

    private var pageKey: PageKey? = null
    private var sheet = Sheet()
    private var dirty = false
    private var blocks: List<Block> = emptyList()
    private var generation = 0L

    // Annotation identity/delivery state, bound to the current (origin, account)
    // scope. A switch closes the ledger, so late workers and delayed acknowledgements
    // of the previous scope can no longer mutate anything (P1.2-D1).
    private var ledger: InkPageLedger? = null

    /** One durable watcher per page: a save of page B never cancels page A's. */
    private val watchers = HashMap<String, () -> Unit>()
    private val restore = InkRestoreTransfer()

    private var resumed = false
    private var focused = false
    private var uiActive = true
    private var panelOpen = false

    companion object {
        // The production reader has no margin column: every stroke resolves by
        // direct intersection with block bounds (marginLeft = 1 disables the
        // lab's margin-note branch).
        const val MARGIN_LEFT = 1f
    }

    /** Requests the ONYX raw path when this build carries the SDK; otherwise Android MotionEvent. */
    fun start() {
        if (org.lemma.hardwarelab.OnyxInk.available) {
            backend.request(Backend.Mode.ONYX)
        }
        bridge.post(InkMessages.Out.Ready(org.lemma.hardwarelab.OnyxInk.available))
    }

    fun onMessage(message: InkMessages.In) {
        when (message) {
            is InkMessages.In.Hello -> onHello(message)
            is InkMessages.In.Page -> onPage(message)
            is InkMessages.In.Leave -> onLeave()
            is InkMessages.In.Clear -> onClear()
            is InkMessages.In.Panel -> onPanel(message.open)
            is InkMessages.In.Logout -> onLogout(message.accountId)
            is InkMessages.In.Restore -> onRestore(message)
            is InkMessages.In.Synced -> onSynced(message)
            is InkMessages.In.Committed -> onCommitted(message)
            is InkMessages.In.OutboxStash -> onOutboxStash(message)
            is InkMessages.In.OutboxRequest -> onOutboxRequest(message)
        }
    }

    private fun onHello(message: InkMessages.In.Hello) {
        if (message.accountId == null) {
            suspendAll("signed out")
            bridge.post(InkMessages.Out.InkState(false, "signed out"))
            return
        }
        if (message.accountId != accountId) {
            persistCurrent()
            suspendPage()
            accountId = message.accountId
            store = PageStore(
                AtomicPageWriter(InkScope.accountDir(filesDir, origin, message.accountId)),
                executor,
                { r -> mainHandler.post(r) },
            )
            ledger?.close()
            ledger = InkPageLedger(
                origin,
                message.accountId,
                AtomicInkMetaWriter(InkScope.metaDir(filesDir, origin, message.accountId)),
            )
            watchers.values.forEach { it() }
            watchers.clear()
            restore.reset()
            log.event("Ink scope set for account ${InkScope.accountDir(filesDir, origin, message.accountId).name} on $origin")
        }
        if (message.documentId != documentId || message.revisionId != revisionId) {
            // New reading anchor: the next page message re-keys persistence.
            persistCurrent()
            suspendPage()
            documentId = message.documentId
            revisionId = message.revisionId
        }
        bridge.post(InkMessages.Out.Ready(org.lemma.hardwarelab.OnyxInk.available))
    }

    private fun onPage(message: InkMessages.In.Page) {
        val document = documentId
        val revision = revisionId
        val scope = accountId
        val currentStore = store
        if (document == null || revision == null || scope == null || currentStore == null) {
            bridge.post(InkMessages.Out.Error("page message before a session (hello) was accepted"))
            return
        }
        val key = InkGeometry.pageKey(document, revision, message.layoutId, message.pageId)
        if (key == null) {
            bridge.post(InkMessages.Out.Error("unusable page identity: ${message.layoutId}/${message.pageId}"))
            return
        }
        if (ink.width <= 0 || ink.height <= 0) {
            bridge.post(InkMessages.Out.Error("ink overlay not laid out yet"))
            return
        }
        val view = Bounds(0f, 0f, ink.width.toFloat(), ink.height.toFloat())
        val geometry = InkGeometry.geometry(
            InkGeometry.cssRect(message.page),
            Point(message.viewportW.toFloat(), message.viewportH.toFloat()),
            view,
        )
        if (geometry == null) {
            bridge.post(InkMessages.Out.Error("page geometry rejected (degenerate rect or viewport)"))
            return
        }
        val newBlocks = InkGeometry.blocks(message.blocks)
        if (newBlocks == null) {
            bridge.post(InkMessages.Out.Error("block list rejected (invalid page-normalized boxes)"))
            return
        }
        val current = pageKey
        if (current == key) {
            if (ink.geometry?.page != geometry.page || blocks != newBlocks) {
                blocks = newBlocks
                ink.geometry = geometry
                backend.updatePage(key, ink, geometry)
                updateEligibility()
                log.event("Page ${key.page} geometry updated: ${newBlocks.size} blocks, page ${geometry.page} in view px; backend ${backend.effective}")
            }
            bridge.post(InkMessages.Out.PageAccepted(key.page))
            return
        }
        switchPage(currentStore, key, geometry, newBlocks)
    }

    private fun switchPage(store: PageStore, key: PageKey, geometry: PageGeometry, newBlocks: List<Block>) {
        persistCurrent()
        // Suspend capture while identity/geometry change; the engine seals the
        // old session so stale vendor callbacks are rejected.
        ink.inputEligible = false
        backend.clearPage(ink)
        ink.geometry = null
        val gen = ++generation
        val name = InkPageMetaStore.name(key)
        val scope = ledger
        val account = accountId
        // The page and its delivery state are read on the writer thread, so a page
        // switch never mixes two generations of the same page.
        executor.execute {
            scope?.meta(name)
            val saved = scope?.meta(name) ?: InkPageMeta()
            mainHandler.post {
                if (gen != generation) return@post
                if (accountId != account || ledger !== scope) return@post
                store.loadAsync(key) { result ->
                    if (gen != generation) {
                        log.event("Stale saved-page load rejected for ${key.page}")
                        return@loadAsync
                    }
                    val loaded = result.getOrElse { error ->
                        log.event("Stored page ${key.page} unreadable (${error.message}); starting empty, durable file untouched")
                        bridge.post(InkMessages.Out.Error("Saved ink for this page could not be read; existing file was not modified."))
                        Sheet()
                    }
                    sheet = loaded
                    dirty = false
                    pageKey = key
                    blocks = newBlocks
                    ink.sheet = loaded
                    ink.geometry = geometry
                    backend.updatePage(key, ink, geometry)
                    updateEligibility()
                    log.event("Page ${key.page} accepted: ${loaded.strokes.size} restored strokes, ${newBlocks.size} blocks, page ${geometry.page} in view px; backend ${backend.effective}")
                    bridge.post(InkMessages.Out.PageAccepted(key.page))
                    bridge.post(InkMessages.Out.InkState(true, "backend=${backend.effective}"))
                    // Repair a lost delivery: a snapshot the web app never took, a
                    // dropped bridge message, a killed process or a durable Clear whose
                    // tombstones never arrived is re-emitted here, including an empty
                    // page. The page is already durable and unchanged content is a
                    // no-op for the outbox, so this can neither invent nor lose ink.
                    if (saved.clearPending || saved.emitSeq > saved.committedEmitSeq || scope?.uncertain(name) == true) {
                        emitAnnotations(key, Sheet.Snapshot(loaded), newBlocks)
                    }
                }
            }
        }
    }

    /**
     * Applies server-acknowledged annotations (P1.2-D1), in chunks. Only for the
     * exact page identity currently open, only when this page holds no local ink,
     * and only when the final chunk arrives: a partial restore is never applied,
     * so a dropped chunk can never look like a shorter (i.e. deleting) page. Ink
     * is never relocated onto another layout identity.
     */
    /**
     * Applies server-acknowledged annotations (P1.2-D1) as an identified transfer.
     * Nothing is applied until every chunk of one transfer arrived, in order, for
     * this exact page identity. A page is reconciled only when this shell holds no
     * unsynchronized ink for it; a dirty page keeps both states and reports the
     * conflict instead of overwriting the learner's ink. Ink is never relocated onto
     * another layout identity, and native tells the web app whether it accepted.
     */
    private fun onRestore(message: InkMessages.In.Restore) {
        val key = pageKey
        val scope = ledger
        if (key == null || scope == null || !scope.usable) return
        if (message.documentId != documentId || message.revisionId != revisionId) return
        val target = InkGeometry.pageKey(
            message.documentId, message.revisionId, message.layoutId, message.pageId,
        ) ?: return
        if (target != key) {
            log.event("Restore ignored for ${message.pageId}: current page is ${key.page}")
            return
        }
        val outcome = restore.offer(target, message.transfer, message.index, message.of, message.docs)
        when (outcome) {
            is InkRestoreTransfer.Result.Pending -> {
                log.event("Restore ${message.transfer} chunk ${outcome.received}/${outcome.of} for ${key.page}")
                return
            }
            is InkRestoreTransfer.Result.Rejected -> {
                log.event("Restore ${message.transfer} for ${key.page} rejected: ${outcome.reason}")
                bridge.post(InkMessages.Out.Error("Server ink was not restored: ${outcome.reason}"))
                bridge.post(
                    InkMessages.Out.Restored(
                        message.documentId, message.revisionId, message.layoutId, message.pageId,
                        message.transfer, accepted = false, reason = outcome.reason,
                    ),
                )
                return
            }
            is InkRestoreTransfer.Result.Complete -> refuseOrApply(target, scope, message, outcome.docs)
        }
    }

    /** A clean page accepts the server copy; a dirty one keeps both states, visibly. */
    private fun refuseOrApply(
        key: PageKey,
        scope: InkPageLedger,
        message: InkMessages.In.Restore,
        docs: List<InkMessages.RestoreDoc>,
    ) {
        val name = InkPageMetaStore.name(key)
        val meta = scope.meta(name)
        val dirtyPage = dirty || scope.uncertain(name) || meta.clearPending ||
            meta.emitSeq > meta.committedEmitSeq || sheet.strokes.isNotEmpty() && !meta.settled
        fun refuse(reason: String) {
            log.event("Restore for ${key.page} not applied: $reason")
            bridge.post(InkMessages.Out.Error("Server ink was not restored: $reason"))
            bridge.post(
                InkMessages.Out.Restored(
                    message.documentId, message.revisionId, message.layoutId, message.pageId,
                    message.transfer, accepted = false, reason = reason,
                ),
            )
        }
        if (dirtyPage) {
            refuse("this page holds ink that is not synchronized yet")
            return
        }
        val result = InkAnnotationSync.restore(docs, meta, System.currentTimeMillis())
        when (result) {
            is InkAnnotationSync.Restore.Invalid -> refuse(result.reason)
            is InkAnnotationSync.Restore.Ok -> {
                sheet = result.sheet
                dirty = true
                ink.sheet = result.sheet
                ink.refreshInk()
                // The server already holds exactly this state, so nothing is owed and
                // nothing is re-emitted: the page is persisted and only then
                // acknowledged, and an accepted empty page really deletes the local ink.
                val settled = result.meta.copy(
                    queuedEmitSeq = result.meta.emitSeq,
                    committedEmitSeq = result.meta.emitSeq,
                    clearPending = false,
                )
                scope.record(name, settled)
                persistMeta(name, "accepted restore")
                val revision = store?.submit(key, Sheet.Snapshot(result.sheet))
                if (revision == null) {
                    refuse("this page has no durable storage yet")
                    return
                }
                dirty = false
                var unsubscribe: (() -> Unit)? = null
                var settledOnce = false
                unsubscribe = store?.observe(key) { state ->
                    if (settledOnce) return@observe
                    val failed = state.failed
                    val durable = state.durableRevision >= revision
                    if (!failed && !durable) return@observe
                    settledOnce = true
                    unsubscribe?.invoke()
                    watchers.remove(name)
                    log.event("Restored ${result.sheet.strokes.size} strokes from the server for ${key.page}")
                    if (failed || !scope.usable) {
                        refuse("the restored page could not be stored on this device")
                        return@observe
                    }
                    bridge.post(
                        InkMessages.Out.Restored(
                            message.documentId, message.revisionId, message.layoutId, message.pageId,
                            message.transfer, accepted = true, reason = null,
                        ),
                    )
                }
                watchers[name] = { unsubscribe?.invoke() }
            }
        }
    }

    /**
     * The web app durably queued snapshot [InkMessages.In.Synced.emitSeq] of one
     * page. Only an acknowledgement for the exact page identity is accepted, and
     * the marker only ever moves forward.
     */
    /**
     * The web app durably queued snapshot [emitSeq] of one page. This is a *local*
     * handoff, not a server commitment: it never permits deleting the device copy.
     * An acknowledgement that is not for this scope, this page identity or a
     * sequence this shell emitted is ignored.
     */
    private fun onSynced(message: InkMessages.In.Synced) {
        val scope = ledger ?: return
        if (!scope.usable || message.accountId != scope.accountId) return
        val key = pageOf(message.documentId, message.revisionId, message.layoutId, message.pageId) ?: return
        val name = InkPageMetaStore.name(key)
        if (!scope.queued(name, message.emitSeq)) {
            log.event("Snapshot ${message.emitSeq} of ${key.page} was not queued: unknown sequence for this scope")
            return
        }
        persistMeta(name, "queued snapshot ${message.emitSeq}")
        log.event("Snapshot ${message.emitSeq} of ${key.page} queued by the web app")
    }

    /** The server committed snapshot [emitSeq]: only now is the device copy redundant. */
    private fun onCommitted(message: InkMessages.In.Committed) {
        val scope = ledger ?: return
        if (!scope.usable || message.accountId != scope.accountId) return
        val key = pageOf(message.documentId, message.revisionId, message.layoutId, message.pageId) ?: return
        val name = InkPageMetaStore.name(key)
        if (!scope.committed(name, message.emitSeq)) {
            log.event("Snapshot ${message.emitSeq} of ${key.page} was not committed: unknown sequence for this scope")
            return
        }
        persistMeta(name, "committed snapshot ${message.emitSeq}")
        log.event("Snapshot ${message.emitSeq} of ${key.page} committed on the server")
    }

    /**
     * Mirrors the web outbox into this account's scope, so browser storage loss
     * (a server switch, eviction) cannot destroy the only unsent operation.
     */
    private fun onOutboxStash(message: InkMessages.In.OutboxStash) {
        val account = accountId
        if (account == null || message.accountId != account) return
        val target = InkScope.outboxFile(filesDir, origin, account)
        executor.execute {
            // AtomicFile discipline: fsync + verified replacement, and a failure keeps
            // the previous mirror instead of deleting the only unsent copy.
            val ok = try {
                target.parentFile?.mkdirs()
                val bytes = message.json.toByteArray(Charsets.UTF_8)
                val atomic = android.util.AtomicFile(target)
                val stream = atomic.startWrite()
                try {
                    stream.write(bytes)
                    stream.fd.sync()
                    atomic.finishWrite(stream)
                    target.exists() && target.length() == bytes.size.toLong()
                } catch (e: Exception) {
                    try {
                        atomic.failWrite(stream)
                    } catch (cleanup: Exception) {
                        if (cleanup !== e) e.addSuppressed(cleanup)
                    }
                    false
                }
            } catch (e: Exception) {
                log.event("Outbox mirror for ${account.take(6)} could not be stored: ${e.message}")
                false
            }
            if (ok) log.event("Outbox mirror for ${account.take(6)}: ${message.json.length} chars stored")
            mainHandler.post { bridge.post(InkMessages.Out.OutboxStashed(ok)) }
        }
    }

    private fun onOutboxRequest(message: InkMessages.In.OutboxRequest) {
        val account = accountId
        if (account == null || message.accountId != account) return
        val source = InkScope.outboxFile(filesDir, origin, account)
        executor.execute {
            val json = try {
                if (source.exists()) source.readText(Charsets.UTF_8) else null
            } catch (e: Exception) {
                log.event("Mirrored outbox unreadable: ${e.message}")
                null
            }
            mainHandler.post { bridge.post(InkMessages.Out.Outbox(json)) }
        }
    }

    /** Page identity of a message, or null when it is malformed or from elsewhere. */
    private fun pageOf(
        document: String,
        revision: String,
        layout: String,
        page: String,
    ): PageKey? {
        if (document != documentId || revision != revisionId) return null
        return InkGeometry.pageKey(document, revision, layout, page)
    }

    private fun onLeave() {
        persistCurrent()
        suspendPage()
    }

    /** The Ask panel is web content inside the WebView, which the native overlay would cover.
     *  While it is open, hide the overlay and suspend capture; strokes are stored
     *  page-normalized and reappear unchanged when the panel closes. */
    private fun onPanel(open: Boolean) {
        panelOpen = open
        ink.visibility = if (open) android.view.View.INVISIBLE else android.view.View.VISIBLE
        updateEligibility()
        log.event("Ask panel ${if (open) "open" else "closed"}: ink overlay ${if (open) "hidden" else "restored"}")
    }

    /** Explicit Clear: the engine drains+seals the active capture session first, so no
     *  pre-Clear vendor callback can commit after the wipe; the cleared sheet is persisted. */
    private fun onClear() {
        val key = pageKey
        if (key == null) {
            log.event("Clear ignored: no active page")
            return
        }
        val scope = ledger
        backend.resetCapture {
            sheet.clear()
            dirty = true
            // The clear intent is durable *before* the page is saved: a crash between
            // the two writes must still deliver the tombstones on the next start, and
            // ink drawn afterwards gets a new identity (no resurrection).
            val name = InkPageMetaStore.name(key)
            if (scope != null) {
                scope.clearedPage(name)
                scope.localChange(name)
                persistMeta(name, "clear intent")
            }
            ink.refreshInk()
            persistCurrent()
            log.event("Explicit Clear: sheet cleared and persisted for ${key.page}")
        }
    }

    /**
     * Sign-out clears local ink only when this account has nothing left to
     * synchronize. Ink the web app has not durably queued stays on disk, isolated
     * in this account's scope, so a later sign-in of the *same* account can still
     * deliver it; it is never read or sent under another identity.
     */
    /**
     * Sign-out clears local ink only when this account has nothing left to
     * synchronize: every page server-committed, no pending Clear, no local capture
     * and no unreadable metadata. Anything else is preserved inside this account's
     * origin scope and is never read or sent under another identity.
     */
    private fun onLogout(targetAccountId: String?) {
        val account = targetAccountId ?: accountId
        val hadUnqueued = dirty
        val scopeOrigin = origin
        val scope = ledger
        val writer = scopeWriter()
        // Conservative in-memory decision on the main thread; the disk sweep runs on
        // the writer thread. An unreadable scope is kept, never deleted.
        val pendingLocal = hadUnqueued || scope?.retainOnLogout(deep = false) != false
        // Persist before deciding what to keep: the sheet is durable first, so a
        // preserved scope always holds the strokes it is preserved for.
        suspendAll("logout")
        scope?.close()
        ledger = null
        val root = InkScope.inkRoot(filesDir)
        val dir = if (account != null) {
            InkScope.accountDir(filesDir, scopeOrigin, account)
        } else {
            InkScope.originDir(filesDir, scopeOrigin)
        }
        executor.execute {
            val unconfirmed = if (pendingLocal) 1 else writer?.uncommitted()?.size ?: 0
            if (unconfirmed > 0) {
                log.event("Logout: keeping local ink for ${dir.name} on $scopeOrigin (work not yet server-committed)")
            } else {
                val wiped = InkScope.wipeUnder(root, dir)
                log.event("Logout: local ink wipe for scope ${dir.name} on $scopeOrigin ${if (wiped) "done" else "REFUSED (path guard)"}")
            }
            mainHandler.post { bridge.post(InkMessages.Out.InkState(false, "signed out")) }
        }
        watchers.values.forEach { it() }
        watchers.clear()
        restore.reset()
    }

    private fun suspendPage(persist: Boolean = true) {
        generation++
        if (persist) persistCurrent()
        ink.inputEligible = false
        backend.clearPage(ink)
        ink.geometry = null
        ink.sheet = Sheet()
        sheet = Sheet()
        dirty = false
        blocks = emptyList()
        pageKey = null
    }

    private fun suspendAll(reason: String, persist: Boolean = true) {
        suspendPage(persist)
        accountId = null
        documentId = null
        revisionId = null
        store = null
        log.event("Ink suspended: $reason")
    }

    /** Called on the main thread for every committed stroke (pen or eraser). */
    fun onStroke(stroke: Stroke) {
        dirty = true
        pageKey?.let { ledger?.localChange(InkPageMetaStore.name(it)) }
        persistCurrent()
        if (stroke.tool == Tool.PEN && blocks.isNotEmpty()) {
            // Resolve only the newly committed stroke so earlier annotations on
            // other blocks never bleed into an unwanted ambiguity prompt.
            val selection = select(sheet, blocks, MARGIN_LEFT, setOf(stroke.id))
            bridge.post(InkMessages.Out.Selection(selection.blocks.map { it.id }, selection.strokes.size))
        }
    }

    fun onOriginChanged(newOrigin: String) {
        if (newOrigin == origin) return
        persistCurrent()
        suspendAll("server origin changed")
        origin = newOrigin
        // A different origin is a different scope: cached identity and delivery
        // state from the previous server must never be reused.
        ledger?.close()
        ledger = null
        watchers.values.forEach { it() }
        watchers.clear()
        restore.reset()
    }

    fun onResume() {
        resumed = true
        backend.running(true)
        updateEligibility()
    }

    fun onPause() {
        persistCurrent()
        resumed = false
        focused = false
        backend.eligibility(false, false)
        ink.inputEligible = false
        backend.running(false)
    }

    fun onWindowFocus(hasFocus: Boolean) {
        focused = hasFocus
        updateEligibility()
    }

    fun onDestroy() {
        persistCurrent()
        backend.eligibility(false, false)
        backend.close()
    }

    fun setUiActive(active: Boolean) {
        uiActive = active
        updateEligibility()
    }

    private fun updateEligibility() {
        val eligible = resumed && focused && uiActive && !panelOpen && pageKey != null && ink.geometry != null
        ink.inputEligible = eligible
        backend.eligibility(resumed, eligible)
    }

    private fun persistCurrent() {
        if (!dirty) return
        val key = pageKey ?: return
        val currentStore = store ?: return
        val snapshot = Sheet.Snapshot(sheet)
        val pageBlocks = blocks
        val scope = ledger
        val name = InkPageMetaStore.name(key)
        // Queued is not durable. The shell reports a page to the web app only once
        // the engine confirms this exact revision is on disk, so a snapshot the
        // device never stored can never be treated as the authoritative copy.
        val revision = currentStore.submit(key, snapshot)
        dirty = false
        scope?.localChange(name)
        log.event("Persistence ${key.page} r$revision queued (${sheet.strokes.size} strokes)")
        awaitDurable(key, revision, snapshot, pageBlocks)
    }

    /** Waits for the engine's durable confirmation of exactly [revision], then emits. */
    private fun awaitDurable(
        key: PageKey,
        revision: Long,
        snapshot: Sheet.Snapshot,
        pageBlocks: List<Block>,
    ) {
        val currentStore = store ?: return
        val name = InkPageMetaStore.name(key)
        val scope = ledger
        val account = accountId
        // One watcher per page: a save of another page never cancels this one.
        watchers.remove(name)?.invoke()
        var unsubscribe: (() -> Unit)? = null
        var settled = false
        unsubscribe = currentStore.observe(key) { state ->
            if (settled) return@observe
            if (state.failed) {
                settled = true
                unsubscribe?.invoke()
                if (watchers[name] === unsubscribe) watchers.remove(name)
                if (pageKey == key) dirty = true
                val reason = state.error?.message ?: "unknown storage error"
                log.event("Persistence ${key.page} r$revision FAILED: $reason")
                bridge.post(
                    InkMessages.Out.Error(
                        "Ink could not be saved on this device ($reason). It stays in memory and is retried; nothing was deleted.",
                    ),
                )
                return@observe
            }
            if (state.durableRevision < revision) return@observe
            settled = true
            unsubscribe?.invoke()
            if (watchers[name] === unsubscribe) watchers.remove(name)
            if (accountId != account || ledger !== scope) return@observe
            emitAnnotations(key, snapshot, pageBlocks)
        }
        watchers[name] = unsubscribe
    }

    /**
     * Hands the page's annotation payloads to the web app, which owns the durable
     * outbox and the network. Runs on the writer thread, off the capture path, and
     * its failure cannot affect capture: the device copy is authoritative. A page
     * that cannot be expressed within the transport limits is refused whole and
     * reported, never clipped.
     */
    private fun emitAnnotations(key: PageKey, snapshot: Sheet.Snapshot, pageBlocks: List<Block>) {
        val scope = ledger ?: return
        if (!scope.usable) return
        val account = scope.accountId
        val scopeOrigin = scope.origin
        val name = InkPageMetaStore.name(key)
        executor.execute {
            if (!scope.usable) return@execute
            val base = scope.meta(name)
            val built = InkAnnotationSync.build(
                key,
                account,
                scopeOrigin,
                snapshot,
                pageBlocks,
                base,
                System.currentTimeMillis(),
            )
            when (built) {
                is InkAnnotationSync.Build.Invalid -> {
                    // Never acknowledge a snapshot the shell could not express: the
                    // page stays on the device, owes the server, and the learner sees it.
                    scope.localChange(name)
                    log.event("Annotations ${key.page} NOT synchronized (whole page kept): ${built.reason}")
                    mainHandler.post {
                        bridge.post(
                            InkMessages.Out.Error(
                                "This page's ink is kept on the device but not synchronized: ${built.reason}",
                            ),
                        )
                    }
                }
                is InkAnnotationSync.Build.Ok -> {
                    scope.record(name, built.meta)
                    if (built.meta.emitSeq == base.emitSeq && built.meta.committedEmitSeq == base.committedEmitSeq) {
                        // Nothing changed and nothing is owed: do not invent a snapshot.
                        return@execute
                    }
                    // Intent is durable before delivery: a restart resends the same
                    // snapshot number instead of inventing a second identity.
                    if (!scope.persist(name)) {
                        log.event("Annotation state for ${key.page} could not be recorded")
                        mainHandler.post {
                            bridge.post(
                                InkMessages.Out.Error(
                                    "Ink sync state could not be saved on this device; nothing was sent.",
                                ),
                            )
                        }
                        return@execute
                    }
                    mainHandler.post {
                        if (ledger !== scope || !scope.usable) {
                            log.event("Annotation snapshot ${built.meta.emitSeq} of ${key.page} dropped: scope changed before delivery")
                            return@post
                        }
                        bridge.post(
                            InkMessages.Out.Annotations(
                                key.document,
                                key.revision,
                                key.layout,
                                key.page,
                                complete = true,
                                emitSeq = built.meta.emitSeq,
                                docs = built.docs.map { InkMessages.Out.Doc(it.id, it.payload) },
                            ),
                        )
                        log.event("Annotations ${key.page}: ${built.docs.size} payload(s), snapshot ${built.meta.emitSeq} for synchronization")
                    }
                }
            }
        }
    }

    private fun scopeWriter(): InkMetaWriter? = ledger?.sink

    /** Writes the current metadata of one page, on the writer thread, scope-fenced. */
    private fun persistMeta(name: String, why: String) {
        val scope = ledger ?: return
        executor.execute {
            if (ledger !== scope || !scope.usable) return@execute
            if (!scope.persist(name)) log.event("Annotation state for $name could not be recorded after $why")
        }
    }


}
