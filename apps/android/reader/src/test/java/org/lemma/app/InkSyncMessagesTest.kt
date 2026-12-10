package org.lemma.app

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Parsing/encoding tests for the P1.2-D1 v2 sync transport envelopes. */
class InkSyncMessagesTest {

    @Test
    fun helloCarriesTheSyncFlagDefaultingToOff() {
        val off = InkMessages.parseIn("""{"v":1,"type":"hello","accountId":"a1","documentId":"d","revisionId":"r"}""")
        assertTrue(off.isSuccess)
        assertFalse((off.getOrThrow() as InkMessages.In.Hello).syncEnabled)
        val on = InkMessages.parseIn("""{"v":1,"type":"hello","accountId":"a1","documentId":"d","revisionId":"r","syncEnabled":true}""")
        assertTrue((on.getOrThrow() as InkMessages.In.Hello).syncEnabled)
    }

    @Test
    fun syncResponseIsParsedWithCorrelationId() {
        val parsed = InkMessages.parseIn(
            """{"v":1,"type":"syncResponse","reqId":"req-1","ok":true,"body":"{\"acks\":[]}"}""",
        )
        val msg = parsed.getOrThrow() as InkMessages.In.SyncResponse
        assertEquals("req-1", msg.reqId)
        assertTrue(msg.ok)
        assertEquals("""{"acks":[]}""", msg.body)
        val failure = InkMessages.parseIn("""{"v":1,"type":"syncResponse","reqId":"r","ok":false,"body":null}""")
        assertFalse((failure.getOrThrow() as InkMessages.In.SyncResponse).ok)
        assertNull((failure.getOrThrow() as InkMessages.In.SyncResponse).body)
    }

    @Test
    fun malformedSyncMessagesAreRejected() {
        assertTrue(InkMessages.parseIn("""{"v":1,"type":"syncResponse","ok":true}""").isFailure) // no reqId
        assertTrue(InkMessages.parseIn("""{"v":1,"type":"syncResponse","reqId":"","ok":true}""").isFailure)
        assertTrue(InkMessages.parseIn("""{"v":1,"type":"syncRetryExtra"}""").isFailure)
        assertTrue(InkMessages.parseIn("""{"v":1,"type":"syncRetry"}""").isSuccess)
    }

    @Test
    fun syncRequestAndStatusEncodeRoundTrip() {
        val request = InkMessages.encodeOut(
            InkMessages.Out.SyncRequest("req-9", "submitOps", """{"ops":[]}"""),
        )
        val parsed = JSONObject(request)
        assertEquals("syncRequest", parsed.getString("type"))
        assertEquals("req-9", parsed.getString("reqId"))
        assertEquals("submitOps", parsed.getString("kind"))
        assertEquals("""{"ops":[]}""", parsed.getString("body"))

        val status = InkMessages.encodeOut(InkMessages.Out.SyncStatus("page-1", "conflict", "both kept"))
        val parsedStatus = JSONObject(status)
        assertEquals("syncStatus", parsedStatus.getString("type"))
        assertEquals("page-1", parsedStatus.getString("page"))
        assertEquals("conflict", parsedStatus.getString("state"))
        assertEquals("both kept", parsedStatus.getString("message"))
    }
}
