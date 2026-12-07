package org.lemma.hardwarelab

import android.graphics.Color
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
    private val main = Handler(Looper.getMainLooper())

    fun open(
        sessions: CaptureSessions<InkView>,
        session: CaptureSessions.Session<InkView>,
        log: LabLog,
    ): AutoCloseable {
        val ink = session.page.target
        val bounds = session.page.bounds
        check(ink.geometry?.page == bounds) { "TouchHelper geometry no longer matches the measured page" }
        val rect = Rect(
            kotlin.math.ceil(bounds.left.toDouble()).toInt(),
            kotlin.math.ceil(bounds.top.toDouble()).toInt(),
            kotlin.math.floor(bounds.right.toDouble()).toInt(),
            kotlin.math.floor(bounds.bottom.toDouble()).toInt(),
        )
        check(!rect.isEmpty) { "Reader drawing rectangle is empty" }

        val order = Any()
        var sequence = 0L
        var penActiveLogged = false

        fun dispatchLocked(name: String, action: () -> Unit = {}) {
            val number = ++sequence
            main.post {
                sessions.accept(session) {
                    log.event("ONYX session ${session.id} callback #$number: $name")
                    action()
                }
            }
        }

        fun dispatch(name: String, action: () -> Unit = {}) {
            synchronized(order) { dispatchLocked(name, action) }
        }

        fun snapshot(points: TouchPointList) = points.points.map { RawPoint.from(it) }
        fun commit(points: List<RawPoint>, tool: Tool) {
            if (ink.geometry?.page != bounds) {
                log.event("ONYX session ${session.id} $tool capture rejected: page geometry changed")
                return
            }
            if (points.isEmpty()) {
                log.event("ONYX session ${session.id} $tool callback contained no samples")
                return
            }
            if (points.any { !bounds.contains(it.point) }) {
                log.event("ONYX session ${session.id} $tool callback rejected: coordinates outside measured page")
                return
            }
            val first = points.first()
            if (!ink.start(tool, first.point, first.time, first.pressure, raw = true)) {
                log.event("ONYX session ${session.id} $tool point-list could not start inside measured page")
                return
            }
            for (i in 1 until points.lastIndex) {
                val point = points[i]
                ink.add(point.point, point.time, point.pressure)
            }
            val last = points.last()
            ink.finish(last.point, last.time, last.pressure)
            sessions.verified(session)
            log.event("ONYX session ${session.id} $tool point-list committed (${points.size} samples)")
        }

        val callback = object : RawInputCallback() {
            override fun onBeginRawDrawing(value: Boolean, touchPoint: TouchPoint) =
                dispatch("pen begin")
            override fun onRawDrawingTouchPointMoveReceived(touchPoint: TouchPoint) = Unit
            override fun onRawDrawingTouchPointListReceived(points: TouchPointList) {
                synchronized(order) {
                    val captured = snapshot(points)
                    dispatchLocked("pen point-list received (${captured.size} samples)") {
                        commit(captured, Tool.PEN)
                    }
                }
            }
            override fun onEndRawDrawing(value: Boolean, touchPoint: TouchPoint) = dispatch("pen end")
            override fun onBeginRawErasing(value: Boolean, touchPoint: TouchPoint) =
                dispatch("eraser begin")
            override fun onRawErasingTouchPointMoveReceived(touchPoint: TouchPoint) = Unit
            override fun onRawErasingTouchPointListReceived(points: TouchPointList) {
                synchronized(order) {
                    val captured = snapshot(points)
                    dispatchLocked("eraser point-list received (${captured.size} samples)") {
                        commit(captured, Tool.ERASER)
                    }
                }
            }
            override fun onEndRawErasing(value: Boolean, touchPoint: TouchPoint) = dispatch("eraser end")
            override fun onPenActive(touchPoint: TouchPoint) {
                synchronized(order) {
                    if (!penActiveLogged) {
                        penActiveLogged = true
                        dispatchLocked("pen-active")
                    }
                }
            }
            override fun onPenUpRefresh(rect: android.graphics.RectF) = dispatch("pen-up refresh callback")
        }

        var opened: TouchHelper? = null
        try {
            log.event("ONYX session ${session.id} TouchHelper initialization attempted on ink view (${ink.width}×${ink.height}); limit rect $rect")
            opened = TouchHelper.create(ink, TouchHelper.FEATURE_SF_TOUCH_RENDER, callback)
                .setStrokeWidth(2.5f)
                .setLimitRect(rect, emptyList())
                .openRawDrawing()
            val activeHelper = checkNotNull(opened)
            activeHelper.setRawDrawingRenderEnabled(true)
            activeHelper.setStrokeColor(Color.BLACK).setStrokeWidth(2.5f)
                .setStrokeStyle(TouchHelper.STROKE_STYLE_FOUNTAIN)
            activeHelper.setRawDrawingEnabled(true)
            check(activeHelper.isRawDrawingInputEnabled()) { "TouchHelper raw input did not enable" }
            ink.nativeCandidate = true
            log.event("ONYX session ${session.id} TouchHelper initialized and raw drawing enabled")
            return AutoCloseable {
                ink.nativeCandidate = false
                runCatching { activeHelper.setRawDrawingEnabled(false) }
                    .onFailure { log.event("ONYX session ${session.id} disable failed: $it") }
                runCatching { activeHelper.closeRawDrawing() }
                    .onFailure { log.event("ONYX session ${session.id} closeRawDrawing failed: $it") }
                log.event("ONYX session ${session.id} TouchHelper teardown complete")
            }
        } catch (e: Exception) {
            opened?.let { close(it) }
            ink.nativeCandidate = false
            throw e
        } catch (e: LinkageError) {
            opened?.let { close(it) }
            ink.nativeCandidate = false
            throw e
        }
    }

    private data class RawPoint(val point: Point, val time: Long?, val pressure: Float?) {
        companion object { fun from(p: TouchPoint) = RawPoint(Point(p.x, p.y), p.timestamp, p.pressure) }
    }

    private fun close(helper: TouchHelper) {
        runCatching { helper.setRawDrawingEnabled(false) }
        runCatching { helper.closeRawDrawing() }
    }
}

internal object OnyxRefresh {
    fun partial(view: View) { EpdController.invalidate(view, UpdateMode.GU) }
    fun full(view: View) { EpdController.invalidate(view, UpdateMode.GC) }
}
