package org.lemma.hardwarelab

import android.view.View

internal class Backend(private val log: LabLog, private val changed: () -> Unit) {
    enum class Mode { ANDROID, ONYX }

    private val sessions: CaptureSessions<InkView> by lazy {
        CaptureSessions(
            open = { session ->
                check(OnyxInk.available) {
                    "ONYX SDK is absent from the standalone Android baseline. Build the isolated +onyx variant."
                }
                OnyxInk.open(sessions, session, log)
            },
            changed = changed,
            event = log::event,
        )
    }

    val mode get() = if (sessions.requested == CaptureSessions.Mode.ONYX) Mode.ONYX else Mode.ANDROID
    val effective get() = sessions.effective
    val status get() = buildString {
        val state = sessions.snapshot
        append("Requested ${state.requested} · effective ${state.effective}")
        state.activeSessionId?.let { id ->
            append(" · session $id · ")
            append(if (state.rawInputSessionId == id) "raw input verified" else "awaiting raw input")
        } ?: state.failure?.let { append(" · ONYX failed: $it") }
            ?: if (state.requested == CaptureSessions.Mode.ONYX) append(" · waiting for active page geometry") else Unit
    }
    val diagnostics get() = sessions.snapshot

    fun request(next: Mode) {
        log.event("Requested ${next} ink backend")
        sessions.request(if (next == Mode.ONYX) CaptureSessions.Mode.ONYX else CaptureSessions.Mode.ANDROID)
    }

    fun updatePage(key: PageKey, ink: InkView, geometry: PageGeometry?) {
        sessions.page(geometry?.let { CaptureSessions.Page(key, ink, it.page) })
    }

    fun running(value: Boolean) = sessions.running(value)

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

    fun close() {
        sessions.running(false)
        sessions.page(null)
    }
}
