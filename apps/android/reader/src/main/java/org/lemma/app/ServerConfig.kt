package org.lemma.app

/** Minimal string store behind the persistent server URL setting. */
interface StringStore {
    fun get(): String?
    fun put(value: String?)
}

/**
 * The single persistent setting of the reader shell: the HTTPS origin of the
 * LEMMA server (e.g. a Tailscale Serve URL). Stored values are always
 * normalized origins produced by [OriginGuard.normalizeServerUrl].
 */
class ServerConfig(private val store: StringStore) {

    fun getServerUrl(): String? = store.get()

    /** Stores [raw] normalized; returns the normalized origin or null when invalid. */
    fun setServerUrl(raw: String): String? {
        val normalized = OriginGuard.normalizeServerUrl(raw) ?: return null
        store.put(normalized)
        return normalized
    }

    fun clear() = store.put(null)
}
