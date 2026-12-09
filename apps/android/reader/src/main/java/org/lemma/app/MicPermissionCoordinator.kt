package org.lemma.app

/**
 * Coordinates WebView media permission requests with the Android runtime
 * RECORD_AUDIO request.
 *
 * Invariants:
 * - At most one runtime permission request is in flight. A competing WebView
 *   request is denied ([WebDecision.DENY_RUNTIME_BUSY]); it never replaces the
 *   original pending request, and the runtime request survives page
 *   cancellation of the original.
 * - On the runtime callback, the original request identity, its claimed
 *   origin (revalidated against the *current* configured origin) and the
 *   *actual* runtime permission state are all rechecked before granting.
 * - [invalidate] (server settings change / navigation) drops the pending WebView
 *   request; a late runtime callback then grants nothing.
 *
 * Pure and JVM-testable: the activity adapts real
 * [android.webkit.PermissionRequest] objects to opaque ids.
 */
class MicPermissionCoordinator {

    enum class WebDecision {
        GRANT,
        DENY,
        START_RUNTIME,
        DENY_RUNTIME_BUSY,
    }

    private class Pending(val id: Any, val origin: String?, val resources: List<String>)

    private var pending: Pending? = null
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

    /** Server settings changed or navigation occurred: drop the pending WebView request. */
    fun invalidate() {
        pending = null
    }

    /** True while a runtime permission request is in flight. */
    fun runtimeInFlight(): Boolean = runtimeInFlightFor != null
}
