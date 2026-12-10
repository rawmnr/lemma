package org.lemma.app

import android.webkit.WebView

/**
 * The narrow, origin-restricted typed channel between the trusted reader page
 * and native audio capture (P1.3-B).
 *
 * An instance of [OriginChannel] named `lemmaAudio`: `window.lemmaAudio`
 * exists solely for the configured origin, every control envelope is admitted
 * by [AudioMessages.parseIn], and there is no callable native method. Each
 * admitted message is handed over with a [Sink] bound to that same page
 * attachment, so a capture always answers the page that started it — never a
 * later navigation or another origin that happens to share the channel.
 */
internal class AudioBridge(
    webView: WebView,
    allowedOrigin: String,
    onMessage: (AudioMessages.In, Sink) -> Unit,
    log: (String) -> Unit,
) {

    companion object {
        const val CHANNEL = "lemmaAudio"
    }

    /** Page-bound reply sink for one capture operation. */
    internal fun interface Sink {
        fun send(out: AudioMessages.Out)

        companion object {
            /** A sink that goes nowhere (already-detached page). */
            val NONE = Sink { }
        }
    }

    private val channel = OriginChannel(
        webView,
        allowedOrigin,
        CHANNEL,
        AudioMessages::parseIn,
        { message, reply -> onMessage(message, Sink { out -> reply.post(AudioMessages.encodeOut(out)) }) },
        log,
    )

    val attached: Boolean get() = channel.attached

    fun attach(): Boolean = channel.attach()

    /** Retargets the channel after a server-origin change (previous origin is detached first). */
    fun retarget(origin: String) = channel.retarget(origin)

    /** A main-frame document navigation (reload, back, same-origin link) replaced the page. */
    fun onPageNavigated() = channel.invalidatePage()

    fun detach() = channel.detach()
}
