package org.lemma.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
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
}
