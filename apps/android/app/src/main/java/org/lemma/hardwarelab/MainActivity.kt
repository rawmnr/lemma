package org.lemma.hardwarelab

import android.app.Activity
import android.os.Bundle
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
    private val store by lazy { PageStore(this) }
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

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.statusBarColor = Color.WHITE
        window.navigationBarColor = Color.WHITE
        window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR or View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR
        if (savedInstanceState?.getString(REQUESTED_BACKEND) == Backend.Mode.ONYX.name) {
            backend.request(Backend.Mode.ONYX)
        }
        showHome()
    }
    override fun onSaveInstanceState(outState: Bundle) {
        outState.putString(REQUESTED_BACKEND, backend.mode.name)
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
    }

    private fun key(id: String) = PageKey("fourier", "r1", "portrait-520x740-v1", id)

    private fun showReader() {
        leaveReader()
        screen = "reader"
        pageKey = key(if (pageNumber == 0) "overview" else "example")
        val currentKey = checkNotNull(pageKey)
        val loaded = try {
            store.load(currentKey)
        } catch (e: Exception) {
            log.event("Stored page load failed; original file left untouched: $e")
            pageKey = null
            screen = "home"
            showMessage("Saved page could not be read. Its existing data was not modified; inspect diagnostics before recovery.")
            return
        }
        destroyed = false
        sheet = loaded
        log.event("Restored ${currentKey.page}: ${sheet.strokes.size} vector-history strokes; saved answer=${sheet.annotation != null}")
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
        answerStatus = text(sheet.annotation?.answer?.let { "Saved answer: $it" } ?: "No saved answer", 13f).apply {
            isSingleLine = true
            ellipsize = android.text.TextUtils.TruncateAt.END
        }
        root.addView(top)
        val ink = InkView(this, log) { persist() }
        pen = ink
        val page = ReaderPage(this, currentKey.page, ink, { geometry ->
            if (geometry != null) {
                log.event("Measured ${currentKey.page} page bounds in native ink coordinates: ${geometry.page}")
                ink.sheet = sheet
            } else {
                log.event("${currentKey.page} page geometry invalidated; ONYX session closed until remeasurement")
            }
            backend.updatePage(currentKey, ink, geometry)
            renderBottom()
        }) { message -> pageStatus?.text = message }
        reader = page
        val stage = FrameLayout(this)
        stage.addView(page, FrameLayout.LayoutParams(-1, -1))
        root.addView(stage, LinearLayout.LayoutParams(-1, 0, 1f))
        root.addView(pageStatus, LinearLayout.LayoutParams(-1, dp(22)))
        root.addView(backendStatus, LinearLayout.LayoutParams(-1, dp(24)))
        root.addView(answerStatus, LinearLayout.LayoutParams(-1, dp(44)))
        bottomControls = row().apply { setPadding(dp(3), 0, dp(3), 0) }
        root.addView(bottomControls)
        renderBottom()
        setContentView(root)
        backend.running(true)
    }

    private fun renderBottom() {
        val bottom = bottomControls ?: return
        bottom.removeAllViews()
        fun add(label: String, action: () -> Unit) {
            bottom.addView(button(label, action), LinearLayout.LayoutParams(0, -2, 1f))
        }
        add(if (eraseMode) "Pen" else "Eraser") { eraseMode = !eraseMode; pen?.eraseMode = eraseMode; renderBottom() }
        add("Clear") {
            sheet.clear()
            pen?.refreshInk()
            persist()
            backend.refresh(pen ?: bottom, full = false)
        }
        add("Ask") { ask() }
        add("Backend") { chooseBackend() }
        backendStatus?.text = "Ink backend: ${backend.status}"
        add("Diagnostics") { showDiagnostics() }
    }

    private fun chooseBackend() {
        android.app.AlertDialog.Builder(this).setTitle("Select ink backend")
            .setItems(arrayOf("Android MotionEvent baseline", "ONYX TouchHelper candidate")) { _, selected ->
                backend.request(if (selected == 0) Backend.Mode.ANDROID else Backend.Mode.ONYX)
                renderBottom()
            }.show()
    }

    private fun setPage(next: Int) {
        if (pageNumber == next || screen != "reader") return
        leaveReader()
        pageNumber = next
        showReader()
    }

    private fun ask() {
        val key = pageKey ?: return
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
                android.app.AlertDialog.Builder(this).setTitle("Choose annotation for Ask")
                    .setItems(labels) { _, index -> askStrokes(key, groups[index]) }
                    .setNegativeButton("Cancel", null).show()
            }
        }
    }

    private fun askStrokes(key: PageKey, strokes: List<Stroke>) {
        val selection = select(sheet, reader?.blocks.orEmpty(), reader?.marginLeft ?: 1f,
            strokes.mapTo(hashSetOf(), Stroke::id))
        when (selection.blocks.size) {
            0 -> showMessage("No fixture block matches this annotation. No block was selected.")
            1 -> answerFor(key, selection, selection.blocks.single())
            else -> {
                val labels = selection.blocks.map { "${it.id}: ${it.text.take(72)}" }.toTypedArray()
                log.event("Ask is ambiguous (${labels.size} candidates); no automatic block selected")
                android.app.AlertDialog.Builder(this).setTitle("Ambiguous annotation · choose a block")
                    .setItems(labels) { _, index -> answerFor(key, selection, selection.blocks[index]) }
                    .setNegativeButton("Cancel", null).show()
            }
        }
    }

    private fun answerFor(key: PageKey, selection: Selection, block: Block) {
        val reply = answer(Question(key, block, selection.strokes))
        sheet.annotation = Annotation(block.id, selection.strokes.map(Stroke::id),
            checkNotNull(selection.bounds), System.currentTimeMillis(), reply)
        sheet.consumeQuestion(selection.strokes.map(Stroke::id))
        answerStatus?.text = "Saved answer: $reply"
        persist()
        android.app.AlertDialog.Builder(this).setTitle("${block.id} · offline answer").setMessage(reply)
            .setPositiveButton("Close", null).show()
    }


    private fun showMessage(message: String) = android.app.AlertDialog.Builder(this)
        .setMessage(message).setPositiveButton("Close", null).show()

    private fun persist() {
        val key = pageKey ?: return
        runCatching { store.save(key, sheet) }
            .onSuccess { timing ->
                if (!destroyed) log.event("Full-sheet save ${key.page}: ${timing.byteCount} B; " +
                    "encode ${timing.encodeNanos / 1_000} us, open ${timing.openNanos / 1_000} us, " +
                    "write ${timing.writeNanos / 1_000} us, fsync ${timing.syncNanos / 1_000} us, " +
                    "finish ${timing.finishNanos / 1_000} us.")
            }
            .onFailure { e -> if (!destroyed) showMessage("Save failed; page durability was not confirmed: $e") }
    }

    private fun leaveReader() {
        backend.close()
        destroyed = true
        pen?.cancelStroke()
        if (pageKey != null) persist()
        reader?.dispose()
        reader = null
        pen = null
        pageKey = null
        pageStatus = null
        answerStatus = null
        backendStatus = null
        bottomControls = null
    }

    private fun showPen() {
        leaveReader()
        screen = "pen"
        val root = shell("Standard Android pen test")
        root.addView(text("Stylus only · fingers never draw · app receipt and first onDraw are logged separately."))
        val bar = row()
        root.addView(bar)
        bar.addView(button("Eraser") { eraseMode = !eraseMode; pen?.eraseMode = eraseMode })
        bar.addView(button("Clear") { sheet.clear(); pen?.refreshInk() })
        bar.addView(button("Clear only") { pen?.sheet = Sheet() })
        bar.addView(button("Diagnostics") { showDiagnostics() })
        val stage = FrameLayout(this)
        val surface = InkView(this, log) { }
        surface.eraseMode = eraseMode
        surface.geometry = PageGeometry(Bounds(0f, 0f, 1f, 1f))
        stage.addView(surface, FrameLayout.LayoutParams(-1, -1))
        surface.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ ->
            if (surface.width > 0 && surface.height > 0) surface.geometry = PageGeometry(Bounds(0f, 0f, surface.width.toFloat(), surface.height.toFloat()))
        }
        pen = surface
        root.addView(stage, LinearLayout.LayoutParams(-1, 0, 1f))
        setContentView(root)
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
        root.addView(button("Partial · Android invalidate") { backend.refresh(display, false) })
        root.addView(button("Full · ONYX GC (only optional build)") { backend.refresh(display, true) })
        root.addView(button("Change view text") { display.text = "Second refresh sample\n\nCompare residue with the first sample."; backend.refresh(display, false) })
        setContentView(root)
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
    }
    override fun onResume() {
        super.onResume()
        backend.running(screen == "reader")
        if (screen == "reader") reader?.refreshGeometry()
    }
    override fun onPause() {
        backend.running(false)
        reader?.suspendGeometry()
        persist()
        super.onPause()
    }
    override fun onDestroy() { leaveReader(); super.onDestroy() }

    @Suppress("unused")
    private fun configurationChanged(newConfig: Configuration) { log.event("Orientation changed; fixed portrait experiment must be reopened") }
    private companion object {
        const val REQUESTED_BACKEND = "requested_backend"
    }
}
