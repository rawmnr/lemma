package org.lemma.app

import android.net.Uri
import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature

/**
 * One narrow, origin-restricted typed WebView message channel.
 *
 * `WebViewCompat.addWebMessageListener` injects `window.<channel>` only into
 * frames whose origin matches [allowedOrigin] exactly (no subdomains, no
 * wildcard); no `@JavascriptInterface` exists, so the page can never invoke
 * arbitrary native methods. Incoming envelopes are additionally re-checked
 * (main frame + exact source origin) and admitted only through [parse], which
 * rejects unknown or malformed messages. Native→page messages go through the
 * reply proxy of the last accepted message, so a channel that the page never
 * opened cannot be posted to.
 *
 * Both reader channels (ink and audio) are instances of this class; each
 * carries only its own typed envelopes and its own channel name.
 */
internal class OriginChannel<T>(
    private val webView: WebView,
    private var allowedOrigin: String,
    private val channel: String,
    private val parse: (String) -> Result<T>,
    private val onMessage: (T) -> Unit,
    private val log: (String) -> Unit,
) {

    private var reply: JavaScriptReplyProxy? = null
    private var attachedTo: String? = null

    val attached: Boolean get() = attachedTo != null

    fun attach(): Boolean {
        if (attachedTo == allowedOrigin) return true
        detach()
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            log("WebMessageListener unsupported on this WebView; channel '$channel' disabled")
            return false
        }
        WebViewCompat.addWebMessageListener(
            webView, channel, setOf(allowedOrigin),
            object : WebViewCompat.WebMessageListener {
                override fun onPostMessage(
                    view: WebView,
                    message: WebMessageCompat,
                    sourceOrigin: Uri,
                    isMainFrame: Boolean,
                    replyProxy: JavaScriptReplyProxy,
                ) {
                    if (!isMainFrame) {
                        log("Rejected '$channel' message from a subframe")
                        return
                    }
                    if (sourceOrigin.toString() != allowedOrigin) {
                        log("Rejected '$channel' message from foreign origin $sourceOrigin")
                        return
                    }
                    val raw = message.data
                    if (raw == null) {
                        log("Rejected empty '$channel' message")
                        return
                    }
                    parse(raw).fold(
                        onSuccess = { parsed ->
                            reply = replyProxy
                            onMessage(parsed)
                        },
                        onFailure = { log("Rejected malformed '$channel' message: ${it.message}") },
                    )
                }
            },
        )
        attachedTo = allowedOrigin
        log("Channel '$channel' attached for origin $allowedOrigin")
        return true
    }

    /** Retargets the channel after a server-origin change (previous origin is detached first). */
    fun retarget(origin: String) {
        if (origin == allowedOrigin && attached) return
        detach()
        allowedOrigin = origin
        attach()
    }

    fun post(raw: String) {
        val proxy = reply
        if (proxy == null) {
            log("Dropped native '$channel' message (channel not opened by the page yet)")
            return
        }
        proxy.postMessage(raw)
    }

    fun detach() {
        if (attachedTo != null) {
            WebViewCompat.removeWebMessageListener(webView, channel)
            attachedTo = null
            reply = null
        }
    }
}
