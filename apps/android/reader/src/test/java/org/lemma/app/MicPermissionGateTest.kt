package org.lemma.app

import org.junit.Assert.assertEquals
import org.junit.Test

class MicPermissionGateTest {

    private val origin = "https://lemma.example.org"
    private val audio = arrayOf(MicPermissionGate.RESOURCE_AUDIO_CAPTURE)

    @Test
    fun `grants audio capture for the configured origin when runtime permission is held`() {
        assertEquals(
            MicPermissionGate.Decision.GRANT,
            MicPermissionGate.decide(origin, "https://lemma.example.org", audio, true),
        )
    }

    @Test
    fun `requests the runtime permission for the configured origin when not yet held`() {
        assertEquals(
            MicPermissionGate.Decision.REQUEST_RUNTIME_PERMISSION,
            MicPermissionGate.decide(origin, "https://lemma.example.org", audio, false),
        )
    }

    @Test
    fun `matches the configured origin with an explicit default port`() {
        assertEquals(
            MicPermissionGate.Decision.GRANT,
            MicPermissionGate.decide("https://lemma.example.org:443", "https://lemma.example.org", audio, true),
        )
    }

    @Test
    fun `denies a different origin`() {
        assertEquals(
            MicPermissionGate.Decision.DENY,
            MicPermissionGate.decide(origin, "https://evil.example.net", audio, true),
        )
    }

    @Test
    fun `denies a different port on the same host`() {
        assertEquals(
            MicPermissionGate.Decision.DENY,
            MicPermissionGate.decide("https://lemma.example.org", "https://lemma.example.org:8443", audio, true),
        )
    }

    @Test
    fun `denies cleartext origins even on the same host`() {
        assertEquals(
            MicPermissionGate.Decision.DENY,
            MicPermissionGate.decide(origin, "http://lemma.example.org", audio, true),
        )
    }

    @Test
    fun `denies video capture even for the configured origin`() {
        assertEquals(
            MicPermissionGate.Decision.DENY,
            MicPermissionGate.decide(
                origin,
                origin,
                arrayOf(MicPermissionGate.RESOURCE_AUDIO_CAPTURE, "android.webkit.resource.VIDEO_CAPTURE"),
                true,
            ),
        )
    }

    @Test
    fun `denies video-only capture`() {
        assertEquals(
            MicPermissionGate.Decision.DENY,
            MicPermissionGate.decide(origin, origin, arrayOf("android.webkit.resource.VIDEO_CAPTURE"), true),
        )
    }

    @Test
    fun `denies an empty resource list`() {
        assertEquals(
            MicPermissionGate.Decision.DENY,
            MicPermissionGate.decide(origin, origin, emptyArray(), true),
        )
    }

    @Test
    fun `denies when the configured origin is missing`() {
        assertEquals(
            MicPermissionGate.Decision.DENY,
            MicPermissionGate.decide(null, origin, audio, true),
        )
    }

    @Test
    fun `denies when the requesting origin is missing`() {
        assertEquals(
            MicPermissionGate.Decision.DENY,
            MicPermissionGate.decide(origin, null, audio, true),
        )
    }
}
