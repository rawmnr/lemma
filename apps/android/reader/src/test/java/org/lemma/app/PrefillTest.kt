package org.lemma.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PrefillTest {

    @Test
    fun `serverUrl normalizes a bare https origin and rejects everything else`() {
        assertEquals("https://192.168.1.196:8443", Prefill.serverUrl(" https://192.168.1.196:8443/ "))
        assertEquals("https://lemma.example.org", Prefill.serverUrl("https://lemma.example.org"))
        assertNull(Prefill.serverUrl(null))
        assertNull(Prefill.serverUrl(""))
        assertNull(Prefill.serverUrl("   "))
        assertNull(Prefill.serverUrl("http://insecure.example.org"))
        assertNull(Prefill.serverUrl("https://lemma.example.org/path"))
    }

    @Test
    fun `wantsAutoSignIn requires credentials and no session cookie`() {
        assertTrue(Prefill.wantsAutoSignIn("a@b.c", "secret-secret", null))
        assertTrue(Prefill.wantsAutoSignIn("a@b.c", "secret-secret", "other=1"))
        assertFalse(Prefill.wantsAutoSignIn("a@b.c", "secret-secret", "better-auth.session_token=abc"))
        assertFalse(Prefill.wantsAutoSignIn("a@b.c", "secret-secret", "__Secure-better-auth.session_token=abc; Path=/"))
        assertFalse(Prefill.wantsAutoSignIn("", "secret-secret", null))
        assertFalse(Prefill.wantsAutoSignIn("a@b.c", "", null))
        assertFalse(Prefill.wantsAutoSignIn(" ", " ", null))
    }

    @Test
    fun `hasSessionCookie detects any session_token cookie`() {
        assertTrue(Prefill.hasSessionCookie("better-auth.session_token=x; Path=/"))
        assertFalse(Prefill.hasSessionCookie("csrf=1"))
        assertFalse(Prefill.hasSessionCookie(null))
    }

    @Test
    fun `normalizeSetCookie keeps attributes but drops Expires`() {
        assertEquals(
            "better-auth.session_token=tok; Path=/; Max-Age=604800; HttpOnly; Secure; SameSite=Lax",
            Prefill.normalizeSetCookie(
                "better-auth.session_token=tok; Path=/; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Max-Age=604800; HttpOnly; Secure; SameSite=Lax",
            ),
        )
        assertEquals(
            "a=b",
            Prefill.normalizeSetCookie("a=b"),
        )
        assertNull(Prefill.normalizeSetCookie("no-equals-sign"))
        assertNull(Prefill.normalizeSetCookie("=novalue; Path=/"))
    }

    @Test
    fun `signInBody produces escaped JSON`() {
        assertEquals(
            "{\"email\":\"a@b.c\",\"password\":\"p@ss\\\"w0rd\\\\x\"}",
            Prefill.signInBody("a@b.c", "p@ss\"w0rd\\x"),
        )
    }
}
