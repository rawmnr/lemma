package org.lemma.hardwarelab

import android.view.View

internal class Backend(private val log: LabLog) {
    enum class Mode { ANDROID, ONYX }
    var mode = Mode.ANDROID
        private set
    var onyxStatus = if (OnyxInk.available) LabApplication.sdkStatus else "ONYX SDK not included in baseline APK."
        private set
    private var attached = false
    private var target: InkView? = null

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
        target = ink
        onyxStatus = "TouchHelper open requested; awaiting the first physical stylus callback."
        runCatching { OnyxInk.attach(ink, log) {
            onyxStatus = "TouchHelper initialized; callback not yet verified."
        } }.onFailure { fallback("Initialization", it) }
    }

    private fun fallback(phase: String, error: Throwable) {
        runCatching { OnyxInk.close() }
        attached = false
        target?.let { ink -> ink.nativeCandidate = false; ink.refreshInk() }
        target = null
        mode = Mode.ANDROID
        onyxStatus = "$phase failed; Android baseline active: ${error.javaClass.simpleName}: ${error.message}"
        log.event("ONYX $phase failed; explicitly fell back to Android baseline: $error")
    }

    fun resume() {
        if (mode != Mode.ONYX) return
        runCatching { OnyxInk.enabled(true) }.onSuccess {
            onyxStatus = "ONYX raw drawing enabled; waiting for callbacks."
            log.event("ONYX raw drawing enabled")
        }.onFailure { fallback("Enable", it) }
    }

    fun pause() {
        if (mode != Mode.ONYX) return
        runCatching { OnyxInk.enabled(false) }.onSuccess {
            onyxStatus = "ONYX raw drawing disabled."
            log.event("ONYX raw drawing disabled")
        }.onFailure { fallback("Disable", it) }
    }

    private fun detach() {
        if (attached && OnyxInk.available) {
            runCatching { OnyxInk.close() }.onSuccess { log.event("ONYX raw drawing closed") }
                .onFailure { log.event("ONYX close failed: $it") }
            attached = false
        }
        target?.nativeCandidate = false
        target = null
        mode = Mode.ANDROID
    }


    fun close() = detach()
}
