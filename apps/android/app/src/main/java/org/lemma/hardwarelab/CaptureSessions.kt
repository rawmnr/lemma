package org.lemma.hardwarelab

/** Main-thread state. Vendor callbacks must be posted to this thread before admission. */
internal class CaptureSessions<T : Any>(
    private val open: (Session<T>) -> AutoCloseable,
    private val changed: () -> Unit,
    private val event: (String) -> Unit,
) {
    enum class Mode { ANDROID, ONYX }

    data class Page<T : Any>(val key: PageKey, val target: T, val bounds: Bounds)
    class Session<T : Any> internal constructor(val id: Long, val page: Page<T>)
    data class Snapshot(
        val requested: Mode,
        val effective: Mode,
        val activeSessionId: Long?,
        val initializedSessionId: Long?,
        val rawInputSessionId: Long?,
        val lastInitializedSessionId: Long?,
        val lastRawInputSessionId: Long?,
        val failure: String?,
    )

    var requested = Mode.ANDROID
        private set
    val effective get() = if (active == null) Mode.ANDROID else Mode.ONYX
    val activeSession: Session<T>? get() = active
    val snapshot get() = Snapshot(
        requested = requested,
        effective = effective,
        activeSessionId = active?.id,
        initializedSessionId = active?.id,
        rawInputSessionId = active?.id?.takeIf { it == lastRawInputId },
        lastInitializedSessionId = lastInitializedId,
        lastRawInputSessionId = lastRawInputId,
        failure = failure,
    )
    var failure: String? = null
        private set

    private var page: Page<T>? = null
    private var running = false
    private var nextId = 0L
    private var active: Session<T>? = null
    private var handle: AutoCloseable? = null
    private var lastInitializedId: Long? = null
    private var lastRawInputId: Long? = null

    fun request(mode: Mode) {
        if (requested == mode && failure == null) return
        requested = mode
        reset()
    }

    fun page(value: Page<T>?) {
        if (samePage(page, value)) return
        page = value
        reset()
    }

    fun running(value: Boolean) {
        if (running == value) return
        running = value
        reset()
    }

    fun accept(session: Session<T>, action: () -> Unit): Boolean {
        if (active !== session) {
            event("Rejected stale ONYX callback for closed session ${session.id}")
            return false
        }
        action()
        return true
    }

    fun verified(session: Session<T>): Boolean {
        if (active !== session) return false
        if (lastRawInputId != session.id) {
            lastRawInputId = session.id
            changed()
        }
        return true
    }

    private fun samePage(a: Page<T>?, b: Page<T>?): Boolean =
        a === b || (a != null && b != null && a.key == b.key && a.target === b.target && a.bounds == b.bounds)

    private fun reset() {
        val wanted = running && requested == Mode.ONYX && page != null
        if (active?.let { wanted && samePage(it.page, page) } == true) return

        closeActive()
        failure = null
        val currentPage = page
        if (wanted && currentPage != null) {
            val session = Session(++nextId, currentPage)
            try {
                val resource = open(session)
                handle = resource
                active = session
                lastInitializedId = session.id
                event("ONYX session ${session.id} initialized; raw input not yet verified")
            } catch (e: Exception) {
                failure = "${e.javaClass.simpleName}: ${e.message}"
                event("ONYX session ${session.id} initialization failed; effective backend Android: $failure")
            } catch (e: LinkageError) {
                failure = "${e.javaClass.simpleName}: ${e.message}"
                event("ONYX session ${session.id} initialization failed; effective backend Android: $failure")
            }
        }
        changed()
    }

    private fun closeActive() {
        val closing = active ?: return
        active = null // Invalidate before vendor teardown; it may itself emit callbacks.
        val resource = handle
        handle = null
        try {
            resource?.close()
            event("ONYX session ${closing.id} closed")
        } catch (e: Exception) {
            event("ONYX session ${closing.id} close failed: $e")
        } catch (e: LinkageError) {
            event("ONYX session ${closing.id} close failed: $e")
        }
    }
}
