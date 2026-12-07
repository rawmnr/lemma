package org.lemma.hardwarelab

import android.view.View

internal object OnyxInk {
    const val available = false
    fun open(sessions: CaptureSessions<InkView>, session: CaptureSessions.Session<InkView>, log: LabLog): AutoCloseable =
        error("ONYX SDK is absent from the standalone Android baseline")
}

internal object OnyxRefresh {
    fun partial(view: View): Unit = error("ONYX EPD SDK is absent from the baseline")
    fun full(view: View): Unit = error("ONYX EPD SDK is absent from the baseline")
}
