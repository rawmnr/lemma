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
            val accepted = sessions.post(session, "#$number $name") {
                log.event("ONYX session ${session.id} callback #$number: $name")
                action()
            }
            if (!accepted) {
                log.event("ONYX session ${session.id} callback #$number: $name rejected (session sealed or closed)")
            }
            main.post { sessions.pump(session) }
        }

        fun dispatch(name: String, action: () -> Unit = {}) {
            synchronized(order) { dispatchLocked(name, action) }
        }

        fun snapshot(points: TouchPointList) =
            points.points.map { RawPoint(it.x, it.y, it.timestamp, it.pressure) }
        fun commit(points: List<RawPoint>, tool: Tool) {
            if (ink.geometry?.page != bounds) {
                log.event("ONYX session ${session.id} $tool capture rejected: page geometry changed")
                return
            }
            if (points.isEmpty()) {
                log.event("ONYX session ${session.id} $tool callback contained no samples")
                return
            }
            val samples = RawStroke.samples(points, bounds)
            if (samples == null) {
                val offender = RawStroke.offending(points, bounds)
                log.event("ONYX session ${session.id} $tool point list rejected: ${offender?.reason ?: "invalid page"} " +
                    "(raw ${offender?.point})")
                return
            }
            if (!ink.commitRaw(tool, samples)) {
                log.event("ONYX session ${session.id} $tool point list rejected by the current ink surface")
                return
            }
            sessions.verified(session)
            log.event("ONYX session ${session.id} $tool point-list committed (${samples.size} samples)")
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
        var creationAttempted = false
        try {
            log.event("ONYX session ${session.id} TouchHelper initialization attempted on ink view (${ink.width}×${ink.height}); limit rect $rect")
            creationAttempted = true
            val created = TouchHelper.create(ink, TouchHelper.FEATURE_SF_TOUCH_RENDER, callback)
            opened = created
            val activeHelper = checkNotNull(created.setStrokeWidth(2.5f)
                .setLimitRect(rect, emptyList())
                .openRawDrawing())
            opened = activeHelper
            activeHelper.setRawDrawingRenderEnabled(true)
            activeHelper.setStrokeColor(Color.BLACK).setStrokeWidth(2.5f)
                .setStrokeStyle(TouchHelper.STROKE_STYLE_FOUNTAIN)
            activeHelper.setRawDrawingEnabled(true)
            check(activeHelper.isRawDrawingInputEnabled()) { "TouchHelper raw input did not enable" }
            ink.nativeCandidate = true
            log.event("ONYX session ${session.id} TouchHelper initialized and raw drawing enabled")
            return AutoCloseable {
                ink.nativeCandidate = false
                val failures = close(activeHelper)
                if (failures.isEmpty()) {
                    log.event("ONYX session ${session.id} TouchHelper teardown complete")
                } else {
                    val summary = failures.joinToString("; ") { "${it.javaClass.simpleName}: ${it.message}" }
                    log.event("ONYX session ${session.id} TouchHelper teardown uncertain: $summary")
                    throw RuntimeException("TouchHelper teardown failed: $summary")
                }
            }
        } catch (e: Exception) {
            val failures = opened?.let(::close).orEmpty()
            if (creationAttempted && (opened == null || failures.isNotEmpty())) {
                CaptureGate.engage(session.id)
                log.event("ONYX session ${session.id} init cleanup uncertain; hardware gate latched")
            }
            failures.filter { it !== e }.forEach(e::addSuppressed)
            ink.nativeCandidate = false
            throw e
        } catch (e: LinkageError) {
            val failures = opened?.let(::close).orEmpty()
            if (creationAttempted && (opened == null || failures.isNotEmpty())) {
                CaptureGate.engage(session.id)
                log.event("ONYX session ${session.id} init cleanup uncertain; hardware gate latched")
            }
            failures.filter { it !== e }.forEach(e::addSuppressed)
            ink.nativeCandidate = false
            throw e
    }
    }

    private fun close(helper: TouchHelper): List<Throwable> {
        val failures = mutableListOf<Throwable>()
        runCatching { helper.setRawDrawingEnabled(false) }.onFailure { failures.add(it) }
        runCatching { helper.closeRawDrawing() }.onFailure { failures.add(it) }
        return failures
    }
}

internal object OnyxRefresh {
    fun partial(view: View) { EpdController.invalidate(view, UpdateMode.GU) }
    fun full(view: View) { EpdController.invalidate(view, UpdateMode.GC) }
}
