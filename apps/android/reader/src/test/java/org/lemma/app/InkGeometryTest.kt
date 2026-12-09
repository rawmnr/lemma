package org.lemma.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.lemma.hardwarelab.Bounds
import org.lemma.hardwarelab.Point

class InkGeometryTest {

    @Test
    fun sanitizesPageKeyComponents() {
        assertEquals("abc-def-123", InkGeometry.pageKeyComponent("abc/def-123"))
        assertEquals("abc", InkGeometry.pageKeyComponent("ABC"))
        assertEquals("a-b", InkGeometry.pageKeyComponent("a b"))
        assertNull(InkGeometry.pageKeyComponent(""))
        assertNull(InkGeometry.pageKeyComponent("///"))
        assertNull(InkGeometry.pageKeyComponent(" ".repeat(200)))
        // capped, still valid
        val long = "x".repeat(500)
        val capped = InkGeometry.pageKeyComponent(long)
        assertNotNull(capped)
        assertTrue(capped!!.length <= 64)
    }

    @Test
    fun buildsImmutablePageKey() {
        val key = InkGeometry.pageKey("Doc-1", "rev/2", "rev/2/scientific-v1/boox/676x962+45/hash", "page-1")
        assertNotNull(key)
        assertEquals("doc-1", key!!.document)
        assertEquals("rev-2", key.revision)
        assertEquals("page-1", key.page)
        assertNull(InkGeometry.pageKey("", "r", "l", "p"))
    }

    @Test
    fun cssToViewScalesByViewOverViewportRatio() {
        // BOOX-class numbers: CSS viewport 676x962, native view 2028x2886 (density 3).
        val viewport = Point(676f, 962f)
        val view = Bounds(0f, 0f, 2028f, 2886f)
        val geometry = InkGeometry.geometry(Bounds(0f, 0f, 676f, 962f), viewport, view)
        assertNotNull(geometry)
        val g = geometry!!
        assertEquals(Bounds(0f, 0f, 2028f, 2886f), g.page)
        // CSS midpoint -> view midpoint -> normalized 0.5
        val viewMid = Point(1014f, 1443f)
        val normalized = g.normalize(viewMid)
        assertEquals(0.5f, normalized.x, 1e-4f)
        assertEquals(0.5f, normalized.y, 1e-4f)
        // round trip
        val back = g.pixel(normalized)
        assertEquals(1014f, back.x, 1e-3f)
        assertEquals(1443f, back.y, 1e-3f)
    }

    @Test
    fun scrollOffsetsAreAlreadyInsideTheReportedRect() {
        // Same document point, page scrolled by 200 CSS px: getBoundingClientRect
        // reports top = -200, and the native side must NOT add scroll again.
        val viewport = Point(676f, 962f)
        val view = Bounds(0f, 0f, 2028f, 2886f)
        val scrolled = InkGeometry.geometry(Bounds(0f, -200f, 676f, 762f), viewport, view)!!
        assertEquals(-600f, scrolled.page.top, 1e-3f)
        // document point at CSS y=481 in the unscrolled frame is at viewport y=281 now
        val n = scrolled.normalize(Point(1014f, 843f))
        assertEquals(0.5f, n.y, 1e-4f)
        assertEquals(0.5f, n.x, 1e-4f)
    }

    @Test
    fun rejectsDegenerateGeometry() {
        val viewport = Point(676f, 962f)
        val view = Bounds(0f, 0f, 2028f, 2886f)
        assertNull(InkGeometry.geometry(Bounds(10f, 10f, 10f, 50f), viewport, view)) // zero width
        assertNull(InkGeometry.geometry(Bounds(0f, 0f, 676f, 962f), Point(0f, 962f), view)) // zero viewport
        assertNull(InkGeometry.geometry(Bounds(0f, 0f, 676f, 962f), viewport, Bounds(0f, 0f, 0f, 100f))) // zero view
    }

    @Test
    fun convertsBlockMessages() {
        val blocks = InkGeometry.blocks(listOf(
            InkMessages.BlockMsg("b1", "hello", listOf(0.1, 0.2, 0.5, 0.6)),
            InkMessages.BlockMsg("b2", "world", listOf(0.0, 0.0, 1.0, 0.1)),
        ))
        assertNotNull(blocks)
        assertEquals(2, blocks!!.size)
        assertEquals("b1", blocks[0].id)
        // invalid box (unordered) -> whole list rejected
        assertNull(InkGeometry.blocks(listOf(InkMessages.BlockMsg("b", "t", listOf(0.5, 0.1, 0.4, 0.2)))))
        // empty list -> null (Ask disabled until blocks exist)
        assertNull(InkGeometry.blocks(emptyList()))
    }
}
