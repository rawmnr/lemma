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
        store.loadAsync(key) { result ->
            if (gen != generation) {
                log.event("Stale saved-page load rejected for ${key.page}")
                return@loadAsync
            }
            val restored = result.getOrElse { error ->
                log.event("Stored page ${key.page} unreadable (${error.message}); starting empty, durable file untouched")
                bridge.post(InkMessages.Out.Error("Saved ink for this page could not be read; existing file was not modified."))
                Sheet()
            }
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
        }
    }

    /**
     * Applies server-acknowledged annotations (P1.2-D1). Only for the exact page
     * identity currently open and only when this page holds no local ink, so a
     * restore can never overwrite work captured on this device and ink is never
     * relocated onto another layout identity.
     */
    private fun onRestore(message: InkMessages.In.Restore) {
        val key = pageKey
        val account = accountId
        val currentStore = store
        if (key == null || account == null || currentStore == null) return
        if (message.documentId != documentId || message.revisionId != revisionId) return
        val target = InkGeometry.pageKey(
            message.documentId, message.revisionId, message.layoutId, message.pageId,
        ) ?: return
        if (target != key) {
            log.event("Restore ignored for ${message.pageId}: current page is ${key.page}")
            return
        }
        if (sheet.strokes.isNotEmpty()) {
            log.event("Restore ignored for ${key.page}: local ink already present")
            return
        }
        val restored = InkAnnotationSync.restore(message.docs) ?: run {
            log.event("Restore for ${key.page} carried no usable stroke")
            return
        }
        sheet = restored
        dirty = true
        ink.sheet = restored
        ink.refreshInk()
        persistCurrent()
        log.event("Restored ${restored.strokes.size} strokes from the server for ${key.page}")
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
        if (pageKey == null) {
            log.event("Clear ignored: no active page")
            return
        }
        backend.resetCapture {
            sheet.clear()
            dirty = true
            ink.refreshInk()
            persistCurrent()
            log.event("Explicit Clear: sheet cleared and persisted for ${pageKey?.page}")
        }
    }

    private fun onLogout(targetAccountId: String?) {
        val account = targetAccountId ?: accountId
        suspendAll("logout", persist = false)
        val root = InkScope.inkRoot(filesDir)
        val dir = if (account != null) {
            InkScope.accountDir(filesDir, origin, account)
        } else {
            InkScope.originDir(filesDir, origin)
        }
        val wiped = InkScope.wipeUnder(root, dir)
        executor.execute { InkScope.wipeUnder(root, dir) }
        log.event("Logout: local ink wipe for scope ${dir.name} on $origin ${if (wiped) "done" else "REFUSED (path guard)"}")
        bridge.post(InkMessages.Out.InkState(false, "signed out"))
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
        val revision = currentStore.submit(key, snapshot)
        dirty = false
        log.event("Persistence ${key.page} r$revision queued (${sheet.strokes.size} strokes)")
        emitAnnotations(key, snapshot)
    }

    /**
     * Hands the page's annotation payloads to the web app, which owns the durable
     * outbox and the network. This runs after the local durable submit, never
     * before a stroke is committed, and its failure cannot affect capture: the
     * device copy is already authoritative.
     */
    private fun emitAnnotations(key: PageKey, snapshot: Sheet.Snapshot) {
        val account = accountId ?: return
        val docs = try {
            InkAnnotationSync.build(key, account, origin, snapshot, blocks, System.currentTimeMillis())
        } catch (e: Exception) {
            log.event("Annotation payload build failed for ${key.page}: ${e.message}")
            return
        }
        bridge.post(
            InkMessages.Out.Annotations(
                key.document,
                key.revision,
                key.layout,
                key.page,
                docs.map { InkMessages.Out.Doc(it.id, it.payload) },
            ),
        )
        log.event("Annotations ${key.page}: ${docs.size} payload(s) for synchronization")
    }
}
