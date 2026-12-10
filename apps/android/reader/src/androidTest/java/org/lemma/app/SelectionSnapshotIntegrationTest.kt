package org.lemma.app

import android.os.Handler
import android.os.Looper
import android.view.MotionEvent
import android.view.View
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import junit.framework.TestCase
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.lemma.hardwarelab.InkView
import org.lemma.hardwarelab.LabLog
import org.lemma.hardwarelab.Point
import org.lemma.hardwarelab.Sample
import org.lemma.hardwarelab.Tool

/**
 * P1.2-D2 on-device check: a committed pen stroke makes the native side post a
 * `selection` event that carries the bounded immutable snapshot (page identity
 * + selected original vectors, page-normalized). Synthetic stylus MotionEvents
 * (or commitRaw when the ONYX surface is active) — labeled synthetic input,
 * not real-pen validation.
 */
class SelectionSnapshotIntegrationTest : TestCase() {

    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private lateinit var testRoot: File

    override fun setUp() {
        super.setUp()
        testRoot = File(context.cacheDir, "reader-snap-it-${System.nanoTime()}").apply { mkdirs() }
    }

    override fun tearDown() {
        testRoot.deleteRecursively()
        super.tearDown()
    }

    private fun <T> onMain(block: () -> T): T {
        val ref = AtomicReference<Result<T>>()
        val latch = CountDownLatch(1)
        Handler(Looper.getMainLooper()).post {
            ref.set(runCatching(block))
            latch.countDown()
        }
        assertTrue("main-thread action timed out", latch.await(10, TimeUnit.SECONDS))
        return ref.get().getOrThrow()
    }

    private fun waitUntil(description: String, timeoutMs: Long = 5000, condition: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (onMain(condition)) return
            Thread.sleep(25)
        }
        fail("Timed out waiting for: $description")
    }

    /** Like [waitUntil] but the condition runs on the test thread (for conditions that
     *  themselves need main-thread async callbacks, e.g. evaluateJavascript). */
    private fun waitUntilPlain(description: String, timeoutMs: Long = 8000, condition: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (condition()) return
            Thread.sleep(25)
        }
        fail("Timed out waiting for: $description")
    }

    private fun readSelections(wv: WebView): List<JSONObject> {
        val resRef = AtomicReference<String?>(null)
        val latch = CountDownLatch(1)
        Handler(Looper.getMainLooper()).post {
            wv.evaluateJavascript("JSON.stringify(window.__selections || [])") { res ->
                resRef.set(res)
                latch.countDown()
            }
        }
        assertTrue("evaluateJavascript timed out", latch.await(5, TimeUnit.SECONDS))
        val raw = resRef.get()?.trim('"')?.replace("\\\"", "\"") ?: "null"
        if (raw == "null" || raw.isEmpty()) return emptyList()
        val arr = JSONArray(raw)
        return List(arr.length()) { arr.getJSONObject(it) }
    }

    private fun penEvent(action: Int, x: Float, y: Float): MotionEvent {
        val props = arrayOf(MotionEvent.PointerProperties().apply {
            id = 0
            toolType = MotionEvent.TOOL_TYPE_STYLUS
        })
        val coords = arrayOf(MotionEvent.PointerCoords().apply {
            this.x = x
            this.y = y
            pressure = 0.5f
        })
        return MotionEvent.obtain(0L, 0L, action, 1, props, coords, 0, 0, 1f, 1f, 0, 0, android.view.InputDevice.SOURCE_STYLUS, 0)
    }

    fun testSelectionEventCarriesImmutableStrokeSnapshot() {
        val origin = "https://snap.example"
        val log = LabLog()
        val (stage, rInk, inkView, wv) = onMain {
            val stage = InkStage(context)
            val content = View(context)
            val wv = WebView(context).apply { settings.javaScriptEnabled = true }
            val bridge = InkBridge(wv, origin, {}, { log.event(it) })
            lateinit var controller: ReaderInk
            val ink = InkView(context, log) { stroke -> controller.onStroke(stroke) }
            ink.inputEligible = false
            stage.attach(content, ink)
            bridge.attach()
            stage.measure(
                View.MeasureSpec.makeMeasureSpec(1000, View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(2000, View.MeasureSpec.EXACTLY),
            )
            stage.layout(0, 0, 1000, 2000)
            controller = ReaderInk(testRoot, stage, bridge, log, origin)
            controller.start()
            controller.onResume()
            controller.onWindowFocus(true)
            Quadruple(stage, controller, ink, wv)
        }

        // Test page records every full selection message it receives.
        val pageReady = CountDownLatch(1)
        onMain {
            wv.webViewClient = object : WebViewClient() {
                override fun onPageFinished(view: WebView, url: String) { pageReady.countDown() }
            }
            wv.loadDataWithBaseURL(
                "$origin/",
                """
                <html><body><script>
                window.__selections = [];
                window.__all = [];
                window.lemmaInk.addEventListener('message', (e) => {
                  const msg = JSON.parse(e.data);
                  window.__all.push(msg.type);
                  if (msg.type === 'selection') window.__selections.push(msg);
                });
                window.lemmaInk.postMessage(JSON.stringify({v:1,type:'panel',open:false}));
                </script></body></html>
                """.trimIndent(),
                "text/html",
                "utf-8",
                null,
            )
        }
        assertTrue(pageReady.await(10, TimeUnit.SECONDS))

        onMain {
            rInk.onMessage(InkMessages.In.Hello("user-snap", "doc-1", "rev-1"))
            rInk.onMessage(
                InkMessages.In.Page(
                    layoutId = "rev1-layout",
                    pageId = "page-1",
                    viewportW = 500.0,
                    viewportH = 1000.0,
                    page = listOf(0.0, 0.0, 500.0, 1000.0),
                    scrollX = 0.0,
                    scrollY = 0.0,
                    blocks = listOf(
                        InkMessages.BlockMsg("b1", "first", listOf(0.1, 0.1, 0.9, 0.3)),
                        InkMessages.BlockMsg("b2", "second", listOf(0.1, 0.6, 0.9, 0.8)),
                    ),
                ),
            )
        }
        waitUntil("page-1 ready") { inkView.inputEligible && inkView.geometry != null }

        // Pen stroke at view y=200 -> page-normalized y = 0.2 -> inside b1.
        onMain {
            if (inkView.nativeCandidate) {
                val g = checkNotNull(inkView.geometry)
                inkView.commitRaw(
                    Tool.PEN,
                    mutableListOf(
                        Sample(g.normalize(Point(400f, 200f)), 100L, 0.5f, Point(400f, 200f)),
                        Sample(g.normalize(Point(600f, 220f)), 116L, 0.5f, Point(600f, 220f)),
                    ),
                )
            } else {
                stage.dispatchTouchEvent(penEvent(MotionEvent.ACTION_DOWN, 400f, 200f))
                stage.dispatchTouchEvent(penEvent(MotionEvent.ACTION_MOVE, 600f, 220f))
                stage.dispatchTouchEvent(penEvent(MotionEvent.ACTION_UP, 600f, 220f))
            }
        }
        assertEquals(1, onMain { inkView.sheet.strokes.size })

        fun readAll(wv: WebView): String {
            val resRef = AtomicReference<String?>(null)
            val latch = CountDownLatch(1)
            Handler(Looper.getMainLooper()).post {
                wv.evaluateJavascript("JSON.stringify(window.__all || 'none')") { res ->
                    resRef.set(res)
                    latch.countDown()
                }
            }
            assertTrue("evaluateJavascript timed out", latch.await(5, TimeUnit.SECONDS))
            return resRef.get()?.trim('"')?.replace("\\\"", "\"") ?: "null"
        }
        val selectionsSeen = readSelections(wv)
        waitUntilPlain("selection with snapshot reached the page (all so far: ${readAll(wv)}, selections: $selectionsSeen)") {
            readSelections(wv).any { it.has("snapshot") }
        }
        val selection = readSelections(wv).last { it.has("snapshot") }
        assertEquals("selection", selection.getString("type"))
        assertEquals(1, selection.getInt("strokes"))
        assertEquals("b1", selection.getJSONArray("blocks").getString(0))

        val snapshot = selection.getJSONObject("snapshot")
        val pageKey = snapshot.getJSONObject("pageKey")
        assertEquals("doc-1", pageKey.getString("documentId"))
        assertEquals("rev-1", pageKey.getString("revisionId"))
        assertEquals("rev1-layout", pageKey.getString("layoutId"))
        assertEquals("page-1", pageKey.getString("pageId"))
        assertEquals("b1", snapshot.getJSONArray("blocks").getString(0))
        val strokes = snapshot.getJSONArray("strokes")
        assertEquals(1, strokes.length())
        val stroke = strokes.getJSONObject(0)
        assertEquals("pen", stroke.getString("tool"))
        assertEquals(0, stroke.getInt("order"))
        val samples = stroke.getJSONArray("samples")
        assertTrue("stroke must carry samples", samples.length() >= 2)
        val row = samples.getJSONArray(0)
        assertEquals(4, row.length())
        val x = row.getDouble(0)
        val y = row.getDouble(1)
        assertTrue("samples must be page-normalized", x in 0.0..1.0 && y in 0.0..1.0)
        // View 1000x2000 over a 500x1000 CSS page: view y=200 -> normalized 0.1.
        assertEquals(0.1, y, 1e-3)
        assertNotNull(stroke.getString("id"))
    }

    private data class Quadruple<A, B, C, D>(val first: A, val second: B, val third: C, val fourth: D)
}
