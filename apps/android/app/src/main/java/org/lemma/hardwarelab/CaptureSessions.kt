package org.lemma.hardwarelab

/** Process-local gate shared by every capture-session owner in this process.
 *  Engaged before vendor teardown and released only when that teardown returns cleanly.
 *  A teardown that cannot be verified leaves the gate latched for the rest of the process:
 *  a recreated activity must not open a hardware session on top of an uncertain vendor
 *  session. Purely local bookkeeping — no vendor or global system state is touched,
 *  restored or recovered. */
internal object CaptureGate {
    @Volatile private var latchedSessionId: Long? = null
    fun engage(sessionId: Long) { if (latchedSessionId == null) latchedSessionId = sessionId }
    fun release() { latchedSessionId = null }
    val blocked: Boolean get() = latchedSessionId != null
    val blockedBy: Long? get() = latchedSessionId
}

/** Main-thread state. Vendor callbacks are admitted through the owning session's thread-safe
 *  FIFO ([post]) and executed on the main thread ([pump]); [closeActive] drains the FIFO while
 *  the session is still active and seals it before vendor teardown. */
internal class CaptureSessions<T : Any>(
    private val open: (Session<T>) -> AutoCloseable,
    private val changed: () -> Unit,
    private val event: (String) -> Unit,
) {
    enum class Mode { ANDROID, ONYX }

    data class Page<T : Any>(val key: PageKey, val target: T, val bounds: Bounds)

    class Session<T : Any> internal constructor(val id: Long, val page: Page<T>) {
        /** FIFO of accepted callbacks awaiting main-thread execution; guarded by `this`. */
        internal val pending = ArrayDeque<() -> Unit>()

        /** Set atomically with the final drain; [CaptureSessions.post] rejects afterwards. */
        internal var sealed = false

        /** Atomically remove every queued callback and seal the session against new ones. */
        internal fun drainAndSeal(): List<() -> Unit> {
            val drained = ArrayList<() -> Unit>(pending.size)
            synchronized(this) {
                drained.addAll(pending)
                pending.clear()
                sealed = true
            }
            return drained
        }

        internal fun seal() { synchronized(this) { sealed = true } }
    }

    data class Snapshot(
        val requested: Mode,
        val effective: Mode,
        val activeSessionId: Long?,
        val initializedSessionId: Long?,
        val rawInputSessionId: Long?,
        val lastInitializedSessionId: Long?,
        val lastRawInputSessionId: Long?,
        val failure: String?,
        val resumed: Boolean,
        val interactive: Boolean,
        val teardownBlocked: Boolean,
        val teardownBlockedBy: Long?,
    )

    var requested = Mode.ANDROID
        private set

    /** Activity resumed. Hardware capture requires this. */
    var resumed = false
        private set

    /** Window focus and no modal showing (parent-supplied guard). Hardware capture requires this. */
    var interactive = false
        private set

    val effective get() = if (active == null) Mode.ANDROID else Mode.ONYX
    val activeSession: Session<T>? get() = active
    val blocked: Boolean get() = CaptureGate.blocked
    val snapshot get() = Snapshot(
        requested = requested,
        effective = effective,
        activeSessionId = active?.id,
        initializedSessionId = active?.id,
        rawInputSessionId = active?.id?.takeIf { it == lastRawInputId },
        lastInitializedSessionId = lastInitializedId,
        lastRawInputSessionId = lastRawInputId,
        failure = failure,
        resumed = resumed,
        interactive = interactive,
        teardownBlocked = CaptureGate.blocked,
        teardownBlockedBy = CaptureGate.blockedBy,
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

    /** Eligibility: activity resumed + window focus/modal guard (parent-supplied) + valid page. */
    fun eligibility(resumed: Boolean, interactive: Boolean) {
        if (this.resumed == resumed && this.interactive == interactive) return
        this.resumed = resumed
        this.interactive = interactive
        event("Capture eligibility: resumed=$resumed, interactive=$interactive")
        reset()
    }

    fun page(value: Page<T>?) {
        if (samePage(page, value)) return
        page = value
        reset()
    }

    /** Clear the stored page only for its current target, whether or not a session is open. */
    fun clearPage(target: T) {
        val current = page ?: return
        if (current.target !== target) {
            event("clearPage ignored: stale target does not own the current page")
            return
        }
        page = null
        reset()
    }

    fun running(value: Boolean) {
        if (running == value) return
        running = value
        reset()
    }

    /** Thread-safe admission for a vendor callback on any thread. True means the callback is
     *  queued and will execute exactly once on the main thread (via [pump] or the close drain).
     *  False means rejected: the session is sealed (closed or mid explicit Clear). */
    fun post(session: Session<T>, name: String, action: () -> Unit): Boolean {
        synchronized(session) {
            if (session.sealed) {
                event("Rejected ONYX callback for session ${session.id} ($name): session sealed")
                return false
            }
            session.pending.addLast(action)
            return true
        }
    }

    /** Executes the session FIFO on the calling (main) thread, in call order. */
    fun pump(session: Session<T>) {
        while (true) {
            val next = synchronized(session) {
                if (session.pending.isEmpty()) null else session.pending.removeFirst()
            } ?: return
            if (!accept(session, next)) return
        }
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

    /** Explicit Clear: complete whatever is already queued for the active session (the final
     *  pre-Clear callback commits), then run the mutation, then close the sealed session and
     *  reopen a fresh one, so no callback from before the Clear can ever be admitted again. */
    fun resetCapture(action: () -> Unit) {
        val current = active
        if (current == null) {
            action()
            return
        }
        current.drainAndSeal().forEach { accept(current, it) }
        event("Explicit Clear: pre-Clear capture committed and sealed; stale vendor input will be rejected")
        action()
        closeActive()
        reset()
    }

    private fun samePage(a: Page<T>?, b: Page<T>?): Boolean =
        a === b || (a != null && b != null && a.key == b.key && a.target === b.target && a.bounds == b.bounds)

    private fun reset() {
        if (active?.let {
                running && requested == Mode.ONYX && page != null && resumed && interactive &&
                    !CaptureGate.blocked && samePage(it.page, page)
            } == true
        ) return

        failure = null
        closeActive()
        val blocked = CaptureGate.blocked
        val wanted = running && requested == Mode.ONYX && page != null && resumed && interactive
        when {
            blocked -> {
                if (failure == null) {
                    failure = "Hardware capture blocked for this process: ONYX session ${CaptureGate.blockedBy} " +
                        "teardown could not be verified; Android baseline remains enabled"
                }
                event("Capture blocked: $failure")
            }
            wanted -> {
                val currentPage = checkNotNull(page)
                val session = Session(++nextId, currentPage)
                try {
                    val resource = open(session)
                    handle = resource
                    active = session
                    lastInitializedId = session.id
                    event("ONYX session ${session.id} initialized; raw input not yet verified")
                } catch (e: Exception) {
                    session.seal() // the vendor may still emit late callbacks for the failed attach
                    failure = "${e.javaClass.simpleName}: ${e.message}"
                    event("ONYX session ${session.id} initialization failed; effective backend Android: $failure")
                } catch (e: LinkageError) {
                    session.seal()
                    failure = "${e.javaClass.simpleName}: ${e.message}"
                    event("ONYX session ${session.id} initialization failed; effective backend Android: $failure")
                }
            }
        }
        changed()
    }

    private fun closeActive() {
        val closing = active ?: return
        // Capture-complete callbacks already enqueued for this session run while it is still the
        // active session, and always before any geometry/target mutation or vendor teardown.
        closing.drainAndSeal().forEach { accept(closing, it) }
        active = null // Invalidate before vendor teardown; it may itself emit callbacks.
        val resource = handle
        handle = null
        CaptureGate.engage(closing.id)
        try {
            resource?.close()
            CaptureGate.release()
            event("ONYX session ${closing.id} closed")
        } catch (e: Exception) {
            failure = "Teardown uncertain (${e.javaClass.simpleName}: ${e.message}); " +
                "hardware capture blocked for this process"
            event("ONYX session ${closing.id} $failure")
        } catch (e: LinkageError) {
            failure = "Teardown uncertain (${e.javaClass.simpleName}: ${e.message}); " +
                "hardware capture blocked for this process"
            event("ONYX session ${closing.id} $failure")
        }
    }
}