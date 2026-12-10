package org.lemma.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.lemma.app.MicPermissionCoordinator.NativeDecision
import org.lemma.app.MicPermissionCoordinator.Outcome
import org.lemma.app.MicPermissionCoordinator.WebDecision

class MicPermissionCoordinatorTest {

    private val origin = "https://lemma.example.org"
    private val audio = listOf(MicPermissionGate.RESOURCE_AUDIO_CAPTURE)

    @Test
    fun `grants immediately when runtime permission is held and origin matches`() {
        val c = MicPermissionCoordinator()
        assertEquals(
            WebDecision.GRANT,
            c.onWebRequest("a", origin, audio, origin, runtimeGranted = true),
        )
        assertFalse(c.runtimeInFlight())
    }

    @Test
    fun `denies wrong origin and non-audio resources without starting a runtime request`() {
        val c = MicPermissionCoordinator()
        assertEquals(
            WebDecision.DENY,
            c.onWebRequest("a", "https://evil.example.net", audio, origin, runtimeGranted = false),
        )
        assertEquals(
            WebDecision.DENY,
            c.onWebRequest("b", origin, listOf("android.webkit.resource.VIDEO_CAPTURE"), origin, runtimeGranted = false),
        )
        assertFalse(c.runtimeInFlight())
    }

    @Test
    fun `starts one runtime request and grants on callback after revalidation`() {
        val c = MicPermissionCoordinator()
        assertEquals(
            WebDecision.START_RUNTIME,
            c.onWebRequest("a", origin, audio, origin, runtimeGranted = false),
        )
        assertTrue(c.runtimeInFlight())
        assertEquals(Outcome.WebGranted("a"), c.onCallback(origin, runtimeGrantedNow = true))
        assertFalse(c.runtimeInFlight())
    }

    @Test
    fun `denies on callback when the runtime permission was denied`() {
        val c = MicPermissionCoordinator()
        c.onWebRequest("a", origin, audio, origin, runtimeGranted = false)
        assertEquals(Outcome.WebDenied("a"), c.onCallback(origin, runtimeGrantedNow = false))
        assertFalse(c.runtimeInFlight())
    }

    @Test
    fun `denies on callback when the configured origin changed (navigation)`() {
        val c = MicPermissionCoordinator()
        c.onWebRequest("a", origin, audio, origin, runtimeGranted = false)
        assertEquals(
            Outcome.WebDenied("a"),
            c.onCallback("https://other.example.org", runtimeGrantedNow = true),
        )
    }

    @Test
    fun `denies on callback when the permission is no longer actually held`() {
        val c = MicPermissionCoordinator()
        c.onWebRequest("a", origin, audio, origin, runtimeGranted = false)
        // grantResults said granted, but the app no longer holds the permission.
        assertEquals(Outcome.WebDenied("a"), c.onCallback(origin, runtimeGrantedNow = false))
    }

    @Test
    fun `competing request while runtime in flight is denied and does not replace the original`() {
        val c = MicPermissionCoordinator()
        assertEquals(
            WebDecision.START_RUNTIME,
            c.onWebRequest("a", origin, audio, origin, runtimeGranted = false),
        )
        assertEquals(
            WebDecision.DENY_RUNTIME_BUSY,
            c.onWebRequest("b", origin, audio, origin, runtimeGranted = false),
        )
        // The original still answers its own callback.
        assertEquals(Outcome.WebGranted("a"), c.onCallback(origin, runtimeGrantedNow = true))
        assertFalse(c.runtimeInFlight())
    }

    @Test
    fun `cancellation of A then competing B before A callback grants nothing and frees the slot`() {
        val c = MicPermissionCoordinator()
        assertEquals(
            WebDecision.START_RUNTIME,
            c.onWebRequest("a", origin, audio, origin, runtimeGranted = false),
        )
        // Page cancels A; the runtime request stays in flight.
        c.onPageCanceled("a")
        assertTrue(c.runtimeInFlight())
        // B arrives before A's runtime callback: denied as busy, never replaces A.
        assertEquals(
            WebDecision.DENY_RUNTIME_BUSY,
            c.onWebRequest("b", origin, audio, origin, runtimeGranted = false),
        )
        // A's callback arrives: nothing is granted (A was canceled), slot frees.
        assertNull(c.onCallback(origin, runtimeGrantedNow = true))
        assertFalse(c.runtimeInFlight())
        // A later request with the permission now held is granted directly.
        assertEquals(
            WebDecision.GRANT,
            c.onWebRequest("c", origin, audio, origin, runtimeGranted = true),
        )
    }

    @Test
    fun `callback with nothing pending retires nothing and grants nothing`() {
        val c = MicPermissionCoordinator()
        assertNull(c.onCallback(origin, runtimeGrantedNow = true))
        assertFalse(c.runtimeInFlight())
    }

    @Test
    fun `invalidate drops the pending web request so a late callback grants nothing`() {
        val c = MicPermissionCoordinator()
        c.onWebRequest("a", origin, audio, origin, runtimeGranted = false)
        c.invalidate() // server settings / navigation
        assertNull(c.onCallback(origin, runtimeGrantedNow = true))
        assertFalse(c.runtimeInFlight())
    }

    @Test
    fun `native capture is granted directly when the runtime permission is held`() {
        val c = MicPermissionCoordinator()
        assertEquals(NativeDecision.GRANT, c.onNativeRequest("op-1", runtimeGranted = true))
        assertFalse(c.runtimeInFlight())
    }

    @Test
    fun `native capture starts one runtime request and is granted only on its own callback`() {
        val c = MicPermissionCoordinator()
        assertEquals(NativeDecision.START_RUNTIME, c.onNativeRequest("op-1", runtimeGranted = false))
        assertTrue(c.runtimeInFlight())
        assertEquals(Outcome.NativeGranted("op-1"), c.onCallback(null, runtimeGrantedNow = true))
        assertFalse(c.runtimeInFlight())
    }

    @Test
    fun `native capture denial retires the slot so a retry can ask again`() {
        val c = MicPermissionCoordinator()
        assertEquals(NativeDecision.START_RUNTIME, c.onNativeRequest("op-1", runtimeGranted = false))
        assertEquals(Outcome.NativeDenied("op-1"), c.onCallback(null, runtimeGrantedNow = false))
        assertFalse(c.runtimeInFlight())
        // Retry after the denial asks for the runtime permission again.
        assertEquals(NativeDecision.START_RUNTIME, c.onNativeRequest("op-2", runtimeGranted = false))
        assertEquals(Outcome.NativeGranted("op-2"), c.onCallback(null, runtimeGrantedNow = true))
    }

    @Test
    fun `a capture abandoned by pause then denied still retires the runtime slot`() {
        val c = MicPermissionCoordinator()
        assertEquals(NativeDecision.START_RUNTIME, c.onNativeRequest("op-1", runtimeGranted = false))
        // Backgrounding cancels the capture operation but not the dialog.
        c.onNativeAbandoned("op-1")
        assertTrue(c.runtimeInFlight())
        // The user answers anyway: the slot is retired and nothing starts.
        assertNull(c.onCallback(null, runtimeGrantedNow = true))
        assertFalse(c.runtimeInFlight())
        // Retry works, including a granted retry.
        assertEquals(NativeDecision.START_RUNTIME, c.onNativeRequest("op-2", runtimeGranted = false))
        assertEquals(Outcome.NativeGranted("op-2"), c.onCallback(null, runtimeGrantedNow = true))
    }

    @Test
    fun `an abandoned capture whose callback is denied does not leak the slot either`() {
        val c = MicPermissionCoordinator()
        c.onNativeRequest("op-1", runtimeGranted = false)
        c.onNativeAbandoned("op-1")
        assertNull(c.onCallback(null, runtimeGrantedNow = false))
        assertFalse(c.runtimeInFlight())
        assertEquals(NativeDecision.START_RUNTIME, c.onNativeRequest("op-2", runtimeGranted = false))
    }

    @Test
    fun `a web request cannot steal the runtime slot from a pending native capture`() {
        val c = MicPermissionCoordinator()
        c.onNativeRequest("op-1", runtimeGranted = false)
        assertEquals(
            WebDecision.DENY_RUNTIME_BUSY,
            c.onWebRequest("a", origin, audio, origin, runtimeGranted = false),
        )
        assertEquals(Outcome.NativeGranted("op-1"), c.onCallback(null, runtimeGrantedNow = true))
        // The slot is free again for the WebView flow.
        assertEquals(
            WebDecision.GRANT,
            c.onWebRequest("b", origin, audio, origin, runtimeGranted = true),
        )
    }

    @Test
    fun `a native capture cannot steal the runtime slot from a pending web request`() {
        val c = MicPermissionCoordinator()
        c.onWebRequest("a", origin, audio, origin, runtimeGranted = false)
        assertEquals(NativeDecision.DENY_RUNTIME_BUSY, c.onNativeRequest("op-1", runtimeGranted = false))
        assertEquals(Outcome.WebGranted("a"), c.onCallback(origin, runtimeGrantedNow = true))
        assertFalse(c.runtimeInFlight())
    }

    @Test
    fun `a second native capture is refused while one is pending`() {
        val c = MicPermissionCoordinator()
        c.onNativeRequest("op-1", runtimeGranted = false)
        assertEquals(NativeDecision.DENY_RUNTIME_BUSY, c.onNativeRequest("op-2", runtimeGranted = false))
        assertEquals(Outcome.NativeGranted("op-1"), c.onCallback(null, runtimeGrantedNow = true))
        // The refused capture never inherits the grant.
        assertNull(c.onCallback(null, runtimeGrantedNow = true))
    }

    @Test
    fun `invalidate drops a pending native capture so a late callback grants nothing`() {
        val c = MicPermissionCoordinator()
        c.onNativeRequest("op-1", runtimeGranted = false)
        c.invalidate() // navigation / backgrounding
        assertNull(c.onCallback(null, runtimeGrantedNow = true))
        assertFalse(c.runtimeInFlight())
    }
}
