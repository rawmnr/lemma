package org.lemma.hardwarelab

import android.view.View

internal class Backend(private val log: LabLog) {
    enum class Mode { ANDROID, ONYX }
    var mode = Mode.ANDROID
        private set
    var onyxStatus = "Not requested in this build."
        private set
    private var attached = false

    fun select(next: Mode, ink: InkView, layoutReady: Boolean) {
        if (next == Mode.ONYX && !OnyxInk.available) throw IllegalStateException("This baseline APK contains no ONYX SDK. Build the isolated +onyx variant.")
        if (next == Mode.ONYX && !layoutReady) throw IllegalStateException("ONYX requires a measured page with valid geometry.")
        detach()
        ink.nativeCandidate = next == Mode.ONYX
        mode = next
        if (next == Mode.ONYX) attach(ink)
        else log.event("Selected Android MotionEvent baseline")
    }

    fun refresh(view: View, full: Boolean) {
        if (OnyxInk.available) {
            runCatching { if (full) OnyxRefresh.full(view) else OnyxRefresh.partial(view) }.onSuccess {
                log.event("Onyx EPD ${if (full) "full GC" else "partial GU"} requested; panel completion/visual effect not measured.")
            }.onFailure { log.event("ONYX EPD exception: $it") }
        } else {
            view.invalidate()
            log.event("Android invalidate requested. Not a hardware EPD full/partial refresh.")
        }
    }

    private fun attach(ink: InkView) {
        if (!OnyxInk.available || attached) return
        attached = true
        onyxStatus = "TouchHelper open requested; physical stylus callback not yet established."
        runCatching { OnyxInk.attach(ink, log) {
            onyxStatus = "TouchHelper open; enabled and accepting callback events (not proof of visible panel ink)."
        } }.onFailure { e ->
            runCatching { OnyxInk.close() }
            attached = false
            ink.nativeCandidate = false
            mode = Mode.ANDROID
            onyxStatus = "Initialization failed: $e"
            log.event("ONYX initialization failed; explicitly fell back to Android baseline: $e")
            ink.refreshInk()
        }
    }

    fun resume() { if (mode == Mode.ONYX) runCatching { OnyxInk.enabled(true) }.onSuccess { log.event("ONYX raw drawing enabled") }.onFailure { log.event("ONYX enable failed: $it") } }
    fun pause() { if (mode == Mode.ONYX) runCatching { OnyxInk.enabled(false) }.onSuccess { log.event("ONYX raw drawing disabled") }.onFailure { log.event("ONYX disable failed: $it") } }

    private fun detach() {
        if (attached && OnyxInk.available) {
            runCatching { OnyxInk.close() }.onSuccess { log.event("ONYX raw drawing closed") }
                .onFailure { log.event("ONYX close failed: $it") }
            attached = false
        }
        mode = Mode.ANDROID
    }

    fun close() = detach()
}
