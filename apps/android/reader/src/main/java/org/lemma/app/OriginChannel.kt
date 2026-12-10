package org.lemma.app

import android.net.Uri
import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature

/**
 * A reply sink bound to the page attachment a message arrived on.
 *
 * Posting through it after that attachment was detached or retargeted is a
 * no-op, so an asynchronous native operation can never deliver its result to a
 * page that did not ask for it (another origin, or the same origin after a
 * navigation).
 */
internal fun interface PageReply {
    fun post(raw: String)
}

/**
 * One narrow, origin-restricted typed WebView message channel.
 *
 * `WebViewCompat.addWebMessageListener` injects `window.<channel>` only into
 * frames whose origin matches [allowedOrigin] exactly (no subdomains, no
 * wildcard); no `@JavascriptInterface` exists, so the page can never invoke
 * arbitrary native methods. Incoming envelopes are additionally re-checked
 * (main frame + exact source origin) and admitted only through [parse], which
 * rejects unknown or malformed messages. Every admitted message is delivered
 * together with a [PageReply] bound to its own attachment; a channel that the
 * page never opened cannot be posted to.
 *
 * Both reader channels (ink and audio) are instances of this class; each
 * carries only its own typed envelopes and its own channel name.
 */
internal class OriginChannel<T>(
    private val webView: WebView,
    private var allowedOrigin: String,
    private val channel: String,
    private val parse: (String) -> Result<T>,
    private val onMessage: (T, PageReply) -> Unit,
    private val log: (String) -> Unit,
) {

    /** Latest reply proxy of the current page; used for native-initiated messages. */
    private var latest: JavaScriptReplyProxy? = null
    private var attachedTo: String? = null

    /** Bumped on attach/detach; a listener of an older registration is ignored. */
    private var registration = 0L

    /**
     * Bumped on attach/detach *and* on same-origin document navigation, so a
     * reply captured from a page that has since been replaced is dead.
     */
    private var page = 0L

    val attached: Boolean get() = attachedTo != null

    fun attach(): Boolean {
        if (attachedTo == allowedOrigin) return true
        detach()
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            log("WebMessageListener unsupported on this WebView; channel '$channel' disabled")
            return false
        }
        registration += 1
        val boundRegistration = registration
        page += 1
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
                            if (registration != boundRegistration || attachedTo == null) {
                                log("Dropped '$channel' message from a detached channel")
                                return
                            }
                            latest = replyProxy
                            onMessage(parsed, replyFor(replyProxy, page))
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

    /** Posts through the latest reply proxy of the current page, if any. */
    fun post(out: String) {
        val proxy = latest
        if (proxy == null) {
            log("Dropped native '$channel' message (channel not opened by the page yet)")
            return
        }
        replyFor(proxy, page).post(out)
    }

    /**
     * A main-frame document navigation (reload, back, same-origin link) replaced
     * the page without detaching the listener: replies bound to the previous
     * document are now dead, while the registration keeps serving the new one.
     */
    fun invalidatePage() {
        page += 1
        latest = null
    }

    fun detach() {
        registration += 1
        page += 1
        if (attachedTo != null) {
            WebViewCompat.removeWebMessageListener(webView, channel)
            attachedTo = null
        }
        latest = null
    }

    /** A reply that only works while the attachment it belongs to is current. */
    private fun replyFor(proxy: JavaScriptReplyProxy, boundPage: Long): PageReply = PageReply { raw ->
        if (boundPage != page || attachedTo == null) {
            log("Dropped native '$channel' message for a closed page attachment")
        } else {
            try {
                proxy.postMessage(raw)
            } catch (e: Exception) {
                log("Failed to post native '$channel' message: $e")
            }
        }
    }
}
