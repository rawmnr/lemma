package org.lemma.app

/**
 * Pure capture-lifecycle state for native voice dictation (P1.3-B).
 *
 * One [Op] owns the microphone from the moment a page asks for a capture until
 * its finalization has been *delivered*. Keeping the operation current through
 * finalization is what makes the shell unable to overlap two captures and able
 * to drop the audio of one that was invalidated while its file was being read.
 *
 * Invariants (all unit-tested on the JVM):
 * - [claim] succeeds once and refuses while any operation is current.
 * - Stop/cancel/finalize transitions only apply to the owning operation, so a
 *   late message from an older capture cannot touch a newer one.
 * - [deliveryCurrent] is false as soon as the operation is released for any
 *   reason (page cancel, backgrounding, navigation, origin change, destroy),
 *   which is how in-flight delivery is invalidated.
 */
internal class AudioCaptureState {

    enum class Phase {
        AWAITING_PERMISSION,
        RECORDING,
        FINALIZING,
    }

    class Op internal constructor(val id: String, val token: Long) {
        var phase = Phase.AWAITING_PERMISSION
            internal set
    }

    var current: Op? = null
        private set

    val idle: Boolean get() = current == null

    private var tokens = 0L

    /** Starts tracking [id], or returns null when another capture is live. */
    fun claim(id: String): Op? {
        if (current != null) return null
        tokens += 1
        val op = Op(id, tokens)
        current = op
        return op
    }

    /** True when [id] is the operation that currently owns the microphone. */
    fun owns(id: String): Boolean = current?.id == id

    /** True when [id] is still waiting for the runtime permission. */
    fun awaitingPermission(id: String): Boolean =
        current?.let { it.id == id && it.phase == Phase.AWAITING_PERMISSION } == true

    /** The operation left the permission wait; true only for the owner. */
    fun permitted(op: Op): Boolean = transition(op, Phase.AWAITING_PERMISSION, Phase.RECORDING)

    /** The operation began finalizing; true only when it was recording. */
    fun finalizing(op: Op): Boolean = transition(op, Phase.RECORDING, Phase.FINALIZING)

    /**
     * True while a delivery for [token] may still be posted: the operation is
     * current and is exactly the one finalizing.
     */
    fun deliveryCurrent(token: Long): Boolean =
        current?.let { it.token == token && it.phase == Phase.FINALIZING } == true

    /** Drops [op] if it is current; true when something was released. */
    fun release(op: Op): Boolean {
        if (current !== op) return false
        current = null
        return true
    }

    /** Drops any current operation; true when something was released. */
    fun releaseAll(): Boolean {
        if (current == null) return false
        current = null
        return true
    }

    private fun transition(op: Op, from: Phase, to: Phase): Boolean {
        if (current !== op || op.phase != from) return false
        op.phase = to
        return true
    }
}
