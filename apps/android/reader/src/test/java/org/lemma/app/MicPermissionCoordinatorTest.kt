package org.lemma.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.lemma.app.MicPermissionCoordinator.NativeDecision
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
        assertEquals(WebDecision.GRANT, c.onRuntimeResult("a", origin, runtimeGrantedNow = true))
        assertFalse(c.runtimeInFlight())
    }

    @Test
    fun `denies on callback when the runtime permission was denied`() {
        val c = MicPermissionCoordinator()
        c.onWebRequest("a", origin, audio, origin, runtimeGranted = false)
        assertEquals(WebDecision.DENY, c.onRuntimeResult("a", origin, runtimeGrantedNow = false))
    }

    @Test
    fun `denies on callback when the configured origin changed (navigation)`() {
        val c = MicPermissionCoordinator()
        c.onWebRequest("a", origin, audio, origin, runtimeGranted = false)
        assertEquals(
            WebDecision.DENY,
            c.onRuntimeResult("a", "https://other.example.org", runtimeGrantedNow = true),
        )
    }

    @Test
    fun `denies on callback when the permission is no longer actually held`() {
        val c = MicPermissionCoordinator()
        c.onWebRequest("a", origin, audio, origin, runtimeGranted = false)
        // grantResults said granted, but the app no longer holds the permission.
        assertEquals(WebDecision.DENY, c.onRuntimeResult("a", origin, runtimeGrantedNow = false))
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
        assertEquals(WebDecision.GRANT, c.onRuntimeResult("a", origin, runtimeGrantedNow = true))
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
        assertEquals(WebDecision.DENY, c.onRuntimeResult("a", origin, runtimeGrantedNow = true))
        assertFalse(c.runtimeInFlight())
        // A later request with the permission now held is granted directly.
        assertEquals(
            WebDecision.GRANT,
            c.onWebRequest("c", origin, audio, origin, runtimeGranted = true),
        )
    }

    @Test
    fun `runtime callback for an unknown id grants nothing`() {
        val c = MicPermissionCoordinator()
        c.onWebRequest("a", origin, audio, origin, runtimeGranted = false)
        assertEquals(WebDecision.DENY, c.onRuntimeResult("zzz", origin, runtimeGrantedNow = true))
    }

    @Test
    fun `invalidate drops the pending web request so a late callback grants nothing`() {
        val c = MicPermissionCoordinator()
        c.onWebRequest("a", origin, audio, origin, runtimeGranted = false)
        c.invalidate() // server settings / navigation
        assertEquals(WebDecision.DENY, c.onRuntimeResult("a", origin, runtimeGrantedNow = true))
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
        assertTrue(c.onNativeResult("op-1", runtimeGrantedNow = true))
        assertFalse(c.runtimeInFlight())
    }

    @Test
    fun `native capture is not granted when the runtime permission was denied`() {
        val c = MicPermissionCoordinator()
        c.onNativeRequest("op-1", runtimeGranted = false)
        assertFalse(c.onNativeResult("op-1", runtimeGrantedNow = false))
        assertFalse(c.runtimeInFlight())
    }

    @Test
    fun `a web request cannot steal the runtime slot from a pending native capture`() {
        val c = MicPermissionCoordinator()
        c.onNativeRequest("op-1", runtimeGranted = false)
        assertEquals(
            WebDecision.DENY_RUNTIME_BUSY,
            c.onWebRequest("a", origin, audio, origin, runtimeGranted = false),
        )
        assertTrue(c.onNativeResult("op-1", runtimeGrantedNow = true))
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
        assertEquals(WebDecision.GRANT, c.onRuntimeResult("a", origin, runtimeGrantedNow = true))
        assertFalse(c.runtimeInFlight())
    }

    @Test
    fun `a second native capture is refused while one is pending`() {
        val c = MicPermissionCoordinator()
        c.onNativeRequest("op-1", runtimeGranted = false)
        assertEquals(NativeDecision.DENY_RUNTIME_BUSY, c.onNativeRequest("op-2", runtimeGranted = false))
        assertTrue(c.onNativeResult("op-1", runtimeGrantedNow = true))
        // The refused capture never inherits the grant.
        assertFalse(c.onNativeResult("op-2", runtimeGrantedNow = true))
    }

    @Test
    fun `invalidate drops a pending native capture so a late callback grants nothing`() {
        val c = MicPermissionCoordinator()
        c.onNativeRequest("op-1", runtimeGranted = false)
        c.invalidate() // navigation / backgrounding
        assertFalse(c.onNativeResult("op-1", runtimeGrantedNow = true))
        assertFalse(c.runtimeInFlight())
    }

    @Test
    fun `a web callback does not consume a native grant`() {
        val c = MicPermissionCoordinator()
        c.onNativeRequest("op-1", runtimeGranted = false)
        assertEquals(WebDecision.DENY, c.onRuntimeResult("a", origin, runtimeGrantedNow = true))
        assertTrue(c.onNativeResult("op-1", runtimeGrantedNow = true))
    }
}
