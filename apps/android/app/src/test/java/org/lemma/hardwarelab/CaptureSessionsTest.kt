package org.lemma.hardwarelab

import org.junit.Assert.*
import org.junit.Test

class CaptureSessionsTest {
    private val key = PageKey("fourier", "r1", "portrait-520x740-v1", "overview")
    private fun page(key: PageKey = this.key, target: Any = Any(), bounds: Bounds = Bounds(10f, 20f, 210f, 320f)) =
        CaptureSessions.Page(key, target, bounds)

    @Test fun requestedOnyxWaitsForGeometryAndSurvivesPageAndActivityLifecycle() {
        val opened = mutableListOf<CaptureSessions.Session<Any>>()
        var closed = 0
        val sessions = CaptureSessions<Any>(
            open = { session -> opened += session; AutoCloseable { closed++ } },
            changed = {}, event = {},
        )
        sessions.request(CaptureSessions.Mode.ONYX)
        sessions.running(true)
        assertEquals(CaptureSessions.Mode.ONYX, sessions.requested)
        assertEquals(CaptureSessions.Mode.ANDROID, sessions.effective)
        assertTrue(opened.isEmpty())

        val firstTarget = Any()
        sessions.page(page(target = firstTarget))
        val first = opened.single()
        assertEquals(CaptureSessions.Mode.ONYX, sessions.effective)
        assertTrue(sessions.verified(first))
        assertEquals(first.id, sessions.snapshot.rawInputSessionId)

        sessions.page(page(key.copy(page = "example"), Any()))
        val second = opened.last()
        assertNotEquals(first.id, second.id)
        assertEquals(1, closed)
        assertNull(sessions.snapshot.rawInputSessionId)
        var commits = 0
        assertFalse(sessions.accept(first) { commits++ })
        assertTrue(sessions.accept(second) { commits++ })
        assertEquals(1, commits)

        sessions.running(false)
        assertEquals(CaptureSessions.Mode.ONYX, sessions.requested)
        assertEquals(CaptureSessions.Mode.ANDROID, sessions.effective)
        assertFalse(sessions.accept(second) { commits++ })
        sessions.running(true)
        val resumed = opened.last()
        assertNotEquals(second.id, resumed.id)
        assertTrue(sessions.accept(resumed) { commits++ })
        assertEquals(2, commits)
        assertEquals(CaptureSessions.Mode.ONYX, sessions.snapshot.requested)
        assertEquals(resumed.id, sessions.snapshot.activeSessionId)
    }

    @Test fun pageGeometryChangeCreatesNewSessionAndRejectsOldCallbacks() {
        val opened = mutableListOf<CaptureSessions.Session<Any>>()
        var closed = 0
        val target = Any()
        val sessions = CaptureSessions<Any>(
            open = { session -> opened += session; AutoCloseable { closed++ } },
            changed = {}, event = {},
        )
        sessions.request(CaptureSessions.Mode.ONYX)
        sessions.running(true)
        sessions.page(page(target = target))
        val old = opened.single()
        sessions.page(page(target = target, bounds = Bounds(12f, 20f, 212f, 320f)))
        val current = opened.last()
        assertEquals(2, opened.size)
        assertEquals(1, closed)
        assertFalse(sessions.accept(old) { fail("stale callback admitted") })
        assertTrue(sessions.accept(current) {})
    }

    @Test fun initializationFailureKeepsRequestedBackendAndReportsAndroidEffective() {
        var fail = true
        val sessions = CaptureSessions<Any>(
            open = { if (fail) error("SDK unavailable") else AutoCloseable {} },
            changed = {}, event = {},
        )
        sessions.request(CaptureSessions.Mode.ONYX)
        sessions.running(true)
        sessions.page(page())
        assertEquals(CaptureSessions.Mode.ONYX, sessions.snapshot.requested)
        assertEquals(CaptureSessions.Mode.ANDROID, sessions.snapshot.effective)
        assertNotNull(sessions.snapshot.failure)
        assertNull(sessions.snapshot.initializedSessionId)

        fail = false
        sessions.request(CaptureSessions.Mode.ONYX)
        assertEquals(CaptureSessions.Mode.ONYX, sessions.snapshot.effective)
        assertNotNull(sessions.snapshot.initializedSessionId)
    }
}
