package org.lemma.hardwarelab

import android.content.Context
import android.graphics.Color
import android.view.Gravity
import android.view.View
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.webkit.WebViewAssetLoader
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import kotlin.math.min

internal class ReaderPage(
    context: Context, private val pageId: String, private val ink: InkView,
    private val onGeometry: (PageGeometry?) -> Unit,
    private val status: (String) -> Unit, private val onFailure: (String) -> Unit,
) : FrameLayout(context) {
    var blocks: List<Block> = emptyList()
        private set
    var marginLeft = 1f
        private set
    private var loaded = false
    private var disposed = false
    private var generation = 0
    private val assetLoader = WebViewAssetLoader.Builder()
        .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(context))
        .build()
    private val assetUrl = "https://appassets.androidplatform.net/assets/$pageId.html"
    private val paper = FrameLayout(context).apply { setBackgroundColor(Color.WHITE) }
    private val web = WebView(context).apply {
        setBackgroundColor(Color.WHITE)
        overScrollMode = View.OVER_SCROLL_NEVER
        isVerticalScrollBarEnabled = false
        isHorizontalScrollBarEnabled = false
        settings.javaScriptEnabled = true // Only the bundled fixture and this class's geometry script.
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        settings.textZoom = 100
        webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) =
                request.url.host != ASSET_HOST
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): android.webkit.WebResourceResponse {
                val url = request.url
                val response = if (url.scheme == "https" && url.host == ASSET_HOST && url.path?.startsWith("/assets/") == true) {
                    assetLoader.shouldInterceptRequest(url)
                } else null
                if (request.isForMainFrame) view.post {
                    if (!disposed) status(if (response == null) "Bundled page asset not found: ${url.path}" else "Bundled page asset served.")
                }
                return response ?: forbidden()
            }
            override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
                if (url == assetUrl && !disposed) status("Loading bundled page…")
            }
            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: android.webkit.WebResourceError) {
                if (request.isForMainFrame) fail("Bundled page load failed: ${error.description} (${error.errorCode}).")
            }
            override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: android.webkit.WebResourceResponse) {
                if (request.isForMainFrame) fail("Bundled page HTTP error: ${response.statusCode}.")
            }
            override fun onPageFinished(view: WebView, finished: String) {
                if (finished == assetUrl && !disposed) {
                    loaded = true
                    status("Page loaded; reader ${width}×${height}, WebView ${view.width}×${view.height}.")
                    measurePage()
                }
            }
            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                if (!disposed) {
                    val message = "WebView renderer ended. Reopen Reader to retry."
                    dispose()
                    status(message)
                    onFailure(message)
                }
                return true
            }
        }
        loadUrl(assetUrl)
    }

    private fun fail(message: String) {
        if (disposed) return
        suspendGeometry()
        status(message)
        onFailure(message)
    }

    init {
        setBackgroundColor(Color.WHITE)
        addView(paper, LayoutParams(0, 0, Gravity.CENTER))
        addOnLayoutChangeListener { _, l, t, r, b, ol, ot, or, ob ->
            if (r - l != or - ol || b - t != ob - ot) layoutPaper(r - l, b - t)
        }
        paper.addView(web, LayoutParams(-1, -1))
        paper.addView(ink, LayoutParams(-1, -1))
        paper.addOnLayoutChangeListener { _, l, t, r, b, ol, ot, or, ob ->
            if (l != ol || t != ot || r - l != or - ol || b - t != ob - ot) measurePage()
        }
    }

    private fun layoutPaper(w: Int, h: Int) {
        val unit = min(w / 26, h / 37)
        if (unit <= 0) {
            suspendGeometry()
            return
        }
        val width = unit * 26
        val height = unit * 37
        val params = paper.layoutParams as LayoutParams
        if (params.width != width || params.height != height) {
            params.width = width
            params.height = height
            paper.layoutParams = params
        }
    }

    fun suspendGeometry() {
        generation++
        // Close/drain the backend while the old geometry still belongs to this target.
        onGeometry(null)
        ink.geometry = null
        blocks = emptyList()
    }

    fun refreshGeometry() {
        if (!disposed && loaded) measurePage()
    }

    private fun measurePage() {
        if (disposed || !loaded) return
        if (web.width <= 0 || web.height <= 0) {
            suspendGeometry()
            status("Page ready; waiting for WebView layout: reader ${width}×${height}, paper ${paper.width}×${paper.height}, WebView ${web.width}×${web.height}.")
            return
        }
        suspendGeometry()
        val pass = ++generation
        val viewport = Bounds(web.left.toFloat(), web.top.toFloat(), web.right.toFloat(), web.bottom.toFloat())
        web.evaluateJavascript(GEOMETRY) { json ->
            if (disposed || generation != pass) return@evaluateJavascript
            try {
                val dom = JSONObject(json)
                require(dom.getString("id") == pageId) { "Unexpected page ID" }
                val css = Point(dom.getInt("width").toFloat(), dom.getInt("height").toFloat())
                fun rect(a: JSONArray) = PageGeometry.cssToView(Bounds(a.getDouble(0).toFloat(), a.getDouble(1).toFloat(),
                    a.getDouble(2).toFloat(), a.getDouble(3).toFloat()), css, viewport)
                val g = PageGeometry(rect(dom.getJSONArray("page")))
                val positions = dom.getJSONArray("blocks")
                blocks = List(positions.length()) { i ->
                    val entry = positions.getJSONObject(i)
                    val pixels = rect(entry.getJSONArray("box"))
                    val a = g.normalize(Point(pixels.left, pixels.top))
                    val b = g.normalize(Point(pixels.right, pixels.bottom))
                    Block(entry.getString("id"), entry.getString("text"), Bounds(a.x, a.y, b.x, b.y))
                }
                require(blocks.isNotEmpty() && blocks.map(Block::id).toSet().size == blocks.size) { "Missing/duplicate blocks" }
                marginLeft = g.normalize(Point(rect(dom.getJSONArray("margin")).left, g.page.top)).x
                ink.geometry = g
                onGeometry(g)
                status("$pageId ready · ${blocks.size} blocks · viewport ${web.width}×${web.height} px · CSS ${css.x}×${css.y} · DPR ${dom.getDouble("dpr")}")
            } catch (e: Exception) {
                blocks = emptyList()
                fail("Page geometry unavailable (${e.javaClass.simpleName}). Reopen Reader to retry.")
            }
        }
    }

    fun dispose() {
        if (disposed) return
        disposed = true
        suspendGeometry()
        paper.removeView(web)
        web.destroy()
    }

    companion object {
        private const val ASSET_HOST = "appassets.androidplatform.net"
        private fun forbidden() = android.webkit.WebResourceResponse(
            "text/plain", "UTF-8", 403, "Forbidden", emptyMap(), ByteArrayInputStream(ByteArray(0)))
        private const val GEOMETRY = """
            (() => {
                const paper = document.querySelector('main');
                const width = document.documentElement.clientWidth;
                const height = document.documentElement.clientHeight;
                const scale = Math.min(width / paper.offsetWidth, height / paper.offsetHeight);
                paper.style.transform = 'scale(' + scale + ')';
                const box = el => {
                    const r = el.getBoundingClientRect();
                    return [r.left, r.top, r.right, r.bottom];
                };
                return {id: paper.dataset.page, width, height, dpr: devicePixelRatio, page: box(paper),
                    margin: box(paper.querySelector('aside')),
                    blocks: Array.from(paper.querySelectorAll('[data-block]'), node => ({
                        id: node.dataset.block, text: node.getAttribute('aria-label') || node.textContent.trim(), box: box(node)
                    }))};
            })()
        """
    }
}
