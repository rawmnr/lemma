package org.lemma.hardwarelab

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.os.Build
import android.os.SystemClock
import android.view.MotionEvent
import android.view.View
import java.util.UUID

internal class InkView(context: Context, private val log: LabLog, private val committed: (Stroke) -> Unit) : View(context) {
    var sheet = Sheet()
        set(value) { cancelStroke(); field = value; rebuild() }
    var geometry: PageGeometry? = null
        set(value) { cancelStroke(); field = value; rebuild() }
    var eraseMode = false
    /**
     * P1.2-D2 explicit multi-stroke selection mode: while active, a committed
     * pen stroke is a selection marquee — it is NOT appended to the sheet (and
     * never persisted); the host turns it into an accumulated stroke selection.
     */
    var selectionMode = false
        set(value) { cancelStroke(); field = value }
    var inputEligible = true
        set(value) {
            if (field == value) return
            field = value
            if (!value) cancelStroke()
        }
    var nativeCandidate = false
        set(value) { cancelStroke(); field = value }

    private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.BLACK
        strokeCap = Paint.Cap.ROUND
        strokeJoin = Paint.Join.ROUND
        strokeWidth = resources.displayMetrics.density * 2f
    }
    private class Trace(first: Point) {
        val path = Path().apply { moveTo(first.x, first.y) }
        val start = first
        private var last = first
        var hasLine = false
            private set
        fun add(point: Point) {
            if (point == last) return
            last = point
            hasLine = true
            path.lineTo(point.x, point.y)
        }
    }
    private val traces = linkedMapOf<String, Trace>()
    private class Capture(
        val tool: Tool, val trace: Trace, val arrival: Long, val sourceTime: Long?,
        val raw: Boolean, val samples: MutableList<Sample> = mutableListOf(),
    ) {
        var rejectedSamples = 0
    }
    private var capture: Capture? = null
    private var drawTiming: Capture? = null
    private var pointer = -1

    init { contentDescription = "Pen input surface" }

    private fun rebuild() {
        traces.clear()
        geometry?.let { g ->
            for (s in sheet.visible) {
                val trace = Trace(g.pixel(s.samples.first().point))
                for (i in 1 until s.samples.size) trace.add(g.pixel(s.samples[i].point))
                traces[s.id] = trace
            }
        }
        invalidate()
    }

    fun refreshInk() { cancelStroke(); rebuild() }

    private fun drawTrace(canvas: Canvas, trace: Trace) {
        if (trace.hasLine) {
            paint.style = Paint.Style.STROKE
            canvas.drawPath(trace.path, paint)
        } else {
            paint.style = Paint.Style.FILL
            canvas.drawCircle(trace.start.x, trace.start.y, paint.strokeWidth / 2, paint)
        }
    }

    override fun onDraw(canvas: Canvas) {
        val page = geometry?.page ?: return
        val clip = canvas.save()
        canvas.clipRect(page.left, page.top, page.right, page.bottom)
        traces.values.forEach { drawTrace(canvas, it) }
        capture?.let { if (it.tool == Tool.PEN && !it.raw) drawTrace(canvas, it.trace) }
        canvas.restoreToCount(clip)
        drawTiming?.let {
            drawTiming = null
            log.event("${if (it.raw) "ONYX replay" else "Android first draw"}: onDraw ${SystemClock.uptimeMillis() - it.arrival} ms after app receipt; not panel latency")
        }
    }

    override fun onTouchEvent(event: MotionEvent): Boolean {
        if (!inputEligible || nativeCandidate || geometry == null) return true
        val index = event.actionIndex
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN, MotionEvent.ACTION_POINTER_DOWN -> {
                val tool = when (event.getToolType(index)) {
                    MotionEvent.TOOL_TYPE_ERASER -> Tool.ERASER
                    MotionEvent.TOOL_TYPE_STYLUS -> if (eraseMode) Tool.ERASER else Tool.PEN
                    else -> return true
                }
                if (pointer < 0 && start(tool, Point(event.getX(index), event.getY(index)),
                        event.eventTime, pressure(event, index), raw = false)) pointer = event.getPointerId(index)
            }
            MotionEvent.ACTION_MOVE -> {
                val active = event.findPointerIndex(pointer)
                if (active >= 0) {
                    val available = event.device?.getMotionRange(MotionEvent.AXIS_PRESSURE, event.source) != null
                    for (h in 0 until event.historySize) {
                        add(Point(event.getHistoricalX(active, h), event.getHistoricalY(active, h)),
                            event.getHistoricalEventTime(h), if (available) event.getHistoricalPressure(active, h) else null, true)
                    }
                    add(Point(event.getX(active), event.getY(active)), event.eventTime, pressure(event, active))
                    if (capture?.tool == Tool.PEN) postInvalidateOnAnimation()
                }
            }
            MotionEvent.ACTION_UP, MotionEvent.ACTION_POINTER_UP -> if (event.getPointerId(index) == pointer) {
                if (Build.VERSION.SDK_INT >= 33 && event.flags and MotionEvent.FLAG_CANCELED != 0) cancelStroke()
                else finish(Point(event.getX(index), event.getY(index)), event.eventTime, pressure(event, index))
            }
            MotionEvent.ACTION_CANCEL -> cancelStroke()
        }
        return true
    }

    private fun pressure(event: MotionEvent, index: Int) =
        if (event.device?.getMotionRange(MotionEvent.AXIS_PRESSURE, event.source) != null) event.getPressure(index) else null

    fun start(tool: Tool, point: Point, timeMs: Long?, pressure: Float?, raw: Boolean): Boolean {
        val page = geometry?.page ?: return false
        if (!page.contains(point)) return false
        val now = SystemClock.uptimeMillis()
        val current = Capture(tool, Trace(point), now, timeMs, raw)
        capture = current
        add(point, timeMs, pressure)
        log.event("${if (raw) "ONYX callback" else "Android event"}: $tool start" +
            if (!raw && timeMs != null) "; event age ${now - timeMs} ms" else "")
        if (!raw && tool == Tool.PEN) {
            drawTiming = current
            postInvalidateOnAnimation()
        }
        return true
    }

    fun add(point: Point, timeMs: Long?, pressure: Float?, historical: Boolean = false) {
        val current = capture ?: return
        val g = geometry ?: return
        // Android input rejects invalid/outside samples individually; the next valid point joins the prior accepted point.
        if (!point.finite) {
            current.rejectedSamples++
            return
        }
        val availablePressure = pressure?.takeIf(Float::isFinite)
        val normalized = g.normalize(point)
        if (normalized.x !in 0f..1f || normalized.y !in 0f..1f) {
            current.rejectedSamples++
            return
        }
        current.samples.add(Sample(normalized, timeMs, availablePressure, if (current.raw) point else null))
        current.trace.add(point)
        log.sample(if (current.raw) "ONYX" else "Android", current.tool, !historical, historical, availablePressure)
    }

    fun finish(point: Point, timeMs: Long?, pressure: Float?) {
        add(point, timeMs, pressure)
        commitCapture()
    }

    /** Commits a complete ONYX list without synthesizing or duplicating a pen-up sample. */
    fun commitRaw(tool: Tool, samples: MutableList<Sample>): Boolean {
        val g = geometry ?: return false
        if (!inputEligible || capture != null || samples.isEmpty()) return false
        for (sample in samples) {
            val source = sample.sourcePoint ?: return false
            if (!g.page.contains(source) || g.normalize(source) != sample.point) return false
        }
        val first = samples.first()
        val trace = Trace(checkNotNull(first.sourcePoint))
        for (index in 1 until samples.size) trace.add(checkNotNull(samples[index].sourcePoint))
        capture = Capture(tool, trace, SystemClock.uptimeMillis(), first.timeMs, true, samples)
        commitCapture()
        return true
    }

    private fun commitCapture() {
        val current = capture ?: return
        capture = null
        pointer = -1
        val stroke = Stroke(UUID.randomUUID().toString(), current.tool, current.samples)
        // In selection mode a pen stroke is a marquee, not ink: never append or persist it.
        val marquee = selectionMode && stroke.tool == Tool.PEN
        if (!marquee) {
            sheet.append(stroke)
            if (stroke.tool == Tool.PEN) traces[stroke.id] = current.trace
            else traces.keys.retainAll(sheet.visible.mapTo(hashSetOf(), Stroke::id))
        }
        if (current.raw && stroke.tool == Tool.PEN) drawTiming = current
        postInvalidateOnAnimation()
        val clipped = if (current.rejectedSamples == 0) "" else
            "; ${current.rejectedSamples} outside/non-finite Android samples rejected (in-page samples retained)"
        log.event("${if (current.raw) "ONYX callback" else "Android event"}: ${stroke.tool} end, " +
            "${stroke.samples.size} samples; capture ${SystemClock.uptimeMillis() - current.arrival} ms$clipped")
        committed(stroke)
    }

    fun cancelStroke() {
        if (capture != null) {
            capture = null
            drawTiming = null
            log.event("Stroke canceled (not saved)")
            invalidate()
        }
        pointer = -1
    }
}
