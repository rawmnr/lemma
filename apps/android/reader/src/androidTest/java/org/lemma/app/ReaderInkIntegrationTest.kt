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
import org.lemma.hardwarelab.PageKey
import org.lemma.hardwarelab.Point
import org.lemma.hardwarelab.Sample
import org.lemma.hardwarelab.Tool
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/**
 * On-device Android instrumentation tests for the P1.2-C reader ink integration.
 *
 * Exercises synthetic MotionEvent strokes, CSS->view->normalized coordinate
 * transforms (including scroll offsets), navigation & process-restart persistence
 * via the P1.2-D1 v2 SQLite sync store (InkSyncStore, syncEnabled=true), stale
 * async page loads, origin & account isolation, scoped logout RETENTION on the
 * sync path (v2 keeps durable data), explicit Clear, and selection resolution.
 * `testDefaultOffUsesQualifiedPageStoreAndNeverSyncs` covers the DEFAULT-OFF
 * boundary: with syncEnabled=false the qualified P1.2-C PageStore path serves
 * persistence and no sync traffic/store ever exists.
 */
class ReaderInkIntegrationTest : TestCase() {

    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private lateinit var testRoot: File
    private val direct = Executor { it.run() }
    private val main = { r: Runnable -> r.run() }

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

    /** Like [waitUntil] but the condition runs on the test thread (for conditions that
     *  themselves need main-thread async callbacks, e.g. evaluateJavascript). */
    private fun waitUntilPlain(description: String, timeoutMs: Long = 5000, condition: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (condition()) return
            Thread.sleep(25)
        }
        fail("Timed out waiting for: $description")
    }

    /** Reads window.__out from the test thread; the evaluateJavascript callback runs on main. */
    private fun readOutTypes(wv: WebView): List<String> {
        val resRef = AtomicReference<String?>(null)
        val latch = CountDownLatch(1)
        Handler(Looper.getMainLooper()).post {
            wv.evaluateJavascript("JSON.stringify(window.__out || [])") { res ->
                resRef.set(res)
                latch.countDown()
            }
        }
        assertTrue("evaluateJavascript timed out", latch.await(5, TimeUnit.SECONDS))
        val raw = resRef.get()?.trim('"')?.replace("\\\"", "\"") ?: "[]"
        val arr = org.json.JSONArray(raw)
        return List(arr.length()) { arr.getString(it) }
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
            controller.onMessage(InkMessages.In.Hello("user-1", "doc-1", "rev-1", syncEnabled = true))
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

        // Wait for the async InkSyncStore flush to disk under originA / user-1
        // (P1.2-D1 v2: one SQLite store per origin/account scope, in the ISOLATED
        // ink-sync tree outside the legacy ink/ wipe tree).
        val user1Dir = InkScope.accountDir(testRoot, originA, "user-1")
        val user1SyncDir = InkScope.syncAccountDir(testRoot, originA, "user-1")
        val page1Key = PageKey("doc-1", "rev-1", "rev1-layout", "page-1")
        val page2Key = PageKey("doc-1", "rev-1", "rev1-layout", "page-2")
        waitUntil("page-1 persisted in the isolated SQLite sync store") {
            File(user1SyncDir, InkSyncStore.DB_NAME).exists() &&
                InkSyncStore.open(user1SyncDir, originA, "user-1", direct, main, legacyDir = user1Dir)
                    .loadSheet(page1Key)?.strokes?.size == 1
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
            "visiting an unannotated page must not write a redundant page row",
            0L,
            InkSyncStore.open(user1SyncDir, originA, "user-1", direct, main, legacyDir = user1Dir).localRevision(page2Key),
        )

        // 3. Simulated process restart: brand-new ReaderInk against same testRoot restores stroke.
        onMain { controller.onDestroy() }
        val (_, restarted, restartedInk) = createController(originA)
        onMain {
            restarted.onMessage(InkMessages.In.Hello("user-1", "doc-1", "rev-1", syncEnabled = true))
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
            restarted.onMessage(InkMessages.In.Hello("user-2", "doc-1", "rev-1", syncEnabled = true))
            restarted.onMessage(pageMsg("page-1"))
        }
        waitUntil("user-2 sees empty page-1") {
            restartedInk.inputEligible && restartedInk.sheet.strokes.isEmpty()
        }
        onMain {
            restarted.onOriginChanged(originB)
            restarted.onMessage(InkMessages.In.Hello("user-1", "doc-1", "rev-1", syncEnabled = true))
            restarted.onMessage(pageMsg("page-1"))
        }
        waitUntil("originB user-1 sees empty page-1") {
            restartedInk.inputEligible && restartedInk.sheet.strokes.isEmpty()
        }

        // 6. Explicit Clear clears user-1 on originA and persists the empty sheet.
        onMain {
            restarted.onOriginChanged(originA)
            restarted.onMessage(InkMessages.In.Hello("user-1", "doc-1", "rev-1", syncEnabled = true))
            restarted.onMessage(pageMsg("page-1"))
        }
        waitUntil("user-1 page-1 restored before clear") { restartedInk.sheet.strokes.size == 1 }
        onMain { restarted.onMessage(InkMessages.In.Clear) }
        assertEquals(0, onMain { restartedInk.sheet.strokes.size })

        // 7. P1.2-D1 v2: scoped logout RETAINS user-1's durable annotation data on originA
        //    (automatic destructive cleanup is disabled this increment) and hides it from
        //    the reader; user-2 / originB scopes stay untouched.
        val user2Dir = InkScope.accountDir(testRoot, originA, "user-2")
        onMain {
            user2Dir.mkdirs()
            File(user2Dir, "keep.json").writeText("{}")
            restarted.onMessage(InkMessages.In.Leave)
            restarted.onMessage(InkMessages.In.Logout("user-1"))
        }
        waitUntil("logout hides ink") { !restartedInk.inputEligible && restartedInk.sheet.strokes.isEmpty() }
        assertTrue(
            "user-1 durable annotation data must be retained after logout",
            InkSyncStore.open(user1SyncDir, originA, "user-1", direct, main, legacyDir = user1Dir)
                .loadSheet(page1Key)?.strokes?.isEmpty() == true, // Clear in step 6 emptied it
        )
        assertTrue(
            "user-1 isolated sync store must still exist after logout (outside the wipe tree)",
            user1SyncDir.exists() && File(user1SyncDir, InkSyncStore.DB_NAME).exists(),
        )
        assertTrue("user-2 directory must remain untouched", File(user2Dir, "keep.json").exists())
        onMain { restarted.onDestroy() }
    }

    /**
     * Default-off (VITE_INK_SYNC unset) safety proof: with `hello.syncEnabled`
     * false the controller must use the qualified P1.2-C PageStore path only —
     * a per-page AtomicFile JSON, no `annotations.db`, no legacy migration, no
     * syncRequest/syncStatus bridge traffic, no restore, and P1.2-C logout
     * wipe semantics.
     */
    fun testDefaultOffUsesQualifiedPageStoreAndNeverSyncs() {
        val origin = "https://a.example"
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
        // The test page records every native→web message type it receives.
        val pageReady = CountDownLatch(1)
        onMain {
            wv.webViewClient = object : android.webkit.WebViewClient() {
                override fun onPageFinished(view: WebView, url: String) { pageReady.countDown() }
            }
            wv.loadDataWithBaseURL(
                "$origin/",
                """
                <html><body><script>
                window.__out = [];
                window.lemmaInk.addEventListener('message', (e) => {
                  window.__out.push(JSON.parse(e.data).type);
                });
                // Open the channel from the page side so native replies have a
                // reply proxy (OriginChannel drops posts until the page posts once).
                window.lemmaInk.postMessage(JSON.stringify({v:1,type:'panel',open:false}));
                </script></body></html>
                """.trimIndent(),
                "text/html",
                "utf-8",
                null,
            )
        }
        assertTrue(pageReady.await(10, TimeUnit.SECONDS))

        fun outTypes(): List<String> = readOutTypes(wv)

        // Default-off session: no syncEnabled flag (defaults to false).
        onMain {
            controller.onMessage(InkMessages.In.Hello("user-off", "doc-1", "rev-1"))
            controller.onMessage(pageMsg("page-1"))
        }
        waitUntil("page-1 ready (default-off)") { ink.inputEligible && ink.geometry != null }
        // The channel must really be open: native posts (ready/pageAccepted/...)
        // must reach the page, otherwise the no-sync assertions below are vacuous.
        waitUntilPlain("native posts reach the page") { outTypes().isNotEmpty() }


        onMain {
            if (ink.nativeCandidate) {
                val g = checkNotNull(ink.geometry)
                ink.commitRaw(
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
        assertEquals(1, onMain { ink.sheet.strokes.size })

        val userDir = InkScope.accountDir(testRoot, origin, "user-off")
        val page1Key = PageKey("doc-1", "rev-1", "rev1-layout", "page-1")
        // P1.2-C persistence: the per-page AtomicFile JSON exists; NO SQLite store.
        waitUntil("page-1 persisted as PageStore JSON") { File(userDir, page1Key.fileName()).exists() }
        assertEquals(1, org.lemma.hardwarelab.AtomicPageWriter(userDir).load(page1Key).strokes.size)
        assertFalse(
            "default-off mode must never create the experimental SQLite store",
            File(userDir, InkSyncStore.DB_NAME).exists(),
        )

        // Simulated restart: the stroke restores from the PageStore file.
        onMain { controller.onDestroy() }
        val (_, restarted, restartedInk) = createController(origin)
        onMain {
            restarted.onMessage(InkMessages.In.Hello("user-off", "doc-1", "rev-1"))
            restarted.onMessage(pageMsg("page-1"))
        }
        waitUntil("page-1 stroke restored from PageStore after restart") {
            restartedInk.sheet.strokes.size == 1 && restartedInk.inputEligible
        }
        assertFalse("still no SQLite store after restart", File(userDir, InkSyncStore.DB_NAME).exists())

        // Sync transport messages are inert when disabled: no crash, no traffic.
        onMain {
            restarted.onMessage(InkMessages.In.SyncResponse("req-x", true, "{\"acks\":[]}"))
            restarted.onMessage(InkMessages.In.SyncRetry)
        }

        // Explicit Clear persists the empty sheet through the PageStore path.
        onMain { restarted.onMessage(InkMessages.In.Clear) }
        assertEquals(0, onMain { restartedInk.sheet.strokes.size })
        waitUntil("clear persisted to the PageStore file") {
            org.lemma.hardwarelab.AtomicPageWriter(userDir).load(page1Key).strokes.isEmpty()
        }
        assertFalse("clear must not create the SQLite store", File(userDir, InkSyncStore.DB_NAME).exists())

        // No sync request/status ever crossed the bridge.
        val types = outTypes()
        assertFalse("no syncRequest may be posted in default-off mode", types.contains("syncRequest"))
        assertFalse("no syncStatus may be posted in default-off mode", types.contains("syncStatus"))

        // P1.2-C sign-out semantics: the local scope is wiped.
        onMain { restarted.onMessage(InkMessages.In.Logout("user-off")) }
        waitUntil("logout wipes the local scope (P1.2-C behavior)") { !userDir.exists() }
        onMain { restarted.onDestroy() }
    }

    /**
     * Focused regression for the storage isolation boundary: experimental
     * pending data (SQLite store in the isolated `ink-sync` tree, outside the
     * legacy `ink/` logout-wipe tree) must survive enable → disable → logout;
     * off mode keeps using the legacy PageStore path and emits no sync traffic;
     * ordinary legacy-only behavior is unchanged.
     */
    fun testExperimentalPendingDataSurvivesFlagRollbackAndLogout() {
        val origin = "https://a.example"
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
        val pageReady = CountDownLatch(1)
        onMain {
            wv.webViewClient = object : android.webkit.WebViewClient() {
                override fun onPageFinished(view: WebView, url: String) { pageReady.countDown() }
            }
            wv.loadDataWithBaseURL(
                "$origin/",
                """
                <html><body><script>
                window.__out = [];
                window.lemmaInk.addEventListener('message', (e) => {
                  window.__out.push(JSON.parse(e.data).type);
                });
                // Open the channel from the page side so native replies have a
                // reply proxy (OriginChannel drops posts until the page posts once).
                window.lemmaInk.postMessage(JSON.stringify({v:1,type:'panel',open:false}));
                </script></body></html>
                """.trimIndent(),
                "text/html",
                "utf-8",
                null,
            )
        }
        assertTrue(pageReady.await(10, TimeUnit.SECONDS))

        fun outTypes(): List<String> = readOutTypes(wv)

        fun drawStroke() {
            onMain {
                if (ink.nativeCandidate) {
                    val g = checkNotNull(ink.geometry)
                    ink.commitRaw(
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
        }

        val account = "user-exp"
        val legacyDir = InkScope.accountDir(testRoot, origin, account)
        val syncDir = InkScope.syncAccountDir(testRoot, origin, account)
        val page1Key = PageKey("doc-1", "rev-1", "rev1-layout", "page-1")
        val page2Key = PageKey("doc-1", "rev-1", "rev1-layout", "page-2")

        /** Unresolved (pending/inflight/failed) ops in the isolated store: (opId, requestJson). */
        fun opRows(): List<Pair<String, String>> {
            val dbFile = File(syncDir, InkSyncStore.DB_NAME)
            if (!dbFile.exists()) return emptyList()
            val db = android.database.sqlite.SQLiteDatabase.openDatabase(
                dbFile.path, null, android.database.sqlite.SQLiteDatabase.OPEN_READONLY,
            )
            val out = mutableListOf<Pair<String, String>>()
            db.rawQuery(
                "SELECT op_id, request_json FROM ops WHERE status IN ('pending','inflight','failed')",
                null,
            ).use { c -> while (c.moveToNext()) out.add(c.getString(0) to c.getString(1)) }
            db.close()
            return out
        }

        // 1. Experimental mode ON: capture freezes a submitted op (the test page
        //    never responds, so it stays unresolved) in the ISOLATED sync tree.
        onMain {
            controller.onMessage(InkMessages.In.Hello(account, "doc-1", "rev-1", syncEnabled = true))
            controller.onMessage(pageMsg("page-1"))
        }
        waitUntil("page-1 ready (experimental)") { ink.inputEligible && ink.geometry != null }
        // The channel must really be open: native posts (ready/pageAccepted/...)
        // must reach the page, otherwise the no-sync assertions below are vacuous.
        waitUntilPlain("native posts reach the page") { outTypes().isNotEmpty() }

        drawStroke()
        assertEquals(1, onMain { ink.sheet.strokes.size })
        onMain { controller.onMessage(InkMessages.In.SyncRetry) }
        waitUntil("frozen experimental op durable in the isolated sync store") { opRows().isNotEmpty() }
        val pendingOpsBefore = opRows()
        val beforeRollback = outTypes()
        assertTrue("experimental mode emits sync requests", beforeRollback.count { it == "syncRequest" } > 0)
        assertTrue("experimental DB lives in the isolated ink-sync tree", File(syncDir, InkSyncStore.DB_NAME).exists())
        assertFalse("experimental DB must NOT live in the legacy wipe tree", File(legacyDir, InkSyncStore.DB_NAME).exists())

        // 2. Roll back to default-off on the same account: coordinator is disabled
        //    and detached immediately; off mode uses the legacy PageStore path.
        onMain { controller.onMessage(InkMessages.In.Hello(account, "doc-1", "rev-1", syncEnabled = false)) }
        onMain { controller.onMessage(pageMsg("page-2")) }
        waitUntil("page-2 ready after rollback") { ink.inputEligible && ink.geometry != null }
        drawStroke()
        onMain {
            controller.onMessage(InkMessages.In.SyncRetry)
            controller.onMessage(InkMessages.In.SyncResponse("req-stale", true, "{\"acks\":[]}"))
        }
        waitUntil("off-mode stroke persisted via the legacy PageStore path") {
            File(legacyDir, page2Key.fileName()).exists()
        }
        val afterRollback = outTypes()
        assertEquals(
            "no syncRequest may be posted after leaving experimental mode",
            beforeRollback.count { it == "syncRequest" },
            afterRollback.count { it == "syncRequest" },
        )
        assertEquals(
            "no syncStatus may be posted after leaving experimental mode",
            beforeRollback.count { it == "syncStatus" },
            afterRollback.count { it == "syncStatus" },
        )

        // 3. Logout in off mode: legacy ink/ scope wiped (P1.2-C behavior), the
        //    isolated experimental store and its pending bytes are retained.
        onMain { controller.onMessage(InkMessages.In.Logout(account)) }
        waitUntil("legacy scope wiped on logout in off mode") { !legacyDir.exists() }
        assertTrue(
            "experimental sync store must survive flag rollback + logout",
            File(syncDir, InkSyncStore.DB_NAME).exists(),
        )
        val reopened = InkSyncStore.open(syncDir, origin, account, direct, main, legacyDir = legacyDir)
        assertEquals("pending sheet survives", 1, reopened.loadSheet(page1Key)?.strokes?.size)
        assertEquals("frozen unresolved op bytes survive verbatim", pendingOpsBefore, opRows())
        assertTrue("page still has open sync work after rollback + logout", !reopened.pageIsClean(page1Key))
        onMain { controller.onDestroy() }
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
}
