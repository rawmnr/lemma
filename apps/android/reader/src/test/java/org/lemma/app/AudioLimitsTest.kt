package org.lemma.app

import java.util.Base64
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AudioLimitsTest {

    @Test
    fun `size cap accepts a full length recording and rejects empty or oversized ones`() {
        assertFalse(AudioLimits.withinSizeCap(0))
        assertTrue(AudioLimits.withinSizeCap(1))
        // 120 s at 64 kbps.
        assertTrue(AudioLimits.withinSizeCap(960_000))
        assertTrue(AudioLimits.withinSizeCap(AudioLimits.MAX_AUDIO_BYTES))
        assertFalse(AudioLimits.withinSizeCap(AudioLimits.MAX_AUDIO_BYTES + 1))
    }

    @Test
    fun `chunk count is zero for no bytes and rounds up`() {
        assertEquals(0, AudioLimits.chunkCount(0))
        assertEquals(1, AudioLimits.chunkCount(1))
        assertEquals(1, AudioLimits.chunkCount(AudioLimits.CHUNK_BYTES))
        assertEquals(2, AudioLimits.chunkCount(AudioLimits.CHUNK_BYTES + 1))
        assertEquals(20, AudioLimits.chunkCount(960_000))
    }

    @Test
    fun `chunks cover the recording exactly once`() {
        val bytes = ByteArray(AudioLimits.CHUNK_BYTES * 2 + 7) { (it % 251).toByte() }
        val rebuilt = (0 until AudioLimits.chunkCount(bytes.size))
            .flatMap { AudioLimits.chunk(bytes, it).toList() }
            .toByteArray()
        assertArrayEquals(bytes, rebuilt)
    }

    @Test
    fun `chunks encode to decodable base64 that stays inside one bridge message`() {
        val bytes = ByteArray(AudioLimits.CHUNK_BYTES) { it.toByte() }
        val encoded = AudioLimits.base64(bytes)
        // 48 KiB raw is 64 KiB base64: small enough for one narrow port message.
        assertTrue(encoded.length <= 66 * 1024)
        assertArrayEquals(bytes, Base64.getDecoder().decode(encoded))
    }

    @Test
    fun `the bounded capture parameters match the proven on-device configuration`() {
        assertEquals(16_000, AudioLimits.SAMPLE_RATE)
        assertEquals(64_000, AudioLimits.BIT_RATE)
        assertEquals(1, AudioLimits.CHANNELS)
        assertEquals("audio/mp4", AudioLimits.MIME_TYPE)
        assertEquals(120_000L, AudioLimits.MAX_DURATION_MS)
    }
}
