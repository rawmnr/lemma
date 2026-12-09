package org.lemma.app

import android.view.InputDevice
import android.view.MotionEvent
import android.view.View
import androidx.test.platform.app.InstrumentationRegistry
import junit.framework.TestCase
import org.lemma.hardwarelab.Bounds
import org.lemma.hardwarelab.InkView
import org.lemma.hardwarelab.LabLog
import org.lemma.hardwarelab.PageGeometry
import org.lemma.hardwarelab.Sheet
import java.util.concurrent.atomic.AtomicInteger

/**
 * Synthetic MotionEvent routing checks for the reader ink overlay. These are
 * NOT physical EMR/ONYX hardware validation: they verify pen/finger source
 * separation and that pen strokes commit through the shared lab engine.
 */
class InkStageTouchTest : TestCase() {

    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext

    private class RecordingView(context: android.content.Context) : View(context) {
        val events = AtomicInteger(0)
        override fun dispatchTouchEvent(event: MotionEvent): Boolean {
            events.incrementAndGet()
            return true
        }
    }

    private fun event(action: Int, x: Float, y: Float, source: Int, toolType: Int): MotionEvent {
        val props = arrayOf(MotionEvent.PointerProperties().apply {
            id = 0
            this.toolType = toolType
        })
        val coords = arrayOf(MotionEvent.PointerCoords().apply {
            this.x = x
            this.y = y
            pressure = 0.5f
        })
        return MotionEvent.obtain(0L, 0L, action, 1, props, coords, 0, 0, 1f, 1f, 0, 0, source, 0)
    }

    private fun stage(): Pair<InkStage, RecordingView> {
        val stage = InkStage(context)
        val content = RecordingView(context)
        val committed = AtomicInteger(0)
        val ink = InkView(context, LabLog()) { committed.incrementAndGet() }
        ink.sheet = Sheet()
        ink.geometry = PageGeometry(Bounds(0f, 0f, 1000f, 1000f))
        ink.inputEligible = true
        stage.attach(content, ink)
        return stage to content
    }

    fun testPenSourceGoesToInkAndCommits() {
        val (stage, content) = stage()
        val ink = stage.ink
        assertTrue(InkStage.isPenEvent(event(MotionEvent.ACTION_DOWN, 100f, 100f,
            InputDevice.SOURCE_STYLUS, MotionEvent.TOOL_TYPE_STYLUS)))
        stage.dispatchTouchEvent(event(MotionEvent.ACTION_DOWN, 100f, 100f,
            InputDevice.SOURCE_STYLUS, MotionEvent.TOOL_TYPE_STYLUS))
        stage.dispatchTouchEvent(event(MotionEvent.ACTION_MOVE, 200f, 200f,
            InputDevice.SOURCE_STYLUS, MotionEvent.TOOL_TYPE_STYLUS))
        stage.dispatchTouchEvent(event(MotionEvent.ACTION_UP, 300f, 300f,
            InputDevice.SOURCE_STYLUS, MotionEvent.TOOL_TYPE_STYLUS))
        assertEquals("pen must not reach the WebView content", 0, content.events.get())
        assertEquals("pen stroke must commit through the lab engine", 1, (stage as InkStage).let { ink.sheet.strokes.size })
    }

    fun testFingerSourceGoesToContentAndNeverDraws() {
        val (stage, content) = stage()
        assertFalse(InkStage.isPenEvent(event(MotionEvent.ACTION_DOWN, 100f, 100f,
            InputDevice.SOURCE_TOUCHSCREEN, MotionEvent.TOOL_TYPE_FINGER)))
        stage.dispatchTouchEvent(event(MotionEvent.ACTION_DOWN, 100f, 100f,
            InputDevice.SOURCE_TOUCHSCREEN, MotionEvent.TOOL_TYPE_FINGER))
        stage.dispatchTouchEvent(event(MotionEvent.ACTION_MOVE, 200f, 200f,
            InputDevice.SOURCE_TOUCHSCREEN, MotionEvent.TOOL_TYPE_FINGER))
        stage.dispatchTouchEvent(event(MotionEvent.ACTION_UP, 200f, 200f,
            InputDevice.SOURCE_TOUCHSCREEN, MotionEvent.TOOL_TYPE_FINGER))
        assertEquals("finger must reach the WebView content", 3, content.events.get())
        assertEquals("finger must never draw", 0, stage.ink.sheet.strokes.size)
    }

    fun testCombinedSourceWithStylusToolCountsAsPen() {
        val combined = InputDevice.SOURCE_TOUCHSCREEN or InputDevice.SOURCE_STYLUS
        assertTrue(InkStage.isPenEvent(event(MotionEvent.ACTION_DOWN, 1f, 1f, combined, MotionEvent.TOOL_TYPE_STYLUS)))
    }

    fun testEraserToolCountsAsPen() {
        // Source bits overlap on combined digitizers (SOURCE_TOUCHSCREEN & SOURCE_STYLUS != 0),
        // so routing must key on pointer tool type, not source.
        assertTrue(InkStage.isPenEvent(event(MotionEvent.ACTION_DOWN, 1f, 1f,
            InputDevice.SOURCE_TOUCHSCREEN, MotionEvent.TOOL_TYPE_ERASER)))
        assertFalse(InkStage.isPenEvent(event(MotionEvent.ACTION_DOWN, 1f, 1f,
            InputDevice.SOURCE_TOUCHSCREEN, MotionEvent.TOOL_TYPE_FINGER)))
    }
}
