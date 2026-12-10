package org.lemma.app

import android.webkit.WebView

/**
 * The narrow, origin-restricted typed channel between the trusted reader page
 * and native audio capture (P1.3-B).
 *
 * An instance of [OriginChannel] named `lemmaAudio`: `window.lemmaAudio`
 * exists solely for the configured origin, every control envelope is admitted
 * by [AudioMessages.parseIn], and there is no callable native method. The page
 * can start/stop/cancel one capture; the shell answers with bounded base64
 * chunks that the page uploads to the existing transcription endpoint.
 */
internal class AudioBridge(
    webView: WebView,
    allowedOrigin: String,
    onMessage: (AudioMessages.In) -> Unit,
    log: (String) -> Unit,
) {

    companion object {
        const val CHANNEL = "lemmaAudio"
    }

    private val channel =
        OriginChannel(webView, allowedOrigin, CHANNEL, AudioMessages::parseIn, onMessage, log)

    val attached: Boolean get() = channel.attached

    fun attach(): Boolean = channel.attach()

    /** Retargets the channel after a server-origin change (previous origin is detached first). */
    fun retarget(origin: String) = channel.retarget(origin)

    fun post(out: AudioMessages.Out) = channel.post(AudioMessages.encodeOut(out))

    fun detach() = channel.detach()
}
