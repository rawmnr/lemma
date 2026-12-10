package org.lemma.app

import android.content.Context
import android.media.MediaRecorder
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import java.io.File
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * Native voice dictation capture for the reader shell (P1.3-B).
 *
 * Why this exists: on the BOOX Go 10.3 firmware the Chromium WebView cannot
 * select a communication input device, so `getUserMedia`/MediaRecorder inside
 * the page fails (`NotReadableError`), while native capture works
 * (docs/p1-boox-qualification.md). The shell therefore records with the
 * platform [MediaRecorder] using the configuration the on-device probe proved,
 * and hands the bytes to the page through the origin-restricted
 * [AudioBridge]; the page still uploads them to the existing transcription
 * endpoint and owns the editable transcription.
 *
 * Lifecycle (all of it fenced by [AudioCaptureState], see there):
 * - one operation owns the microphone from `start` until its delivery settled;
 *   a competing `start` fails [AudioMessages.Code.BUSY] and a stale
 *   stop/cancel/permission result from another operation is ignored;
 * - recording is bounded three ways: our own main-thread cap, the recorder's
 *   `setMaxDuration`/`setMaxFileSize` hints and an info/error listener, plus
 *   the finished file is read with a hard byte bound before any allocation;
 * - every terminal path releases the recorder and deletes the temporary file;
 *   raw audio is never retained and leftovers from a killed process are
 *   deleted at startup;
 * - cancellation, backgrounding, navigation, origin change and destroy release
 *   the operation, which invalidates an in-flight delivery instead of letting
 *   it land in a later page;
 * - replies go through the [AudioBridge.Sink] captured with the operation, so
 *   they can only reach the page attachment that started it.
 *
 * The class is Android-bound only because [MediaRecorder] is; the lifecycle,
 * bounds and chunking live in [AudioCaptureState]/[AudioLimits]/[AudioMessages]
 * and are unit-tested on the JVM.
 */
internal class NativeAudioCapture(
    context: Context,
    private val permissionGranted: () -> Boolean,
    private val requestPermission: (String) -> Unit,
    private val eligible: () -> Boolean,
    private val log: (String) -> Unit,
    private val main: Handler = Handler(Looper.getMainLooper()),
    private val io: ExecutorService = Executors.newSingleThreadExecutor { r ->
        Thread(r, "lemma-audio").apply { isDaemon = true }
    },
) {

    private val dir = File(context.cacheDir, AudioLimits.DIRECTORY)
    private val state = AudioCaptureState()

    private var recorder: MediaRecorder? = null
    private var output: File? = null
    private var startedAtMs = 0L
    private var cap: Runnable? = null

    /** Reply sink of the current operation; bound to the page that started it. */
    private var sink: AudioBridge.Sink = AudioBridge.Sink.NONE

    init {
        cleanupStaleFiles()
    }

    /** Handles one admitted control envelope from the page it arrived on. */
    fun onMessage(message: AudioMessages.In, reply: AudioBridge.Sink) {
        when (message) {
            is AudioMessages.In.Start -> start(message.requestId, reply)
            is AudioMessages.In.Stop -> stop(message.requestId)
            is AudioMessages.In.Cancel -> cancel(message.requestId)
        }
    }

    fun start(requestId: String, reply: AudioBridge.Sink) {
        main.post {
            val op = state.claim(requestId)
            if (op == null) {
                log("Rejected native capture start '$requestId': another capture is in flight")
                reply.send(AudioMessages.Out.Failed(requestId, AudioMessages.Code.BUSY))
                return@post
            }
            sink = reply
            if (!eligible()) {
                fail(op, AudioMessages.Code.INACTIVE)
                return@post
            }
            if (!permissionGranted()) {
                // The activity owns the single runtime request slot; its
                // callback comes back through [onPermissionResult] and starts
                // nothing if this operation was cancelled meanwhile.
                requestPermission(requestId)
                return@post
            }
            begin(op)
        }
    }

    fun stop(requestId: String) {
        main.post {
            val op = state.current ?: return@post
            if (op.id != requestId) return@post
            finish(op, AudioMessages.REASON_MANUAL)
        }
    }

    /** Discards the capture for [requestId]; a cancel for any other operation is ignored. */
    fun cancel(requestId: String) {
        main.post {
            val op = state.current ?: return@post
            if (op.id != requestId) return@post
            discard(op, notify = true)
        }
    }

    /** Drops the capture in progress without a page request (navigation, backgrounding). */
    fun cancelAll() {
        main.post {
            val op = state.current ?: return@post
            discard(op, notify = true)
        }
    }

    /** Runtime permission outcome for [requestId]; grants start the capture. */
    fun onPermissionResult(requestId: String, granted: Boolean) {
        main.post {
            val op = state.current ?: return@post
            if (!state.awaitingPermission(requestId)) return@post
            if (!granted) {
                fail(op, AudioMessages.Code.DENIED)
                return@post
            }
            begin(op)
        }
    }

    /** Fails a request the shell refused before touching the microphone. */
    fun failRequest(requestId: String, code: AudioMessages.Code) {
        main.post {
            val op = state.current ?: return@post
            if (op.id != requestId) return@post
            fail(op, code)
        }
    }

    /** Releases everything; the activity calls this from onDestroy. */
    fun shutdown() {
        main.post {
            state.current?.let { discard(it, notify = false) }
            state.releaseAll()
            clearCap()
            cleanupStaleFiles()
            io.shutdownNow()
        }
    }

    private fun begin(op: AudioCaptureState.Op) {
        if (!eligible()) {
            fail(op, AudioMessages.Code.INACTIVE)
            return
        }
        if (!state.permitted(op)) return
        dir.mkdirs()
        val file = File(
            dir,
            AudioLimits.FILE_PREFIX + op.id + "-" + op.token + AudioLimits.FILE_SUFFIX,
        )
        file.delete()
        // Construction, configuration, listeners and start() all sit inside the
        // same error boundary, so a recorder that cannot even be constructed
        // still fails the operation instead of escaping.
        val rec = try {
            startRecorder(op, file)
        } catch (e: Exception) {
            log("Native recorder could not be started: $e")
            null
        }
        if (rec == null) {
            file.delete()
            fail(op, AudioMessages.Code.UNSUPPORTED)
            return
        }
        recorder = rec
        output = file
        startedAtMs = SystemClock.elapsedRealtime()
        val runnable = Runnable { finish(op, AudioMessages.REASON_AUTO) }
        cap = runnable
        main.postDelayed(runnable, AudioLimits.MAX_DURATION_MS)
        log("Native capture started '${op.id}'")
        sink.send(AudioMessages.Out.Started(op.id))
    }

    /**
     * Builds, configures and starts the recorder for [op]. Any failure is
     * reported to the caller, which fails the operation; the listeners are
     * installed only once the recorder exists and are detached in
     * [releaseQuietly] before every teardown.
     */
    private fun startRecorder(op: AudioCaptureState.Op, file: File): MediaRecorder {
        val rec = MediaRecorder()
        try {
            rec.setAudioSource(MediaRecorder.AudioSource.MIC)
            rec.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
            rec.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
            rec.setAudioSamplingRate(AudioLimits.SAMPLE_RATE)
            rec.setAudioEncodingBitRate(AudioLimits.BIT_RATE)
            rec.setAudioChannels(AudioLimits.CHANNELS)
            // Bounds are enforced three times over: our own timer, the recorder's
            // own limits and the bounded read below. Recorder limit hints are
            // optional; a device that rejects them still records within our cap.
            try {
                rec.setMaxDuration(AudioLimits.MAX_DURATION_MS.toInt())
                rec.setMaxFileSize(AudioLimits.MAX_AUDIO_BYTES.toLong())
            } catch (e: Exception) {
                log("Native recorder limits not accepted: $e")
            }
            rec.setOnInfoListener { _, what, _ ->
                if (
                    what == MediaRecorder.MEDIA_RECORDER_INFO_MAX_DURATION_REACHED ||
                    what == MediaRecorder.MEDIA_RECORDER_INFO_MAX_FILESIZE_REACHED
                ) {
                    main.post { finish(op, AudioMessages.REASON_AUTO) }
                }
            }
            rec.setOnErrorListener { _, what, extra ->
                log("Native recorder error what=$what extra=$extra")
                // Ownership is rechecked in fail(): a delayed error for an
                // operation that no longer owns the recorder releases nothing.
                main.post { fail(op, AudioMessages.Code.FAILED) }
                true
            }
            rec.setOutputFile(file.absolutePath)
            rec.prepare()
            rec.start()
            return rec
        } catch (e: Exception) {
            releaseQuietly(rec)
            throw e
        }
    }

    /** Stops the capture for [op] and delivers it; the cap ends it the same way. */
    private fun finish(op: AudioCaptureState.Op, reason: String) {
        if (!state.finalizing(op)) return
        clearCap()
        val rec = recorder
        val file = output
        val elapsedMs = SystemClock.elapsedRealtime() - startedAtMs
        recorder = null
        output = null
        if (rec == null) {
            file?.delete()
            fail(op, AudioMessages.Code.FAILED)
            return
        }
        val stopped = try {
            rec.stop()
            true
        } catch (e: Exception) {
            // stop() rejects a capture too short to produce any frame.
            log("Native capture produced no usable audio: $e")
            false
        }
        releaseQuietly(rec)
        if (!stopped || file == null) {
            file?.delete()
            fail(op, AudioMessages.Code.FAILED)
            return
        }
        deliver(op, file, elapsedMs, reason)
    }

    /** Reads the finished file off the main thread within a hard bound, then streams it. */
    private fun deliver(
        op: AudioCaptureState.Op,
        file: File,
        elapsedMs: Long,
        reason: String,
    ) {
        io.execute {
            val bytes = try {
                file.inputStream().use { AudioLimits.readBounded(it, AudioLimits.MAX_AUDIO_BYTES) }
            } catch (e: Exception) {
                log("Native capture could not be read: $e")
                null
            }
            // Raw audio is never retained, even if delivery is about to fail.
            file.delete()
            val chunks = if (bytes == null) {
                emptyList()
            } else {
                (0 until AudioLimits.chunkCount(bytes.size)).map { seq ->
                    AudioLimits.base64(AudioLimits.chunk(bytes, seq))
                }
            }
            main.post {
                if (!state.deliveryCurrent(op.token)) {
                    log("Dropped native capture '${op.id}': released before delivery")
                    return@post
                }
                if (bytes == null || !AudioLimits.withinSizeCap(bytes.size)) {
                    log("Discarded native capture '${op.id}' (${bytes?.size ?: 0} bytes)")
                    fail(
                        op,
                        if (bytes != null) AudioMessages.Code.TOO_LARGE else AudioMessages.Code.FAILED,
                    )
                    return@post
                }
                val reply = sink
                chunks.forEachIndexed { seq, data ->
                    reply.send(AudioMessages.Out.Chunk(op.id, seq, data))
                }
                reply.send(
                    AudioMessages.Out.Ended(
                        op.id,
                        AudioLimits.MIME_TYPE,
                        elapsedMs,
                        bytes.size,
                        reason,
                    )
                )
                state.release(op)
                log(
                    "Native capture '${op.id}' delivered: ${bytes.size} bytes, " +
                        "$elapsedMs ms, reason=$reason"
                )
            }
        }
    }

    /**
     * Releases the operation and drops its recording (delivery included). Only
     * the operation that still owns the capture may do any of it: a stale cancel
     * or a delayed recorder callback for an older operation returns here and
     * leaves the live recorder, timer, file and reply sink untouched.
     */
    private fun discard(op: AudioCaptureState.Op, notify: Boolean) {
        if (!state.release(op)) return
        val awaiting = op.phase == AudioCaptureState.Phase.AWAITING_PERMISSION
        clearCap()
        val rec = recorder
        val file = output
        recorder = null
        output = null
        if (!awaiting) {
            try {
                rec?.stop()
            } catch (_: Exception) {
                // Already stopped or too short to stop; releasing is what matters.
            }
        }
        releaseQuietly(rec)
        file?.delete()
        log("Native capture '${op.id}' cancelled")
        if (notify) sink.send(AudioMessages.Out.Failed(op.id, AudioMessages.Code.CANCELLED))
    }

    /**
     * Releases [op] and reports [code] to the page that started it. Like
     * [discard], a stale operation returns immediately: a delayed recorder error
     * for capture A can never clear capture B's timer, recorder, file or sink.
     */
    private fun fail(op: AudioCaptureState.Op, code: AudioMessages.Code) {
        if (!state.release(op)) return
        clearCap()
        val rec = recorder
        val file = output
        recorder = null
        output = null
        try {
            rec?.stop()
        } catch (_: Exception) {
        }
        releaseQuietly(rec)
        file?.delete()
        sink.send(AudioMessages.Out.Failed(op.id, code))
        log("Native capture '${op.id}' failed: ${code.wire}")
    }

    private fun clearCap() {
        cap?.let { main.removeCallbacks(it) }
        cap = null
    }

    /**
     * Detaches the recorder's callbacks first, so a late error or info event
     * cannot reach [fail]/[finish] for an operation that no longer owns the
     * microphone, then releases it.
     */
    private fun releaseQuietly(rec: MediaRecorder?) {
        if (rec == null) return
        try {
            rec.setOnInfoListener(null)
            rec.setOnErrorListener(null)
        } catch (_: Exception) {
            // Notifying listeners are not detachable on every implementation.
        }
        try {
            rec.release()
        } catch (_: Exception) {
        }
    }

    /** Deletes recordings left behind by a previous process (crash, kill, OOM). */
    private fun cleanupStaleFiles() {
        val files = dir.listFiles() ?: return
        for (file in files) {
            if (file.delete()) log("Deleted stale recording ${file.name}")
        }
    }
}
