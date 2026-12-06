package org.lemma.hardwarelab

import android.app.Application
import android.os.Build
import android.util.Log
import com.onyx.android.sdk.rx.RxBaseAction
import com.onyx.android.sdk.utils.ResManager
import org.lsposed.hiddenapibypass.HiddenApiBypass

class LabApplication : Application() {
    override fun onCreate() {
        super.onCreate()
        runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                check(HiddenApiBypass.addHiddenApiExemptions("")) { "Hidden API exemption failed" }
            }
            ResManager.init(this)
            RxBaseAction.init(this)
            sdkStatus = "Hidden API + ResManager + RxBaseAction initialized."
        }.onFailure { error ->
            sdkStatus = "Process initialization failed: ${error.javaClass.simpleName}: ${error.message}"
            Log.e("LemmaLab", sdkStatus, error)
        }
    }

    companion object {
        @Volatile var sdkStatus: String = "ONYX initialization has not run."
            private set
    }
}
