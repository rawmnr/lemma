package org.lemma.app

import java.net.URI

/**
 * Pure origin rules for the reader shell. The configured server URL is the
 * only origin the WebView may load; TLS is never bypassed, so only HTTPS
 * origins are accepted.
 */
object OriginGuard {

    const val BLANK_URL = "about:blank"

    /**
     * Normalizes a user-entered server URL to an HTTPS origin
     * (`https://host[:port]`). Returns null for anything that is not a bare
     * HTTPS URL: cleartext HTTP, paths, query strings, fragments, user info.
     */
    fun normalizeServerUrl(raw: String): String? {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return null
        val uri = try {
            URI(trimmed)
        } catch (_: Exception) {
            return null
        }
        if (!uri.scheme.equals("https", ignoreCase = true)) return null
        val host = uri.host?.lowercase() ?: return null
        if (host.isEmpty()) return null
        if (uri.userInfo != null) return null
        if (!uri.path.isNullOrEmpty() && uri.path != "/") return null
        if (uri.query != null || uri.fragment != null) return null
        val port = if (uri.port == -1) 443 else uri.port
        return if (port == 443) "https://$host" else "https://$host:$port"
    }

    /** True when [url] belongs to the configured [origin] (or is about:blank). */
    fun isSameOrigin(origin: String, url: String): Boolean {
        if (url == BLANK_URL) return true
        val a = try {
            URI(origin)
        } catch (_: Exception) {
            return false
        }
        val b = try {
            URI(url)
        } catch (_: Exception) {
            return false
        }
        if (!a.scheme.equals("https", ignoreCase = true)) return false
        if (!b.scheme.equals("https", ignoreCase = true)) return false
        if (!a.host.equals(b.host, ignoreCase = true)) return false
        return effectivePort(a) == effectivePort(b)
    }

    /** True when [url] is a network request that must be blocked because it
     * leaves the configured origin. Non-network schemes (data:, blob:) are
     * left to the default WebView handling. */
    fun isBlockedNetworkRequest(origin: String, url: String): Boolean {
        val scheme = try {
            URI(url).scheme?.lowercase()
        } catch (_: Exception) {
            null
        }
        if (scheme != "http" && scheme != "https") return false
        return !isSameOrigin(origin, url)
    }

    private fun effectivePort(uri: URI): Int = if (uri.port == -1) 443 else uri.port
}
