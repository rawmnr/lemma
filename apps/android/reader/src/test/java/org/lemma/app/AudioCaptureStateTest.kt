package org.lemma.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AudioCaptureStateTest {

    @Test
    fun `one capture at a time`() {
        val state = AudioCaptureState()
        assertTrue(state.idle)
        val first = state.claim("op-1")
        assertTrue(first != null)
        assertNull(state.claim("op-2"))
        assertTrue(state.owns("op-1"))
        assertFalse(state.owns("op-2"))
    }

    @Test
    fun `a released capture leaves a fresh claim with a new token`() {
        val state = AudioCaptureState()
        val first = state.claim("op-1")!!
        state.release(first)
        val second = state.claim("op-2")!!
        assertNotSame(first, second)
        assertTrue(second.token > first.token)
    }

    @Test
    fun `phase transitions only apply to the owning operation`() {
        val state = AudioCaptureState()
        val op = state.claim("op-1")!!
        assertTrue(state.awaitingPermission("op-1"))
        assertFalse(state.awaitingPermission("op-2"))
        assertTrue(state.permitted(op))
        assertFalse(state.permitted(op)) // not awaiting any more
        assertTrue(state.finalizing(op))
        assertFalse(state.finalizing(op))
    }

    @Test
    fun `delivery is current only while the operation is finalizing`() {
        val state = AudioCaptureState()
        val op = state.claim("op-1")!!
        assertFalse(state.deliveryCurrent(op.token)) // still recording
        state.permitted(op)
        assertFalse(state.deliveryCurrent(op.token))
        state.finalizing(op)
        assertTrue(state.deliveryCurrent(op.token))
    }

    @Test
    fun `releasing during finalization invalidates the delivery`() {
        val state = AudioCaptureState()
        val op = state.claim("op-1")!!
        state.permitted(op)
        state.finalizing(op)
        // Backgrounding / navigation / destroy / cancel.
        assertTrue(state.release(op))
        assertFalse(state.deliveryCurrent(op.token))
        assertTrue(state.idle)
    }

    @Test
    fun `releaseAll invalidates a delivery that is still in flight`() {
        val state = AudioCaptureState()
        val op = state.claim("op-1")!!
        state.permitted(op)
        state.finalizing(op)
        assertTrue(state.releaseAll())
        assertFalse(state.deliveryCurrent(op.token))
        assertTrue(state.idle)
    }

    @Test
    fun `a stale operation cannot release or transition a newer capture`() {
        val state = AudioCaptureState()
        val stale = state.claim("op-1")!!
        state.release(stale)
        val current = state.claim("op-2")!!
        state.permitted(current)
        assertFalse(state.release(stale))
        assertFalse(state.finalizing(stale))
        assertFalse(state.deliveryCurrent(stale.token))
        assertTrue(state.owns("op-2"))
        assertTrue(state.finalizing(current))
    }

    @Test
    fun `a new capture is refused until the delivery of the previous one settled`() {
        val state = AudioCaptureState()
        val op = state.claim("op-1")!!
        state.permitted(op)
        state.finalizing(op)
        // Still finalizing (file being delivered): no overlap.
        assertNull(state.claim("op-2"))
        state.release(op)
        assertEquals("op-2", state.claim("op-2")?.id)
    }

    @Test
    fun `a delayed callback for A cannot release or deliver into capture B`() {
        // A finishes (or is cancelled) and B starts before A's queued recorder
        // error is dispatched: every side effect of A must be refused.
        val state = AudioCaptureState()
        val a = state.claim("A")!!
        state.permitted(a)
        state.finalizing(a)
        assertTrue(state.release(a))

        val b = state.claim("B")!!
        state.permitted(b)

        // release(A) is what fail(A)/discard(A) gate on.
        assertFalse(state.release(a))
        assertFalse(state.deliveryCurrent(a.token))
        assertFalse(state.finalizing(a))
        // B is untouched: still recording, and its own delivery stays current.
        assertTrue(state.owns("B"))
        assertTrue(state.finalizing(b))
        assertTrue(state.deliveryCurrent(b.token))
    }

    @Test
    fun `permission results for a non-awaiting operation change nothing`() {
        val state = AudioCaptureState()
        val op = state.claim("op-1")!!
        state.permitted(op)
        assertFalse(state.awaitingPermission("op-1"))
        assertTrue(state.owns("op-1"))
    }
}
