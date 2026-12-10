package org.lemma.app

import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.util.concurrent.Executor
import junit.framework.TestCase
import org.json.JSONArray
import org.json.JSONObject
import org.lemma.hardwarelab.Block
import org.lemma.hardwarelab.Bounds
import org.lemma.hardwarelab.PageKey
import org.lemma.hardwarelab.Point
import org.lemma.hardwarelab.Sample
import org.lemma.hardwarelab.Sheet
import org.lemma.hardwarelab.Stroke
import org.lemma.hardwarelab.Tool

/**
 * P1.2-D1 v2 integrated recovery scenario, on-device, against the production
 * store + coordinator. Driven in two phases by the e2e driver
 * (apps/server/ink-sync-e2e.driver.mts) over adb:
 *
 *  - phase "capture": synthetic strokes on two semantic blocks are committed
 *    through the production capture path (store.commitPage), the store is
 *    ABANDONED without close (simulated force-stop), reopened, and the
 *    recovered pending operations are drained into a frozen `{"ops":[…]}`
 *    batch, written to `<out>/batch.json` together with the expected ordered
 *    vector history (`expected.json`) and the page identity (`page.json`).
 *    The driver POSTs those exact bytes to the real server (real PostgreSQL),
 *    drops the first response, re-POSTs (proving idempotent replay), then GETs
 *    the complete page listing into `<out>/listing.json`.
 *
 *  - phase "restore": a FRESH scope (fresh client) fetches that listing
 *    through the coordinator, the restored sheet is compared byte-for-byte
 *    with `expected.json`, then an explicit Clear produces the tombstone
 *    batch in `<out>/delete-batch.json` for the driver to verify server-side.
 */
class InkSyncIntegratedTest : TestCase() {

    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private val args get() = InstrumentationRegistry.getArguments()
    private val direct = Executor { it.run() }
    private val main = { r: Runnable -> r.run() }

    // externalCacheDir is readable over adb, so the e2e driver can pull the artifacts.
    private val outDir get() = File(context.externalCacheDir ?: context.cacheDir, "p12d1-out").apply { mkdirs() }

    private val origin = "https://lemma-e2e.example"
    private val account = "learner-e2e"
    private val key = PageKey("11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222", "layout-e2e", "page-1")
    private val blocks = listOf(
        Block("blk-alpha", "alpha", Bounds(0.05f, 0.05f, 0.45f, 0.25f)),
        Block("blk-beta", "beta", Bounds(0.05f, 0.45f, 0.45f, 0.65f)),
    )

    private fun stroke(id: String, tool: Tool, x: Float, y: Float): Stroke =
        Stroke(id, tool, listOf(
            Sample(Point(x, y), 0L, 0.5f),
            Sample(Point(x + 0.02f, y + 0.02f), 9L, 0.62f),
            Sample(Point(x + 0.04f, y + 0.01f), 17L, null),
        ))

    private fun sheetOf(vararg strokes: Stroke): Sheet {
        val s = Sheet()
        strokes.forEach(s::append)
        return s
    }

    private class RecordingTransport : InkSyncCoordinator.Transport {
        val submits = mutableListOf<Pair<String, String>>()
        val fetches = mutableListOf<Pair<String, String>>()
        override fun submitOps(reqId: String, requestJson: String) { submits.add(reqId to requestJson) }
        override fun fetchPage(reqId: String, queryJson: String) { fetches.add(reqId to queryJson) }
    }

    fun testIntegratedScenario() {
        when (args.getString("phase")) {
            "capture" -> runCapture()
            "restore" -> runRestore()
            else -> fail("pass -e phase capture|restore")
        }
    }

    private fun runCapture() {
        val dir = File(context.cacheDir, "p12d1-capture").apply { deleteRecursively(); mkdirs() }
        val transport = RecordingTransport()

        // 1. Production capture path: two block-anchored pen strokes + one eraser.
        var store = InkSyncStore.open(dir, origin, account, direct, main)
        var coordinator = InkSyncCoordinator(store, direct, transport, { _, _, _ -> }) { }
        coordinator.setEnabled(true)
        store.commitPage(key, Sheet.Snapshot(sheetOf(
            stroke("s1", Tool.PEN, 0.2f, 0.1f),   // blk-alpha
            stroke("s2", Tool.PEN, 0.2f, 0.5f),   // blk-beta
            stroke("e1", Tool.ERASER, 0.21f, 0.11f),
        )), blocks, 1_700_000_000_000L)

        // 2. Simulated force-stop: abandon the database without close.
        val reopened = InkSyncStore.open(dir, origin, account, direct, main)
        assertEquals(3, reopened.loadSheet(key)!!.strokes.size)

        // 3. Restart: enable resets stale in-flight ops and re-drains; the
        //    frozen batch must contain the recovered pending operations.
        val coordinator2 = InkSyncCoordinator(reopened, direct, transport, { _, _, _ -> }) { }
        coordinator2.setEnabled(true)
        coordinator2.onPageAccepted(key, blocks)
        assertTrue("a frozen op batch must be submitted after restart", transport.submits.isNotEmpty())
        val batch = transport.submits.last().second
        val ops = JSONObject(batch).getJSONArray("ops")
        assertTrue("expected put ops for both anchors, got ${ops.length()}", ops.length() >= 2)

        // 4. Emit artifacts for the driver.
        outDir.mkdirs()
        File(outDir, "page.json").writeText(JSONObject()
            .put("documentId", key.document).put("revisionId", key.revision)
            .put("layoutId", key.layout).put("pageId", key.page).toString())
        File(outDir, "batch.json").writeText(batch)
        val expected = JSONArray()
        for (s in reopened.loadSheet(key)!!.strokes) {
            val samples = JSONArray()
            for (sample in s.samples) {
                samples.put(JSONArray().put(sample.point.x.toDouble()).put(sample.point.y.toDouble())
                    .put(sample.timeMs ?: JSONObject.NULL).put(sample.pressure?.toDouble() ?: JSONObject.NULL))
            }
            expected.put(JSONObject().put("id", s.id).put("tool", s.tool.name.lowercase())
                .put("samples", samples))
        }
        File(outDir, "expected.json").writeText(expected.toString())
        reopened.close()
    }

    private fun runRestore() {
        val listingFile = File(outDir, "listing.json")
        val expectedFile = File(outDir, "expected.json")
        assertTrue("driver must provide listing.json and expected.json", listingFile.exists() && expectedFile.exists())
        val listing = JSONArray(listingFile.readText())
        val expected = JSONArray(expectedFile.readText())

        // Fresh client: a brand-new scope dir (different account identity on device).
        val dir = File(context.cacheDir, "p12d1-fresh").apply { deleteRecursively(); mkdirs() }
        val transport = RecordingTransport()
        val store = InkSyncStore.open(dir, origin, "learner-e2e-fresh", direct, main)
        val coordinator = InkSyncCoordinator(store, direct, transport, { _, _, _ -> }) { }
        coordinator.setEnabled(true)
        coordinator.onPageAccepted(key, blocks)
        assertEquals(1, transport.fetches.size)
        val (reqId, _) = transport.fetches.single()
        // Deliver the complete server listing as one bounded chunk.
        coordinator.onTransportResponse(reqId, true, JSONObject()
            .put("index", 0).put("count", 1).put("annotations", listing).toString())

        // 5. Restored vector history must equal the captured history exactly.
        val restored = store.loadSheet(key)
        assertNotNull(restored)
        assertEquals(expected.length(), restored!!.strokes.size)
        for (i in 0 until expected.length()) {
            val want = expected.getJSONObject(i)
            val got = restored.strokes[i]
            assertEquals(want.getString("id"), got.id)
            assertEquals(want.getString("tool"), got.tool.name.lowercase())
            val wantSamples = want.getJSONArray("samples")
            assertEquals(wantSamples.length(), got.samples.size)
            for (j in 0 until wantSamples.length()) {
                val ws = wantSamples.getJSONArray(j)
                assertEquals(ws.getDouble(0), got.samples[j].point.x.toDouble(), 1e-9)
                assertEquals(ws.getDouble(1), got.samples[j].point.y.toDouble(), 1e-9)
                assertEquals(if (ws.isNull(2)) null else ws.getLong(2), got.samples[j].timeMs)
                val wantPressure = if (ws.isNull(3)) null else ws.getDouble(3).toFloat()
                if (wantPressure == null) assertNull(got.samples[j].pressure)
                else assertEquals(wantPressure, got.samples[j].pressure!!, 1e-6f)
            }
        }
        // Restored annotations are acknowledged state: nothing dirty remains.
        assertTrue(store.annotations(key).all { !it.dirty })

        // 6. Explicit Clear on the restored page -> durable tombstone batch.
        store.clearPage(key, 1_700_000_100_000L)
        coordinator.onRetry(key)
        val deleteBatch = transport.submits.lastOrNull()?.second
        assertNotNull(deleteBatch)
        val ops = JSONObject(deleteBatch!!).getJSONArray("ops")
        assertTrue("clear must freeze delete op(s)", ops.length() >= 1)
        for (i in 0 until ops.length()) {
            assertEquals("delete", ops.getJSONObject(i).getString("kind"))
        }
        File(outDir, "delete-batch.json").writeText(deleteBatch)
        store.close()
    }
}
