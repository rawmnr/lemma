package org.lemma.app

import android.Manifest
import android.content.pm.PackageManager
import android.os.SystemClock
import androidx.test.platform.app.InstrumentationRegistry
import java.util.Base64
import java.util.Collections
import junit.framework.TestCase

/**
 * Device checks for native voice capture (P1.3-B).
 *
 * These drive the real [MediaRecorder] on the connected device (BOOX Go 10.3)
 * with no spoken input: silence still proves that the microphone opens, that
 * real bytes are produced, that the bounds, lifecycle fencing and cleanup hold,
 * and that the capture ends through the expected terminal envelope. Speech
 * recognition quality is a separate qualification gate.
 *
 * The RECORD_AUDIO grant is applied through UiAutomation for the run and
 * restored by the harness afterwards; nothing else on the device is touched.
 */
class NativeAudioCaptureInstrumentedTest : TestCase() {

    private val instrumentation get() = InstrumentationRegistry.getInstrumentation()
    private val context get() = instrumentation.targetContext
    private val cacheDir get() = java.io.File(context.cacheDir, AudioLimits.DIRECTORY)

    /** Envelopes the shell posted to the page, in order. */
    private val posted: MutableList<AudioMessages.Out> =
        Collections.synchronizedList(mutableListOf())

    private val sink = AudioBridge.Sink { posted.add(it) }

    private fun capture(
        permissionGranted: () -> Boolean = { true },
        requestPermission: (String) -> Unit = { fail("unexpected permission request") },
        eligible: () -> Boolean = { true },
    ): NativeAudioCapture = NativeAudioCapture(
        context,
        permissionGranted = permissionGranted,
        requestPermission = requestPermission,
        eligible = eligible,
        log = { android.util.Log.i("LemmaAudioTest", it) },
    )

    /**
     * The permission is granted for the run and restored by the harness
     * afterwards: revoking a runtime permission kills the instrumented process,
     * so the test itself must not revoke while the runner is reporting.
     */
    override fun setUp() {
        super.setUp()
        posted.clear()
        if (!microphoneGranted()) {
            instrumentation.uiAutomation.grantRuntimePermission(
                context.packageName,
                Manifest.permission.RECORD_AUDIO,
            )
        }
        assertTrue(
            "RECORD_AUDIO must be granted for this run " +
                "(adb shell pm grant org.lemma.app android.permission.RECORD_AUDIO)",
            microphoneGranted(),
        )
    }

    private fun microphoneGranted(): Boolean =
        context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED

    private fun snapshot() = synchronized(posted) { posted.toList() }

    /** First terminal envelope among the messages posted after [from]. */
    private fun awaitTerminal(timeoutMs: Long, from: Int = 0): AudioMessages.Out? {
        val deadline = SystemClock.elapsedRealtime() + timeoutMs
        while (SystemClock.elapsedRealtime() < deadline) {
            snapshot().drop(from).firstOrNull {
                it is AudioMessages.Out.Ended || it is AudioMessages.Out.Failed
            }?.let { return it }
            Thread.sleep(20)
        }
        return null
    }

    private fun awaitStarted(timeoutMs: Long, id: String = ""): Boolean {
        val deadline = SystemClock.elapsedRealtime() + timeoutMs
        while (SystemClock.elapsedRealtime() < deadline) {
            if (
                snapshot().any {
                    it is AudioMessages.Out.Started && (id.isEmpty() || it.requestId == id)
                }
            ) {
                return true
            }
            Thread.sleep(20)
        }
        return false
    }

    private fun assertNoRecordingLeft() {
        assertEquals(
            "the temporary recording must never outlive the capture",
            0,
            cacheDir.listFiles()?.size ?: 0,
        )
    }

    fun testSilenceCaptureProducesPlayableBytesAndCleansUp() {
        val capture = capture()
        capture.start("itest-cap1", sink)
        assertTrue("microphone did not start", awaitStarted(5_000))

        Thread.sleep(1_500)
        capture.stop("itest-cap1")

        val terminal = awaitTerminal(10_000)
        assertTrue("no terminal envelope: ${snapshot()}", terminal is AudioMessages.Out.Ended)
        val ended = terminal as AudioMessages.Out.Ended

        assertEquals("audio/mp4", ended.mimeType)
        assertEquals(AudioMessages.REASON_MANUAL, ended.reason)
        assertTrue(
            "duration ${ended.durationMs} ms is implausible",
            ended.durationMs in 1_000..10_000,
        )

        val chunks = snapshot().filterIsInstance<AudioMessages.Out.Chunk>().sortedBy { it.seq }
        assertTrue("no audio chunks were delivered", chunks.isNotEmpty())
        assertEquals(
            "chunk sequence must be contiguous",
            (0 until chunks.size).toList(),
            chunks.map { it.seq },
        )
        val bytes = chunks.flatMap { Base64.getDecoder().decode(it.data).toList() }.toByteArray()
        assertEquals("declared size must match the delivered bytes", ended.bytes, bytes.size)
        assertTrue("capture produced no audio bytes", bytes.size > 1_000)
        // ISO base media container: bytes 4..7 are "ftyp".
        assertEquals("ftyp", String(bytes, 4, 4, Charsets.US_ASCII))
        assertNoRecordingLeft()
        capture.shutdown()
    }

    fun testCancelReleasesMicrophoneAndDeletesTheRecording() {
        val capture = capture()
        capture.start("itest-cap2", sink)
        assertTrue("microphone did not start", awaitStarted(5_000))
        Thread.sleep(400)
        capture.cancel("itest-cap2")

        assertEquals(
            AudioMessages.Out.Failed("itest-cap2", AudioMessages.Code.CANCELLED),
            awaitTerminal(5_000),
        )
        assertNoRecordingLeft()
        capture.shutdown()
    }

    fun testSecondCaptureIsRefusedWhileOneIsActive() {
        val capture = capture()
        capture.start("itest-cap3", sink)
        assertTrue("microphone did not start", awaitStarted(5_000))

        capture.start("itest-cap4", sink)
        val deadline = SystemClock.elapsedRealtime() + 3_000
        var busy: AudioMessages.Out? = null
        while (SystemClock.elapsedRealtime() < deadline && busy == null) {
            busy = snapshot().filterIsInstance<AudioMessages.Out.Failed>()
                .firstOrNull { it.requestId == "itest-cap4" }
            Thread.sleep(20)
        }
        assertEquals(
            AudioMessages.Out.Failed("itest-cap4", AudioMessages.Code.BUSY),
            busy,
        )

        // The refused capture's envelope is already terminal; start over so the
        // cancel is awaited on its own.
        val queued = posted.size
        capture.cancel("itest-cap3")
        assertEquals(
            AudioMessages.Out.Failed("itest-cap3", AudioMessages.Code.CANCELLED),
            awaitTerminal(5_000, from = queued),
        )
        assertNoRecordingLeft()
        capture.shutdown()
    }

    fun testStaleRecordingFromAPreviousProcessIsDeletedOnStartup() {
        cacheDir.mkdirs()
        val stale = java.io.File(cacheDir, "${AudioLimits.FILE_PREFIX}stale${AudioLimits.FILE_SUFFIX}")
        stale.writeBytes(ByteArray(64))

        capture()

        assertFalse("stale recording survived startup", stale.exists())
        assertNoRecordingLeft()
    }

    /**
     * Stop is not the end of the operation: the file is read and encoded
     * asynchronously. Backgrounding/destroy during that window must invalidate
     * the delivery instead of letting the audio reach the page.
     */
    fun testInvalidationAfterStopDropsThePendingDelivery() {
        val capture = capture()
        capture.start("itest-cap5", sink)
        assertTrue("microphone did not start", awaitStarted(5_000))
        Thread.sleep(1_200)

        capture.stop("itest-cap5")
        capture.cancelAll() // backgrounding / navigation / destroy

        Thread.sleep(2_000) // let the reader thread and the main queue drain
        val after = snapshot()
        assertTrue(
            "no audio may be delivered after invalidation: $after",
            after.none { it is AudioMessages.Out.Chunk || it is AudioMessages.Out.Ended },
        )
        assertNoRecordingLeft()
        capture.shutdown()
    }

    /** A late cancel for an older operation must never touch the current one. */
    fun testStaleCancelDoesNotAffectANewerCapture() {
        val capture = capture()
        capture.start("itest-cap6", sink)
        assertTrue("microphone did not start", awaitStarted(5_000))
        Thread.sleep(800)
        capture.stop("itest-cap6")
        val first = awaitTerminal(10_000)
        assertTrue("first capture did not finish: ${snapshot()}", first is AudioMessages.Out.Ended)

        val queued = posted.size
        capture.start("itest-cap7", sink)
        assertTrue("second capture did not start", awaitStarted(5_000, "itest-cap7"))

        // A cancel that names the finished capture is ignored...
        capture.cancel("itest-cap6")
        Thread.sleep(200)
        assertTrue(
            "a stale cancel must not produce an envelope: ${snapshot().drop(queued)}",
            snapshot().drop(queued).none { it is AudioMessages.Out.Failed },
        )

        // ...and the newer capture still ends normally.
        capture.stop("itest-cap7")
        val second = awaitTerminal(10_000, from = queued)
        assertTrue("second capture did not finish: ${snapshot()}", second is AudioMessages.Out.Ended)
        assertEquals("itest-cap7", (second as AudioMessages.Out.Ended).requestId)
        assertNoRecordingLeft()
        capture.shutdown()
    }

    /**
     * A stale operation must not release the live one. After A is cancelled and
     * B owns the recorder, the entry points a delayed recorder callback for A
     * reaches cannot clear B's timer, stop B's recorder, delete B's file or send
     * A's code to B's sink.
     */
    fun testStaleOperationCannotReleaseANewerCapture() {
        val capture = capture()
        capture.start("itest-capA", sink)
        assertTrue("A did not start", awaitStarted(5_000, "itest-capA"))
        Thread.sleep(400)
        capture.cancel("itest-capA")
        awaitCancelled("itest-capA")

        val queued = posted.size
        capture.start("itest-capB", sink)
        assertTrue("B did not start", awaitStarted(5_000, "itest-capB"))
        Thread.sleep(600)

        // The stale side effects that a queued A error/cancel would trigger.
        capture.cancel("itest-capA")
        capture.failRequest("itest-capA", AudioMessages.Code.FAILED)
        Thread.sleep(300)

        assertTrue(
            "a stale operation must not report anything: ${snapshot().drop(queued)}",
            snapshot().drop(queued).none {
                it is AudioMessages.Out.Failed &&
                    (it.requestId == "itest-capA" || it.code == AudioMessages.Code.FAILED)
            },
        )

        // B still records and still ends through the normal delivery path.
        Thread.sleep(1_000)
        capture.stop("itest-capB")
        val terminal = awaitTerminal(10_000, from = queued)
        assertTrue("B was disturbed: ${snapshot().drop(queued)}", terminal is AudioMessages.Out.Ended)
        val ended = terminal as AudioMessages.Out.Ended
        assertEquals("itest-capB", ended.requestId)
        assertTrue("B produced no audio", ended.bytes > 1_000)
        assertNoRecordingLeft()
        capture.shutdown()
    }

    /** Capture is refused while the reader is not the visible foreground surface. */
    fun testCaptureIsRefusedOutsideTheForegroundReader() {
        var foreground = false
        val capture = capture(eligible = { foreground })
        capture.start("itest-cap8", sink)
        assertEquals(
            AudioMessages.Out.Failed("itest-cap8", AudioMessages.Code.INACTIVE),
            awaitTerminal(3_000),
        )
        assertNoRecordingLeft()
        capture.shutdown()
    }

    /**
     * The permission slot is owned by the coordinator, not by the capture
     * operation: denial followed by a retry must work, including when the first
     * capture was cancelled by backgrounding while the dialog was up.
     */
    fun testPermissionDenialThenRetryAfterCancellation() {
        val flow = MicPermissionCoordinator()
        var granted = false
        val requests = Collections.synchronizedList(mutableListOf<String>())
        val capture = capture(
            permissionGranted = { granted },
            requestPermission = { id ->
                when (flow.onNativeRequest(id, runtimeGranted = false)) {
                    MicPermissionCoordinator.NativeDecision.START_RUNTIME -> requests.add(id)
                    else -> fail("unexpected permission decision for $id")
                }
            },
        )

        // 1. First attempt: the runtime prompt is requested.
        capture.start("itest-cap9", sink)
        Thread.sleep(200)
        assertEquals(listOf("itest-cap9"), requests.toList())
        assertTrue(flow.runtimeInFlight())

        // 2. Backgrounding while the dialog is up cancels the capture operation.
        capture.cancelAll()
        flow.onNativeAbandoned("itest-cap9")
        awaitCancelled("itest-cap9")
        assertTrue("the dialog is still up", flow.runtimeInFlight())

        // 3. The user denies: the slot is retired, nothing starts.
        assertEquals(null, flow.onCallback(null, runtimeGrantedNow = granted))
        assertFalse(flow.runtimeInFlight())

        // 4. Retry: a fresh prompt is allowed and a grant starts the capture.
        capture.start("itest-cap10", sink)
        Thread.sleep(200)
        assertEquals(listOf("itest-cap9", "itest-cap10"), requests.toList())
        granted = true
        val outcome = flow.onCallback(null, runtimeGrantedNow = granted)
        assertEquals(MicPermissionCoordinator.Outcome.NativeGranted("itest-cap10"), outcome)
        capture.onPermissionResult("itest-cap10", granted = true)
        assertTrue("retry did not start the microphone", awaitStarted(5_000, "itest-cap10"))

        Thread.sleep(1_000) // MediaRecorder needs a moment to emit a frame
        val queued = posted.size
        capture.stop("itest-cap10")
        val terminal = awaitTerminal(10_000, from = queued)
        assertTrue("retry did not finish: ${snapshot().drop(queued)}", terminal is AudioMessages.Out.Ended)
        assertNoRecordingLeft()
        capture.shutdown()
    }

    private fun awaitCancelled(id: String, timeoutMs: Long = 5_000) {
        val deadline = SystemClock.elapsedRealtime() + timeoutMs
        while (SystemClock.elapsedRealtime() < deadline) {
            val cancelled = snapshot().filterIsInstance<AudioMessages.Out.Failed>()
                .firstOrNull { it.requestId == id }
            if (cancelled != null) {
                assertEquals(AudioMessages.Code.CANCELLED, cancelled.code)
                return
            }
            Thread.sleep(20)
        }
        fail("no cancel envelope for $id: ${snapshot()}")
    }

    /**
     * The 120 s cap is enforced by the shell itself and ends the capture through
     * the normal delivery path. This is the only device check that needs the
     * full duration; it records silence.
     */
    fun testAutomaticDurationCapEndsTheCapture() {
        val capture = capture()
        val startedAt = SystemClock.elapsedRealtime()
        capture.start("itest-cap11", sink)
        assertTrue("microphone did not start", awaitStarted(5_000))

        val terminal = awaitTerminal(AudioLimits.MAX_DURATION_MS + 30_000)
        val elapsed = SystemClock.elapsedRealtime() - startedAt
        assertTrue("capture was not capped: ${snapshot()}", terminal is AudioMessages.Out.Ended)
        val ended = terminal as AudioMessages.Out.Ended
        assertEquals(AudioMessages.REASON_AUTO, ended.reason)
        assertTrue(
            "capped at ${ended.durationMs} ms (wall $elapsed ms)",
            ended.durationMs in (AudioLimits.MAX_DURATION_MS - 2_000)..(AudioLimits.MAX_DURATION_MS + 5_000),
        )
        assertEquals(
            "a 120 s capture must produce audio",
            true,
            ended.bytes > 10_000,
        )
        assertNoRecordingLeft()
        capture.shutdown()
    }
}
