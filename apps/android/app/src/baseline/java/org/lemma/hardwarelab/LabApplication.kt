package org.lemma.hardwarelab

import android.app.Application

class LabApplication : Application() {
    companion object { const val sdkStatus = "ONYX SDK not included in baseline APK." }
}
