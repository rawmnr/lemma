package org.lemma.hardwarelab

import android.graphics.Rect
import android.graphics.Color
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
    private val main = Handler(Looper.getMainLooper())

    @Synchronized fun attach(view: View, log: LabLog, onOpened: () -> Unit) {
        check(helper == null) { "TouchHelper is already open" }
        val ink = view as InkView
        val g = requireNotNull(ink.geometry) { "Reader page has not been measured" }
        target = ink
        logger = log
        try {
            log.event("TouchHelper initialization attempted on ink view (${ink.width}×${ink.height})")
            val rect = Rect(
                kotlin.math.ceil(g.page.left.toDouble()).toInt(),
                kotlin.math.ceil(g.page.top.toDouble()).toInt(),
                kotlin.math.floor(g.page.right.toDouble()).toInt(),
                kotlin.math.floor(g.page.bottom.toDouble()).toInt(),
            )
            check(!rect.isEmpty) { "Reader drawing rectangle is empty" }
            helper = TouchHelper.create(view, TouchHelper.FEATURE_SF_TOUCH_RENDER, callback)
                .setStrokeWidth(2.5f)
                .setLimitRect(rect, emptyList())
                .openRawDrawing()
            checkNotNull(helper).setRawDrawingRenderEnabled(true)
            checkNotNull(helper).setStrokeColor(Color.BLACK).setStrokeWidth(2.5f)
                .setStrokeStyle(TouchHelper.STROKE_STYLE_FOUNTAIN)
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
        if (enabled) raw.setStrokeColor(Color.BLACK).setStrokeWidth(2.5f)
            .setStrokeStyle(TouchHelper.STROKE_STYLE_FOUNTAIN)
        check(raw.isRawDrawingInputEnabled() == enabled) { "TouchHelper state did not match request" }
    }

    @Synchronized fun close() {
        val raw = helper
        try {
            raw?.setRawDrawingEnabled(false)
            raw?.closeRawDrawing()
        } finally {
            helper = null
            target?.nativeCandidate = false
            target = null
            logger = null
        }
    }

    private data class RawPoint(val point: Point, val time: Long?, val pressure: Float?) {
        companion object { fun from(p: TouchPoint) = RawPoint(Point(p.x, p.y), p.timestamp, p.pressure) }
    }

    private fun commit(points: List<RawPoint>, tool: Tool) {
        val view = target ?: return
        if (points.isEmpty()) return
        val first = points.first()
        if (!view.start(tool, first.point, first.time, first.pressure, raw = true)) {
            logger?.event("TouchHelper $tool point-list outside the measured page; stroke rejected")
            return
        }
        for (i in 1 until points.lastIndex) {
            val point = points[i]
            view.add(point.point, point.time, point.pressure)
        }
        val last = points.last()
        view.finish(last.point, last.time, last.pressure)
        logger?.event("TouchHelper $tool point-list committed (${points.size} samples)")
    }

    private fun commitLater(points: TouchPointList, tool: Tool) {
        val captured = points.points.map(RawPoint::from)
        main.post { commit(captured, tool) }
    }

    private val callback = object : RawInputCallback() {
        override fun onBeginRawDrawing(value: Boolean, touchPoint: TouchPoint) {
            logger?.event("TouchHelper pen stroke started")
        }
        override fun onRawDrawingTouchPointMoveReceived(touchPoint: TouchPoint) = Unit
        override fun onRawDrawingTouchPointListReceived(points: TouchPointList) = commitLater(points, Tool.PEN)
        override fun onEndRawDrawing(value: Boolean, touchPoint: TouchPoint) {
            logger?.event("TouchHelper pen stroke ended; awaiting committed point list")
        }
        override fun onBeginRawErasing(value: Boolean, touchPoint: TouchPoint) {
            logger?.event("TouchHelper eraser stroke started")
        }
        override fun onRawErasingTouchPointMoveReceived(touchPoint: TouchPoint) = Unit
        override fun onRawErasingTouchPointListReceived(points: TouchPointList) = commitLater(points, Tool.ERASER)
        override fun onEndRawErasing(value: Boolean, touchPoint: TouchPoint) {
            logger?.event("TouchHelper eraser stroke ended; awaiting committed point list")
        }
        override fun onPenActive(touchPoint: TouchPoint) { logger?.event("TouchHelper pen-active event") }
        override fun onPenUpRefresh(rect: android.graphics.RectF) { logger?.event("TouchHelper pen-up-refresh callback") }
    }
}

internal object OnyxRefresh {
    fun partial(view: View) { EpdController.invalidate(view, UpdateMode.GU) }
    fun full(view: View) { EpdController.invalidate(view, UpdateMode.GC) }
}
