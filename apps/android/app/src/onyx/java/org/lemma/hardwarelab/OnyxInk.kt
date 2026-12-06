package org.lemma.hardwarelab

import android.graphics.Rect
import android.os.Handler
import android.os.Looper
import android.view.View
import com.onyx.android.sdk.api.device.epd.EpdController
import com.onyx.android.sdk.api.device.epd.UpdateMode
import com.onyx.android.sdk.data.note.TouchPoint
import com.onyx.android.sdk.pen.RawInputCallback
import com.onyx.android.sdk.pen.TouchHelper
import com.onyx.android.sdk.pen.data.TouchPointList

internal object OnyxInk {
    const val available = true
    private var helper: TouchHelper? = null
    private var target: InkView? = null
    private var logger: LabLog? = null
    private var rawStarted: Boolean = false
    private val main = Handler(Looper.getMainLooper())

    @Synchronized fun attach(view: View, log: LabLog, onOpened: () -> Unit) {
        check(helper == null) { "TouchHelper is already open" }
        val ink = view as InkView
        val g = requireNotNull(ink.geometry) { "Reader page has not been measured" }
        target = ink
        logger = log
        try {
            log.event("TouchHelper initialization attempted on ink view (${ink.width}×${ink.height})")
            val rect = Rect(g.page.left.toInt(), g.page.top.toInt(), g.page.right.toInt(), g.page.bottom.toInt())
            helper = TouchHelper.create(view, callback)
                .setStrokeWidth(2.5f)
                .setLimitRect(rect, emptyList())
                .openRawDrawing()
            checkNotNull(helper).setPenUpRefreshEnabled(false)
            log.event("TouchHelper initialization/openRawDrawing succeeded")
            onOpened()
        } catch (e: Exception) {
            helper?.let { runCatching { it.closeRawDrawing() } }
            helper = null
            target = null
            logger = null
            throw e
        }
    }

    @Synchronized fun enabled(enabled: Boolean) {
        val raw = checkNotNull(helper) { "TouchHelper has not been opened" }
        raw.setRawDrawingEnabled(enabled)
        check(raw.isRawDrawingInputEnabled() == enabled) { "TouchHelper state did not match request" }
    }

    @Synchronized fun close() {
        val raw = helper ?: return
        raw.setRawDrawingEnabled(false)
        raw.closeRawDrawing()
        helper = null
        target?.nativeCandidate = false
        target = null
        logger = null
        rawStarted = false
    }

    private data class RawPoint(val point: Point, val time: Long?, val pressure: Float?) {
        companion object { fun from(p: TouchPoint) = RawPoint(Point(p.x, p.y), p.time, p.pressure) }
    }
    private fun begin(p: RawPoint, tool: Tool) {
        val v = target ?: return
        logger?.event("TouchHelper $tool callback")
        rawStarted = v.start(tool, p.point, p.time, p.pressure, raw = true)
    }
    private fun move(p: RawPoint) {
        if (rawStarted) target?.add(p.point, p.time, p.pressure)
    }
    private fun end(p: RawPoint, tool: Tool) {
        val v = target ?: return
        if (rawStarted) v.finish(p.point, p.time, p.pressure)
        logger?.event("TouchHelper $tool end; callback path active, panel appearance remains unverified")
        rawStarted = false
    }
    private val callback = object : RawInputCallback() {
        override fun onBeginRawDrawing(value: Boolean, touchPoint: TouchPoint) {
            val point = RawPoint.from(touchPoint); main.post { begin(point, Tool.PEN) }
        }
        override fun onRawDrawingTouchPointMoveReceived(touchPoint: TouchPoint) {
            val point = RawPoint.from(touchPoint); main.post { move(point) }
        }
        override fun onRawDrawingTouchPointListReceived(points: TouchPointList) {
            logger?.event("TouchHelper drawing point-list callback (${points.size} points)")
        }
        override fun onEndRawDrawing(value: Boolean, touchPoint: TouchPoint) {
            val point = RawPoint.from(touchPoint); main.post { end(point, Tool.PEN) }
        }
        override fun onBeginRawErasing(value: Boolean, touchPoint: TouchPoint) {
            val point = RawPoint.from(touchPoint); main.post { begin(point, Tool.ERASER) }
        }
        override fun onRawErasingTouchPointMoveReceived(touchPoint: TouchPoint) {
            val point = RawPoint.from(touchPoint); main.post { move(point) }
        }
        override fun onRawErasingTouchPointListReceived(points: TouchPointList) {
            logger?.event("TouchHelper eraser point-list callback (${points.size} points)")
        }
        override fun onEndRawErasing(value: Boolean, touchPoint: TouchPoint) {
            val point = RawPoint.from(touchPoint); main.post { end(point, Tool.ERASER) }
        }
        override fun onPenActive(touchPoint: TouchPoint) { logger?.event("TouchHelper pen-active event") }
        override fun onPenUpRefresh(rect: android.graphics.RectF) { logger?.event("TouchHelper pen-up-refresh callback disabled") }
    }
}

internal object OnyxRefresh {
    fun partial(view: View) { EpdController.invalidate(view, UpdateMode.GU) }
    fun full(view: View) { EpdController.invalidate(view, UpdateMode.GC) }
}
