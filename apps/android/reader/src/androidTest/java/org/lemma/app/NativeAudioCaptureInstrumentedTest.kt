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
 * real bytes are produced, that the bounds and cleanup hold, and that the
 * capture ends through the expected terminal envelope. Speech recognition
 * quality is a separate qualification gate.
 *
 * The RECORD_AUDIO grant is applied through UiAutomation for the duration of
 * the run and restored afterwards; nothing else on the device is touched.
 */
class NativeAudioCaptureInstrumentedTest : TestCase() {

    private val instrumentation get() = InstrumentationRegistry.getInstrumentation()
    private val context get() = instrumentation.targetContext
    private val cacheDir get() = java.io.File(context.cacheDir, AudioLimits.DIRECTORY)

    /** Envelopes the shell would have posted to the page, in order. */
    private val posted: MutableList<AudioMessages.Out> =
        Collections.synchronizedList(mutableListOf())

    private fun capture(): NativeAudioCapture = NativeAudioCapture(
        context,
        post = { posted.add(it) },
        permissionGranted = { true },
        requestPermission = { fail("native capture must not request permission in this test") },
        log = { },
    )

    /** First terminal envelope among the messages posted after [from]. */
    private fun awaitTerminal(timeoutMs: Long, from: Int = 0): AudioMessages.Out? {
        val deadline = SystemClock.elapsedRealtime() + timeoutMs
        while (SystemClock.elapsedRealtime() < deadline) {
            synchronized(posted) {
                posted.drop(from).firstOrNull {
                    it is AudioMessages.Out.Ended || it is AudioMessages.Out.Failed
                }?.let { return it }
            }
            Thread.sleep(20)
        }
        return null
    }

    private fun awaitStarted(timeoutMs: Long): Boolean {
        val deadline = SystemClock.elapsedRealtime() + timeoutMs
        while (SystemClock.elapsedRealtime() < deadline) {
            synchronized(posted) {
                if (posted.any { it is AudioMessages.Out.Started }) return true
            }
            Thread.sleep(20)
        }
        return false
    }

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

    fun testSilenceCaptureProducesPlayableBytesAndCleansUp() {
        run {
            val capture = capture()
            capture.start("itest-cap1")
            assertTrue("microphone did not start", awaitStarted(5_000))

            Thread.sleep(1_500)
            capture.stop("itest-cap1")

            val terminal = awaitTerminal(10_000)
            assertTrue("no terminal envelope: $posted", terminal is AudioMessages.Out.Ended)
            val ended = terminal as AudioMessages.Out.Ended

            assertEquals("audio/mp4", ended.mimeType)
            assertEquals(AudioMessages.REASON_MANUAL, ended.reason)
            assertTrue("duration ${ended.durationMs} ms is implausible", ended.durationMs in 1_000..10_000)

            val chunks = synchronized(posted) {
                posted.filterIsInstance<AudioMessages.Out.Chunk>().sortedBy { it.seq }
            }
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
            assertEquals(
                "the temporary recording must be deleted before delivery",
                0,
                cacheDir.listFiles()?.size ?: 0,
            )
            capture.shutdown()
        }
    }

    fun testCancelReleasesMicrophoneAndDeletesTheRecording() {
        run {
            val capture = capture()
            capture.start("itest-cap2")
            assertTrue("microphone did not start", awaitStarted(5_000))
            Thread.sleep(400)
            capture.cancel("itest-cap2")

            val terminal = awaitTerminal(5_000)
            assertEquals(
                AudioMessages.Out.Failed("itest-cap2", AudioMessages.Code.CANCELLED),
                terminal,
            )
            assertEquals(0, cacheDir.listFiles()?.size ?: 0)
            capture.shutdown()
        }
    }

    fun testSecondCaptureIsRefusedWhileOneIsActive() {
        run {
            val capture = capture()
            capture.start("itest-cap3")
            assertTrue("microphone did not start", awaitStarted(5_000))

            capture.start("itest-cap4")
            val deadline = SystemClock.elapsedRealtime() + 3_000
            var busy: AudioMessages.Out? = null
            while (SystemClock.elapsedRealtime() < deadline && busy == null) {
                synchronized(posted) {
                    busy = posted.filterIsInstance<AudioMessages.Out.Failed>()
                        .firstOrNull { it.requestId == "itest-cap4" }
                }
                Thread.sleep(20)
            }
            assertEquals(
                AudioMessages.Out.Failed("itest-cap4", AudioMessages.Code.BUSY),
                busy,
            )

            // The refused capture's envelope is already terminal; start over so
            // the cancel is awaited on its own.
            val queued = posted.size
            capture.cancel("itest-cap3")
            val cancelled = awaitTerminal(5_000, from = queued)
            assertEquals(
                AudioMessages.Out.Failed("itest-cap3", AudioMessages.Code.CANCELLED),
                cancelled,
            )
            assertEquals(0, cacheDir.listFiles()?.size ?: 0)
            capture.shutdown()
        }
    }

    fun testStaleRecordingFromAPreviousProcessIsDeletedOnStartup() {
        cacheDir.mkdirs()
        val stale = java.io.File(cacheDir, "${AudioLimits.FILE_PREFIX}stale${AudioLimits.FILE_SUFFIX}")
        stale.writeBytes(ByteArray(64))

        capture()

        assertFalse("stale recording survived startup", stale.exists())
        assertEquals(0, cacheDir.listFiles()?.size ?: 0)
    }
}
