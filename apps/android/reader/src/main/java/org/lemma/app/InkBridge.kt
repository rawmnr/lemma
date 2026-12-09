package org.lemma.app

import android.net.Uri
import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature

/**
 * The narrow, origin-restricted typed channel between the trusted reader page
 * and the native ink overlay.
 *
 * `WebViewCompat.addWebMessageListener` injects `window.lemmaInk` only into
 * frames whose origin matches [allowedOrigin] exactly (no subdomains, no
 * wildcard); no `@JavascriptInterface` exists, so the page can never invoke
 * arbitrary native methods. Incoming envelopes are additionally re-checked
 * (main frame + exact source origin) and parsed by [InkMessages.parseIn],
 * which rejects unknown or malformed messages. Replies and native-initiated
 * messages go through the reply proxy of the last accepted message.
 */
internal class InkBridge(
    private val webView: WebView,
    private var allowedOrigin: String,
    private val onMessage: (InkMessages.In) -> Unit,
    private val log: (String) -> Unit,
) {

    companion object {
        const val CHANNEL = "lemmaInk"
    }

    private var reply: JavaScriptReplyProxy? = null
    private var attachedTo: String? = null

    val attached: Boolean get() = attachedTo != null

    fun attach(): Boolean {
        if (attachedTo == allowedOrigin) return true
        detach()
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            log("WebMessageListener unsupported on this WebView; native ink disabled")
            return false
        }
        WebViewCompat.addWebMessageListener(
            webView, CHANNEL, setOf(allowedOrigin),
            object : WebViewCompat.WebMessageListener {
                override fun onPostMessage(
                    view: WebView,
                    message: WebMessageCompat,
                    sourceOrigin: Uri,
                    isMainFrame: Boolean,
                    replyProxy: JavaScriptReplyProxy,
                ) {
                    if (!isMainFrame) {
                        log("Rejected ink message from a subframe")
                        return
                    }
                    if (sourceOrigin.toString() != allowedOrigin) {
                        log("Rejected ink message from foreign origin $sourceOrigin")
                        return
                    }
                    val raw = message.data
                    if (raw == null) {
                        log("Rejected empty ink message")
                        return
                    }
                    InkMessages.parseIn(raw).fold(
                        onSuccess = { parsed ->
                            reply = replyProxy
                            onMessage(parsed)
                        },
                        onFailure = { log("Rejected malformed ink message: ${it.message}") },
                    )
                }
            },
        )
        attachedTo = allowedOrigin
        log("Ink channel '$CHANNEL' attached for origin $allowedOrigin")
        return true
    }

    /** Retargets the channel after a server-origin change (previous origin is detached first). */
    fun retarget(origin: String) {
        if (origin == allowedOrigin && attached) return
        detach()
        allowedOrigin = origin
        attach()
    }

    fun post(out: InkMessages.Out) {
        val proxy = reply
        if (proxy == null) {
            log("Dropped native ink message (channel not opened by the page yet): ${InkMessages.encodeOut(out)}")
            return
        }
        proxy.postMessage(InkMessages.encodeOut(out))
    }

    fun detach() {
        if (attachedTo != null) {
            WebViewCompat.removeWebMessageListener(webView, CHANNEL)
            attachedTo = null
            reply = null
        }
    }
}
