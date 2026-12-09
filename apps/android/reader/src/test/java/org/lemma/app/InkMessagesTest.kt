package org.lemma.app

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class InkMessagesTest {

    private fun pageJson(blocks: Int = 1): String = JSONObject()
        .put("v", 1).put("type", "page")
        .put("layoutId", "rev1/scientific-v1/boox-go103-v1/676x962+45/abcd1234")
        .put("pageId", "rev1/page-1")
        .put("viewportW", 676).put("viewportH", 962)
        .put("page", JSONArray(listOf(0, 0, 676, 962)))
        .put("scrollX", 0).put("scrollY", 0)
        .put("blocks", JSONArray().also { arr ->
            repeat(blocks) { index ->
                arr.put(JSONObject()
                    .put("id", "block-$index")
                    .put("text", "text $index")
                    .put("box", JSONArray(listOf(0.1, 0.1, 0.5, 0.2))))
            }
        })
        .toString()

    @Test
    fun parsesValidHello() {
        val parsed = InkMessages.parseIn(
            """{"v":1,"type":"hello","accountId":"user-1","documentId":"doc1","revisionId":"rev1"}"""
        ).getOrThrow()
        assertTrue(parsed is InkMessages.In.Hello)
        parsed as InkMessages.In.Hello
        assertEquals("user-1", parsed.accountId)
        assertEquals("doc1", parsed.documentId)
        assertEquals("rev1", parsed.revisionId)
    }

    @Test
    fun parsesHelloWithNullAccount() {
        val parsed = InkMessages.parseIn(
            """{"v":1,"type":"hello","accountId":null,"documentId":"doc1","revisionId":"rev1"}"""
        ).getOrThrow() as InkMessages.In.Hello
        assertNull(parsed.accountId)
    }

    @Test
    fun parsesValidPage() {
        val parsed = InkMessages.parseIn(pageJson()).getOrThrow() as InkMessages.In.Page
        assertEquals(676.0, parsed.viewportW, 1e-9)
        assertEquals(listOf(0.0, 0.0, 676.0, 962.0), parsed.page)
        assertEquals(1, parsed.blocks.size)
        assertEquals("block-0", parsed.blocks[0].id)
        assertEquals(listOf(0.1, 0.1, 0.5, 0.2), parsed.blocks[0].box)
    }

    @Test
    fun parsesLeaveAndLogout() {
        assertTrue(InkMessages.parseIn("""{"v":1,"type":"leave"}""").getOrThrow() is InkMessages.In.Leave)
        assertTrue(InkMessages.parseIn("""{"v":1,"type":"clear"}""").getOrThrow() is InkMessages.In.Clear)
        val bareLogout = InkMessages.parseIn("""{"v":1,"type":"logout"}""").getOrThrow() as InkMessages.In.Logout
        assertNull(bareLogout.accountId)
        val scopedLogout = InkMessages.parseIn("""{"v":1,"type":"logout","accountId":"user-1"}""").getOrThrow() as InkMessages.In.Logout
        assertEquals("user-1", scopedLogout.accountId)
        val panel = InkMessages.parseIn("""{"v":1,"type":"panel","open":true}""").getOrThrow() as InkMessages.In.Panel
        assertTrue(panel.open)
        assertTrue((InkMessages.parseIn("""{"v":1,"type":"panel"}""").getOrThrow() as InkMessages.In.Panel).open.not())
    }

    @Test
    fun rejectsWrongVersionAndUnknownType() {
        assertTrue(InkMessages.parseIn("""{"v":2,"type":"leave"}""").isFailure)
        assertTrue(InkMessages.parseIn("""{"v":1,"type":"eval"}""").isFailure)
        assertTrue(InkMessages.parseIn("""{"type":"leave"}""").isFailure)
    }

    @Test
    fun rejectsNonObjectAndOversize() {
        assertTrue(InkMessages.parseIn("[1,2,3]").isFailure)
        assertTrue(InkMessages.parseIn("").isFailure)
        val huge = "x".repeat(InkMessages.MAX_MESSAGE_BYTES + 1)
        assertTrue(InkMessages.parseIn("""{"v":1,"type":"leave","pad":"$huge"}""").isFailure)
    }

    @Test
    fun rejectsBadPageFields() {
        fun pageWith(replace: JSONObject.() -> Unit) = JSONObject(pageJson()).apply(replace).toString()
        // viewport must be positive
        assertTrue(InkMessages.parseIn(pageWith { put("viewportW", 0) }).isFailure)
        // page rect must be ordered and non-empty
        assertTrue(InkMessages.parseIn(pageWith { put("page", JSONArray(listOf(10, 10, 5, 20))) }).isFailure)
        // block box must be page-normalized
        assertTrue(InkMessages.parseIn(pageWith {
            put("blocks", JSONArray(listOf(JSONObject()
                .put("id", "b").put("text", "t").put("box", JSONArray(listOf(0.5, 0.1, 0.4, 0.2))))))
        }).isFailure)
        assertTrue(InkMessages.parseIn(pageWith {
            put("blocks", JSONArray(listOf(JSONObject()
                .put("id", "b").put("text", "t").put("box", JSONArray(listOf(0.0, 0.1, 0.4, 1.5))))))
        }).isFailure)
        // blank block id
        assertTrue(InkMessages.parseIn(pageWith {
            put("blocks", JSONArray(listOf(JSONObject()
                .put("id", " ").put("text", "t").put("box", JSONArray(listOf(0.0, 0.1, 0.4, 0.2))))))
        }).isFailure)
        // control characters in ids
        assertTrue(InkMessages.parseIn(pageWith { put("pageId", "a\nb") }).isFailure)
        // too many blocks
        assertTrue(InkMessages.parseIn(pageJson(blocks = InkMessages.MAX_BLOCKS + 1)).isFailure)
        // missing blocks
        assertTrue(InkMessages.parseIn(pageWith { remove("blocks") }).isFailure)
    }

    @Test
    fun encodesOutMessages() {
        fun typeOf(out: InkMessages.Out) = JSONObject(InkMessages.encodeOut(out)).getString("type")
        assertEquals("ready", typeOf(InkMessages.Out.Ready(true)))
        assertEquals("pageAccepted", typeOf(InkMessages.Out.PageAccepted("p1")))
        assertEquals("selection", typeOf(InkMessages.Out.Selection(listOf("a", "b"), 3)))
        assertEquals("inkState", typeOf(InkMessages.Out.InkState(false, "signed out")))
        assertEquals("error", typeOf(InkMessages.Out.Error("boom")))
        val sel = JSONObject(InkMessages.encodeOut(InkMessages.Out.Selection(listOf("a"), 1)))
        assertEquals(1, sel.getInt("v"))
        assertEquals("a", sel.getJSONArray("blocks").getString(0))
        val state = JSONObject(InkMessages.encodeOut(InkMessages.Out.InkState(true, null)))
        assertTrue(state.isNull("reason"))
    }
}
