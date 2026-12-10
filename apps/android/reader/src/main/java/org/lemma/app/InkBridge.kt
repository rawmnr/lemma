package org.lemma.app

import android.webkit.WebView

/**
 * The narrow, origin-restricted typed channel between the trusted reader page
 * and the native ink overlay (P1.2-C).
 *
 * An instance of [OriginChannel]: `window.lemmaInk` exists solely for the
 * configured origin, every envelope is admitted by [InkMessages.parseIn], and
 * there is no callable native method. Ink replies are native-initiated state
 * messages (ready, page accepted, selection, ink state, error), so they are
 * posted through the current attachment of the channel.
 */
internal class InkBridge(
    webView: WebView,
    allowedOrigin: String,
    onMessage: (InkMessages.In) -> Unit,
    log: (String) -> Unit,
) {

    companion object {
        const val CHANNEL = "lemmaInk"
    }

    private val channel = OriginChannel(
        webView,
        allowedOrigin,
        CHANNEL,
        InkMessages::parseIn,
        { message, _ -> onMessage(message) },
        log,
    )

    val attached: Boolean get() = channel.attached

    fun attach(): Boolean = channel.attach()

    /** Retargets the channel after a server-origin change (previous origin is detached first). */
    fun retarget(origin: String) = channel.retarget(origin)

    fun post(out: InkMessages.Out) = channel.post(InkMessages.encodeOut(out))

    fun detach() = channel.detach()
}
