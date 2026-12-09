package org.lemma.app

import android.content.Context
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.util.Log
import java.io.File
import kotlin.math.abs
import kotlin.math.sqrt

/**
 * Debug-build-only native audio capture probe for hardware qualification.
 * Runs short AudioRecord/MediaRecorder captures over standard supported
 * configurations and logs only initialization status, read results, sample
 * counts and aggregate signal statistics (RMS/max). No raw audio is retained:
 * buffers are discarded and the recorder output file is deleted immediately.
 * Never compiled into release artifacts.
 */
object AudioProbe {

    private const val TAG = "LemmaAudioProbe"
    private const val CAPTURE_MS = 500L
    private val CAPTURE_NS = CAPTURE_MS * 1_000_000L
    private val TOTAL_PROBE_NS = 10_000_000_000L // 10 s hard bound for the whole probe
    private const val PROBE_FILE = "audio-probe.m4a"

    @JvmStatic
    fun run(context: Context) {
        Thread {
            try {
                probeAudioRecord()
            } catch (e: Exception) {
                Log.i(TAG, "AudioRecord probe aborted: $e")
            }
            try {
                probeMediaRecorder(context)
            } catch (e: Exception) {
                Log.i(TAG, "MediaRecorder probe aborted: $e")
            }
        }.start()
    }

    private fun probeAudioRecord() {
        val configs =
            listOf(
                8000 to AudioFormat.CHANNEL_IN_MONO,
                16000 to AudioFormat.CHANNEL_IN_MONO,
                44100 to AudioFormat.CHANNEL_IN_MONO,
                48000 to AudioFormat.CHANNEL_IN_MONO,
                16000 to AudioFormat.CHANNEL_IN_STEREO,
                44100 to AudioFormat.CHANNEL_IN_STEREO,
            )
        val probeDeadline = System.nanoTime() + TOTAL_PROBE_NS
        for ((rate, channels) in configs) {
            if (System.nanoTime() > probeDeadline) {
                Log.i(TAG, "AudioRecord probe deadline reached, stopping early")
                return
            }
            val minBuf =
                AudioRecord.getMinBufferSize(
                    rate,
                    channels,
                    AudioFormat.ENCODING_PCM_16BIT,
                )
            if (minBuf <= 0) {
                Log.i(TAG, "AudioRecord rate=$rate ch=$channels minBuf=$minBuf invalid-config")
                continue
            }
            val rec =
                try {
                    AudioRecord(
                        MediaRecorder.AudioSource.MIC,
                        rate,
                        channels,
                        AudioFormat.ENCODING_PCM_16BIT,
                        minBuf * 2,
                    )
                } catch (e: Exception) {
                    Log.i(TAG, "AudioRecord ctor threw rate=$rate ch=$channels: $e")
                    continue
                }
            // Genuinely bounded: finally-based stop/release, nonblocking reads,
            // and a monotonic deadline checked between reads.
            try {
                val initState = rec.state
                var startError: String? = null
                try {
                    rec.startRecording()
                } catch (e: Exception) {
                    startError = e.toString()
                }
                val recState = rec.recordingState
                val buf = ShortArray(minBuf / 2)
                var total = 0
                var sumSq = 0.0
                var max = 0
                val deadline = System.nanoTime() + CAPTURE_NS
                while (System.nanoTime() < deadline) {
                    // READ_NON_BLOCKING: returns immediately when no data is ready.
                    val n = rec.read(buf, 0, buf.size, AudioRecord.READ_NON_BLOCKING)
                    if (n > 0) {
                        total += n
                        for (i in 0 until n) {
                            val v = buf[i].toInt()
                            sumSq += v * v.toDouble()
                            if (abs(v) > max) max = abs(v)
                        }
                    } else {
                        Thread.sleep(2)
                    }
                }
                val rms = if (total > 0) sqrt(sumSq / total).toInt() else 0
                Log.i(
                    TAG,
                    "AudioRecord rate=$rate ch=$channels initState=$initState recState=$recState " +
                        "startError=${startError ?: "none"} minBuf=$minBuf samples=$total rms=$rms max=$max",
                )
            } finally {
                try {
                    rec.stop()
                } catch (_: Exception) {}
                rec.release()
            }
        }
    }

    private fun probeMediaRecorder(context: Context) {
        val out = File(context.cacheDir, PROBE_FILE)
        // Remove any stale probe output from an abruptly terminated earlier run.
        out.delete()
        val rec = MediaRecorder()
        var phase = "init"
        try {
            rec.setAudioSource(MediaRecorder.AudioSource.MIC)
            rec.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
            rec.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
            rec.setAudioSamplingRate(16000)
            rec.setAudioEncodingBitRate(64_000)
            rec.setAudioChannels(1)
            rec.setOutputFile(out.absolutePath)
            phase = "prepare"
            rec.prepare()
            phase = "start"
            rec.start()
            Thread.sleep(CAPTURE_MS)
            phase = "stop"
            rec.stop()
            Log.i(
                TAG,
                "MediaRecorder AAC 16kHz mono state-ok phase=$phase outputBytes=${out.length()}",
            )
        } catch (e: Exception) {
            Log.i(TAG, "MediaRecorder failed at phase=$phase: $e")
        } finally {
            try {
                rec.release()
            } catch (_: Exception) {}
            // Raw audio is never retained: the temporary file is deleted on
            // normal completion and after any failure (an abrupt process kill
            // could still leave it; the next run deletes it before starting).
            out.delete()
        }
    }
}
