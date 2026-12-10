package org.lemma.app

import java.io.InputStream
import java.util.Base64

/**
 * Fixed capture parameters and bounds for native voice dictation (P1.3-B).
 *
 * The configuration is the one the on-device probe proved on the BOOX Go 10.3
 * firmware: AAC in an MPEG-4 container, 16 kHz, mono, 64 kbps. Everything here
 * is pure arithmetic so the caps and the chunking can be unit-tested on the
 * JVM; [NativeAudioCapture] owns the actual recorder.
 */
internal object AudioLimits {

    const val SAMPLE_RATE = 16_000
    const val BIT_RATE = 64_000
    const val CHANNELS = 1

    /** Same hard cap as the browser recorder and the server's default limit. */
    const val MAX_DURATION_MS = 120_000L

    /**
     * Transport guard: 120 s at 64 kbps is ~960 KB, so anything above this is
     * a broken capture rather than a long one. The server enforces its own
     * byte cap independently.
     */
    const val MAX_AUDIO_BYTES = 4 * 1024 * 1024

    /** Raw bytes per bridge message (~64 KB base64), keeping each post small. */
    const val CHUNK_BYTES = 48 * 1024

    /** Declared to the transcription endpoint; the server validates the magic bytes. */
    const val MIME_TYPE = "audio/mp4"

    /** Temporary recordings live in the shell's cache dir and never outlive a capture. */
    const val DIRECTORY = "stt"
    const val FILE_PREFIX = "stt-"
    const val FILE_SUFFIX = ".m4a"

    fun withinSizeCap(bytes: Int): Boolean = bytes in 1..MAX_AUDIO_BYTES

    fun chunkCount(total: Int): Int =
        if (total <= 0) 0 else (total + CHUNK_BYTES - 1) / CHUNK_BYTES

    /** Bytes `[seq]` of a recording, always non-empty for a valid `seq`. */
    fun chunk(bytes: ByteArray, seq: Int): ByteArray {
        require(seq >= 0) { "chunk index must be non-negative" }
        val from = seq * CHUNK_BYTES
        require(from < bytes.size) { "chunk index out of range" }
        return bytes.copyOfRange(from, minOf(from + CHUNK_BYTES, bytes.size))
    }

    fun base64(slice: ByteArray): String = Base64.getEncoder().encodeToString(slice)

    /**
     * Reads at most [max] bytes, so a recording that grew past the cap is
     * rejected before anything is allocated for it. Returns null when the
     * payload exceeds [max]; read errors propagate to the caller.
     */
    fun readBounded(stream: InputStream, max: Int): ByteArray? {
        val buffer = ByteArray(8 * 1024)
        val out = java.io.ByteArrayOutputStream(minOf(max, 64 * 1024))
        var total = 0
        while (true) {
            val read = stream.read(buffer)
            if (read < 0) break
            total += read
            if (total > max) return null
            out.write(buffer, 0, read)
        }
        return out.toByteArray()
    }
}
