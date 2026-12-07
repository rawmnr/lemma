package org.lemma.hardwarelab

import android.app.Instrumentation
import android.content.Intent
import android.os.SystemClock
import android.util.AtomicFile
import android.view.InputDevice
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.TextView
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry
import androidx.test.runner.lifecycle.Stage
import junit.framework.TestCase
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.min

/** Synthetic MotionEvent/UI checks only. These are not physical EMR or ONYX hardware validation. */
class MainActivityInstrumentedTest : TestCase() {
    private val instrumentation: Instrumentation get() = InstrumentationRegistry.getInstrumentation()
    private val context get() = instrumentation.targetContext
    private val layout = "portrait-520x740-v1"

    private fun pageKey(run: String, page: String) = PageKey("p0-android-test", run, layout, page)
    private fun file(key: PageKey) = AtomicFile(File(context.filesDir, key.fileName()))

    private fun launch(run: String): MainActivity = instrumentation.startActivitySync(
        Intent(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            .putExtra("synthetic_test", true)
            .putExtra("synthetic_test_id", run)
    ) as MainActivity

    private fun walk(view: View, action: (View) -> View?): View? {
        action(view)?.let { return it }
        if (view is ViewGroup) for (index in 0 until view.childCount) {
            walk(view.getChildAt(index), action)?.let { return it }
        }
        return null
    }

    private fun button(activity: MainActivity, label: String): Button? =
        walk(activity.window.decorView) { view ->
            (view as? Button)?.takeIf { it.text.toString() == label }
        } as? Button

    private fun buttons(activity: MainActivity): List<Button> {
        val result = mutableListOf<Button>()
        walk(activity.window.decorView) { view ->
            (view as? Button)?.also(result::add)
            null
        }
        return result
    }

    private fun ink(activity: MainActivity): InkView? =
        walk(activity.window.decorView) { it as? InkView } as? InkView

    private fun reader(activity: MainActivity): ReaderPage? =
        walk(activity.window.decorView) { it as? ReaderPage } as? ReaderPage

    private fun text(activity: MainActivity, predicate: (String) -> Boolean): TextView? =
        walk(activity.window.decorView) { view ->
            (view as? TextView)?.takeIf { predicate(it.text.toString()) }
        } as? TextView

    private fun click(activity: MainActivity, label: String) {
        instrumentation.runOnMainSync { checkNotNull(button(activity, label)) { "Missing button: $label" }.performClick() }
    }

    private fun await(description: String, predicate: () -> Boolean) {
        val deadline = SystemClock.uptimeMillis() + 20_000
        var ready = false
        while (!ready && SystemClock.uptimeMillis() < deadline) {
            instrumentation.waitForIdleSync()
            instrumentation.runOnMainSync { ready = predicate() }
            if (!ready) Thread.sleep(100)
        }
        assertTrue("Timed out waiting for $description", ready)
    }

    private fun stylusEvent(downTime: Long, eventTime: Long, action: Int, x: Float, y: Float): MotionEvent {
        val properties = MotionEvent.PointerProperties().apply {
            id = 0
            toolType = MotionEvent.TOOL_TYPE_STYLUS
        }
        val coordinates = MotionEvent.PointerCoords().apply {
            this.x = x
            this.y = y
            pressure = .8f
            size = .1f
        }
        return MotionEvent.obtain(downTime, eventTime, action, 1,
            arrayOf(properties), arrayOf(coordinates), 0, 0, 1f, 1f,
            0, 0, InputDevice.SOURCE_STYLUS, 0)
    }

    private fun drawSyntheticStylus(target: InkView, x1: Float, y1: Float, x2: Float, y2: Float) {
        val start = SystemClock.uptimeMillis()
        for ((offset, item) in listOf(
            Triple(MotionEvent.ACTION_DOWN, x1, y1),
            Triple(MotionEvent.ACTION_MOVE, x2, y2),
            Triple(MotionEvent.ACTION_UP, x2, y2),
        ).withIndex()) {
            val event = stylusEvent(start, start + offset + 1L, item.first, item.second, item.third)
            try { assertTrue(target.dispatchTouchEvent(event)) } finally { event.recycle() }
        }
    }

    private fun awaitDurable(key: PageKey) {
        val store = PageStore.get(context)
        val requested = store.status(key).requestedRevision
        if (requested == 0L || store.status(key).durableRevision >= requested) return
        val done = CountDownLatch(1)
        val failure = AtomicReference<Throwable?>()
        val remove = store.observe(key) { state ->
            if (state.failed && state.requestedRevision >= requested) {
                failure.set(state.error ?: AssertionError("Save failed"))
                done.countDown()
            } else if (state.saved && state.durableRevision >= requested) done.countDown()
        }
        try {
            assertTrue("${key.page} did not become durable", done.await(30, TimeUnit.SECONDS))
            failure.get()?.let { throw AssertionError("${key.page} save failed", it) }
        } finally { remove() }
    }

    private fun finishAndClean(activity: MainActivity, run: String) {
        instrumentation.runOnMainSync { activity.finish() }
        instrumentation.waitForIdleSync()
        val pages = listOf(pageKey(run, "overview"), pageKey(run, "example"))
        pages.forEach(::awaitDurable)
        pages.forEach { file(it).delete() }
    }

    fun testPenTestClearTargetsActiveSurfaceWithSyntheticStylusEvents() {
        val run = SystemClock.elapsedRealtime().toString()
        val activity = launch(run)
        try {
            click(activity, "Pen test")
            await("pen surface geometry and interactive focus") {
                val surface = ink(activity)
                surface != null && surface.width > 0 && surface.height > 0 && surface.inputEligible
            }
            instrumentation.runOnMainSync {
                val surface = checkNotNull(ink(activity))
                drawSyntheticStylus(surface, surface.width * .3f, surface.height * .4f,
                    surface.width * .35f, surface.height * .42f)
                assertEquals(1, surface.sheet.visible.size)
                assertEquals(1, buttons(activity).count { it.text.toString() == "Clear" })
                checkNotNull(button(activity, "Clear")).performClick()
                assertTrue("Clear must target the active pen surface Sheet", surface.sheet.strokes.isEmpty())
                val geometry = checkNotNull(surface.geometry)
                val source = Point((geometry.page.left + geometry.page.right) / 2f,
                    (geometry.page.top + geometry.page.bottom) / 2f)
                val raw = checkNotNull(RawStroke.samples(
                    listOf(RawPoint(source.x, source.y, 321L, .6f)), geometry.page))
                assertTrue(surface.commitRaw(Tool.PEN, raw))
                assertEquals(1, surface.sheet.strokes.single().samples.size)
                assertEquals(source, surface.sheet.strokes.single().samples.single().sourcePoint)
                assertFalse(surface.start(Tool.PEN, Point(Float.NaN, geometry.page.top), 400L, .5f, false))
                assertTrue(surface.start(Tool.PEN, Point(geometry.page.left, geometry.page.top), 401L, .5f, false))
                surface.add(Point(geometry.page.left - 1f, geometry.page.top), 402L, .5f)
                surface.finish(Point(geometry.page.right, geometry.page.bottom), 403L, .5f)
                val clipped = surface.sheet.strokes.last()
                assertEquals(2, clipped.samples.size)
                assertEquals(Point(0f, 0f), clipped.samples.first().point)
                assertEquals(Point(1f, 1f), clipped.samples.last().point)
            }
        } finally {
            instrumentation.runOnMainSync { activity.finish() }
            instrumentation.waitForIdleSync()
        }
    }

    fun testReaderDialogsNavigationLifecycleAndAnswerRestorationWithSyntheticInput() {
        val run = SystemClock.elapsedRealtime().toString()
        var activity = launch(run)
        try {
            click(activity, "Document reader")
            await("reader geometry and semantic blocks") {
                val page = reader(activity)
                page != null && page.blocks.isNotEmpty() && ink(activity)?.geometry != null &&
                    button(activity, "Ask")?.isEnabled == true
            }
            instrumentation.runOnMainSync {
                val page = checkNotNull(reader(activity))
                val target = page.blocks.first { it.id in setOf("definition", "spectrum", "basis", "lesson", "example", "window", "peaks") }
                val surface = checkNotNull(ink(activity))
                val geometry = checkNotNull(surface.geometry)
                val bounds = target.bounds
                val half = min(bounds.width / 8f, .005f)
                val centerY = (bounds.top + bounds.bottom) / 2f
                val centerX = (bounds.left + bounds.right) / 2f
                val p1 = geometry.pixel(Point(centerX - half, centerY))
                val p2 = geometry.pixel(Point(centerX + half, centerY))
                drawSyntheticStylus(surface, p1.x, p1.y, p2.x, p2.y)
                assertEquals(1, surface.sheet.visible.size)
            }
            click(activity, "Ask")
            await("answer dialog pausing capture") {
                text(activity) { it.contains("interactive=false") } != null
            }
            await("independent answer record") { ink(activity)?.sheet?.annotations?.size == 1 }
            instrumentation.sendKeyDownUpSync(KeyEvent.KEYCODE_BACK)
            await("capture eligibility recovery after dialog dismissal") {
                ink(activity)?.inputEligible == true &&
                    text(activity) { it.contains("capture paused") } == null
            }

            click(activity, "Next ›")
            await("next page semantic geometry and restored state") {
                reader(activity)?.blocks?.isNotEmpty() == true &&
                    text(activity) { it.contains("example ready") } != null &&
                    button(activity, "Ask")?.isEnabled == true
            }

            val prior = activity
            instrumentation.runOnMainSync { prior.recreate() }
            var recreated: MainActivity? = null
            await("new resumed Activity instance") {
                ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED)
                    .filterIsInstance<MainActivity>().firstOrNull { it !== prior }
                    ?.also { recreated = it } != null
            }
            activity = checkNotNull(recreated)
            await("reader/page restoration after activity recreation") {
                reader(activity)?.blocks?.isNotEmpty() == true &&
                    text(activity) { it.contains("example ready") } != null &&
                    button(activity, "Ask")?.isEnabled == true
            }
            click(activity, "‹ Previous")
            await("restored answered page after navigation") {
                reader(activity)?.blocks?.isNotEmpty() == true && ink(activity)?.sheet?.annotations?.size == 1 &&
                    text(activity) { it.contains("overview ready") } != null &&
                    button(activity, "Ask")?.isEnabled == true
            }
            click(activity, "Clear")
            await("Reader Clear removes visible saved-answer state") {
                ink(activity)?.sheet?.annotations?.isEmpty() == true &&
                    text(activity) { it == "No saved answers" } != null
            }
            android.util.Log.i("LemmaLabTest", "Synthetic stylus MotionEvents, WebView geometry, Ask dialog, page navigation, Activity recreation and answer restoration; not physical EMR/ONYX input")
        } finally {
            finishAndClean(activity, run)
        }
    }
}
