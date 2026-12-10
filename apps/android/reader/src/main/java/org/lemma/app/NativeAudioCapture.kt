package org.lemma.app

import android.content.Context
import android.media.MediaRecorder
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import java.io.File
import java.util.concurrent.Executor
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
 * Invariants:
 * - At most one capture is active or awaiting the runtime permission; a
 *   competing `start` fails with [AudioMessages.Code.BUSY].
 * - Every terminal path (stop, cancel, duration cap, failure, navigation,
 *   backgrounding, shutdown) releases the recorder and deletes the temporary
 *   file. Raw audio is never retained; startup deletes leftovers from a
 *   previous process.
 * - A capture is delivered only while its delivery generation is current: a
 *   cancel between stop and delivery drops the chunks instead of landing in
 *   the next capture.
 * - Recording is capped at [AudioLimits.MAX_DURATION_MS] and the finished file
 *   at [AudioLimits.MAX_AUDIO_BYTES]; longer recordings end automatically with
 *   [AudioMessages.REASON_AUTO].
 *
 * The class is Android-bound only because [MediaRecorder] is; the bounds,
 * chunking and envelope logic live in [AudioLimits]/[AudioMessages] and are
 * unit-tested on the JVM.
 */
internal class NativeAudioCapture(
    context: Context,
    private val post: (AudioMessages.Out) -> Unit,
    private val permissionGranted: () -> Boolean,
    private val requestPermission: (String) -> Unit,
    private val log: (String) -> Unit,
    private val main: Handler = Handler(Looper.getMainLooper()),
    private val io: Executor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "lemma-audio").apply { isDaemon = true }
    },
) {

    private val dir = File(context.cacheDir, AudioLimits.DIRECTORY)

    /** Operation token of the capture in progress, if any. */
    private var active: String? = null

    /** Operation token waiting for the RECORD_AUDIO runtime grant. */
    private var awaitingPermission: String? = null

    private var recorder: MediaRecorder? = null
    private var output: File? = null
    private var startedAtMs = 0L
    private var cap: Runnable? = null

    /** Bumped on cancel/shutdown; a stale delivery for an older value is dropped. */
    private var delivery = 0L

    init {
        cleanupStaleFiles()
    }

    /** Handles one admitted control envelope from the page. */
    fun onMessage(message: AudioMessages.In) {
        when (message) {
            is AudioMessages.In.Start -> start(message.requestId)
            is AudioMessages.In.Stop -> stop(message.requestId)
            is AudioMessages.In.Cancel -> cancel(message.requestId)
        }
    }

    fun start(requestId: String) {
        main.post {
            if (active != null || awaitingPermission != null) {
                log("Rejected native capture start '$requestId': another capture is in flight")
                post(AudioMessages.Out.Failed(requestId, AudioMessages.Code.BUSY))
                return@post
            }
            if (!permissionGranted()) {
                // The activity owns the single runtime request slot; its
                // callback comes back through [onPermissionResult].
                awaitingPermission = requestId
                requestPermission(requestId)
                return@post
            }
            begin(requestId)
        }
    }

    fun stop(requestId: String) {
        main.post { finish(requestId, AudioMessages.REASON_MANUAL) }
    }

    fun cancel(requestId: String) {
        main.post { discard(requestId, notify = true) }
    }

    /** Drops any in-flight capture without a page request (navigation, backgrounding). */
    fun cancelAll() {
        main.post {
            awaitingPermission?.let { discard(it, notify = true) }
            active?.let { discard(it, notify = true) }
        }
    }

    /** Runtime permission outcome for [requestId]; grants start the capture. */
    fun onPermissionResult(requestId: String, granted: Boolean) {
        main.post {
            if (awaitingPermission != requestId) return@post
            awaitingPermission = null
            if (!granted) {
                post(AudioMessages.Out.Failed(requestId, AudioMessages.Code.DENIED))
                return@post
            }
            begin(requestId)
        }
    }

    /** Fails a request the shell refused before touching the microphone. */
    fun failRequest(requestId: String, code: AudioMessages.Code) {
        main.post {
            if (awaitingPermission == requestId) awaitingPermission = null
            post(AudioMessages.Out.Failed(requestId, code))
        }
    }

    /** Releases everything; the activity calls this from onDestroy. */
    fun shutdown() {
        main.post {
            awaitingPermission = null
            active?.let { discard(it, notify = false) }
            cap = null
            cleanupStaleFiles()
        }
    }

    private fun begin(requestId: String) {
        dir.mkdirs()
        val file = File(dir, AudioLimits.FILE_PREFIX + requestId + AudioLimits.FILE_SUFFIX)
        file.delete()
        val rec = MediaRecorder()
        try {
            rec.setAudioSource(MediaRecorder.AudioSource.MIC)
            rec.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
            rec.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
            rec.setAudioSamplingRate(AudioLimits.SAMPLE_RATE)
            rec.setAudioEncodingBitRate(AudioLimits.BIT_RATE)
            rec.setAudioChannels(AudioLimits.CHANNELS)
            rec.setOutputFile(file.absolutePath)
            rec.prepare()
            rec.start()
        } catch (e: Exception) {
            log("Native capture could not start: $e")
            releaseQuietly(rec)
            file.delete()
            post(AudioMessages.Out.Failed(requestId, AudioMessages.Code.UNSUPPORTED))
            return
        }
        active = requestId
        recorder = rec
        output = file
        startedAtMs = SystemClock.elapsedRealtime()
        val runnable = Runnable { finish(requestId, AudioMessages.REASON_AUTO) }
        cap = runnable
        main.postDelayed(runnable, AudioLimits.MAX_DURATION_MS)
        log("Native capture started '$requestId'")
        post(AudioMessages.Out.Started(requestId))
    }

    /** Stops the capture for [requestId] and delivers it; the cap ends it the same way. */
    private fun finish(requestId: String, reason: String) {
        if (active != requestId) return
        val rec = recorder ?: return
        val file = output
        val elapsedMs = SystemClock.elapsedRealtime() - startedAtMs
        active = null
        recorder = null
        output = null
        clearCap()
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
            post(AudioMessages.Out.Failed(requestId, AudioMessages.Code.FAILED))
            return
        }
        deliver(requestId, file, elapsedMs, reason)
    }

    /** Reads the finished file off the main thread, then streams it to the page. */
    private fun deliver(requestId: String, file: File, elapsedMs: Long, reason: String) {
        val generation = delivery
        io.execute {
            val bytes = try {
                file.readBytes()
            } catch (e: Exception) {
                log("Native capture could not be read: $e")
                null
            }
            // Raw audio is never retained, even if delivery is about to fail.
            file.delete()
            main.post {
                if (generation != delivery) {
                    log("Dropped stale native capture '$requestId'")
                    return@post
                }
                if (bytes == null || !AudioLimits.withinSizeCap(bytes.size)) {
                    log("Discarded native capture '$requestId' (${bytes?.size ?: 0} bytes)")
                    post(AudioMessages.Out.Failed(requestId, AudioMessages.Code.TOO_LARGE))
                    return@post
                }
                for (seq in 0 until AudioLimits.chunkCount(bytes.size)) {
                    post(
                        AudioMessages.Out.Chunk(
                            requestId,
                            seq,
                            AudioLimits.base64(AudioLimits.chunk(bytes, seq)),
                        )
                    )
                }
                log(
                    "Native capture '$requestId' delivered: ${bytes.size} bytes, " +
                        "${elapsedMs} ms, reason=$reason"
                )
                post(
                    AudioMessages.Out.Ended(
                        requestId,
                        AudioLimits.MIME_TYPE,
                        elapsedMs,
                        bytes.size,
                        reason,
                    )
                )
            }
        }
    }

    /** Releases the recorder and drops the recording. */
    private fun discard(requestId: String, notify: Boolean) {
        delivery += 1
        if (awaitingPermission == requestId) {
            awaitingPermission = null
            if (notify) post(AudioMessages.Out.Failed(requestId, AudioMessages.Code.CANCELLED))
            return
        }
        if (active != requestId) return
        val rec = recorder
        val file = output
        active = null
        recorder = null
        output = null
        clearCap()
        try {
            rec?.stop()
        } catch (_: Exception) {
            // Already stopped or too short to stop; releasing is what matters.
        }
        releaseQuietly(rec)
        file?.delete()
        log("Native capture '$requestId' cancelled")
        if (notify) post(AudioMessages.Out.Failed(requestId, AudioMessages.Code.CANCELLED))
    }

    private fun clearCap() {
        cap?.let { main.removeCallbacks(it) }
        cap = null
    }

    private fun releaseQuietly(rec: MediaRecorder?) {
        try {
            rec?.release()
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
