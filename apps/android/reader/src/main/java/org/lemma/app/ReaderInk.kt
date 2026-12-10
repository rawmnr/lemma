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

    // Annotation identity/delivery state, per page identity (P1.2-D1).
    private var metaWriter: InkMetaWriter? = null
    private val pageMeta = ConcurrentHashMap<String, InkPageMeta>()

    /** Pages with local ink this shell has not seen durably accepted by the web app. */
    private val localChanges = ConcurrentHashMap.newKeySet<String>()

    /** Snapshots handed to the bridge whose `synced` confirmation is still missing. */
    private var pendingEmits = 0
    private var durableWatch: (() -> Unit)? = null
    private var restoreBuffer = mutableListOf<InkMessages.RestoreDoc>()
    private var restoreKey: PageKey? = null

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
            metaWriter = AtomicInkMetaWriter(InkScope.metaDir(filesDir, origin, message.accountId))
            pageMeta.clear()
            localChanges.clear()
            pendingEmits = 0
            restoreBuffer = mutableListOf()
            restoreKey = null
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
        val writer = metaWriter
        val account = accountId
        // Annotation identity/delivery state is read on the writer thread with the
        // sheet, so a page switch never reads two different generations of a page.
        executor.execute {
            val saved = writer?.read(name) ?: InkPageMeta()
            mainHandler.post {
                if (gen != generation) return@post
                if (accountId != account) return@post
                pageMeta[name] = saved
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
                    if (restored.strokes.isNotEmpty()) {
                        // A snapshot lost to a closed bridge or a killed process is
                        // repaired here: the page is already durable, so re-emitting
                        // cannot invent or lose ink, and unchanged content is a no-op
                        // for the web outbox.
                        if (saved.unconfirmed) localChanges.add(name)
                        emitAnnotations(key, Sheet.Snapshot(restored), newBlocks)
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
    private fun onRestore(message: InkMessages.In.Restore) {
        val key = pageKey
        val account = accountId
        if (key == null || account == null) return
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
            restoreBuffer = mutableListOf()
            restoreKey = null
            return
        }
        if (restoreKey != key) {
            restoreBuffer = mutableListOf()
            restoreKey = key
        }
        restoreBuffer.addAll(message.docs)
        if (!message.last) return
        val docs = restoreBuffer
        restoreBuffer = mutableListOf()
        restoreKey = null
        val name = InkPageMetaStore.name(key)
        val current = metaOf(name)
        when (val restored = InkAnnotationSync.restore(docs, current, System.currentTimeMillis())) {
            is InkAnnotationSync.Restore.Invalid -> {
                // All-or-nothing: nothing is applied and nothing is deleted; the
                // device state stays exactly as it was.
                log.event("Restore for ${key.page} rejected: ${restored.reason}")
                bridge.post(InkMessages.Out.Error("Server ink was not restored: ${restored.reason}"))
            }
            is InkAnnotationSync.Restore.Ok -> {
                sheet = restored.sheet
                dirty = true
                ink.sheet = restored.sheet
                ink.refreshInk()
                pageMeta[name] = restored.meta
                localChanges.add(name)
                persistCurrent()
                log.event("Restored ${restored.sheet.strokes.size} strokes from the server for ${key.page}")
            }
        }
    }

    /**
     * The web app durably queued snapshot [InkMessages.In.Synced.emitSeq] of one
     * page. Only an acknowledgement for the exact page identity is accepted, and
     * the marker only ever moves forward.
     */
    private fun onSynced(message: InkMessages.In.Synced) {
        if (message.documentId != documentId || message.revisionId != revisionId) return
        val key = InkGeometry.pageKey(
            message.documentId, message.revisionId, message.layoutId, message.pageId,
        ) ?: return
        val name = InkPageMetaStore.name(key)
        val writer = metaWriter ?: return
        val current = metaOf(name)
        val confirmed = current.confirmed(message.emitSeq)
        pageMeta[name] = confirmed
        if (confirmed.emitSeq <= confirmed.ackedEmitSeq && confirmed.signature == current.signature) {
            localChanges.remove(name)
        }
        pendingEmits = (pendingEmits - 1).coerceAtLeast(0)
        if (confirmed == current) return
        val account = accountId
        executor.execute {
            if (accountId != account) return@execute
            try {
                writer.write(name, confirmed)
            } catch (e: Exception) {
                log.event("Annotation state for ${key.page} could not be recorded: ${e.message}")
            }
        }
        log.event("Snapshot ${message.emitSeq} of ${key.page} accepted by the web app")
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
            val key = pageKey
            sheet.clear()
            dirty = true
            if (key != null) {
                // A new epoch: ink drawn after an explicit Clear is a new annotation
                // identity, so a deleted annotation is never resurrected by new ink
                // that happens to land on the same anchor.
                val name = InkPageMetaStore.name(key)
                pageMeta[name] = metaOf(name).cleared()
                localChanges.add(name)
            }
            ink.refreshInk()
            persistCurrent()
            log.event("Explicit Clear: sheet cleared and persisted for ${pageKey?.page}")
        }
    }

    /**
     * Sign-out clears local ink only when this account has nothing left to
     * synchronize. Ink the web app has not durably queued stays on disk, isolated
     * in this account's scope, so a later sign-in of the *same* account can still
     * deliver it; it is never read or sent under another identity.
     */
    private fun onLogout(targetAccountId: String?) {
        val account = targetAccountId ?: accountId
        val hadUnqueued = dirty
        val scopeOrigin = origin
        val writer = metaWriter
        // Persist before deciding what to keep: the sheet is durable first, so a
        // preserved scope always holds the strokes it is preserved for.
        suspendAll("logout")
        val pending = hadUnqueued ||
            pendingEmits > 0 ||
            localChanges.isNotEmpty() ||
            pageMeta.values.any { it.unconfirmed }
        val root = InkScope.inkRoot(filesDir)
        val dir = if (account != null) {
            InkScope.accountDir(filesDir, scopeOrigin, account)
        } else {
            InkScope.originDir(filesDir, scopeOrigin)
        }
        executor.execute {
            val unconfirmed = if (pending) 1 else writer?.unconfirmed()?.size ?: 0
            if (unconfirmed > 0) {
                log.event("Logout: keeping local ink for ${dir.name} on $scopeOrigin ($unconfirmed page(s) not synchronized)")
            } else {
                val wiped = InkScope.wipeUnder(root, dir)
                log.event("Logout: local ink wipe for scope ${dir.name} on $scopeOrigin ${if (wiped) "done" else "REFUSED (path guard)"}")
            }
            mainHandler.post { bridge.post(InkMessages.Out.InkState(false, "signed out")) }
        }
        metaWriter = null
        pageMeta.clear()
        localChanges.clear()
        pendingEmits = 0
        durableWatch = null
        restoreBuffer = mutableListOf()
        restoreKey = null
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
        pageKey?.let { localChanges.add(InkPageMetaStore.name(it)) }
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
        metaWriter = null
        pageMeta.clear()
        localChanges.clear()
        pendingEmits = 0
        durableWatch = null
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
        // Queued is not durable. The shell reports a page to the web app only once
        // the engine confirms this exact revision is on disk, so a snapshot the
        // device never stored can never be treated as the authoritative copy.
        val revision = currentStore.submit(key, snapshot)
        dirty = false
        localChanges.add(InkPageMetaStore.name(key))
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
        durableWatch?.invoke()
        val account = accountId
        var unsubscribe: (() -> Unit)? = null
        var settled = false
        unsubscribe = currentStore.observe(key) { state ->
            if (settled) return@observe
            if (state.failed) {
                settled = true
                unsubscribe?.invoke()
                if (durableWatch === unsubscribe) durableWatch = null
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
            if (durableWatch === unsubscribe) durableWatch = null
            if (accountId != account) return@observe
            emitAnnotations(key, snapshot, pageBlocks)
        }
        durableWatch = unsubscribe
    }

    /**
     * Hands the page's annotation payloads to the web app, which owns the durable
     * outbox and the network. Runs on the writer thread, off the capture path, and
     * its failure cannot affect capture: the device copy is authoritative. A page
     * that cannot be expressed within the transport limits is refused whole and
     * reported, never clipped.
     */
    private fun emitAnnotations(key: PageKey, snapshot: Sheet.Snapshot, pageBlocks: List<Block>) {
        val account = accountId ?: return
        val scopeOrigin = origin
        val writer = metaWriter ?: return
        val name = InkPageMetaStore.name(key)
        executor.execute {
            val base = pageMeta[name] ?: writer.read(name)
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
                    pageMeta[name] = built.meta
                    try {
                        // Intent is durable before delivery: a restart resends the same
                        // snapshot number instead of inventing a second identity.
                        writer.write(name, built.meta)
                    } catch (e: Exception) {
                        log.event("Annotation state for ${key.page} could not be recorded: ${e.message}")
                        mainHandler.post {
                            bridge.post(
                                InkMessages.Out.Error(
                                    "Ink sync state could not be saved on this device (${e.message}); nothing was sent.",
                                ),
                            )
                        }
                        return@execute
                    }
                    mainHandler.post {
                        if (accountId != account || origin != scopeOrigin) {
                            log.event("Annotation snapshot ${built.meta.emitSeq} of ${key.page} dropped: identity changed before delivery")
                            return@post
                        }
                        pendingEmits += 1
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

    /** Cached annotation state of one page, read once from disk when first needed. */
    private fun metaOf(name: String): InkPageMeta {
        pageMeta[name]?.let { return it }
        val loaded = metaWriter?.read(name) ?: InkPageMeta()
        pageMeta[name] = loaded
        return loaded
    }
}
