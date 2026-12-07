package org.lemma.hardwarelab

import android.app.Activity
import android.app.AlertDialog
import android.os.Bundle
import android.os.SystemClock
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.res.Configuration
import android.graphics.Color
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView

class MainActivity : Activity() {
    private val log = LabLog()
    private val backend by lazy { Backend(log) { renderBottom() } }
    private val store by lazy { PageStore.get(applicationContext) }
    private var screen = "home"
    private var pageNumber = 0
    private var eraseMode = false
    private var reader: ReaderPage? = null
    private var pen: InkView? = null
    private var pageStatus: TextView? = null
    private var backendStatus: TextView? = null
    private var answerStatus: TextView? = null
    private var bottomControls: LinearLayout? = null
    private var pageKey: PageKey? = null
    private var sheet = Sheet()
    private var destroyed = false
    private var saveStatus: TextView? = null
    private var removeSaveObserver: (() -> Unit)? = null
    private val lastLoggedDurableRevision = mutableMapOf<PageKey, Long>()
    private var resumed = false
    private var focused = false
    private var modalCount = 0
    private var geometryReady = false
    private var pageLoaded = false
    private var pageLoadGeneration = 0L

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.statusBarColor = Color.WHITE
        window.navigationBarColor = Color.WHITE
        window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR or View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR
        pageNumber = savedInstanceState?.getInt(PAGE_NUMBER, 0)?.coerceIn(0, 1) ?: 0
        if (savedInstanceState?.getString(REQUESTED_BACKEND) == Backend.Mode.ONYX.name) {
            backend.request(Backend.Mode.ONYX)
        }
        if (savedInstanceState?.getBoolean(RESTORE_READER) == true) showReader() else showHome()
    }
    override fun onSaveInstanceState(outState: Bundle) {
        if (screen == "reader") persist()
        outState.putString(REQUESTED_BACKEND, backend.mode.name)
        outState.putBoolean(RESTORE_READER, screen == "reader")
        outState.putInt(PAGE_NUMBER, pageNumber)
        super.onSaveInstanceState(outState)
    }


    private fun text(value: String, size: Float = 16f, bold: Boolean = false) = TextView(this).apply {
        this.text = value
        textSize = size
        setTextColor(Color.BLACK)
        if (bold) setTypeface(typeface, android.graphics.Typeface.BOLD)
        gravity = Gravity.CENTER_VERTICAL
        setPadding(dp(6), dp(2), dp(6), dp(2))
    }
    private fun button(label: String, action: () -> Unit) = Button(this).apply {
        text = label
        isAllCaps = false
        textSize = 14f
        minHeight = dp(44)
        setPadding(dp(8), 0, dp(8), 0)
        setOnClickListener { action() }
    }
    private fun dp(value: Int) = (value * resources.displayMetrics.density + .5f).toInt()
    private fun row() = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
    private fun shell(title: String): LinearLayout {
        val root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setBackgroundColor(Color.WHITE) }
        val bar = row().apply { setPadding(dp(4), dp(2), dp(4), dp(2)) }
        bar.addView(button("←", ::showHome), LinearLayout.LayoutParams(dp(48), -2))
        bar.addView(text(title, 17f, true), LinearLayout.LayoutParams(0, -2, 1f))
        root.addView(bar)
        return root
    }

    private fun showHome() {
        leaveReader()
        screen = "home"
        val root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setBackgroundColor(Color.WHITE); setPadding(dp(16), dp(14), dp(16), dp(12)) }
        root.addView(text("LEMMA Hardware Lab", 24f, true))
        root.addView(text("P0 · BOOX Go 10.3 interaction experiments", 16f))
        root.addView(button("Document reader") { showReader() }, LinearLayout.LayoutParams(-1, dp(54)))
        root.addView(button("Pen test") { showPen() }, LinearLayout.LayoutParams(-1, dp(54)))
        root.addView(button("Refresh test") { showRefresh() }, LinearLayout.LayoutParams(-1, dp(54)))
        root.addView(button("Hardware diagnostics") { showDiagnostics() }, LinearLayout.LayoutParams(-1, dp(54)))
        root.addView(text("Offline. No model, server, credentials, or network permission."))
        setContentView(root)
        updateCaptureEligibility()
    }

    private fun key(id: String) = if (intent.getBooleanExtra(SYNTHETIC_TEST, false)) {
        val testRun = intent.getStringExtra(SYNTHETIC_TEST_ID) ?: "session"
        PageKey("p0-android-test", testRun, "portrait-520x740-v1", id)
    } else PageKey("fourier", "r1", "portrait-520x740-v1", id)

    private fun showReader() {
        leaveReader()
        screen = "reader"
        pageKey = key(if (pageNumber == 0) "overview" else "example")
        val currentKey = checkNotNull(pageKey)
        val loadToken = ++pageLoadGeneration
        pageLoaded = false
        destroyed = false
        geometryReady = false
        sheet = Sheet()
        val root = shell("Fourier transforms")
        val top = row().apply { setPadding(dp(3), 0, dp(3), 0) }
        top.addView(button("‹ Previous") { setPage(0) }, LinearLayout.LayoutParams(0, dp(48), 1f))
        top.addView(button("Next ›") { setPage(1) }, LinearLayout.LayoutParams(0, dp(48), 1f))
        pageStatus = text("Waiting for bundled page…", 11f).apply {
            isSingleLine = true
            ellipsize = android.text.TextUtils.TruncateAt.END
        }
        backendStatus = text("", 12f, true).apply {
            isSingleLine = true
            ellipsize = android.text.TextUtils.TruncateAt.END
        }
        answerStatus = text("Restoring saved page…", 13f).apply {
            isSingleLine = true
            ellipsize = android.text.TextUtils.TruncateAt.END
        }
        saveStatus = text("", 11f).apply {
            isSingleLine = true
            ellipsize = android.text.TextUtils.TruncateAt.END
            setOnClickListener {
                val current = pageKey ?: return@setOnClickListener
                if (!store.retry(current)) log.event("Save retry requested but no failed snapshot was pending for ${current.page}")
            }
        }
        root.addView(top)
        val ink = InkView(this, log) { persist() }.apply {
            eraseMode = this@MainActivity.eraseMode
            inputEligible = false
        }
        pen = ink
        var activePage: ReaderPage? = null
        val page = ReaderPage(this, currentKey.page, ink, { geometry ->
            if (reader !== activePage || pageKey != currentKey || screen != "reader" || destroyed) {
                log.event("Stale reader geometry callback rejected for ${currentKey.page}")
            } else {
                geometryReady = geometry != null
                if (geometry != null) {
                    log.event("Measured ${currentKey.page} page bounds in native ink coordinates: ${geometry.page}")
                    ink.sheet = sheet
                } else {
                    log.event("${currentKey.page} page geometry invalidated; ONYX session closed until remeasurement")
                }
                backend.updatePage(currentKey, ink, geometry)
                updateCaptureEligibility()
                renderBottom()
            }
        }, { message ->
            if (reader === activePage) pageStatus?.text = message
        }, { message ->
            if (reader === activePage && pageKey == currentKey) {
                log.event("Reader failed; returning to Home: $message")
                showHome()
                showMessage(message)
            }
        })
        activePage = page
        reader = page
        observeSave(currentKey)
        val stage = FrameLayout(this)
        stage.addView(page, FrameLayout.LayoutParams(-1, -1))
        root.addView(stage, LinearLayout.LayoutParams(-1, 0, 1f))
        root.addView(pageStatus, LinearLayout.LayoutParams(-1, dp(22)))
        root.addView(backendStatus, LinearLayout.LayoutParams(-1, dp(24)))
        root.addView(answerStatus, LinearLayout.LayoutParams(-1, dp(36)))
        root.addView(saveStatus, LinearLayout.LayoutParams(-1, dp(24)))
        bottomControls = row().apply { setPadding(dp(3), 0, dp(3), 0) }
        root.addView(bottomControls)
        updateSaveStatus(store.status(currentKey))
        renderBottom()
        setContentView(root)
        backend.running(true)
        updateCaptureEligibility()
        store.loadAsync(currentKey) { restored ->
            if (pageLoadGeneration != loadToken || reader !== page || pageKey != currentKey ||
                screen != "reader" || destroyed
            ) {
                log.event("Stale saved-page load rejected for ${currentKey.page}")
                return@loadAsync
            }
            restored.fold(
                onSuccess = { loaded ->
                    sheet = loaded
                    ink.sheet = loaded
                    pageLoaded = true
                    log.event("Restored ${currentKey.page}: ${sheet.strokes.size} vector-history strokes; answers=${sheet.annotations.size}")
                    updateAnswerStatus()
                    updateCaptureEligibility()
                    renderBottom()
                },
                onFailure = { error ->
                    log.event("Stored page load failed; original file left untouched: $error")
                    showHome()
                    showMessage("Saved page could not be read. Its existing data was not modified; inspect diagnostics before recovery.")
                },
            )
        }

    }
    private fun renderBottom() {
        val bottom = bottomControls ?: return
        bottom.removeAllViews()
        val eraser = button(if (eraseMode) "Pen" else "Eraser") {
            eraseMode = !eraseMode
            pen?.eraseMode = eraseMode
            renderBottom()
        }
        val nativeCapture = backend.effective == CaptureSessions.Mode.ONYX
        eraser.isEnabled = !nativeCapture
        if (nativeCapture) eraser.text = "Eraser · hardware test pending"
        bottom.addView(eraser, LinearLayout.LayoutParams(0, -2, 1f))
        val clear = button("Clear") {
            val ink = pen ?: return@button
            backend.resetCapture {
                sheet.clear()
                ink.refreshInk()
                updateAnswerStatus()
                persist()
            }
            backend.refreshAndroid(ink)
        }
        clear.isEnabled = pageLoaded
        bottom.addView(clear, LinearLayout.LayoutParams(0, -2, 1f))
        val ask = button("Ask") { ask() }
        ask.isEnabled = pageLoaded && geometryReady && reader?.blocks?.isNotEmpty() == true
        bottom.addView(ask, LinearLayout.LayoutParams(0, -2, 1f))
        bottom.addView(button("Backend") { chooseBackend() }, LinearLayout.LayoutParams(0, -2, 1f))
        backendStatus?.text = "Ink backend: ${backend.status}"
        bottom.addView(button("Diagnostics") { showDiagnostics() }, LinearLayout.LayoutParams(0, -2, 1f))
    }

    private fun chooseBackend() {
        val dialog = AlertDialog.Builder(this).setTitle("Select ink backend")
            .setItems(arrayOf("Android MotionEvent baseline", "ONYX TouchHelper candidate")) { _, selected ->
                backend.request(if (selected == 0) Backend.Mode.ANDROID else Backend.Mode.ONYX)
                renderBottom()
            }.create()
        showDialog(dialog)
    }

    private fun setPage(next: Int) {
        if (pageNumber == next || screen != "reader") return
        pageNumber = next
        showReader()
    }

    private fun ask() {
        val key = pageKey ?: return
        if (screen != "reader" || !pageLoaded || !geometryReady || reader?.blocks.isNullOrEmpty()) return
        val groups = questionGroups(sheet.questionStrokes)
        when (groups.size) {
            0 -> showMessage("Draw on the document or margin first.")
            1 -> askStrokes(key, groups.single())
            else -> {
                val labels = groups.mapIndexed { index, group ->
                    val bounds = group.map(Stroke::bounds).reduce(Bounds::union)
                    "Annotation ${index + 1} · ${group.size} stroke(s) · ${(bounds.left * 100).toInt()}% left, ${(bounds.top * 100).toInt()}% down"
                }.toTypedArray()
                log.event("Ask has ${groups.size} spatially distinct ink groups; user must choose one")
                showDialog(AlertDialog.Builder(this).setTitle("Choose annotation for Ask")
                    .setItems(labels) { _, index -> askStrokes(key, groups[index]) }
                    .setNegativeButton("Cancel", null).create())
            }
        }
    }

    private fun askStrokes(key: PageKey, strokes: List<Stroke>) {
        if (pageKey != key || screen != "reader" || !pageLoaded || !geometryReady) return
        val page = reader ?: return
        val selection = select(sheet, page.blocks, page.marginLeft, strokes.mapTo(hashSetOf(), Stroke::id))
        when (selection.blocks.size) {
            0 -> showMessage("No fixture block matches this annotation. No block was selected.")
            1 -> answerFor(key, selection, selection.blocks.single())
            else -> {
                val labels = selection.blocks.map { "${it.id}: ${it.text.take(72)}" }.toTypedArray()
                log.event("Ask is ambiguous (${labels.size} candidates); no automatic block selected")
                showDialog(AlertDialog.Builder(this).setTitle("Ambiguous annotation · choose a block")
                    .setItems(labels) { _, index -> answerFor(key, selection, selection.blocks[index]) }
                    .setNegativeButton("Cancel", null).create())
            }
        }
    }

    private fun answerFor(key: PageKey, selection: Selection, block: Block) {
        if (pageKey != key || screen != "reader" || !pageLoaded || !geometryReady) return
        val reply = answer(Question(key, block, selection.strokes))
        val annotation = sheet.recordAnswer(block.id, selection.strokes.map(Stroke::id),
            checkNotNull(selection.bounds), System.currentTimeMillis(), reply)
        log.event("Recorded answer ${annotation.id} for block ${annotation.blockId}; original ink retained")
        updateAnswerStatus()
        persist()
        showDialog(AlertDialog.Builder(this).setTitle("${block.id} · offline answer").setMessage(reply)
            .setPositiveButton("Close", null).create())
    }

    private fun showMessage(message: String) {
        showDialog(AlertDialog.Builder(this).setMessage(message).setPositiveButton("Close", null).create())
    }

    private fun showDialog(dialog: AlertDialog): AlertDialog {
        modalCount++
        updateCaptureEligibility()
        dialog.setOnDismissListener {
            modalCount = (modalCount - 1).coerceAtLeast(0)
            updateCaptureEligibility()
        }
        dialog.show()
        return dialog
    }

    private fun persist() {
        if (screen == "reader" && !pageLoaded) return
        val key = pageKey ?: return
        persist(key, sheet)

    }
    private fun persist(key: PageKey, pageSheet: Sheet) {
        val snapshotStarted = SystemClock.elapsedRealtimeNanos()
        val snapshot = Sheet.Snapshot(pageSheet)
        val snapshotNanos = SystemClock.elapsedRealtimeNanos() - snapshotStarted
        val submitStarted = SystemClock.elapsedRealtimeNanos()
        val revision = store.submit(key, snapshot)
        val submitNanos = SystemClock.elapsedRealtimeNanos() - submitStarted
        log.event("Persistence ${key.page} r$revision: snapshot ${snapshotNanos / 1_000} us; queue submit ${submitNanos / 1_000} us; status follows save completion")
        updateSaveStatus(store.status(key))
    }

    private fun observeSave(key: PageKey) {
        removeSaveObserver?.invoke()
        lastLoggedDurableRevision.putIfAbsent(key, store.status(key).durableRevision)
        removeSaveObserver = store.observe(key) { state ->
            if (pageKey != key) return@observe
            updateSaveStatus(state)
            val last = lastLoggedDurableRevision[key] ?: 0L
            if (state.phase == SavePhase.SAVED && state.durableRevision > last) {
                lastLoggedDurableRevision[key] = state.durableRevision
                state.timing?.let { timing ->
                    log.event("Durable ${key.page} r${state.durableRevision}: ${timing.byteCount} B; " +
                        "queue ${timing.queueNanos / 1_000} us, wait ${timing.waitNanos / 1_000} us, " +
                        "serialize ${timing.serializeNanos / 1_000} us, open ${timing.openNanos / 1_000} us, " +
                        "write ${timing.writeNanos / 1_000} us, sync ${timing.syncNanos / 1_000} us, " +
                        "finish/verify ${timing.finishNanos / 1_000} us, end-to-end ${timing.e2eNanos / 1_000} us.")
                }
            }
        }
    }

    private fun updateSaveStatus(state: SaveState) {
        saveStatus?.text = when (state.phase) {
            SavePhase.SAVED -> if (state.durableRevision == 0L) "No unsaved changes" else
                "Saved revision ${state.durableRevision}"
            SavePhase.PENDING -> "Revision ${state.requestedRevision} pending; not durable"
            SavePhase.SAVING -> "Saving revision ${state.requestedRevision}; not durable yet"
            SavePhase.FAILED -> "Save failed at revision ${state.requestedRevision}; tap to retry"
        }
        saveStatus?.isEnabled = state.failed
        saveStatus?.contentDescription = state.error?.let { "Save failure: $it" }
    }

    private fun updateAnswerStatus() {
        val latest = sheet.annotations.lastOrNull()?.answer
        answerStatus?.text = if (latest == null) "No saved answers" else
            "${sheet.annotations.size} answered · Latest: $latest"
    }

    private fun leaveReader() {
        val oldInk = pen
        val oldKey = pageKey
        pageLoadGeneration++
        destroyed = true
        // Drain callbacks while old geometry and page ownership remain valid.
        backend.eligibility(false, false)
        oldInk?.inputEligible = false
        oldInk?.let(backend::clearPage)
        backend.close()
        if (oldKey != null && pageLoaded) persist(oldKey, sheet)
        reader?.dispose()
        removeSaveObserver?.invoke()
        removeSaveObserver = null
        reader = null
        pen = null
        pageKey = null
        pageLoaded = false
        geometryReady = false
        pageStatus = null
        answerStatus = null
        saveStatus = null
        backendStatus = null
        bottomControls = null
    }

    private fun showPen() {
        leaveReader()
        screen = "pen"
        val root = shell("Standard Android pen test")
        root.addView(text("Stylus only · fingers never draw · app receipt and first onDraw are logged separately."))
        val stage = FrameLayout(this)
        val surface = InkView(this, log) { }
        surface.sheet = Sheet()
        surface.eraseMode = eraseMode
        surface.inputEligible = false
        surface.geometry = PageGeometry(Bounds(0f, 0f, 1f, 1f))
        stage.addView(surface, FrameLayout.LayoutParams(-1, -1))
        surface.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ ->
            if (surface.width > 0 && surface.height > 0) {
                surface.geometry = PageGeometry(Bounds(0f, 0f, surface.width.toFloat(), surface.height.toFloat()))
                updateCaptureEligibility()
            }
        }
        pen = surface
        val bar = row()
        root.addView(bar)
        bar.addView(button(if (eraseMode) "Pen" else "Eraser") {
            eraseMode = !eraseMode
            surface.eraseMode = eraseMode
            (bar.getChildAt(0) as Button).text = if (eraseMode) "Pen" else "Eraser"
        })
        bar.addView(button("Clear") {
            surface.sheet.clear()
            surface.refreshInk()
            backend.refreshAndroid(surface)
        })
        bar.addView(button("Diagnostics") { showDiagnostics() })
        root.addView(stage, LinearLayout.LayoutParams(-1, 0, 1f))
        setContentView(root)
        updateCaptureEligibility()
    }

    private fun showRefresh() {
        leaveReader()
        screen = "refresh"
        val root = shell("E-ink refresh experiment")
        root.addView(text("Software redraw is not a panel-refresh measurement.", 14f))
        val display = text("Stable monochrome reader text\n\nFrequency and phase are different quantities.\n\nCompare full and partial redraw.", 23f)
        display.setPadding(dp(20), dp(28), dp(20), dp(28))
        display.setBackgroundColor(Color.WHITE)
        root.addView(display, LinearLayout.LayoutParams(-1, 0, 1f))
        root.addView(button("Android invalidate · not panel refresh") { backend.refreshAndroid(display) })
        root.addView(button("ONYX GC refresh request · optional SDK") { backend.refreshOnyxFull(display) })
        root.addView(button("Change text · Android invalidate") {
            display.text = "Second redraw sample\n\nCompare residue with the first sample."
            backend.refreshAndroid(display)
        })
        setContentView(root)
        updateCaptureEligibility()
    }

    private fun showDiagnostics() {
        leaveReader()
        screen = "diagnostics"
        val root = shell("Hardware diagnostics")
        root.addView(ScrollView(this).apply { addView(text(log.export(resources.displayMetrics,
            resources.configuration.orientation, backend.diagnostics), 12f)) },
            LinearLayout.LayoutParams(-1, 0, 1f))
        root.addView(button("Copy device report") {
            val clipboard = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            clipboard.setPrimaryClip(ClipData.newPlainText("LEMMA Hardware Lab", log.export(resources.displayMetrics,
                resources.configuration.orientation, backend.diagnostics)))
            showMessage("Report copied. Serial numbers and ink content are not included.")
        })
        setContentView(root)
        updateCaptureEligibility()
    }

    private fun updateCaptureEligibility() {
        val interactive = screen == "reader" && pageLoaded && !destroyed && focused && modalCount == 0
        backend.eligibility(resumed, interactive)
        val geometryValid = when (screen) {
            "reader" -> geometryReady && pageLoaded && !destroyed
            "pen" -> pen?.geometry != null
            else -> false
        }
        pen?.inputEligible = resumed && focused && modalCount == 0 && geometryValid
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        focused = hasFocus
        updateCaptureEligibility()
    }

    override fun onResume() {
        super.onResume()
        resumed = true
        focused = window.decorView.hasWindowFocus()
        backend.running(screen == "reader")
        updateCaptureEligibility()
        if (screen == "reader") reader?.refreshGeometry()
    }

    override fun onPause() {
        resumed = false
        focused = false
        backend.eligibility(false, false)
        pen?.inputEligible = false
        backend.running(false)
        reader?.suspendGeometry()
        persist()
        super.onPause()
    }

    override fun onDestroy() {
        leaveReader()
        super.onDestroy()
    }


    @Suppress("unused")
    private fun configurationChanged(newConfig: Configuration) { log.event("Orientation changed; fixed portrait experiment must be reopened") }
    private companion object {
        const val REQUESTED_BACKEND = "requested_backend"
        const val RESTORE_READER = "restore_reader"
        const val PAGE_NUMBER = "page_number"
        const val SYNTHETIC_TEST = "synthetic_test"
        const val SYNTHETIC_TEST_ID = "synthetic_test_id"
    }
}
