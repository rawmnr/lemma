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
    val blocked get() = sessions.blocked
    val status get() = buildString {
        val state = sessions.snapshot
        append("Requested ${state.requested} · effective ${state.effective}")
        when {
            state.teardownBlocked -> append(" · ONYX hardware blocked: session ${state.teardownBlockedBy} " +
                "teardown unverified; Android baseline active")
            state.activeSessionId != null -> append(
                " · session ${state.activeSessionId} · " +
                    if (state.rawInputSessionId == state.activeSessionId) "raw input verified" else "awaiting raw input")
            state.failure != null -> append(" · ONYX failed: ${state.failure}")
            state.requested == CaptureSessions.Mode.ONYX -> append(" · waiting for active page geometry")
        }
        if (!state.resumed || !state.interactive) {
            append(" · capture paused (resumed=${state.resumed}, interactive=${state.interactive})")
        }
    }
    val diagnostics get() = sessions.snapshot

    /** Parent-supplied eligibility: activity resumed + window focus + no modal showing.
     *  A hardware (ONYX) capture session opens only when this and a valid page are both true. */
    fun eligibility(resumed: Boolean, interactive: Boolean) {
        log.event("Capture eligibility: resumed=$resumed, interactive=$interactive")
        sessions.eligibility(resumed, interactive)
    }

    fun request(next: Mode) {
        log.event("Requested ${next} ink backend")
        sessions.request(if (next == Mode.ONYX) CaptureSessions.Mode.ONYX else CaptureSessions.Mode.ANDROID)
    }

    fun updatePage(key: PageKey, ink: InkView, geometry: PageGeometry?) {
        sessions.page(geometry?.let { CaptureSessions.Page(key, ink, it.page) })
    }

    /** Call BEFORE disposing a reader or invalidating its geometry. Guards identity: a stale
     *  call for a superseded reader cannot close the current capture session. */
    fun clearPage(ink: InkView) = sessions.clearPage(ink)

    /** Explicit Clear mutation: queued pre-Clear input completes first, then `action` runs,
     *  then the session rotates so no callback from before the Clear can be admitted again. */
    fun resetCapture(action: () -> Unit) {
        sessions.resetCapture {
            log.event("Explicit Clear: stale vendor input rejected; sheet cleared")
            action()
        }
    }

    fun running(value: Boolean) = sessions.running(value)

    /** Android baseline redraw: app-side invalidate; never presented as a panel refresh. */
    fun refreshAndroid(view: View) {
        view.invalidate()
        log.event("Android invalidate requested. Not a hardware EPD full/partial refresh.")
    }

    /** Explicit ONYX partial refresh (GU) on the optional device SDK build. */
    fun refreshOnyxPartial(view: View) {
        if (OnyxInk.available) {
            runCatching { OnyxRefresh.partial(view) }.onSuccess {
                log.event("ONYX EPD partial refresh (GU) requested; panel completion/visual effect not measured.")
            }.onFailure { log.event("ONYX EPD partial refresh (GU) failed: $it") }
        } else {
            log.event("ONYX EPD partial refresh (GU) requested; ONYX SDK absent from this build — nothing sent to the panel.")
        }
    }

    /** Explicit ONYX full refresh (GC) on the optional device SDK build. */
    fun refreshOnyxFull(view: View) {
        if (OnyxInk.available) {
            runCatching { OnyxRefresh.full(view) }.onSuccess {
                log.event("ONYX EPD full refresh (GC) requested; panel completion/visual effect not measured.")
            }.onFailure { log.event("ONYX EPD full refresh (GC) failed: $it") }
        } else {
            log.event("ONYX EPD full refresh (GC) requested; ONYX SDK absent from this build — nothing sent to the panel.")
        }
    }

    fun close() {
        sessions.running(false)
        sessions.page(null)
    }
}