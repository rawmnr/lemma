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
 * - On the runtime callback, the original request identity, its claimed
 *   origin (revalidated against the *current* configured origin) and the
 *   *actual* runtime permission state are all rechecked before granting.
 * - [invalidate] (server settings change / navigation) drops the pending WebView
 *   request and any pending native request; a late runtime callback then
 *   grants nothing.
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

    private class Pending(val id: Any, val origin: String?, val resources: List<String>)

    private var pending: Pending? = null

    /** Operation token of a native capture awaiting the runtime grant, if any. */
    private var pendingNative: Any? = null

    private var runtimeInFlightFor: Any? = null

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
            MicPermissionGate.Decision.REQUEST_RUNTIME_PERMISSION -> {
                if (runtimeInFlightFor != null) {
                    WebDecision.DENY_RUNTIME_BUSY
                } else {
                    pending = Pending(id, origin, resources)
                    runtimeInFlightFor = id
                    WebDecision.START_RUNTIME
                }
            }
        }
    }

    /** The page canceled request [id]; the runtime request stays in flight. */
    fun onPageCanceled(id: Any) {
        if (pending?.id == id) pending = null
    }

    /**
     * The Android runtime permission result for request [id] arrived. The
     * original request must still be pending, its origin must still match
     * [configuredOrigin], and the runtime permission must actually be held
     * now — otherwise nothing is granted.
     */
    fun onRuntimeResult(id: Any, configuredOrigin: String?, runtimeGrantedNow: Boolean): WebDecision {
        if (runtimeInFlightFor != id) return WebDecision.DENY
        runtimeInFlightFor = null
        val current = pending ?: return WebDecision.DENY
        if (current.id != id) return WebDecision.DENY
        pending = null
        return if (
            MicPermissionGate.decide(configuredOrigin, current.origin, current.resources.toTypedArray(), runtimeGrantedNow) ==
                MicPermissionGate.Decision.GRANT
        ) {
            WebDecision.GRANT
        } else {
            WebDecision.DENY
        }
    }

    /**
     * A native capture (not a WebView media request) needs RECORD_AUDIO. It
     * shares the single runtime-request slot with the WebView flow, so a
     * competing request of either kind is refused instead of silently
     * replacing the original.
     */
    fun onNativeRequest(id: Any, runtimeGranted: Boolean): NativeDecision {
        if (runtimeGranted) return NativeDecision.GRANT
        if (runtimeInFlightFor != null) return NativeDecision.DENY_RUNTIME_BUSY
        pendingNative = id
        runtimeInFlightFor = id
        return NativeDecision.START_RUNTIME
    }

    /**
     * The runtime callbacks for native request [id]. True only when that same
     * native request is still pending, the slot belongs to it, and the
     * permission is actually held now.
     */
    fun onNativeResult(id: Any, runtimeGrantedNow: Boolean): Boolean {
        if (runtimeInFlightFor != id) return false
        runtimeInFlightFor = null
        if (pendingNative != id) return false
        pendingNative = null
        return runtimeGrantedNow
    }

    /** Server settings changed or navigation occurred: drop the pending request. */
    fun invalidate() {
        pending = null
        pendingNative = null
    }

    /** True while a runtime permission request is in flight. */
    fun runtimeInFlight(): Boolean = runtimeInFlightFor != null
}
