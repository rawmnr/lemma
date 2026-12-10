package org.lemma.app

import android.Manifest
import android.content.pm.PackageManager
import android.os.SystemClock
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.test.platform.app.InstrumentationRegistry
import java.io.ByteArrayInputStream
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import junit.framework.TestCase
import org.json.JSONObject
import org.json.JSONTokener

/**
 * Real WebView round trip for the native audio channel (P1.3-B).
 *
 * The page is served from an isolated local HTTPS origin
 * (`https://appassets.androidplatform.net`, the documented trusted WebView
 * asset origin) through an intercepted request: no network, no TLS bypass and
 * no loosened browser settings. The page drives the capture exactly as the web
 * app does — it posts the control envelopes on `window.lemmaAudio` and collects
 * what comes back — so this exercises the real WebMessageListener, the real
 * envelope parser, the real [NativeAudioCapture] and the real reply binding.
 *
 * RECORD_AUDIO is granted through UiAutomation for the run and restored by the
 * harness afterwards. Silence proves the transport and the bytes; it is not
 * speech recognition.
 */
class AudioBridgeInstrumentedTest : TestCase() {

    private val instrumentation get() = InstrumentationRegistry.getInstrumentation()
    private val context get() = instrumentation.targetContext
    private val origin = "https://appassets.androidplatform.net"
    private val pageUrl = "$origin/index.html"

    private val page = """
        <!doctype html>
        <html>
          <head><meta charset="utf-8"><title>audio</title></head>
          <body>
            <script>
              window.received = [];
              window.lemmaAudio.addEventListener("message", function (event) {
                window.received.push(event.data);
              });
              window.lemmaPost = function (raw) { window.lemmaAudio.postMessage(raw); };
            </script>
          </body>
        </html>
    """.trimIndent()

    private lateinit var webView: WebView
    private lateinit var bridge: AudioBridge
    private lateinit var capture: NativeAudioCapture

    override fun setUp() {
        super.setUp()
        if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            instrumentation.uiAutomation.grantRuntimePermission(
                context.packageName,
                Manifest.permission.RECORD_AUDIO,
            )
        }
        assertTrue(
            "RECORD_AUDIO must be granted for this run",
            context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) ==
                PackageManager.PERMISSION_GRANTED,
        )
    }

    override fun tearDown() {
        if (this::webView.isInitialized) {
            instrumentation.runOnMainSync {
                bridge.detach()
                capture.shutdown()
                webView.destroy()
            }
        }
        super.tearDown()
    }

    /** Creates the WebView, the channel and the capture, then loads the page. */
    private fun openPage(onSink: (AudioBridge.Sink) -> Unit = {}) {
        instrumentation.runOnMainSync {
            webView = WebView(context)
            webView.settings.javaScriptEnabled = true
            webView.settings.allowFileAccess = false
            webView.webViewClient = object : WebViewClient() {
                override fun shouldInterceptRequest(
                    view: WebView,
                    request: WebResourceRequest,
                ): WebResourceResponse? {
                    if (request.url.toString() != pageUrl) {
                        return WebResourceResponse(
                            "text/plain",
                            "utf-8",
                            ByteArrayInputStream(ByteArray(0)),
                        )
                    }
                    return WebResourceResponse(
                        "text/html",
                        "utf-8",
                        ByteArrayInputStream(page.toByteArray()),
                    )
                }
            }
            capture = NativeAudioCapture(
                context,
                permissionGranted = { true },
                requestPermission = { fail("permission must already be held") },
                eligible = { true },
                log = { },
            )
            bridge = AudioBridge(
                webView,
                origin,
                { message, sink ->
                    onSink(sink)
                    capture.onMessage(message, sink)
                },
                { },
            )
            bridge.attach()
            webView.loadUrl(pageUrl)
        }
        // The listener is injected on document start; the page is ready when its
        // own script has published the post helper.
        val deadline = SystemClock.elapsedRealtime() + 20_000
        while (SystemClock.elapsedRealtime() < deadline) {
            if (probe("({ ready: typeof window.lemmaPost === 'function' })")
                    ?.optBoolean("ready") == true
            ) {
                return
            }
            Thread.sleep(100)
        }
        fail("the test page never became ready")
    }

    private fun evalJs(script: String): String? {
        var result: String? = null
        val latch = CountDownLatch(1)
        instrumentation.runOnMainSync {
            webView.evaluateJavascript(script) { value ->
                result = value
                latch.countDown()
            }
        }
        if (!latch.await(15, TimeUnit.SECONDS)) return null
        return result
    }

    /** Evaluates [expression] in the page and returns it as a JSON object. */
    private fun probe(expression: String): JSONObject? {
        val raw = evalJs("JSON.stringify($expression)") ?: return null
        val decoded = JSONTokener(raw).nextValue()
        if (decoded is String) {
            if (decoded.isBlank() || decoded == "null") return null
            return JSONObject(decoded)
        }
        return null
    }

    private fun summary(): JSONObject? = probe(
        """(() => {
             const messages = window.received.map((raw) => JSON.parse(raw));
             const ended = messages.find((m) => m.type === 'ended') || null;
             const chunks = messages.filter((m) => m.type === 'chunk')
               .sort((a, b) => a.seq - b.seq);
             let total = 0;
             for (const chunk of chunks) total += atob(chunk.data).length;
             return {
               received: messages.length,
               started: messages.filter((m) => m.type === 'started').length,
               failed: messages.filter((m) => m.type === 'failed').map((m) => m.code),
               chunkCount: chunks.length,
               sequential: chunks.every((chunk, index) => chunk.seq === index),
               total,
               ended,
             };
           })()""",
    )

    private fun post(json: String) {
        assertTrue(
            "page could not post: $json",
            probe("(() => { window.lemmaPost('$json'); return { ok: true }; })()")?.optBoolean("ok") ==
                true,
        )
    }

    private fun awaitSummary(
        timeoutMs: Long,
        predicate: (JSONObject) -> Boolean,
    ): JSONObject? {
        val deadline = SystemClock.elapsedRealtime() + timeoutMs
        var last: JSONObject? = null
        while (SystemClock.elapsedRealtime() < deadline) {
            val current = summary()
            if (current != null) {
                last = current
                if (predicate(current)) return current
            }
            Thread.sleep(100)
        }
        return last
    }

    /**
     * The page starts a capture, the shell records natively and the recording
     * reaches the page as ordered chunks with exact byte accounting.
     */
    fun testPageDrivenCaptureRoundTrip() {
        openPage()

        post("""{"v":1,"type":"start","requestId":"rt-op1"}""")
        val started = awaitSummary(20_000) { it.optInt("started") == 1 }
        assertEquals("the shell never reported the microphone live: $started", 1, started?.optInt("started"))

        Thread.sleep(1_200)
        post("""{"v":1,"type":"stop","requestId":"rt-op1"}""")

        val done = awaitSummary(20_000) { it.opt("ended") is JSONObject }
        assertNotNull("no terminal envelope reached the page: $done", done)
        val ended = done!!.getJSONObject("ended")

        assertEquals("audio/mp4", ended.getString("mimeType"))
        assertEquals("manual", ended.getString("reason"))
        assertEquals(0, done.getJSONArray("failed").length())
        assertTrue(
            "chunks must arrive in order",
            done.getBoolean("sequential"),
        )
        assertTrue("no chunks reached the page", done.getInt("chunkCount") > 0)
        assertEquals(
            "the declared size must equal the delivered bytes",
            ended.getInt("bytes"),
            done.getInt("total"),
        )
        assertTrue("no audio bytes reached the page", done.getInt("total") > 1_000)
        assertTrue("duration is implausible", ended.getLong("durationMs") > 500)
    }

    /**
     * A reply sink belongs to the page attachment it arrived on: once the
     * channel is detached or retargeted, the operation can no longer deliver
     * into a page that did not ask for it.
     */
    fun testRepliesAreBoundToTheOriginatingAttachment() {
        val sinks = Collections.synchronizedList(mutableListOf<AudioBridge.Sink>())
        openPage { sink -> sinks.add(sink) }

        post("""{"v":1,"type":"start","requestId":"rt-op2"}""")
        awaitSummary(20_000) { it.optInt("started") == 1 }
        val stale = sinks.firstOrNull()
        assertNotNull("the page never reached the channel", stale)

        // Navigation / server switch: the attachment the capture belongs to is gone.
        instrumentation.runOnMainSync { bridge.retarget("https://other.example.org") }

        val before = summary()?.optInt("received") ?: 0
        stale!!.send(AudioMessages.Out.Failed("rt-op2", AudioMessages.Code.CANCELLED))
        stale.send(AudioMessages.Out.Started("rt-op2"))
        Thread.sleep(500)

        assertEquals(
            "a stale reply must not reach the page",
            before,
            summary()?.optInt("received") ?: 0,
        )
    }
}
