package org.lemma.app

import org.lemma.hardwarelab.Block
import org.lemma.hardwarelab.Bounds
import org.lemma.hardwarelab.PageGeometry
import org.lemma.hardwarelab.PageKey
import org.lemma.hardwarelab.Point

/**
 * Pure coordinate and identity transforms between the web reader and the
 * native ink overlay.
 *
 * Coordinate contract: the web app reports the page element rect and block
 * boxes in viewport-relative CSS pixels (getBoundingClientRect, so document
 * scroll offsets are already reflected), plus the viewport size in CSS pixels
 * (documentElement.clientWidth/Height). The overlay is a native view stacked
 * exactly over the WebView, so CSS→view pixels is a single linear scale per
 * axis (view px = CSS px * viewSize / clientSize); density cancels in that
 * ratio. Stored strokes are page-normalized (0..1 of the page rect), so they
 * survive scroll, relayout and process restarts unchanged.
 */
internal object InkGeometry {

    private val COMPONENT = Regex("[a-z0-9-]+")

    /** Sanitizes one PageKey component to the lab charset; null when unusable. */
    fun pageKeyComponent(raw: String, maxChars: Int = 64): String? {
        val cleaned = raw.lowercase()
            .replace(Regex("[^a-z0-9-]"), "-")
            .trim('-')
            .take(maxChars)
        return cleaned.takeIf { it.isNotEmpty() && it.matches(COMPONENT) }
    }

    /** Immutable annotation identity: document + revision + layout + page. */
    fun pageKey(documentId: String, revisionId: String, layoutId: String, pageId: String): PageKey? = try {
        PageKey(
            requireNotNull(pageKeyComponent(documentId)),
            requireNotNull(pageKeyComponent(revisionId)),
            requireNotNull(pageKeyComponent(layoutId, 128)),
            requireNotNull(pageKeyComponent(pageId, 128)),
        )
    } catch (e: Exception) {
        null
    }

    /** CSS viewport rect of the page element → overlay view-pixel geometry. */
    fun geometry(cssPage: Bounds, viewportCss: Point, view: Bounds): PageGeometry? = try {
        PageGeometry(PageGeometry.cssToView(cssPage, viewportCss, view))
    } catch (e: Exception) {
        null
    }

    /** Web-reported page-normalized block boxes → engine blocks; null when any box is invalid. */
    fun blocks(msgs: List<InkMessages.BlockMsg>): List<Block>? = msgs.map { m ->
        try {
            Block(m.id, m.text, Bounds(
                m.box[0].toFloat(), m.box[1].toFloat(), m.box[2].toFloat(), m.box[3].toFloat()))
        } catch (e: Exception) {
            return null
        }
    }.takeIf { it.isNotEmpty() }

    fun cssRect(values: List<Double>): Bounds =
        Bounds(values[0].toFloat(), values[1].toFloat(), values[2].toFloat(), values[3].toFloat())
}
