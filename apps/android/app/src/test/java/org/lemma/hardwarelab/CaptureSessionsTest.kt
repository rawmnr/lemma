package org.lemma.hardwarelab

import org.junit.Assert.*
import org.junit.Before
import org.junit.Test

class CaptureSessionsTest {
    private val key = PageKey("fourier", "r1", "portrait-520x740-v1", "overview")
    private fun page(key: PageKey = this.key, target: Any = Any(), bounds: Bounds = Bounds(10f, 20f, 210f, 320f)) =
        CaptureSessions.Page(key, target, bounds)

    /** The process capture gate is shared across tests; each test starts with it open. */
    @Before fun resetProcessGate() {
        CaptureGate.release()
    }

    /** Fake vendor backend: counts open attempts and closes, can fail init or teardown. */
    private class FakeVendor {
        val attempts = mutableListOf<CaptureSessions.Session<Any>>()
        var closed = 0
        var failNextOpen: Exception? = null
        var failClose = false

        fun newSessions() = CaptureSessions<Any>(
            open = { session ->
                attempts += session
                failNextOpen?.let { failNextOpen = null; throw it }
                AutoCloseable {
                    if (failClose) throw RuntimeException("vendor teardown failed")
                    closed++
                }
            },
            changed = {},
            event = {},
        )
    }

    @Test fun requestedOnyxWaitsForGeometryAndSurvivesPageAndActivityLifecycle() {
        val vendor = FakeVendor()
        val sessions = vendor.newSessions()
        sessions.eligibility(true, true)
        sessions.request(CaptureSessions.Mode.ONYX)
        sessions.running(true)
        assertEquals(CaptureSessions.Mode.ONYX, sessions.requested)
        assertEquals(CaptureSessions.Mode.ANDROID, sessions.effective)
        assertTrue(vendor.attempts.isEmpty())

        val firstTarget = Any()
        sessions.page(page(target = firstTarget))
        val first = vendor.attempts.single()
        assertEquals(CaptureSessions.Mode.ONYX, sessions.effective)
        assertTrue(sessions.verified(first))
        assertEquals(first.id, sessions.snapshot.rawInputSessionId)

        sessions.page(page(key.copy(page = "example"), Any()))
        val second = vendor.attempts.last()
        assertNotEquals(first.id, second.id)
        assertEquals(1, vendor.closed)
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
        val resumed = vendor.attempts.last()
        assertNotEquals(second.id, resumed.id)
        assertTrue(sessions.accept(resumed) { commits++ })
        assertEquals(2, commits)
        assertEquals(CaptureSessions.Mode.ONYX, sessions.snapshot.requested)
        assertEquals(resumed.id, sessions.snapshot.activeSessionId)
    }

    @Test fun pageGeometryChangeCreatesNewSessionAndRejectsOldCallbacks() {
        val vendor = FakeVendor()
        val sessions = vendor.newSessions()
        sessions.eligibility(true, true)
        sessions.request(CaptureSessions.Mode.ONYX)
        sessions.running(true)
        val target = Any()
        sessions.page(page(target = target))
        val old = vendor.attempts.single()
        sessions.page(page(target = target, bounds = Bounds(12f, 20f, 212f, 320f)))
        val current = vendor.attempts.last()
        assertEquals(2, vendor.attempts.size)
        assertEquals(1, vendor.closed)
        assertFalse(sessions.accept(old) { fail("stale callback admitted") })
        assertTrue(sessions.accept(current) {})
    }

    @Test fun initializationFailureKeepsRequestedBackendAndReportsAndroidEffective() {
        val vendor = FakeVendor()
        val sessions = vendor.newSessions()
        sessions.eligibility(true, true)
        vendor.failNextOpen = IllegalStateException("SDK unavailable")
        sessions.request(CaptureSessions.Mode.ONYX)
        sessions.running(true)
        sessions.page(page())
        assertEquals(1, vendor.attempts.size)
        assertEquals(CaptureSessions.Mode.ONYX, sessions.snapshot.requested)
        assertEquals(CaptureSessions.Mode.ANDROID, sessions.snapshot.effective)
        assertNotNull(sessions.snapshot.failure)
        assertNull(sessions.snapshot.initializedSessionId)
        assertEquals(0, vendor.closed)

        sessions.request(CaptureSessions.Mode.ONYX) // retry after the cause clears
        assertEquals(2, vendor.attempts.size)
        assertEquals(CaptureSessions.Mode.ONYX, sessions.snapshot.effective)
        assertNotNull(sessions.snapshot.initializedSessionId)
        assertNull(sessions.snapshot.failure)
    }

    @Test fun eligibilityRequiresResumedFocusAndValidPage() {
        val vendor = FakeVendor()
        val sessions = vendor.newSessions()
        // Defaults: not resumed, not interactive -> nothing may open.
        sessions.request(CaptureSessions.Mode.ONYX)
        sessions.running(true)
        sessions.page(page())
        assertTrue(vendor.attempts.isEmpty())
        assertEquals(CaptureSessions.Mode.ANDROID, sessions.effective)
        assertFalse(sessions.snapshot.resumed)
        assertFalse(sessions.snapshot.interactive)

        sessions.eligibility(true, false) // focused, but a modal dialog is showing
        assertTrue(vendor.attempts.isEmpty())
        sessions.eligibility(false, true) // resumed, but the window has no focus
        assertTrue(vendor.attempts.isEmpty())

        sessions.eligibility(true, true)
        assertEquals(1, vendor.attempts.size)
        val first = vendor.attempts.single()
        assertEquals(CaptureSessions.Mode.ONYX, sessions.effective)

        sessions.eligibility(true, false) // modal appears -> live hardware session closes
        assertEquals(1, vendor.closed)
        assertFalse(sessions.accept(first) { fail("stale callback admitted") })
        assertEquals(CaptureSessions.Mode.ANDROID, sessions.effective)

        sessions.eligibility(true, true) // modal dismissed -> fresh session
        assertEquals(2, vendor.attempts.size)
        assertNotEquals(first.id, vendor.attempts.last().id)
        assertEquals(CaptureSessions.Mode.ONYX, sessions.effective)
    }

    @Test fun enqueuedCallbacksDrainInFifoOrderBeforeTeardown() {
        val vendor = FakeVendor()
        val sessions = vendor.newSessions()
        sessions.eligibility(true, true)
        sessions.request(CaptureSessions.Mode.ONYX)
        sessions.running(true)
        sessions.page(page())
        val session = vendor.attempts.single()
        val executed = mutableListOf<String>()
        assertTrue(sessions.post(session, "a") { executed += "a" })
        assertTrue(sessions.post(session, "b") { executed += "b" })
        assertTrue(sessions.post(session, "c") { executed += "c" })
        sessions.pump(session)
        assertEquals(listOf("a", "b", "c"), executed)

        var closedWhenDrained = -1
        assertTrue(sessions.post(session, "d") { executed += "d"; closedWhenDrained = vendor.closed })
        assertEquals(listOf("a", "b", "c"), executed) // enqueued, not yet pumped

        sessions.running(false) // close: drains "d" while the session is still active
        assertEquals(listOf("a", "b", "c", "d"), executed)
        assertEquals(0, closedWhenDrained) // executed strictly before vendor teardown
        assertEquals(1, vendor.closed)

        assertFalse(sessions.post(session, "e") { executed += "e" }) // sealed: stale rejected
        sessions.pump(session)
        assertEquals(listOf("a", "b", "c", "d"), executed)
    }

    @Test fun concurrentEnqueuesDuringCloseAreDrainedOrRejectedInFifoOrder() {
        val vendor = FakeVendor()
        val sessions = vendor.newSessions()
        sessions.eligibility(true, true)
        sessions.request(CaptureSessions.Mode.ONYX)
        sessions.running(true)
        sessions.page(page())
        val session = vendor.attempts.single()
        val executed = java.util.concurrent.ConcurrentLinkedQueue<Int>()
        val rejected = java.util.concurrent.ConcurrentLinkedQueue<Int>()
        val observedAfterTeardown = java.util.concurrent.ConcurrentLinkedQueue<Int>()
        val go = java.util.concurrent.CountDownLatch(1)
        val threads = (1..4).map { thread ->
            Thread {
                go.await()
                for (i in 1..50) {
                    val label = thread * 1000 + i
                    val accepted = sessions.post(session, "t$thread/$i") {
                        if (vendor.closed > 0) observedAfterTeardown.add(label)
                        executed.add(label)
                    }
                    if (!accepted) rejected.add(label)
                }
            }
        }
        threads.forEach { it.start() }
        go.countDown()
        Thread.sleep(20) // overlap close with vendor threads still posting
        sessions.running(false)
        threads.forEach { it.join() }
        sessions.pump(session) // any pump still queued for the sealed session must find nothing

        assertEquals(1, vendor.closed)
        assertTrue(observedAfterTeardown.isEmpty()) // no callback ever ran after vendor teardown
        assertEquals(200, executed.size + rejected.size) // each attempt accounted exactly once
        assertTrue(executed.toSet().isEmpty() || rejected.none { it in executed.toSet() }) // no double execution
        for (thread in 1..4) { // per-producer FIFO order is preserved
            val ids = executed.filter { it / 1000 == thread }.map { it % 1000 }
            assertEquals(ids.sorted(), ids)
        }
    }

    @Test fun teardownFailureLatchesProcessGateAcrossRecreatedInstances() {
        val vendor = FakeVendor()
        val sessions = vendor.newSessions()
        sessions.eligibility(true, true)
        sessions.request(CaptureSessions.Mode.ONYX)
        sessions.running(true)
        sessions.page(page())
        assertEquals(1, vendor.attempts.size)

        vendor.failClose = true
        sessions.running(false) // teardown throws -> uncertain, gate latches
        assertTrue(sessions.snapshot.teardownBlocked)
        assertEquals(vendor.attempts.first().id, sessions.snapshot.teardownBlockedBy)
        assertNotNull(sessions.snapshot.failure)
        assertEquals(CaptureSessions.Mode.ANDROID, sessions.snapshot.effective)

        // Same instance: further hardware opens are refused, status reports the block honestly.
        sessions.running(true)
        assertEquals(1, vendor.attempts.size)
        assertEquals(CaptureSessions.Mode.ANDROID, sessions.snapshot.effective)
        assertTrue(sessions.snapshot.failure!!.contains("blocked"))

        // A recreated instance in the same process is blocked too.
        val recreatedVendor = FakeVendor()
        val recreated = recreatedVendor.newSessions()
        recreated.eligibility(true, true)
        recreated.request(CaptureSessions.Mode.ONYX)
        recreated.running(true)
        recreated.page(page())
        assertTrue(recreatedVendor.attempts.isEmpty())
        assertEquals(CaptureSessions.Mode.ANDROID, recreated.snapshot.effective)
        assertTrue(recreated.snapshot.failure!!.contains("blocked"))

        // Explicit local release (no vendor recovery) re-enables hardware capture.
        CaptureGate.release()
        recreated.request(CaptureSessions.Mode.ONYX)
        assertEquals(1, recreatedVendor.attempts.size)
        assertEquals(CaptureSessions.Mode.ONYX, recreated.snapshot.effective)
        assertNull(recreated.snapshot.failure)
    }

    @Test fun resetCaptureCommitsQueuedInputThenMutatesAndRotatesSession() {
        val vendor = FakeVendor()
        val sessions = vendor.newSessions()
        sessions.eligibility(true, true)
        sessions.request(CaptureSessions.Mode.ONYX)
        sessions.running(true)
        sessions.page(page())
        val first = vendor.attempts.single()
        val order = mutableListOf<String>()
        assertTrue(sessions.post(first, "tail") { order += "commit-tail" })

        sessions.resetCapture { order += "clear" }
        assertEquals(listOf("commit-tail", "clear"), order) // pre-Clear input completes BEFORE the mutation
        assertEquals(1, vendor.closed) // the sealed session is torn down
        val second = vendor.attempts.last()
        assertNotEquals(first.id, second.id) // fresh session; nothing pre-Clear can match it

        // Clear must not admit later stale input.
        assertFalse(sessions.post(first, "late") { order += "late" })
        sessions.pump(first)
        assertEquals(listOf("commit-tail", "clear"), order)

        // New strokes after the Clear are still captured by the fresh session.
        assertTrue(sessions.post(second, "fresh") { order += "fresh" })
        sessions.pump(second)
        assertEquals(listOf("commit-tail", "clear", "fresh"), order)
        assertEquals(CaptureSessions.Mode.ONYX, sessions.effective)
    }

    @Test fun resetCaptureWithoutActiveSessionStillRunsTheMutation() {
        val vendor = FakeVendor()
        val sessions = vendor.newSessions()
        var cleared = 0
        sessions.resetCapture { cleared++ }
        sessions.eligibility(true, true)
        sessions.request(CaptureSessions.Mode.ANDROID)
        sessions.running(true)
        sessions.page(page())
        assertTrue(vendor.attempts.isEmpty())
        sessions.resetCapture { cleared++ }
        assertEquals(2, cleared)
    }

    @Test fun rawPointBoundariesAcceptInclusiveAndRejectWholeList() {
        val bounds = Bounds(10f, 20f, 210f, 320f)
        val inside = RawPoint(50f, 60f, 0L, .5f)
        assertNull(RawStroke.offending(listOf(inside), bounds))

        // Inclusive measured boundaries are accepted.
        val edges = listOf(
            RawPoint(10f, 160f, 1L, .5f), // left edge
            RawPoint(210f, 160f, 2L, .5f), // right edge
            RawPoint(100f, 20f, 3L, .5f), // top edge
            RawPoint(100f, 320f, 4L, .5f), // bottom edge
        )
        assertNull(RawStroke.offending(edges, bounds))

        // One outside point rejects the WHOLE list.
        val outside = RawPoint(210.0001f, 160f, 5L, .5f)
        assertEquals("outside measured page bounds $bounds",
            RawStroke.offending(listOf(inside, outside), bounds)?.reason)

        // Non-finite x/y rejects the whole list.
        assertNotNull(RawStroke.offending(listOf(inside, RawPoint(Float.NaN, 60f, 6L, .5f)), bounds))
        assertNotNull(RawStroke.offending(listOf(inside, RawPoint(Float.POSITIVE_INFINITY, 60f, 7L, .5f)), bounds))
        assertNotNull(RawStroke.offending(listOf(inside, RawPoint(50f, Float.NEGATIVE_INFINITY, 8L, .5f)), bounds))

        // An empty list has no boundary offender; emptiness is the caller's check.
        assertNull(RawStroke.offending(emptyList(), bounds))
    }

    @Test fun oneRawPointProducesOneExactSampleAndRetainsAvailableMetadata() {
        val bounds = Bounds(10f, 20f, 210f, 320f)
        val raw = RawPoint(210f, 320f, 123L, .75f)
        val samples = checkNotNull(RawStroke.samples(listOf(raw), bounds))
        assertEquals(1, samples.size)
        assertEquals(Point(1f, 1f), samples.single().point)
        assertEquals(Point(210f, 320f), samples.single().sourcePoint)
        assertEquals(123L, samples.single().timeMs)
        assertEquals(.75f, samples.single().pressure)

        val repeated = checkNotNull(RawStroke.samples(listOf(raw, raw.copy(timeMs = 124L)), bounds))
        assertEquals(2, repeated.size)
        assertEquals(listOf(123L, 124L), repeated.map(Sample::timeMs))
    }
}