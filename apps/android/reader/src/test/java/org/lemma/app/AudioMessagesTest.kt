package org.lemma.app

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class AudioMessagesTest {

    private fun parse(raw: String) = AudioMessages.parseIn(raw)

    @Test
    fun `parses the three control envelopes`() {
        assertEquals(
            AudioMessages.In.Start("op-1"),
            parse("""{"v":1,"type":"start","requestId":"op-1"}""").getOrThrow(),
        )
        assertEquals(
            AudioMessages.In.Stop("op-1"),
            parse("""{"v":1,"type":"stop","requestId":"op-1"}""").getOrThrow(),
        )
        assertEquals(
            AudioMessages.In.Cancel("op_1A"),
            parse("""{"v":1,"type":"cancel","requestId":"op_1A"}""").getOrThrow(),
        )
    }

    @Test
    fun `rejects unknown types and versions`() {
        assertTrue(parse("""{"v":2,"type":"start","requestId":"a"}""").isFailure)
        assertTrue(parse("""{"v":1,"type":"record","requestId":"a"}""").isFailure)
        assertTrue(parse("""{"type":"start","requestId":"a"}""").isFailure)
    }

    @Test
    fun `rejects malformed and oversized messages`() {
        assertTrue(parse("").isFailure)
        assertTrue(parse("not json").isFailure)
        assertTrue(parse("[]").isFailure)
        val padded = "a".repeat(AudioMessages.MAX_MESSAGE_BYTES)
        assertTrue(parse("""{"v":1,"type":"start","requestId":"$padded"}""").isFailure)
    }

    @Test
    fun `rejects request ids that are not safe operation tokens`() {
        assertTrue(parse("""{"v":1,"type":"start"}""").isFailure)
        assertTrue(parse("""{"v":1,"type":"start","requestId":""}""").isFailure)
        assertTrue(parse("""{"v":1,"type":"start","requestId":"../../etc/passwd"}""").isFailure)
        assertTrue(parse("""{"v":1,"type":"start","requestId":"a b"}""").isFailure)
        assertTrue(
            parse("""{"v":1,"type":"start","requestId":"${"a".repeat(AudioMessages.MAX_REQUEST_ID_CHARS + 1)}"}""")
                .isFailure,
        )
    }

    @Test
    fun `encodes the capture lifecycle envelopes`() {
        val started = JSONObject(AudioMessages.encodeOut(AudioMessages.Out.Started("op-1")))
        assertEquals(1, started.getInt("v"))
        assertEquals("started", started.getString("type"))
        assertEquals("op-1", started.getString("requestId"))

        val chunk = JSONObject(
            AudioMessages.encodeOut(AudioMessages.Out.Chunk("op-1", 3, "AAAA"))
        )
        assertEquals("chunk", chunk.getString("type"))
        assertEquals(3, chunk.getInt("seq"))
        assertEquals("AAAA", chunk.getString("data"))

        val ended = JSONObject(
            AudioMessages.encodeOut(
                AudioMessages.Out.Ended("op-1", "audio/mp4", 1_500L, 12_000, AudioMessages.REASON_AUTO)
            )
        )
        assertEquals("ended", ended.getString("type"))
        assertEquals("audio/mp4", ended.getString("mimeType"))
        assertEquals(1_500L, ended.getLong("durationMs"))
        assertEquals(12_000, ended.getInt("bytes"))
        assertEquals("auto", ended.getString("reason"))

        val failed = JSONObject(
            AudioMessages.encodeOut(AudioMessages.Out.Failed("op-1", AudioMessages.Code.DENIED))
        )
        assertEquals("failed", failed.getString("type"))
        assertEquals("denied", failed.getString("code"))
    }
}
