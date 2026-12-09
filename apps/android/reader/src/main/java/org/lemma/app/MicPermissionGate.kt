package org.lemma.app

/**
 * Pure decision logic for WebView media permission requests (getUserMedia).
 *
 * The reader only ever grants audio capture, only to the exact configured
 * HTTPS origin, and only while the Android RECORD_AUDIO runtime permission is
 * held. Anything else — video capture, unrelated resources, untrusted or
 * missing origins, empty requests — is denied. Keeping the decision pure
 * makes the policy unit-testable on the JVM.
 */
object MicPermissionGate {

    /** Mirrors [android.webkit.PermissionRequest.RESOURCE_AUDIO_CAPTURE]. */
    const val RESOURCE_AUDIO_CAPTURE = "android.webkit.resource.AUDIO_CAPTURE"

    enum class Decision {
        GRANT,
        DENY,
        REQUEST_RUNTIME_PERMISSION,
    }

    /**
     * Decides how to answer a WebView permission request. [requestingOrigin]
     * is the origin the page claims (scheme://host[:port], no trailing slash);
     * it must match [configuredOrigin] exactly per [OriginGuard.isSameOrigin].
     */
    fun decide(
        configuredOrigin: String?,
        requestingOrigin: String?,
        resources: Array<String>,
        audioPermissionGranted: Boolean,
    ): Decision {
        if (configuredOrigin == null || requestingOrigin == null) return Decision.DENY
        if (!OriginGuard.isSameOrigin(configuredOrigin, requestingOrigin)) return Decision.DENY
        if (resources.isEmpty()) return Decision.DENY
        if (!resources.all { it == RESOURCE_AUDIO_CAPTURE }) return Decision.DENY
        return if (audioPermissionGranted) Decision.GRANT else Decision.REQUEST_RUNTIME_PERMISSION
    }
}
