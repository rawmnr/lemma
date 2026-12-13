package org.lemma.app

import android.os.Handler
import android.os.Looper
import java.io.File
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
import org.lemma.hardwarelab.Selection
import org.lemma.hardwarelab.Sheet
import org.lemma.hardwarelab.Stroke
import org.lemma.hardwarelab.Tool
import org.lemma.hardwarelab.marqueeAccumulate
import org.lemma.hardwarelab.marqueeHits
import org.lemma.hardwarelab.select
import org.lemma.hardwarelab.selectVisible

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
 *    via [InkScope], so origins and accounts are isolated on disk. The
 *    DEFAULT-OFF path is the qualified P1.2-C [PageStore]/[AtomicPageWriter]
 *    file persistence, byte-identical to main; the experimental P1.2-D1 v2
 *    path (ONE transactional SQLite store per scope under the ISOLATED
 *    `filesDir/ink-sync/...` tree, [InkSyncStore], coordinated by
 *    [InkSyncCoordinator]) is opened ONLY when the web app sends
 *    `hello.syncEnabled=true`. With sync disabled no [InkSyncStore] is ever
 *    opened — no SQLite file, no legacy migration, no coordinator, hence no
 *    remote annotation requests, no restore and no sync-driven cleanup, and
 *    sign-out wipes only the legacy `ink/` scope exactly as P1.2-C did (the
 *    `ink-sync/` tree is outside that wipe tree, so experimental pending data
 *    survives enable → disable → logout); leaving experimental mode disables
 *    and detaches the coordinator immediately and fences its transport;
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
    private var persistence: PagePersistence? = null
    private var sync: InkSyncCoordinator? = null

    private var pageKey: PageKey? = null
    private var sheet = Sheet()
    private var dirty = false
    private var readOnlyCorruptPage = false
    private var blocks: List<Block> = emptyList()
    private var generation = 0L
    private var syncEnabled = false

    private var resumed = false
    private var focused = false
    private var uiActive = true
    private var panelOpen = false
    /** P1.2-D2 explicit multi-stroke selection mode (marquee over visible ink). */
    private var selectionMode = false
    /** Accumulated authoritative marquee selection (stroke ids, bounded). */
    private val selectedStrokeIds = linkedSetOf<String>()

    companion object {
        // The production reader has no margin column: every stroke resolves by
        // direct intersection with block bounds (marginLeft = 1 disables the
        // lab's margin-note branch).
        const val MARGIN_LEFT = 1f
        // Mirrors the P1.2-D2 contract bound (MAX_ASK_INK_STROKES): a marquee that
        // would exceed it is refused with an explicit error, never truncated.
        const val MAX_SELECTION_STROKES = 64
        // Small expansion so a tight loop around an expression still catches it.
        const val MARQUEE_PAD = 0.01f
    }

    /**
     * The narrow persistence boundary. The DEFAULT-OFF implementation wraps
     * the qualified P1.2-C [PageStore]; the experimental implementation wraps
     * the P1.2-D1 v2 [InkSyncStore] and is only ever constructed when the
     * web app explicitly enabled sync for this session.
     */
    private sealed interface PagePersistence {
        fun submit(key: PageKey, snapshot: Sheet.Snapshot, blocks: List<Block>): Long
        fun loadAsync(key: PageKey, complete: (Result<Sheet>) -> Unit)
        fun clear(key: PageKey, nowMs: Long)
    }

    /** P1.2-C qualified local persistence (AtomicFile JSON per page). */
    private inner class LegacyPagePersistence(private val delegate: PageStore) : PagePersistence {
        override fun submit(key: PageKey, snapshot: Sheet.Snapshot, blocks: List<Block>): Long =
            delegate.submit(key, snapshot)
        override fun loadAsync(key: PageKey, complete: (Result<Sheet>) -> Unit) =
            delegate.loadAsync(key, complete)
        override fun clear(key: PageKey, nowMs: Long) {
            // Clear = persist the empty sheet; PageStore.submit is thread-safe and enqueues.
            delegate.submit(key, Sheet.Snapshot(Sheet()))
        }
    }

    /** P1.2-D1 v2 experimental authoritative store (SQLite). Store calls must run on the worker. */
    private inner class SyncPagePersistence(val store: InkSyncStore) : PagePersistence {
        override fun submit(key: PageKey, snapshot: Sheet.Snapshot, blocks: List<Block>): Long =
            store.submit(key, snapshot, blocks)
        override fun loadAsync(key: PageKey, complete: (Result<Sheet>) -> Unit) =
            store.loadAsync(key, complete)
        override fun clear(key: PageKey, nowMs: Long) {
            executor.execute { store.clearPage(key, nowMs) }
        }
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
            is InkMessages.In.SelectionMode -> onSelectionMode(message.active)
            is InkMessages.In.Logout -> onLogout(message.accountId)
            is InkMessages.In.SyncResponse -> sync?.onTransportResponse(message.reqId, message.ok, message.body)
            is InkMessages.In.SyncRetry -> {
                val key = pageKey
                if (key != null) sync?.onRetry(key)
            }
        }
    }

    private fun onHello(message: InkMessages.In.Hello) {
        if (message.accountId == null) {
            syncEnabled = false
            sync?.setEnabled(false)
            suspendAll("signed out")
            bridge.post(InkMessages.Out.InkState(false, "signed out"))
            return
        }
        if (message.accountId != accountId || message.syncEnabled != syncEnabled) {
            persistCurrent()
            suspendPage()
            accountId = message.accountId
            syncEnabled = message.syncEnabled
            openScope(message.accountId, message.syncEnabled)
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

    /**
     * Opens the per-scope persistence. This is the whole default-off isolation
     * boundary: with `enableSync=false` the experimental [InkSyncStore] is
     * never opened (no SQLite file, no legacy migration, no coordinator), so
     * the qualified P1.2-C [PageStore] path serves local persistence and no
     * remote annotation traffic can exist. With `enableSync=true` the
     * experimental store + coordinator are created for this scope only.
     */
    private fun openScope(account: String, enableSync: Boolean) {
        // Tear down any previous scope's coordinator first; with sync disabled
        // there is never one. The previous store handle is dropped with it.
        sync?.setEnabled(false)
        sync = null
        persistence = null
        val scopeDir = InkScope.accountDir(filesDir, origin, account)
        if (enableSync) {
            // The experimental store lives in the isolated `ink-sync` tree, OUTSIDE
            // the legacy `ink/` wipe tree, so a later default-off logout can never
            // delete experimental pending data. Legacy PageStore files under the
            // legacy account dir are only read (non-destructive import).
            val syncDir = InkScope.syncAccountDir(filesDir, origin, account)
            val newStore = InkSyncStore.open(
                syncDir,
                origin,
                account,
                executor,
                { r -> mainHandler.post(r) },
                legacyDir = scopeDir,
                onCommitFailed = { failedKey, error ->
                    log.event("Persistence failed for ${failedKey.page}: ${error.message ?: error}")
                    if (pageKey == failedKey) {
                        dirty = true
                    }
                    bridge.post(InkMessages.Out.Error("Could not save ink changes for this page: ${error.message ?: "storage error"}"))
                },
            )
            persistence = SyncPagePersistence(newStore)
            val transport = object : InkSyncCoordinator.Transport {
                // Fenced transport: a queued coordinator task that reaches the
                // bridge AFTER the scope left experimental mode must never emit
                // a sync request in default-off mode.
                override fun submitOps(reqId: String, requestJson: String) {
                    if (!syncEnabled) {
                        log.event("Fenced submitOps $reqId: sync disabled")
                        return
                    }
                    bridge.post(InkMessages.Out.SyncRequest(reqId, "submitOps", requestJson))
                }
                override fun fetchPage(reqId: String, queryJson: String) {
                    if (!syncEnabled) {
                        log.event("Fenced fetchPage $reqId: sync disabled")
                        return
                    }
                    bridge.post(InkMessages.Out.SyncRequest(reqId, "fetchPage", queryJson))
                }
            }
            sync = InkSyncCoordinator(
                newStore,
                executor,
                transport,
                { page, state, messageText ->
                    bridge.post(InkMessages.Out.SyncStatus(page, state, messageText))
                },
                { log.event(it) },
            )
            sync?.setEnabled(true)
            log.event("Ink scope set for account ${scopeDir.name} on $origin (experimental sync ENABLED)")
        } else {
            persistence = LegacyPagePersistence(
                PageStore(AtomicPageWriter(scopeDir), executor, { r -> mainHandler.post(r) }),
            )
            log.event("Ink scope set for account ${scopeDir.name} on $origin (sync disabled: P1.2-C PageStore persistence)")
        }
    }

    private fun onPage(message: InkMessages.In.Page) {
        val document = documentId
        val revision = revisionId
        val scope = accountId
        val currentStore = persistence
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

    private fun switchPage(store: PagePersistence, key: PageKey, geometry: PageGeometry, newBlocks: List<Block>) {
        persistCurrent()
        // Suspend capture while identity/geometry change; the engine seals the
        // old session so stale vendor callbacks are rejected.
        ink.inputEligible = false
        backend.clearPage(ink)
        ink.geometry = null
        val gen = ++generation
        store.loadAsync(key) { result ->
            if (gen != generation) {
                log.event("Stale saved-page load rejected for ${key.page}")
                return@loadAsync
            }
            val loadFailed = result.isFailure
            val restored = result.getOrElse { error ->
                log.event("Stored page ${key.page} unreadable (${error.message}); starting empty read-only, durable file untouched")
                bridge.post(InkMessages.Out.Error("Saved ink for this page could not be read; drawing is disabled so the existing file is not overwritten."))
                Sheet()
            }
            readOnlyCorruptPage = loadFailed
            sheet = restored
            dirty = false
            pageKey = key
            blocks = newBlocks
            ink.sheet = restored
            ink.geometry = geometry
            backend.updatePage(key, ink, geometry)
            updateEligibility()
            log.event("Page ${key.page} accepted: ${restored.strokes.size} restored strokes, ${newBlocks.size} blocks, page ${geometry.page} in view px; backend ${backend.effective}")
            bridge.post(InkMessages.Out.PageAccepted(key.page))
            bridge.post(InkMessages.Out.InkState(true, "backend=${backend.effective}"))
            sync?.onPageAccepted(key, newBlocks)
        }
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
     *  pre-Clear vendor callback can commit after the wipe. With sync enabled the wipe
     *  and the durable deletion obligations (tombstones) are ONE SQLite transaction
     *  ([InkSyncStore.clearPage]), so a crash between Clear and the visible wipe cannot
     *  lose the sync obligation; with sync disabled the qualified P1.2-C path simply
     *  persists the empty sheet. */
    private fun onClear() {
        val key = pageKey
        if (key == null) {
            log.event("Clear ignored: no active page")
            return
        }
        if (readOnlyCorruptPage) {
            bridge.post(InkMessages.Out.Error("Cannot clear page while saved ink could not be read."))
            return
        }
        backend.resetCapture {
            sheet.clear()
            dirty = false
            ink.refreshInk()
            val current = persistence
            if (current != null) {
                current.clear(key, System.currentTimeMillis())
                val what = if (current is SyncPagePersistence) {
                    "deletion recorded durably for ${key.page}"
                } else {
                    "empty sheet persisted for ${key.page}"
                }
                log.event("Explicit Clear: sheet cleared and $what")
            }
        }
    }

    /**
     * Explicit sign-out: stop synchronization and remove the ink from the visible
     * reader. With the experimental sync path active, P1.2-D1 v2 RETAINS the
     * durable native annotation data in its origin/account scope (automatic
     * destructive cleanup is disabled for that path); it is never exposed to
     * another account and resumes only after authentication as the original
     * owner. With sync disabled (the default), the qualified P1.2-C behavior
     * is preserved exactly: the local origin/account scope is wiped on sign-out.
     */
    private fun onLogout(targetAccountId: String?) {
        val account = targetAccountId ?: accountId
        val wasSync = persistence is SyncPagePersistence
        syncEnabled = false
        sync?.setEnabled(false)
        suspendAll("logout", persist = true)
        if (wasSync) {
            log.event("Logout: ink hidden and sync stopped; experimental data retained in the isolated ink-sync tree for scope ${InkScope.syncAccountDir(filesDir, origin, account ?: "").name} on $origin (outside the legacy wipe tree)")
        } else {
            val root = InkScope.inkRoot(filesDir)
            val dir = if (account != null) {
                InkScope.accountDir(filesDir, origin, account)
            } else {
                InkScope.originDir(filesDir, origin)
            }
            val wiped = InkScope.wipeUnder(root, dir)
            executor.execute { InkScope.wipeUnder(root, dir) }
            log.event("Logout: local ink wipe for scope ${dir.name} on $origin ${if (wiped) "done" else "REFUSED (path guard)"} (sync disabled: P1.2-C behavior)")
        }
        bridge.post(InkMessages.Out.InkState(false, "signed out"))
    }

    private fun suspendPage(persist: Boolean = true) {
        generation++
        if (persist) persistCurrent()
        val key = pageKey
        if (key != null) sync?.onPageLeft(key)
        selectionMode = false
        selectedStrokeIds.clear()
        ink.selectionMode = false
        ink.inputEligible = false
        backend.clearPage(ink)
        ink.geometry = null
        ink.sheet = Sheet()
        sheet = Sheet()
        dirty = false
        readOnlyCorruptPage = false
        blocks = emptyList()
        pageKey = null
    }

    private fun suspendAll(reason: String, persist: Boolean = true) {
        suspendPage(persist)
        // Detach the experimental coordinator IMMEDIATELY: once disabled it can
        // no longer drain or send, and the transport fence blocks any queued
        // task that was already past the enabled check. No stale experimental
        // transport request can continue after this point.
        sync?.setEnabled(false)
        sync = null
        accountId = null
        documentId = null
        revisionId = null
        persistence = null
        log.event("Ink suspended: $reason")
    }

    /** Called on the main thread for every committed stroke (pen or eraser). */
    fun onStroke(stroke: Stroke) {
        // P1.2-D2 review fix: in selection mode a pen stroke is a marquee over
        // previously written ink — it was never appended to the sheet, so it is
        // never persisted; it accumulates the touched visible strokes into the
        // authoritative native selection instead.
        if (selectionMode && stroke.tool == Tool.PEN) {
            onMarquee(stroke)
            return
        }
        dirty = true
        persistCurrent()
        if (stroke.tool == Tool.PEN && blocks.isNotEmpty()) {
            // Resolve only the newly committed stroke so earlier annotations on
            // other blocks never bleed into an unwanted ambiguity prompt.
            postSelection(select(sheet, blocks, MARGIN_LEFT, setOf(stroke.id)))
        }
    }

    /**
     * One marquee stroke: every visible pen stroke whose bounds intersect the
     * marquee joins the accumulated selection (bounded, atomic — a marquee that
     * would exceed the cap is refused with an explicit error, never truncated).
     */
    private fun onMarquee(marquee: Stroke) {
        if (blocks.isEmpty()) return
        val hits = marqueeHits(sheet, marquee.bounds, MARQUEE_PAD).map { it.id }
        if (hits.isEmpty()) return
        // Atomic and bounded: an oversized marquee is refused whole, never truncated.
        val next = marqueeAccumulate(selectedStrokeIds, hits, MAX_SELECTION_STROKES)
        if (next == null) {
            bridge.post(
                InkMessages.Out.Error(
                    "Selection exceeds $MAX_SELECTION_STROKES strokes; select a smaller area.",
                ),
            )
            return
        }
        selectedStrokeIds.clear()
        selectedStrokeIds.addAll(next)
        postSelection(selectVisible(sheet, blocks, MARGIN_LEFT, selectedStrokeIds))
    }

    /** Posts one Selection event with the bounded immutable snapshot (P1.2-D2). */
    private fun postSelection(selection: Selection) {
        // P1.2-D2: attach the bounded immutable snapshot of the selected
        // original strokes (page-normalized vectors + immutable page
        // identity) so the web app can attach it to one contextual Ask.
        // Oversized selections fall back to the bare form (snapshot = null).
        val key = pageKey
        val snapshot = if (key != null) {
            SelectionSnapshotCodec.build(
                key,
                selection.blocks.map { it.id },
                selection.strokes,
                sheet,
            )
        } else {
            null
        }
        bridge.post(
            InkMessages.Out.Selection(
                selection.blocks.map { it.id },
                selection.strokes.size,
                snapshot,
            ),
        )
    }

    private fun onSelectionMode(active: Boolean) {
        selectionMode = active
        ink.selectionMode = active
        selectedStrokeIds.clear()
        log.event("Selection mode ${if (active) "ON (marquee accumulates visible ink)" else "OFF"}")
    }

    fun onOriginChanged(newOrigin: String) {
        if (newOrigin == origin) return
        persistCurrent()
        suspendAll("server origin changed")
        origin = newOrigin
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
        val eligible = resumed && focused && uiActive && !panelOpen && !readOnlyCorruptPage && pageKey != null && ink.geometry != null
        ink.inputEligible = eligible
        backend.eligibility(resumed, eligible)
    }

    private fun persistCurrent() {
        if (!dirty || readOnlyCorruptPage) return
        val key = pageKey ?: return
        val currentStore = persistence ?: return
        // With sync enabled, one store transaction commits the lossless sheet
        // AND derives the annotation groups/sync obligations; with sync
        // disabled, the qualified P1.2-C PageStore write runs. Either way the
        // write is queued on the writer thread so no disk I/O blocks stylus input.
        val revision = currentStore.submit(key, Sheet.Snapshot(sheet), blocks)
        dirty = false
        log.event("Persistence ${key.page} r$revision queued (${sheet.strokes.size} strokes)")
    }
}
