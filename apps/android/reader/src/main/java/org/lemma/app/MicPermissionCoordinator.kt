package org.lemma.app

/**
 * Coordinates WebView media permission requests and the shell's own native
 * capture requests (P1.3-B) with the Android runtime RECORD_AUDIO request.
 *
 * Invariants:
 * - At most one runtime permission request is in flight, across both kinds of
 *   requester. A competing request is refused
 *   ([WebDecision.DENY_RUNTIME_BUSY]/[NativeDecision.DENY_RUNTIME_BUSY]); it
 *   never replaces the original pending request, and the runtime request
 *   survives page cancellation of the original.
 * - The in-flight slot owns the *identity* of the requester and is retired by
 *   exactly one thing: the runtime callback ([onCallback]). Cancelling the
 *   capture operation (backgrounding, navigation, page cancel) never leaves
 *   the slot occupied, and a retired slot grants nothing on its own.
 * - On the callback, the claimed origin is revalidated against the *current*
 *   configured origin and the *actual* runtime permission state is checked
 *   before anything is granted. A callback whose operation was abandoned
 *   meanwhile returns null: the slot is freed and no capture or page grant
 *   starts.
 *
 * Pure and JVM-testable: the activity adapts real
 * [android.webkit.PermissionRequest] objects and native capture operation
 * tokens to opaque ids.
 */
class MicPermissionCoordinator {

    enum class WebDecision {
        GRANT,
        DENY,
        START_RUNTIME,
        DENY_RUNTIME_BUSY,
    }

    /** Outcome for the shell's own native capture requests (P1.3-B). */
    enum class NativeDecision {
        GRANT,
        START_RUNTIME,
        DENY_RUNTIME_BUSY,
    }

    /** What the runtime callback must do; [id] is the original requester. */
    sealed interface Outcome {

        data class WebGranted(val id: Any) : Outcome
        data class WebDenied(val id: Any) : Outcome
        data class NativeGranted(val id: Any) : Outcome
        data class NativeDenied(val id: Any) : Outcome
    }

    private class WebPending(val id: Any, val origin: String?, val resources: List<String>)

    private var pendingWeb: WebPending? = null

    /** Operation token of a native capture awaiting the runtime grant, if any. */
    private var pendingNative: Any? = null

    /** Identity of the requester that owns the in-flight runtime request. */
    private var slotOwner: Any? = null

    /** Handles a new WebView permission request. */
    fun onWebRequest(
        id: Any,
        origin: String?,
        resources: List<String>,
        configuredOrigin: String?,
        runtimeGranted: Boolean,
    ): WebDecision {
        return when (
            MicPermissionGate.decide(configuredOrigin, origin, resources.toTypedArray(), runtimeGranted)
        ) {
            MicPermissionGate.Decision.GRANT -> WebDecision.GRANT
            MicPermissionGate.Decision.DENY -> WebDecision.DENY
            MicPermissionGate.Decision.REQUEST_RUNTIME_PERMISSION ->
                if (!claimSlot(id)) {
                    WebDecision.DENY_RUNTIME_BUSY
                } else {
                    pendingWeb = WebPending(id, origin, resources)
                    WebDecision.START_RUNTIME
                }
        }
    }

    /**
     * A native capture (not a WebView media request) needs RECORD_AUDIO. It
     * shares the single runtime-request slot with the WebView flow.
     */
    fun onNativeRequest(id: Any, runtimeGranted: Boolean): NativeDecision {
        if (runtimeGranted) return NativeDecision.GRANT
        if (!claimSlot(id)) return NativeDecision.DENY_RUNTIME_BUSY
        pendingNative = id
        return NativeDecision.START_RUNTIME
    }

    /**
     * The Android runtime callback for [requestCode]. The slot is retired
     * unconditionally, so a denied prompt, a backgrounded activity or a
     * navigation can never leave it occupied; whatever the callback's own
     * grant result is, it only reaches the operation that still owns it.
     */
    fun onCallback(configuredOrigin: String?, runtimeGrantedNow: Boolean): Outcome? {
        val owner = slotOwner ?: return null
        slotOwner = null
        val web = pendingWeb
        if (web != null && web.id === owner) {
            pendingWeb = null
            val granted =
                MicPermissionGate.decide(
                    configuredOrigin,
                    web.origin,
                    web.resources.toTypedArray(),
                    runtimeGrantedNow,
                ) == MicPermissionGate.Decision.GRANT
            return if (granted) Outcome.WebGranted(web.id) else Outcome.WebDenied(web.id)
        }
        val native = pendingNative
        if (native != null && native === owner) {
            pendingNative = null
            return if (runtimeGrantedNow) Outcome.NativeGranted(native) else Outcome.NativeDenied(native)
        }
        // The operation was abandoned while the dialog was up: the slot is free
        // again and nothing is granted.
        return null
    }

    /** The page canceled request [id]; a pending runtime request stays in flight. */
    fun onPageCanceled(id: Any) {
        if (pendingWeb?.id === id) pendingWeb = null
    }

    /**
     * The native operation [id] was cancelled (backgrounding, navigation,
     * panel close): drop the operation but keep the runtime slot occupied until
     * the callback arrives, so a second request cannot start behind the live
     * dialog and the callback still retires the slot.
     */
    fun onNativeAbandoned(id: Any) {
        if (pendingNative === id) pendingNative = null
    }

    /** Server settings changed or navigation occurred: drop the pending operations. */
    fun invalidate() {
        pendingWeb = null
        pendingNative = null
    }

    /** True while a runtime permission request is in flight. */
    fun runtimeInFlight(): Boolean = slotOwner != null

    private fun claimSlot(id: Any): Boolean {
        if (slotOwner != null) return false
        slotOwner = id
        return true
    }
}
