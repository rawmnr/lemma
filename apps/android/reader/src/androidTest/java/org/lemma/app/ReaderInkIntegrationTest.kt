package org.lemma.app

import android.os.Handler
import android.os.Looper
import android.view.InputDevice
import android.view.MotionEvent
import android.view.View
import android.webkit.WebView
import androidx.test.platform.app.InstrumentationRegistry
import junit.framework.TestCase
import org.lemma.hardwarelab.InkView
import org.lemma.hardwarelab.LabLog
import org.lemma.hardwarelab.Point
import org.lemma.hardwarelab.Sample
import org.lemma.hardwarelab.Sheet
import org.lemma.hardwarelab.Stroke
import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener
import org.lemma.hardwarelab.Tool
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/**
 * On-device Android instrumentation tests for the P1.2-C reader ink integration.
 *
 * Exercises synthetic MotionEvent strokes, CSS->view->normalized coordinate
 * transforms (including scroll offsets), navigation & process-restart persistence
 * via PageStore/AtomicPageWriter, stale async page loads, origin & account
 * isolation, scoped logout wipe, explicit Clear, and selection resolution.
 */
class ReaderInkIntegrationTest : TestCase() {

    companion object {
        /** Test page that stands in for the web app: it records native envelopes and
         *  acknowledges every annotation snapshot with `synced`. */
        private val PAGE = """
            <html><body><script>
              window.__received = [];
              window.lemmaInk.addEventListener("message", function (event) {
                window.__received.push(event.data);
                var msg;
                try { msg = JSON.parse(event.data); } catch (e) { return; }
                if (msg.type === "annotations") {
                  window.lemmaInk.postMessage(JSON.stringify({
                    v: 1, type: "synced", accountId: "user-1",
                    documentId: msg.documentId, revisionId: msg.revisionId,
                    layoutId: msg.layoutId, pageId: msg.pageId,
                    emitSeq: msg.emitSeq
                  }));
                }
              });
              // Native replies are only possible once the page has posted: register
              // the port the way the web app does on mount. `panel:false` is a no-op.
              window.lemmaInk.postMessage(JSON.stringify({ v: 1, type: "panel", open: false }));
            </script></body></html>
        """.trimIndent()
    }

    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private lateinit var testRoot: File

    override fun setUp() {
        super.setUp()
        testRoot = File(context.cacheDir, "reader-ink-it-${System.nanoTime()}").apply { mkdirs() }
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
        return MotionEvent.obtain(0L, 0L, action, 1, props, coords, 0, 0, 1f, 1f, 0, 0, InputDevice.SOURCE_STYLUS, 0)
    }

    private fun pageMsg(
        pageId: String,
        pageRect: List<Double> = listOf(0.0, 0.0, 500.0, 1000.0),
        scrollY: Double = 0.0,
    ) = InkMessages.In.Page(
        layoutId = "rev1-layout",
        pageId = pageId,
        viewportW = 500.0,
        viewportH = 1000.0,
        page = pageRect,
        scrollX = 0.0,
        scrollY = scrollY,
        blocks = listOf(
            InkMessages.BlockMsg("b1", "first", listOf(0.1, 0.1, 0.9, 0.3)),
            InkMessages.BlockMsg("b2", "second", listOf(0.1, 0.6, 0.9, 0.8)),
        ),
    )

    private fun createController(origin: String): Triple<InkStage, ReaderInk, InkView> = onMain {
        val log = LabLog()
        val stage = InkStage(context)
        val content = View(context)
        val wv = WebView(context)
        val bridge = InkBridge(wv, origin, {}, { log.event(it) })
        lateinit var controller: ReaderInk
        val ink = InkView(context, log) { stroke -> controller.onStroke(stroke) }
        ink.inputEligible = false
        stage.attach(content, ink)
        // Lay out at 1000x2000 native px (2x the 500x1000 CSS viewport) so density scaling is exercised.
        stage.measure(
            View.MeasureSpec.makeMeasureSpec(1000, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(2000, View.MeasureSpec.EXACTLY),
        )
        stage.layout(0, 0, 1000, 2000)
        controller = ReaderInk(testRoot, stage, bridge, log, origin)
        controller.start()
        controller.onResume()
        controller.onWindowFocus(true)
        Triple(stage, controller, ink)
    }

    fun testCoordinateTransformScrollNavigationRestartIsolationAndClear() {
        val originA = "https://a.example"
        val originB = "https://b.example"
        val (stage, controller, ink) = createController(originA)

        // 1. User 1 opens page-1, scrolled by 100 CSS px (getBoundingClientRect top=-100..900).
        //    In 2x view px, the page rect is [0, -200, 1000, 1800].
        //    Block b1 is normalized y in [0.1..0.3] -> view y in [0..400].
        onMain {
            controller.onMessage(InkMessages.In.Hello("user-1", "doc-1", "rev-1"))
            controller.onMessage(pageMsg("page-1", listOf(0.0, -100.0, 500.0, 900.0), scrollY = 100.0))
        }
        waitUntil("page-1 geometry ready") { ink.inputEligible && ink.geometry != null }

        // Draw stroke at view y=200 (normalized y = (200 - (-200)) / 2000 = 0.2 -> hits b1).
        // When the ONYX hardware session is active on-device (nativeCandidate == true),
        // InkView suppresses synthetic MotionEvents and commits via commitRaw().
        val strokeCommitted = onMain {
            if (ink.nativeCandidate) {
                stage.dispatchTouchEvent(penEvent(MotionEvent.ACTION_DOWN, 400f, 200f))
                stage.dispatchTouchEvent(penEvent(MotionEvent.ACTION_UP, 600f, 220f))
                assertEquals("ONYX active surface must suppress duplicate MotionEvent strokes", 0, ink.sheet.strokes.size)
                val g = checkNotNull(ink.geometry)
                val p1 = Point(400f, 200f)
                val p2 = Point(600f, 220f)
                ink.commitRaw(
                    Tool.PEN,
                    mutableListOf(
                        Sample(g.normalize(p1), 100L, 0.5f, p1),
                        Sample(g.normalize(p2), 116L, 0.5f, p2),
                    ),
                )
            } else {
                stage.dispatchTouchEvent(penEvent(MotionEvent.ACTION_DOWN, 400f, 200f))
                stage.dispatchTouchEvent(penEvent(MotionEvent.ACTION_MOVE, 600f, 220f))
                stage.dispatchTouchEvent(penEvent(MotionEvent.ACTION_UP, 600f, 220f))
                true
            }
        }
        assertTrue("stroke commit must succeed", strokeCommitted)
        assertEquals(1, onMain { ink.sheet.strokes.size })
        val firstSampleY = onMain { ink.sheet.strokes.single().samples.first().point.y }
        assertEquals(0.2f, firstSampleY, 1e-3f)

        // Wait for async AtomicPageWriter flush to disk under originA / user-1.
        val user1Dir = InkScope.accountDir(testRoot, originA, "user-1")
        waitUntil("page-1 persisted on disk") {
            user1Dir.listFiles()?.any { it.name.endsWith(".json") } == true
        }

        // 2. Navigate to page-2 (no strokes drawn) -> empty sheet and NO unnecessary flash write,
        //    then back to page-1 -> restored stroke.
        onMain { controller.onMessage(pageMsg("page-2")) }
        waitUntil("page-2 loaded empty") {
            ink.geometry != null && ink.sheet.strokes.isEmpty() && ink.inputEligible
        }
        onMain { controller.onMessage(pageMsg("page-1")) }
        waitUntil("page-1 stroke restored after navigation") {
            ink.sheet.strokes.size == 1 && ink.inputEligible
        }
        assertEquals(
            "visiting an unannotated page must not write redundant files to flash",
            1,
            user1Dir.listFiles()?.count { it.name.endsWith(".json") },
        )

        // 3. Simulated process restart: brand-new ReaderInk against same testRoot restores stroke.
        onMain { controller.onDestroy() }
        val (_, restarted, restartedInk) = createController(originA)
        onMain {
            restarted.onMessage(InkMessages.In.Hello("user-1", "doc-1", "rev-1"))
            restarted.onMessage(pageMsg("page-1"))
        }
        waitUntil("page-1 stroke restored after simulated restart") {
            restartedInk.sheet.strokes.size == 1
        }

        // 4. Stale page callback check: rapid switch page-1 (has 1 saved stroke) -> page-2
        //    must reject the stale page-1 loadAsync callback and settle empty on page-2.
        onMain {
            restarted.onMessage(InkMessages.In.Leave)
            restarted.onMessage(pageMsg("page-1"))
            restarted.onMessage(pageMsg("page-2"))
        }
        waitUntil("rapid switch settles on page-2 with no leaked page-1 strokes") {
            restartedInk.sheet.strokes.isEmpty() && restartedInk.inputEligible
        }

        // 4b. Panel hide/restore preserves strokes and suspends capture while open.
        onMain { restarted.onMessage(pageMsg("page-1")) }
        waitUntil("page-1 restored before panel test") { restartedInk.sheet.strokes.size == 1 }
        onMain { restarted.onMessage(InkMessages.In.Panel(true)) }
        assertEquals(View.INVISIBLE, onMain { restartedInk.visibility })
        assertFalse(onMain { restartedInk.inputEligible })
        onMain { restarted.onMessage(InkMessages.In.Panel(false)) }
        assertEquals(View.VISIBLE, onMain { restartedInk.visibility })
        assertTrue(onMain { restartedInk.inputEligible })
        assertEquals(1, onMain { restartedInk.sheet.strokes.size })

        // 5. Account isolation: user-2 on originA sees empty page-1, and originB user-1 sees empty page-1.
        onMain {
            restarted.onMessage(InkMessages.In.Hello("user-2", "doc-1", "rev-1"))
            restarted.onMessage(pageMsg("page-1"))
        }
        waitUntil("user-2 sees empty page-1") {
            restartedInk.inputEligible && restartedInk.sheet.strokes.isEmpty()
        }
        onMain {
            restarted.onOriginChanged(originB)
            restarted.onMessage(InkMessages.In.Hello("user-1", "doc-1", "rev-1"))
            restarted.onMessage(pageMsg("page-1"))
        }
        waitUntil("originB user-1 sees empty page-1") {
            restartedInk.inputEligible && restartedInk.sheet.strokes.isEmpty()
        }

        // 6. Explicit Clear clears user-1 on originA and persists the empty sheet.
        onMain {
            restarted.onOriginChanged(originA)
            restarted.onMessage(InkMessages.In.Hello("user-1", "doc-1", "rev-1"))
            restarted.onMessage(pageMsg("page-1"))
        }
        waitUntil("user-1 page-1 restored before clear") { restartedInk.sheet.strokes.size == 1 }
        onMain { restarted.onMessage(InkMessages.In.Clear) }
        assertEquals(0, onMain { restartedInk.sheet.strokes.size })

        // 7. Sign-out keeps ink the web app never confirmed, wipes a scope with
        //    nothing left to synchronize, and never touches another account.
        val user2Dir = InkScope.accountDir(testRoot, originA, "user-2")
        val user3Dir = InkScope.accountDir(testRoot, originA, "user-3")
        onMain {
            user2Dir.mkdirs()
            File(user2Dir, "keep.json").writeText("{}")
            // A scope whose ink was fully synchronized has nothing to preserve.
            user3Dir.mkdirs()
            File(user3Dir, "keep.json").writeText("{}")
            restarted.onMessage(InkMessages.In.Leave)
            restarted.onMessage(InkMessages.In.Logout("user-1"))
        }
        Thread.sleep(500)
        assertTrue(
            "ink the web app never confirmed must stay on the device for this account",
            user1Dir.exists(),
        )
        assertTrue("user-2 directory must remain untouched", File(user2Dir, "keep.json").exists())
        onMain {
            restarted.onMessage(InkMessages.In.Hello("user-3", "doc-9", "rev-9"))
            restarted.onMessage(pageMsg("page-3"))
        }
        waitUntil("user-3 page accepted") { restartedInk.inputEligible }
        onMain {
            restarted.onMessage(InkMessages.In.Leave)
            restarted.onMessage(InkMessages.In.Logout("user-3"))
        }
        waitUntil("a synchronized scope is wiped on logout") { !user3Dir.exists() }
        onMain { restarted.onDestroy() }
    }

    /**
     * The synchronization pipeline, on device: a synthetic pen stroke becomes a
     * durable page, the shell emits a complete annotation snapshot over the typed
     * channel only once that page is durable, the page (standing in for the web
     * app) answers with `synced`, and that acknowledgement is what makes the scope
     * safe to wipe on sign-out.
     */
    fun testNativeSnapshotReachesTheChannelAndTheAcknowledgementIsRecorded() {
        val origin = "https://a.example"
        val log = LabLog()
        val controllerRef = AtomicReference<ReaderInk>(null)

        // The bridge is attached *before* the page loads, exactly like the reader
        // shell does, so the page sees window.lemmaInk from its first script.
        val webView = onMain {
            WebView(context).apply {
                settings.javaScriptEnabled = true
                webViewClient = object : android.webkit.WebViewClient() {
                    override fun onPageFinished(view: WebView, url: String) = Unit
                }
            }
        }
        val bridge = onMain {
            InkBridge(webView, origin, { message -> controllerRef.get()?.onMessage(message) }, { log.event(it) })
                .also { it.attach() }
        }
        onMain { webView.loadDataWithBaseURL("$origin/", PAGE, "text/html", "utf-8", null) }
        var bridgeReady = false
        val bridgeDeadline = System.currentTimeMillis() + 15_000
        while (!bridgeReady && System.currentTimeMillis() < bridgeDeadline) {
            Thread.sleep(100)
            bridgeReady = (evalJs(webView, "typeof window.lemmaInk") ?: "").contains("object")
        }
        assertTrue("the page exposes the typed channel", bridgeReady)
        Thread.sleep(300)

        val pageDir = InkScope.accountDir(testRoot, origin, "user-1")
        val stageRef = AtomicReference<InkStage>(null)
        val inkRef = AtomicReference<InkView>(null)
        onMain {
            val stage = InkStage(context)
            val content = View(context)
            lateinit var controller: ReaderInk
            val view = InkView(context, log) { stroke -> controller.onStroke(stroke) }
            view.inputEligible = false
            stage.attach(content, view)
            stage.measure(
                View.MeasureSpec.makeMeasureSpec(1000, View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(2000, View.MeasureSpec.EXACTLY),
            )
            stage.layout(0, 0, 1000, 2000)
            controller = ReaderInk(testRoot, stage, bridge, log, origin)
            stageRef.set(stage)
            controllerRef.set(controller)
            inkRef.set(view)
            controller.start()
            controller.onResume()
            controller.onWindowFocus(true)
            controller.onMessage(InkMessages.In.Hello("user-1", "doc-1", "rev-1"))
            controller.onMessage(pageMsg("page-1"))
        }
        waitUntil("page-1 ready for capture") { inkRef.get().inputEligible && inkRef.get().geometry != null }

        // One synthetic stroke inside block b1, committed through the same path the
        // digitizer uses.
        onMain {
            val view = inkRef.get()
            if (view.nativeCandidate) {
                val geometry = checkNotNull(view.geometry)
                val start = Point(400f, 200f)
                val end = Point(600f, 220f)
                view.commitRaw(
                    Tool.PEN,
                    mutableListOf(
                        Sample(geometry.normalize(start), 100L, 0.5f, start),
                        Sample(geometry.normalize(end), 116L, 0.5f, end),
                    ),
                )
            } else {
                val stage = checkNotNull(stageRef.get())
                stage.dispatchTouchEvent(penEvent(MotionEvent.ACTION_DOWN, 400f, 200f))
                stage.dispatchTouchEvent(penEvent(MotionEvent.ACTION_MOVE, 600f, 220f))
                stage.dispatchTouchEvent(penEvent(MotionEvent.ACTION_UP, 600f, 220f))
            }
        }
        assertEquals(1, onMain { inkRef.get().sheet.strokes.size })

        // `ready` is posted first; the assertion is about the annotation snapshot.
        fun snapshots(): List<JSONObject> = received(webView)
            .map { JSONObject(it) }
            .filter { it.optString("type") == "annotations" }
        var snapshots = snapshots()
        val messageDeadline = System.currentTimeMillis() + 15_000
        while (snapshots.isEmpty() && System.currentTimeMillis() < messageDeadline) {
            Thread.sleep(100)
            snapshots = snapshots()
        }
        assertTrue("annotation snapshot reaches the web channel", snapshots.isNotEmpty())
        val envelope = snapshots.first()
        assertEquals("annotations", envelope.getString("type"))
        assertTrue("a snapshot is only emitted once the page is durable", envelope.getBoolean("complete"))
        assertEquals(1L, envelope.getLong("emitSeq"))
        assertEquals("page-1", envelope.getString("pageId"))
        val annotation = envelope.getJSONArray("annotations").getJSONObject(0)
        val payload = annotation.getJSONObject("payload")
        assertEquals(InkAnnotationSync.VERSION, payload.getInt("version"))
        assertEquals("block", payload.getJSONObject("anchor").getString("kind"))
        assertEquals("b1", payload.getJSONObject("anchor").getString("blockId"))
        val samples = payload.getJSONArray("strokes").getJSONObject(0).getJSONArray("samples")
        assertEquals(0.1, samples.getJSONArray(0).getDouble(1), 1e-3)
        // MotionEvent fixtures carry zero timestamps; the raw path records real ms.
        assertEquals(if (inkRef.get().nativeCandidate) 100L else 0L, samples.getJSONArray(0).getLong(2))
        if (inkRef.get().nativeCandidate) {
            assertEquals(0.5, samples.getJSONArray(0).getDouble(3), 1e-3)
        } else {
            assertTrue("the synthetic MotionEvent path records no digitizer pressure", samples.getJSONArray(0).isNull(3))
        }

        // The page's `synced` reply is the only record that makes the scope safe to
        // wipe: with it, sign-out clears the account directory.
        val metaFile = File(
            InkScope.metaDir(testRoot, origin, "user-1"),
            InkPageMetaStore.name(
                checkNotNull(InkGeometry.pageKey("doc-1", "rev-1", "rev1-layout", "page-1")),
            ) + ".json",
        )
        assertTrue("annotation state is durable on the device", metaFile.exists())
        var queued = false
        val ackDeadline = System.currentTimeMillis() + 15_000
        while (!queued && System.currentTimeMillis() < ackDeadline) {
            Thread.sleep(100)
            queued = InkPageMetaCodec.decode(metaFile.readText())
                ?.let { it.emitSeq <= it.queuedEmitSeq } == true
        }
        assertTrue("the page's local handoff is recorded on the device", queued)

        // A local handoff is not a server commitment: signing out now must keep the
        // only copy of this ink.
        onMain { controllerRef.get().onMessage(InkMessages.In.Logout("user-1")) }
        Thread.sleep(600)
        assertTrue("a queued snapshot alone must not delete the device copy", pageDir.exists())

        // Only the server's commitment makes it redundant: reconnect, acknowledge
        // the snapshot the shell re-emitted, then sign out again.
        onMain {
            controllerRef.get().onMessage(InkMessages.In.Hello("user-1", "doc-1", "rev-1"))
            controllerRef.get().onMessage(pageMsg("page-1"))
        }
        waitUntil("page-1 restored after the interruption") { inkRef.get().sheet.strokes.size == 1 }
        val emitted = InkPageMetaCodec.decode(metaFile.readText())!!.emitSeq
        onMain {
            controllerRef.get().onMessage(
                InkMessages.In.Committed(
                    "user-1", "doc-1", "rev-1", "rev1-layout", "page-1", emitted,
                ),
            )
        }
        waitUntil("the committed marker is recorded") {
            InkPageMetaCodec.decode(metaFile.readText())?.settled == true
        }
        onMain { controllerRef.get().onMessage(InkMessages.In.Logout("user-1")) }
        waitUntil("a server-committed scope is wiped on logout") { !pageDir.exists() }
        onMain { controllerRef.get().onDestroy() }
    }

    /** Runs [script] on the WebView thread from the test thread and returns its value. */
    private fun evalJs(webView: WebView, script: String): String? {
        val raw = AtomicReference<String>(null)
        val latch = CountDownLatch(1)
        Handler(Looper.getMainLooper()).post {
            webView.evaluateJavascript(script) { value ->
                raw.set(value)
                latch.countDown()
            }
        }
        if (!latch.await(10, TimeUnit.SECONDS)) return null
        return raw.get()
    }

    /** Envelopes the page received from the shell, decoded from its own record. */
    private fun received(webView: WebView): List<String> {
        val value = evalJs(webView, "JSON.stringify(window.__received)") ?: return emptyList()
        // evaluateJavascript answers with a JSON string literal holding the array.
        val inner = (JSONTokener(value).nextValue() as? String) ?: return emptyList()
        if (inner.isBlank() || inner == "[]") return emptyList()
        val array = JSONArray(inner)
        return (0 until array.length()).map { array.getString(it) }
    }

    fun testWebViewBridgeOnlyInjectedForConfiguredOrigin() {
        val allowedOrigin = "https://a.example"
        val received = AtomicReference<InkMessages.In?>(null)
        val wv = onMain {
            WebView(context).apply {
                settings.javaScriptEnabled = true
                InkBridge(this, allowedOrigin, { received.set(it) }, {}).attach()
                loadDataWithBaseURL(
                    "$allowedOrigin/",
                    "<html><body><script>if (window.lemmaInk) window.lemmaInk.postMessage(JSON.stringify({v:1,type:'leave'}));</script></body></html>",
                    "text/html",
                    "utf-8",
                    null,
                )
            }
        }
        waitUntil("allowed origin receives typed message via window.lemmaInk") {
            received.get() is InkMessages.In.Leave
        }

        val evilHasBridge = AtomicReference<String?>(null)
        val evilLoaded = CountDownLatch(1)
        onMain {
            wv.webViewClient = object : android.webkit.WebViewClient() {
                override fun onPageFinished(view: WebView, url: String) {
                    if (url.startsWith("https://evil.example")) evilLoaded.countDown()
                }
            }
            wv.loadDataWithBaseURL(
                "https://evil.example/",
                "<html><body>ok</body></html>",
                "text/html",
                "utf-8",
                null,
            )
        }
        assertTrue("evil page load timed out", evilLoaded.await(10, TimeUnit.SECONDS))
        val latch = CountDownLatch(1)
        onMain {
            wv.evaluateJavascript("typeof window.lemmaInk") { result ->
                evilHasBridge.set(result)
                latch.countDown()
            }
        }
        assertTrue(latch.await(5, TimeUnit.SECONDS))
        assertEquals("\"undefined\"", evilHasBridge.get())
        onMain { wv.destroy() }
    }

    fun testSecondStrokeResolvesLatestBlockWithoutMergingEarlierStroke() {
        val origin = "https://a.example"
        val pageReady = CountDownLatch(1)
        val wv = onMain { WebView(context).apply { settings.javaScriptEnabled = true } }
        val log = LabLog()
        val (stage, controller, ink) = onMain {
            val s = InkStage(context)
            val c = View(context)
            lateinit var rInk: ReaderInk
            val bridge = InkBridge(wv, origin, { msg -> rInk.onMessage(msg) }, { log.event(it) })
            bridge.attach()
            val iv = InkView(context, log) { stroke -> rInk.onStroke(stroke) }
            iv.inputEligible = false
            s.attach(c, iv)
            s.measure(
                View.MeasureSpec.makeMeasureSpec(1000, View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(2000, View.MeasureSpec.EXACTLY),
            )
            s.layout(0, 0, 1000, 2000)
            rInk = ReaderInk(testRoot, s, bridge, log, origin)
            rInk.start()
            rInk.onResume()
            rInk.onWindowFocus(true)
            Triple(s, rInk, iv)
        }
        onMain {
            wv.webViewClient = object : android.webkit.WebViewClient() {
                override fun onPageFinished(view: WebView, url: String) {
                    pageReady.countDown()
                }
            }
            wv.loadDataWithBaseURL(
                "$origin/",
                """
                <html><body><script>
                window.__selections = [];
                window.lemmaInk.addEventListener('message', (e) => {
                  const msg = JSON.parse(e.data);
                  if (msg.type === 'selection') window.__selections.push(msg.blocks);
                });
                window.lemmaInk.postMessage(JSON.stringify({v:1,type:'hello',accountId:'u1',documentId:'d1',revisionId:'r1'}));
                </script></body></html>
                """.trimIndent(),
                "text/html",
                "utf-8",
                null,
            )
        }
        assertTrue(pageReady.await(10, TimeUnit.SECONDS))
        onMain { controller.onMessage(pageMsg("page-1")) }
        waitUntil("page-1 ready for two-stroke selection test") { ink.inputEligible && ink.geometry != null }

        fun drawAt(yPx: Float) {
            onMain {
                if (ink.nativeCandidate) {
                    val g = checkNotNull(ink.geometry)
                    val p1 = Point(400f, yPx)
                    val p2 = Point(600f, yPx + 10f)
                    ink.commitRaw(
                        Tool.PEN,
                        mutableListOf(
                            Sample(g.normalize(p1), 100L, 0.5f, p1),
                            Sample(g.normalize(p2), 116L, 0.5f, p2),
                        ),
                    )
                } else {
                    stage.dispatchTouchEvent(penEvent(MotionEvent.ACTION_DOWN, 400f, yPx))
                    stage.dispatchTouchEvent(penEvent(MotionEvent.ACTION_MOVE, 600f, yPx + 10f))
                    stage.dispatchTouchEvent(penEvent(MotionEvent.ACTION_UP, 600f, yPx + 10f))
                }
            }
        }

        // Stroke 1 on b1 (y in 0.1..0.3 -> 200..600 px), then stroke 2 on b2 (y in 0.6..0.8 -> 1200..1600 px).
        drawAt(400f)
        drawAt(1400f)
        var latest = ""
        val deadline = System.currentTimeMillis() + 5000
        while (System.currentTimeMillis() < deadline) {
            val resRef = AtomicReference<String?>()
            val evalLatch = CountDownLatch(1)
            onMain {
                wv.evaluateJavascript("JSON.stringify(window.__selections)") { res ->
                    resRef.set(res)
                    evalLatch.countDown()
                }
            }
            assertTrue(evalLatch.await(2, TimeUnit.SECONDS))
            val decoded = resRef.get()?.trim('"')?.replace("\\\"", "\"") ?: ""
            latest = decoded
            if (decoded == "[[\"b1\"],[\"b2\"]]") break
            Thread.sleep(50)
        }
        assertEquals("[[\"b1\"],[\"b2\"]]", latest)
        onMain {
            controller.onDestroy()
            wv.destroy()
        }
    }
    /** Draws one synthetic pen stroke through the real capture path. */
    private fun drawStroke(stage: InkStage, ink: InkView, x: Float, y: Float) {
        onMain {
            if (ink.nativeCandidate) {
                val geometry = checkNotNull(ink.geometry)
                val start = Point(x, y)
                val end = Point(x + 40f, y + 20f)
                ink.commitRaw(
                    Tool.PEN,
                    mutableListOf(
                        Sample(geometry.normalize(start), 10L, 0.5f, start),
                        Sample(geometry.normalize(end), 26L, 0.5f, end),
                    ),
                )
            } else {
                stage.dispatchTouchEvent(penEvent(MotionEvent.ACTION_DOWN, x, y))
                stage.dispatchTouchEvent(penEvent(MotionEvent.ACTION_MOVE, x + 40f, y + 20f))
                stage.dispatchTouchEvent(penEvent(MotionEvent.ACTION_UP, x + 40f, y + 20f))
            }
        }
    }

    private fun metaOf(origin: String, account: String, pageId: String): InkPageMeta? {
        val key = checkNotNull(InkGeometry.pageKey("doc-1", "rev-1", "rev1-layout", pageId))
        val file = File(
            InkScope.metaDir(testRoot, origin, account),
            InkPageMetaStore.name(key) + ".json",
        )
        if (!file.exists()) return null
        return InkPageMetaCodec.decode(file.readText())
    }

    /**
     * A Clear whose bridge message never arrived, plus two pages persisted
     * concurrently, survive a process restart: the empty snapshot is re-emitted
     * (its tombstones were durable before the page was saved) and the other page
     * keeps its ink. The lost message is what the old code silently dropped.
     */
    fun testLostClearAndConcurrentPagesSurviveRestart() {
        val origin = "https://a.example"
        val (stage, controller, ink) = createController(origin)
        onMain {
            controller.onMessage(InkMessages.In.Hello("user-1", "doc-1", "rev-1"))
            controller.onMessage(pageMsg("page-1"))
        }
        waitUntil("page-1 ready") { ink.inputEligible && ink.geometry != null }
        drawStroke(stage, ink, 400f, 200f)
        waitUntil("page-1 durable") { metaOf(origin, "user-1", "page-1")?.emitSeq ?: 0L >= 1L }

        // Second page while the first write is still settling: per-page watchers.
        onMain { controller.onMessage(pageMsg("page-2")) }
        waitUntil("page-2 ready") { ink.inputEligible && ink.geometry != null }
        drawStroke(stage, ink, 300f, 700f)
        waitUntil("page-2 durable") { metaOf(origin, "user-1", "page-2")?.emitSeq ?: 0L >= 1L }

        // Back to page-1, then Clear. The bridge is not attached in this fixture, so
        // the snapshot is lost exactly like a closed channel or a killed process.
        onMain { controller.onMessage(pageMsg("page-1")) }
        waitUntil("page-1 restored") { ink.sheet.strokes.size == 1 && ink.inputEligible }
        onMain { controller.onMessage(InkMessages.In.Clear) }
        assertEquals(0, onMain { ink.sheet.strokes.size })
        // The frame that carries the tombstones is dropped by this fixture (no bridge),
        // so the page simply holds no ink and owes the server a snapshot.
        waitUntil("the cleared page is recorded") { metaOf(origin, "user-1", "page-1") != null }
        onMain { controller.onDestroy() }

        // Process restart: the empty page must still be delivered, not forgotten.
        val (stage2, restarted, restartedInk) = createController(origin)
        onMain {
            restarted.onMessage(InkMessages.In.Hello("user-1", "doc-1", "rev-1"))
            restarted.onMessage(pageMsg("page-1"))
        }
        waitUntil("page-1 is empty after the restart") { restartedInk.sheet.strokes.isEmpty() && restartedInk.inputEligible }
        waitUntil("the empty clear is re-emitted after the restart") {
            val meta = metaOf(origin, "user-1", "page-1")
            meta != null && meta.emitSeq > meta.committedEmitSeq && meta.clearPending
        }
        // The other page kept both its ink and its own delivery state.
        onMain { restarted.onMessage(pageMsg("page-2")) }
        waitUntil("page-2 still holds its stroke") { restartedInk.sheet.strokes.size == 1 }
        assertTrue((metaOf(origin, "user-1", "page-2")?.emitSeq ?: 0L) >= 1L)
        onMain { restarted.onDestroy() }
        stage2.hashCode()
    }

    /**
     * A delayed acknowledgement from a previous account can never clear the current
     * one, and an incomplete restore transfer is refused instead of applied as a
     * page that lost annotations.
     */
    fun testStaleAcknowledgementAndIncompleteRestoreAreRefused() {
        val origin = "https://a.example"
        val (stage, controller, ink) = createController(origin)
        onMain {
            controller.onMessage(InkMessages.In.Hello("account-a", "doc-1", "rev-1"))
            controller.onMessage(pageMsg("page-1"))
        }
        waitUntil("account-a page ready") { ink.inputEligible && ink.geometry != null }
        drawStroke(stage, ink, 400f, 200f)
        waitUntil("account-a durable") { metaOf(origin, "account-a", "page-1")?.emitSeq ?: 0L >= 1L }
        val accountAEmit = metaOf(origin, "account-a", "page-1")!!.emitSeq

        // Account switch: the previous scope is closed, and its late envelope is ignored.
        onMain {
            controller.onMessage(InkMessages.In.Hello("account-b", "doc-1", "rev-1"))
            controller.onMessage(pageMsg("page-1"))
        }
        waitUntil("account-b page ready") { ink.inputEligible && ink.geometry != null }
        drawStroke(stage, ink, 500f, 300f)
        waitUntil("account-b durable") { metaOf(origin, "account-b", "page-1")?.emitSeq ?: 0L >= 1L }
        val beforeB = metaOf(origin, "account-b", "page-1")!!
        onMain {
            controller.onMessage(
                InkMessages.In.Synced("account-a", "doc-1", "rev-1", "rev1-layout", "page-1", accountAEmit),
            )
            controller.onMessage(
                InkMessages.In.Committed("account-a", "doc-1", "rev-1", "rev1-layout", "page-1", accountAEmit),
            )
        }
        val afterB = metaOf(origin, "account-b", "page-1")!!
        assertEquals(beforeB.emitSeq, afterB.emitSeq)
        assertEquals(0L, afterB.committedEmitSeq)
        assertEquals(0L, afterB.queuedEmitSeq)
        // The previous account's own state is untouched too.
        assertEquals(false, metaOf(origin, "account-a", "page-1")!!.settled)

        // An incomplete restore transfer never touches the page.
        onMain { controller.onMessage(pageMsg("page-9")) }
        waitUntil("page-9 ready") { ink.inputEligible && ink.geometry != null }
        val source = Sheet(
            listOf(
                Stroke(
                    "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa91",
                    Tool.PEN,
                    listOf(Sample(Point(0.2f, 0.2f), 0L, 0.5f)),
                ),
            ),
        )
        val built = InkAnnotationSync.build(
            checkNotNull(InkGeometry.pageKey("doc-1", "rev-1", "rev1-layout", "page-1")),
            "account-b",
            origin,
            Sheet.Snapshot(source),
            emptyList(),
            InkPageMeta(),
            1L,
        ) as InkAnnotationSync.Build.Ok
        val docs = built.docs.map { InkMessages.RestoreDoc(it.id, it.payload, it.payload.getLong("createdAtMs")) }
        onMain {
            controller.onMessage(
                InkMessages.In.Restore("doc-1", "rev-1", "rev1-layout", "page-9", docs, "t-1", 1, 2),
            )
        }
        // Chunk 1 of 2 must not be applied, and the transfer cannot be completed by
        // skipping to the end with another transfer id.
        Thread.sleep(300)
        assertEquals(0, onMain { ink.sheet.strokes.size })
        onMain {
            controller.onMessage(
                InkMessages.In.Restore("doc-1", "rev-1", "rev1-layout", "page-9", docs, "t-2", 2, 2),
            )
        }
        Thread.sleep(300)
        assertEquals(0, onMain { ink.sheet.strokes.size })

        // A complete, identified transfer is applied.
        onMain {
            controller.onMessage(
                InkMessages.In.Restore("doc-1", "rev-1", "rev1-layout", "page-9", docs, "t-3", 1, 2),
            )
            controller.onMessage(
                InkMessages.In.Restore("doc-1", "rev-1", "rev1-layout", "page-9", emptyList(), "t-3", 2, 2),
            )
        }
        waitUntil("the complete transfer is applied") { ink.sheet.strokes.size == 1 }
        onMain { controller.onDestroy() }
    }

}
