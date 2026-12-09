package org.lemma.app

import android.app.Application
import android.os.Build
import android.util.Log
import com.onyx.android.sdk.rx.RxBaseAction
import com.onyx.android.sdk.utils.ResManager
import org.lsposed.hiddenapibypass.HiddenApiBypass

/**
 * ONYX-variant process init for the production reader (experimental build
 * only, `-PonyxSdk=true`). Mirrors the Hardware Lab ONYX application: broad
 * process-local hidden-API exemptions plus the vendor ResManager/Rx init that
 * the TouchHelper raw-drawing path requires. Never compiled into the
 * baseline reader APK.
 */
class OnyxReaderApplication : Application() {

    override fun onCreate() {
        super.onCreate()
        runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                // Process-local non-public Android API compatibility workaround. Empty prefix is
                // broad; the vendor startup path publishes no narrower hidden-class list to
                // validate.
                check(HiddenApiBypass.addHiddenApiExemptions("")) { "Hidden API exemption failed" }
            }
            ResManager.init(this)
            RxBaseAction.init(this)
            Log.i("LemmaReader", "ONYX process init complete (ResManager + RxBaseAction).")
        }.onFailure { error ->
            Log.e("LemmaReader", "ONYX process init failed: ${error.javaClass.simpleName}: ${error.message}", error)
        }
    }
}
