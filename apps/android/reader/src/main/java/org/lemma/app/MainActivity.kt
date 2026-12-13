package org.lemma.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.pm.PackageManager
import android.os.Bundle
import android.util.Log
import android.view.Menu
import android.view.MenuItem
import android.view.View
import android.webkit.CookieManager
import android.webkit.SslErrorHandler
import android.webkit.WebChromeClient
import android.webkit.PermissionRequest
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import android.widget.Button
import android.widget.EditText
import android.widget.TextView
import android.widget.Toast
import androidx.webkit.WebViewFeature
import java.io.ByteArrayInputStream
import org.lemma.hardwarelab.InkView
import org.lemma.hardwarelab.LabLog

/**
 * Production reader shell: one persistent HTTPS server URL, one WebView that
 * loads the LEMMA web app same-origin. Better Auth session cookies live in
 * the shared CookieManager; all offline content stays in WebView browser
 * storage partitioned by the web app per server origin and account.
 *
 * Hardening: navigation and network requests are restricted to the configured
 * origin, TLS errors always cancel, no file access, no unrestricted
 * JavaScript bridges, third-party cookies disabled, cleartext traffic
 * disabled by the manifest. The only page→native channels are two
 * origin-restricted typed ports: the ink port (P1.2-C, experimental ink
 * overlay) and the audio capture port (P1.3-B, native push-to-talk), each
 * injected solely for the configured origin, with every envelope validated by
 * [InkMessages] / [AudioMessages] — no callable native methods.
 *
 * Remaining WebView security limitations (documented, not hidden):
 *  - shouldInterceptRequest does not observe redirect hops or requests issued
 *    by an installed service worker; the web service worker therefore
 *    restricts itself to public same-origin shell/static GETs and never
 *    touches /api/.
 *  - The origin restriction is enforced per WebView instance; a compromised
 *    page on the configured origin is still trusted to the extent the web app
 *    trusts itself (same-origin session cookie).
 *  - Physical-device verification (WebView version, firmware, on-device
 *    navigation/revocation behavior) remains pending; this shell is software
 *    qualified only.
 */
class MainActivity : Activity() {

    companion object {
        private const val TAG = "LemmaReader"
        private const val MENU_SERVER_SETTINGS = 1
        private const val PREFS_NAME = "lemma_reader"
        private const val KEY_SERVER_URL = "server_url"
        /** User-agent token the web app uses to detect the tablet shell. */
        private const val UA_TOKEN = "LEMMAApp/1.0"
        /** Fail-closed timeout for asynchronous WebView storage cleanup. */
        private const val WIPE_TIMEOUT_MS = 5000L

        /** Runtime request code for the RECORD_AUDIO permission. */
        private const val REQUEST_RECORD_AUDIO = 1001

        /** Debug-only intent extra that triggers the native audio probe. */
        private const val EXTRA_AUDIO_PROBE = "audio_probe"

        /** Single background thread for the debug-only prefill sign-in POST. */
        private val prefillExecutor = java.util.concurrent.Executors.newSingleThreadExecutor()
    }

    /** Set after a successful prefill sign-in; cleared once on first page finish. */
    private var clearLocalLogoutOnce = false

    private lateinit var config: ServerConfig
    private lateinit var configView: View
    private lateinit var serverInput: EditText
    private lateinit var configError: TextView
    private lateinit var errorView: View
    private lateinit var errorText: TextView
    private var webView: WebView? = null
    private var currentOrigin: String? = null

    /** Native ink overlay stage (P1.2-C, experimental): WebView + ink view. */
    private var stage: InkStage? = null

    /** Typed, origin-restricted ink channel to the same-origin web app. */
    private var inkBridge: InkBridge? = null

    /** Typed, origin-restricted native audio capture channel (P1.3-B). */
    private var audioBridge: AudioBridge? = null

    /** Native MediaRecorder capture that replaces the unusable WebView microphone. */
    private var nativeAudio: NativeAudioCapture? = null

    private var readerInk: ReaderInk? = null
    private val inkLog = LabLog()
    private var activityResumed = false

    /**
     * Outstanding WebView audio permission request. Only needed to answer the
     * page object itself: the identity of whichever requester owns the runtime
     * request lives in [micFlow], so dropping this on pause cannot leak the
     * runtime slot.
     */
    private var pendingPermissionRequest: PermissionRequest? = null

    /** Single-runtime-request-in-flight coordinator for both requester kinds. */
    private val micFlow = MicPermissionCoordinator()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (WEB_CONTENTS_DEBUGGING) {
            // Debug builds only (see DebugFlags): local CDP inspection for
            // hardware qualification. Must run before the first WebView is
            // created; never enabled in release artifacts.
            WebView.setWebContentsDebuggingEnabled(true)
        }
        setContentView(R.layout.activity_main)
        actionBar?.elevation = 0f
        if (WEB_CONTENTS_DEBUGGING && intent?.getStringExtra(EXTRA_AUDIO_PROBE) == "1") {
            // Debug-only native audio probe, resolved reflectively so release
            // builds never reference the debug-only probe class.
            try {
                Class.forName("org.lemma.app.AudioProbe")
                    .getMethod("run", android.content.Context::class.java)
                    .invoke(null, this)
            } catch (e: Exception) {
                Log.w(TAG, "Audio probe unavailable: $e")
            }
        }

        config = ServerConfig(
            object : StringStore {
                private val prefs get() = getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                override fun get(): String? = prefs.getString(KEY_SERVER_URL, null)
                override fun put(value: String?) {
                    prefs.edit().let { if (value == null) it.remove(KEY_SERVER_URL) else it.putString(KEY_SERVER_URL, value) }.apply()
                }
            }
        )

        configView = findViewById(R.id.config_view)
        serverInput = findViewById(R.id.server_input)
        configError = findViewById(R.id.config_error)
        errorView = findViewById(R.id.error_view)
        errorText = findViewById(R.id.error_text)
        findViewById<Button>(R.id.save_button).setOnClickListener { saveAndConnect() }
        findViewById<Button>(R.id.retry_button).setOnClickListener { currentOrigin?.let { loadServer(it) } }

        val stored = config.getServerUrl()
        val origin = stored ?: prefillServerUrl()?.also { config.setServerUrl(it) }
        if (origin == null) showConfig() else showWeb(origin)
    }

    /**
     * Debug-only hardware-validation prefill: when no server is stored yet and
     * the gitignored `prefill.local` supplied one at build time, adopt it so
     * the app opens straight into the deployed backend instead of the config
     * screen. Release builds compile the prefill fields as empty strings, so
     * this never applies there.
     */
    private fun prefillServerUrl(): String? {
        if (!BuildConfig.DEBUG) return null
        val raw = BuildConfig.LEMMA_PREFILL_SERVER_URL
        if (raw.isBlank()) return null
        val normalized = Prefill.serverUrl(raw)
        if (normalized == null) {
            Log.w(TAG, "Ignoring invalid prefill server URL")
            return null
        }
        Log.i(TAG, "Adopting prefill server URL from build config")
        return normalized
    }

    override fun onCreateOptionsMenu(menu: Menu): Boolean {
        menu.add(0, MENU_SERVER_SETTINGS, 0, R.string.menu_server_settings)
            .setShowAsAction(MenuItem.SHOW_AS_ACTION_NEVER)
        return true
    }

    override fun onOptionsItemSelected(item: MenuItem): Boolean {
        if (item.itemId == MENU_SERVER_SETTINGS) {
            showConfig()
            return true
        }
        return super.onOptionsItemSelected(item)
    }

    override fun onResume() {
        super.onResume()
        activityResumed = true
        webView?.onResume()
        readerInk?.onResume()
        // The window may already hold focus when the ink controller is created
        // (config screen at first launch); onWindowFocusChanged will not fire
        // again, so re-seed the focus state from the actual window here.
        readerInk?.onWindowFocus(window.decorView.hasWindowFocus())
    }

    override fun onPause() {
        activityResumed = false
        readerInk?.onPause()
        webView?.onPause()
        // Lifecycle-safe permission cancellation: never leave a WebView grant
        // pending while the activity is not in the foreground.
        cancelPendingPermissionRequest()
        // A capture cannot survive the app leaving the foreground: stop it and
        // release the microphone now rather than recording unattended. The
        // runtime slot, if a dialog is still up, stays with the coordinator so
        // the eventual callback retires it instead of leaking it.
        nativeAudio?.cancelAll()
        // Persist session cookies so sign-in survives process death.
        CookieManager.getInstance().flush()
        super.onPause()
    }

    override fun onDestroy() {
        cancelPendingPermissionRequest()
        nativeAudio?.shutdown()
        readerInk?.onDestroy()
        inkBridge?.detach()
        audioBridge?.detach()
        webView?.destroy()
        webView = null
        super.onDestroy()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        readerInk?.onWindowFocus(hasFocus)
    }

    /**
     * The runtime dialog answered. The coordinator retires the slot
     * unconditionally, so a denied prompt, a backgrounded activity or a
     * navigation can never leave it occupied; the outcome only reaches the
     * requester that still owns the operation.
     */
    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ) {
        if (requestCode == REQUEST_RECORD_AUDIO) {
            val audioGrantedNow =
                ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) ==
                    PackageManager.PERMISSION_GRANTED
            val pending = pendingPermissionRequest
            pendingPermissionRequest = null
            when (val outcome = micFlow.onCallback(currentOrigin, audioGrantedNow)) {
                is MicPermissionCoordinator.Outcome.WebGranted ->
                    pending?.takeIf { request -> request === outcome.id }
                        ?.let { it.grant(it.resources) }
                is MicPermissionCoordinator.Outcome.WebDenied ->
                    pending?.takeIf { request -> request === outcome.id }?.deny()
                is MicPermissionCoordinator.Outcome.NativeGranted ->
                    (outcome.id as? String)?.let {
                        nativeAudio?.onPermissionResult(it, granted = true)
                    }
                is MicPermissionCoordinator.Outcome.NativeDenied ->
                    (outcome.id as? String)?.let {
                        nativeAudio?.onPermissionResult(it, granted = false)
                    }
                null -> Unit // the operation was abandoned while the dialog was up
            }
        }
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
    }

    /** True when the app holds the microphone runtime permission right now. */
    private fun micPermissionGranted(): Boolean =
        ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED

    /**
     * Asks for RECORD_AUDIO on behalf of a native capture, through the same
     * single-in-flight-runtime-request coordinator the WebView flow uses.
     */
    private fun requestNativeMicPermission(requestId: String) {
        when (micFlow.onNativeRequest(requestId, micPermissionGranted())) {
            MicPermissionCoordinator.NativeDecision.GRANT ->
                nativeAudio?.onPermissionResult(requestId, granted = true)
            MicPermissionCoordinator.NativeDecision.DENY_RUNTIME_BUSY ->
                nativeAudio?.failRequest(requestId, AudioMessages.Code.BUSY)
            MicPermissionCoordinator.NativeDecision.START_RUNTIME ->
                ActivityCompat.requestPermissions(
                    this,
                    arrayOf(Manifest.permission.RECORD_AUDIO),
                    REQUEST_RECORD_AUDIO,
                )
        }
    }

    private fun onAudioMessage(message: AudioMessages.In, reply: AudioBridge.Sink) {
        nativeAudio?.onMessage(message, reply)
    }

    /** True while the reader page, and only it, is the visible foreground surface. */
    private fun readerEligible(): Boolean {
        val stage = stage ?: return false
        return activityResumed &&
            stage.visibility == View.VISIBLE &&
            configView.visibility != View.VISIBLE &&
            webView != null
    }

    /** Denies any outstanding WebView permission request, if present. */
    private fun cancelPendingPermissionRequest() {
        micFlow.invalidate()
        pendingPermissionRequest?.deny()
        pendingPermissionRequest = null
    }

    /** Clears the pending request only when the page cancels that same request. */
    private fun onWebPermissionRequestCanceled(request: PermissionRequest) {
        micFlow.onPageCanceled(request)
        if (pendingPermissionRequest === request) pendingPermissionRequest = null
    }

    /**
     * Routes a WebView media permission request through [MicPermissionCoordinator]:
     * audio capture only, exact configured HTTPS origin only, at most one runtime
     * permission request in flight — competing requests are denied, never swapped
     * in for the original.
     */
    private fun onWebPermissionRequest(request: PermissionRequest) {
        val audioGranted =
            ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) ==
                PackageManager.PERMISSION_GRANTED
        when (
            micFlow.onWebRequest(
                request,
                request.origin?.toString(),
                request.resources?.toList() ?: emptyList(),
                currentOrigin,
                audioGranted,
            )
        ) {
            MicPermissionCoordinator.WebDecision.GRANT -> request.grant(request.resources)
            MicPermissionCoordinator.WebDecision.DENY,
            MicPermissionCoordinator.WebDecision.DENY_RUNTIME_BUSY,
            -> request.deny()
            MicPermissionCoordinator.WebDecision.START_RUNTIME -> {
                pendingPermissionRequest = request
                ActivityCompat.requestPermissions(
                    this,
                    arrayOf(Manifest.permission.RECORD_AUDIO),
                    REQUEST_RECORD_AUDIO,
                )
            }
        }
    }

    @Deprecated("Deprecated in API 33; back handling for minSdk 26 shell.")
    override fun onBackPressed() {
        val wv = webView
        if (configView.visibility != View.VISIBLE && wv != null && wv.canGoBack()) {
            wv.goBack()
        } else {
            super.onBackPressed()
        }
    }

    private fun showConfig() {
        // Leaving the reader for the settings screen is a lifecycle loss: no
        // capture may hold the microphone while the page is not the surface.
        nativeAudio?.cancelAll()
        micFlow.invalidate()
        errorView.visibility = View.GONE
        stage?.visibility = View.GONE
        readerInk?.setUiActive(false)
        configView.visibility = View.VISIBLE
        configView.bringToFront()
        serverInput.setText(currentOrigin ?: config.getServerUrl() ?: "")
        configError.text = ""
    }

    private fun saveAndConnect() {
        val previous = config.getServerUrl()
        val normalized = OriginGuard.normalizeServerUrl(serverInput.text.toString())
        if (normalized == null) {
            configError.setText(R.string.server_url_invalid)
            return
        }
        if (previous != null && previous != normalized) {
            // Server switch: complete the wipe of the previous server's data
            // (cookies, DOM storage, caches, HTTP cache) BEFORE navigating to
            // the new origin, so no stale private content can reappear. The
            // wipe is asynchronous; navigation happens in its completion.
            webView?.stopLoading()
            wipeWebViewData { wiped ->
                if (wiped) {
                    config.setServerUrl(normalized)
                    loadServer(normalized)
                } else {
                    configError.setText(R.string.server_url_wipe_failed)
                }
            }
            return
        }
        config.setServerUrl(normalized)
        loadServer(normalized)
    }

    private fun showWeb(origin: String) {
        configView.visibility = View.GONE
        errorView.visibility = View.GONE
        ensureWebView(origin)
        stage?.visibility = View.VISIBLE
        loadServer(origin)
    }

    private fun loadServer(origin: String) {
        currentOrigin = origin
        // Navigation/server change invalidates any pending WebView media
        // permission request; a late runtime callback then grants nothing. An
        // in-flight native capture is dropped for the same reason.
        cancelPendingPermissionRequest()
        nativeAudio?.cancelAll()
        errorView.visibility = View.GONE
        val wv = ensureWebView(origin)
        stage?.visibility = View.VISIBLE
        stage?.bringToFront()
        configView.visibility = View.GONE
        readerInk?.setUiActive(true)
        // The ink and audio channels follow the configured origin; on a server
        // switch the previous origin's port is detached and the local ink scope
        // is suspended.
        inkBridge?.retarget(origin)
        audioBridge?.retarget(origin)
        readerInk?.onOriginChanged(origin)
        maybePrefillSignIn(origin) { wv.loadUrl("$origin/") }
    }

    /**
     * Debug-only: when prefill credentials are baked in (debug builds only)
     * and the shared cookie store has no session cookie for [origin] yet,
     * sign in once through the Better Auth email endpoint and inject the
     * returned cookies before the first page load, so hardware validation
     * lands signed-in without typing anything. Any failure just loads the
     * sign-in page as usual.
     */
    private fun maybePrefillSignIn(origin: String, onReady: () -> Unit) {
        if (!BuildConfig.DEBUG) {
            onReady()
            return
        }
        val email = BuildConfig.LEMMA_PREFILL_EMAIL
        val password = BuildConfig.LEMMA_PREFILL_PASSWORD
        val cookies = CookieManager.getInstance().getCookie(origin)
        if (!Prefill.wantsAutoSignIn(email, password, cookies)) {
            onReady()
            return
        }
        Log.i(TAG, "Prefill: signing in to $origin before first load")
        prefillExecutor.execute {
            val ok = try {
                prefillSignIn(origin, email, password)
            } catch (e: Exception) {
                Log.w(TAG, "Prefill sign-in failed: $e")
                false
            }
            runOnUiThread {
                if (ok) clearLocalLogoutOnce = true
                onReady()
            }
        }
    }

    /** POSTs the prefilled credentials and stores every returned cookie. */
    private fun prefillSignIn(origin: String, email: String, password: String): Boolean {
        val conn =
            (java.net.URL("$origin/api/auth/sign-in/email").openConnection()
                as javax.net.ssl.HttpsURLConnection)
        conn.requestMethod = "POST"
        conn.connectTimeout = 10000
        conn.readTimeout = 10000
        conn.doOutput = true
        conn.instanceFollowRedirects = false
        conn.setRequestProperty("Content-Type", "application/json")
        conn.setRequestProperty("Accept", "application/json")
        conn.setRequestProperty("Origin", origin)
        conn.outputStream.use { it.write(Prefill.signInBody(email, password).toByteArray(Charsets.UTF_8)) }
        val code = conn.responseCode
        Log.i(TAG, "Prefill sign-in HTTP $code")
        if (code != 200) return false
        val cm = CookieManager.getInstance()
        for ((key, values) in conn.headerFields) {
            if (key != null && key.equals("Set-Cookie", ignoreCase = true)) {
                for (v in values) {
                    Prefill.normalizeSetCookie(v)?.let { cm.setCookie(origin, it) }
                }
            }
        }
        cm.flush()
        return true
    }

    /**
     * After a prefill sign-in, a previous explicit sign-out on this device
     * (web-app localStorage marker) must not block the prefilled session:
     * clear it once on the first page finish and reload signed-in.
     */
    private fun onFirstPageFinished() {
        if (!clearLocalLogoutOnce) return
        clearLocalLogoutOnce = false
        webView?.evaluateJavascript(
            "(function(){try{localStorage.removeItem('${Prefill.LOCAL_LOGOUT_KEY}');return 'ok';}" +
                "catch(e){return 'ERR:'+(e&&e.message?e.message:String(e));}})()",
        ) { result ->
            if (result != "\"ok\"") {
                Log.e(TAG, "Failed to clear ${Prefill.LOCAL_LOGOUT_KEY} marker before reload: $result")
            }
            webView?.reload()
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun ensureWebView(origin: String): WebView {
        webView?.let { return it }
        val wv = WebView(this)
        if (stage == null) {
            // P1.2-C: stack the native ink overlay over the WebView and open the
            // narrow, origin-restricted typed channel to the web app.
            val inkStage = InkStage(this)
            val ink = InkView(this, inkLog) { stroke -> readerInk?.onStroke(stroke) }
            ink.inputEligible = false
            inkStage.attach(wv, ink)
            (findViewById<View>(R.id.root_view) as android.view.ViewGroup).addView(inkStage)
            stage = inkStage
            val bridge = InkBridge(wv, origin, { message -> readerInk?.onMessage(message) }, { inkLog.event(it) })
            inkBridge = bridge
            readerInk = ReaderInk(filesDir, inkStage, bridge, inkLog, origin)
            bridge.attach()
            readerInk?.start()
            // P1.3-B: the WebView microphone path fails on this firmware, so the
            // shell records natively and streams the bytes over its own narrow,
            // origin-restricted channel. The page keeps the upload and the
            // editable transcription.
            val audio = AudioBridge(wv, origin, ::onAudioMessage) { inkLog.event(it) }
            audioBridge = audio
            audio.attach()
            nativeAudio = NativeAudioCapture(
                this,
                permissionGranted = ::micPermissionGranted,
                requestPermission = ::requestNativeMicPermission,
                eligible = ::readerEligible,
                log = { inkLog.event(it) },
            )
            // Seed resumed/focus state: when created after the server config screen,
            // onResume() and onWindowFocusChanged(true) have already fired.
            if (activityResumed) readerInk?.onResume()
            readerInk?.onWindowFocus(window.decorView.hasWindowFocus())
        }
        wv.setBackgroundColor(android.graphics.Color.WHITE)
        wv.overScrollMode = View.OVER_SCROLL_NEVER
        wv.isHorizontalScrollBarEnabled = false
        wv.settings.apply {
            javaScriptEnabled = true // required by the React app; no callable bridges — only the origin-restricted typed ink port (InkBridge)
            domStorageEnabled = true // session-independent reading state + offline manifest
            databaseEnabled = false
            allowFileAccess = false
            allowContentAccess = false
            allowFileAccessFromFileURLs = false
            allowUniversalAccessFromFileURLs = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            cacheMode = WebSettings.LOAD_DEFAULT
            textZoom = 100
            setSupportZoom(false)
            builtInZoomControls = false
            displayZoomControls = false
            userAgentString = "$userAgentString $UA_TOKEN"
        }
        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(wv, false)
        wv.webViewClient =
            LemmaWebViewClient(
                { currentOrigin ?: origin },
                ::onBlockedNavigation,
                ::onMainFrameError,
                ::onFirstPageFinished,
                ::onMainFrameNavigation,
            )
        wv.webChromeClient =
            LemmaWebChromeClient(::onWebPermissionRequest, ::onWebPermissionRequestCanceled)
        if (WebViewFeature.isFeatureSupported(WebViewFeature.SERVICE_WORKER_BASIC_USAGE)) {
            Log.i(TAG, "WebView service worker support present; offline shell enabled")
        } else {
            Log.w(TAG, "WebView lacks service worker support; offline reopen unavailable")
        }
        webView = wv
        return wv
    }

    private fun onBlockedNavigation(url: String) {
        Log.w(TAG, "Blocked navigation outside configured origin: $url")
        Toast.makeText(this, R.string.navigation_blocked, Toast.LENGTH_SHORT).show()
    }

    /**
     * A main-frame document navigation replaced the page (or the load failed):
     * no capture may keep the microphone, no runtime request may stay pending,
     * and replies bound to the previous document are dead.
     */
    private fun onMainFrameNavigation() {
        cancelPendingPermissionRequest()
        nativeAudio?.cancelAll()
        audioBridge?.onPageNavigated()
    }

    private fun onMainFrameError(description: String) {
        onMainFrameNavigation()
        errorText.text = getString(R.string.load_error_format, currentOrigin ?: "", description)
        errorView.visibility = View.VISIBLE
        readerInk?.setUiActive(false)
        // The WebView is added to the root after the overlays; bring the error
        // view to the front so the retry UI is never hidden behind it.
        errorView.bringToFront()
    }

    /**
     * Removes every trace of the previous server: web-app browser storage
     * (localStorage, Cache API), session cookies, DOM storage, HTTP cache,
     * history and form data. Fully asynchronous — [onComplete] runs on the
     * main thread once the cookie removals report completion (or after a
     * fail-closed timeout); an already-empty cookie store counts as success.
     * The caller must navigate to the new origin only when [onComplete]
     * receives true.
     */
    private fun wipeWebViewData(onComplete: (Boolean) -> Unit) {
        val wv = webView
        val cookieManager = CookieManager.getInstance()
        val handler = android.os.Handler(android.os.Looper.getMainLooper())
        var finished = false
        fun finish(ok: Boolean) {
            if (finished) return
            finished = true
            handler.removeCallbacksAndMessages(null)
            cookieManager.flush()
            WebStorage.getInstance().deleteAllData()
            wv?.clearCache(true)
            wv?.clearHistory()
            wv?.clearFormData()
            onComplete(ok)
        }
        // Fail closed: if the storage or cookie callbacks never arrive, do not navigate.
        handler.postDelayed({ finish(false) }, WIPE_TIMEOUT_MS)
        val needStorageClear = wv != null
        val hasCookies = cookieManager.hasCookies()
        if (!needStorageClear && !hasCookies) {
            // Nothing to remove; an already-empty store is success.
            finish(true)
            return
        }
        var remaining = (if (needStorageClear) 1 else 0) + (if (hasCookies) 2 else 0)
        var ok = true
        fun stepDone(success: Boolean) {
            if (!success) ok = false
            if (--remaining == 0) finish(ok)
        }
        if (wv != null) {
            // Clear browser storage owned by the web app (Cache API, localStorage).
            wv.evaluateJavascript(
                "(function(){if(window.location.origin==='null')return 'opaque';" +
                    "try{localStorage.clear();}catch(e){return 'ERR:'+(e&&e.message?e.message:String(e));}" +
                    "if(window.caches&&typeof caches.keys==='function'){" +
                    "caches.keys().then(function(keys){return Promise.all(keys.map(function(k){return caches.delete(k);}));})" +
                    ".catch(function(e){console.error('LEMMA cache wipe failed',e);});}" +
                    "return 'ok';})()",
            ) { result ->
                val cleared = result == "\"ok\"" || result == "\"opaque\""
                if (!cleared) {
                    Log.e(TAG, "WebView localStorage wipe failed: $result")
                }
                stepDone(cleared)
            }
        }
        if (hasCookies) {
            cookieManager.removeAllCookies { stepDone(it) }
            cookieManager.removeSessionCookies { stepDone(true) }
        }
    }

    /**
     * Forwards WebView media permission requests to the activity gate and
     * clears the pending request when the page cancels it. No other
     * WebChromeClient behavior is changed.
     */
    private class LemmaWebChromeClient(
        private val onRequest: (PermissionRequest) -> Unit,
        private val onRequestCanceled: (PermissionRequest) -> Unit,
    ) : WebChromeClient() {

        override fun onPermissionRequest(request: PermissionRequest) {
            onRequest(request)
        }

        override fun onPermissionRequestCanceled(request: PermissionRequest) {
            onRequestCanceled(request)
            super.onPermissionRequestCanceled(request)
        }
    }

    private class LemmaWebViewClient(
        private val origin: () -> String,
        private val onBlocked: (String) -> Unit,
        private val onMainFrameError: (String) -> Unit,
        private val onFirstPageFinished: () -> Unit,
        private val onMainFrameNavigation: () -> Unit,
    ) : WebViewClient() {

        private var firstFinishPending = true

        override fun onPageStarted(view: WebView, url: String?, favicon: android.graphics.Bitmap?) {
            super.onPageStarted(view, url, favicon)
            // A main-frame document navigation (reload, back, same-origin link,
            // retry) destroys the page a capture may belong to. Same-document
            // SPA navigation never reaches this hook.
            onMainFrameNavigation()
        }

        override fun onPageFinished(view: WebView, url: String?) {
            super.onPageFinished(view, url)
            if (firstFinishPending) {
                firstFinishPending = false
                onFirstPageFinished()
            }
        }

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val url = request.url.toString()
            if (OriginGuard.isSameOrigin(origin(), url)) return false
            onBlocked(url)
            return true
        }

        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
            val url = request.url.toString()
            if (OriginGuard.isBlockedNetworkRequest(origin(), url)) {
                Log.w(TAG, "Blocked cross-origin request: $url")
                return WebResourceResponse("text/plain", "utf-8", ByteArrayInputStream(ByteArray(0)))
            }
            return super.shouldInterceptRequest(view, request)
        }

        override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: android.net.http.SslError) {
            // Never bypass TLS validation.
            handler.cancel()
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: android.webkit.WebResourceError) {
            if (request.isForMainFrame) {
                onMainFrameError(error.description?.toString() ?: "error ${error.errorCode}")
            }
        }
    }
}
