package org.lemma.app

/**
 * Pure helpers for the debug-only hardware-validation prefill. The values are
 * read from the gitignored `prefill.local` next to `settings.gradle.kts` and
 * baked into DEBUG builds of `:reader` as BuildConfig fields only — release
 * builds compile them as empty strings, and the file is never committed
 * (root `.gitignore` `*.local`), so no credential can leak into the repo,
 * CI artifacts or release APKs.
 */
object Prefill {

    /** localStorage key the web app sets on an explicit sign-out. */
    const val LOCAL_LOGOUT_KEY = "lemma:local-logout:v1"

    /**
     * Normalized HTTPS origin to adopt when no server is stored yet.
     * Null when the prefill is absent or not a bare HTTPS URL.
     */
    fun serverUrl(raw: String?): String? =
        if (raw.isNullOrBlank()) null else OriginGuard.normalizeServerUrl(raw)

    /**
     * True when a prefilled sign-in should run before the first page load:
     * credentials are present and the shared cookie store has no session
     * cookie for the origin yet.
     */
    fun wantsAutoSignIn(email: String, password: String, cookieHeader: String?): Boolean =
        email.isNotBlank() && password.isNotBlank() && !hasSessionCookie(cookieHeader)

    fun hasSessionCookie(cookieHeader: String?): Boolean =
        cookieHeader != null && "session_token" in cookieHeader

    /**
     * Normalizes one `Set-Cookie` header for `CookieManager.setCookie`: keeps
     * the name=value pair and every attribute except `Expires` (whose comma
     * breaks naive header splitting). Returns null for malformed headers.
     */
    fun normalizeSetCookie(header: String): String? {
        val parts = header.split(';')
        val nameValue = parts.firstOrNull()?.trim().orEmpty()
        if (!nameValue.contains('=')) return null
        if (nameValue.substringBefore('=').trim().isEmpty()) return null
        val kept = parts.drop(1)
            .map { it.trim() }
            .filter { it.isNotEmpty() && !it.startsWith("expires", ignoreCase = true) }
        return (listOf(nameValue) + kept).joinToString("; ")
    }

    /** JSON body for `POST /api/auth/sign-in/email`. */
    fun signInBody(email: String, password: String): String =
        "{\"email\":${jsonString(email)},\"password\":${jsonString(password)}}"

    private fun jsonString(value: String): String {
        val sb = StringBuilder("\"")
        for (c in value) {
            when (c) {
                '"' -> sb.append("\\\"")
                '\\' -> sb.append("\\\\")
                '\n' -> sb.append("\\n")
                '\r' -> sb.append("\\r")
                '\t' -> sb.append("\\t")
                else -> if (c < ' ') sb.append(String.format("\\u%04x", c.code)) else sb.append(c)
            }
        }
        return sb.append('"').toString()
    }
}
