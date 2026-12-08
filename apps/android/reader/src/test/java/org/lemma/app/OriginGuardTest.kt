package org.lemma.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class OriginGuardTest {

    @Test
    fun `normalize accepts a bare https URL`() {
        assertEquals("https://lemma.example.org", OriginGuard.normalizeServerUrl("https://lemma.example.org"))
        assertEquals("https://lemma.example.org", OriginGuard.normalizeServerUrl("  https://lemma.example.org/  "))
    }

    @Test
    fun `normalize keeps an explicit port and drops the default port`() {
        assertEquals("https://lemma.example.org:8443", OriginGuard.normalizeServerUrl("https://lemma.example.org:8443"))
        assertEquals("https://lemma.example.org", OriginGuard.normalizeServerUrl("https://lemma.example.org:443"))
    }

    @Test
    fun `normalize accepts Tailscale Serve style hosts`() {
        assertEquals("https://lemma.tailnet.ts.net", OriginGuard.normalizeServerUrl("https://lemma.tailnet.ts.net"))
    }

    @Test
    fun `normalize rejects cleartext and non-https schemes`() {
        assertNull(OriginGuard.normalizeServerUrl("http://lemma.example.org"))
        assertNull(OriginGuard.normalizeServerUrl("ftp://lemma.example.org"))
        assertNull(OriginGuard.normalizeServerUrl("file:///etc/passwd"))
    }

    @Test
    fun `normalize rejects paths queries fragments userinfo and empty input`() {
        assertNull(OriginGuard.normalizeServerUrl("https://lemma.example.org/app"))
        assertNull(OriginGuard.normalizeServerUrl("https://lemma.example.org/?x=1"))
        assertNull(OriginGuard.normalizeServerUrl("https://lemma.example.org/#frag"))
        assertNull(OriginGuard.normalizeServerUrl("https://user:pass@lemma.example.org"))
        assertNull(OriginGuard.normalizeServerUrl(""))
        assertNull(OriginGuard.normalizeServerUrl("   "))
        assertNull(OriginGuard.normalizeServerUrl("not a url"))
    }

    @Test
    fun `isSameOrigin matches scheme host and effective port`() {
        val origin = "https://lemma.example.org"
        assertTrue(OriginGuard.isSameOrigin(origin, "https://lemma.example.org/"))
        assertTrue(OriginGuard.isSameOrigin(origin, "https://lemma.example.org:443/api/me"))
        assertTrue(OriginGuard.isSameOrigin(origin, "https://LEMMA.example.org/documents/1"))
        assertTrue(OriginGuard.isSameOrigin(origin, "about:blank"))
        assertFalse(OriginGuard.isSameOrigin(origin, "https://lemma.example.org:8443/"))
        assertFalse(OriginGuard.isSameOrigin(origin, "https://other.example.org/"))
        assertFalse(OriginGuard.isSameOrigin(origin, "http://lemma.example.org/"))
        assertFalse(OriginGuard.isSameOrigin(origin, "https://lemma.example.org.evil.com/"))
    }

    @Test
    fun `isBlockedNetworkRequest blocks only cross-origin network requests`() {
        val origin = "https://lemma.example.org"
        assertTrue(OriginGuard.isBlockedNetworkRequest(origin, "https://evil.com/x"))
        assertTrue(OriginGuard.isBlockedNetworkRequest(origin, "http://lemma.example.org/"))
        assertFalse(OriginGuard.isBlockedNetworkRequest(origin, "https://lemma.example.org/api/me"))
        assertFalse(OriginGuard.isBlockedNetworkRequest(origin, "data:text/plain,hi"))
        assertFalse(OriginGuard.isBlockedNetworkRequest(origin, "blob:https://lemma.example.org/id"))
    }
}
