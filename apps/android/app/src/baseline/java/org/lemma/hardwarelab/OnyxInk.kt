package org.lemma.hardwarelab

import android.view.View

internal object OnyxInk {
    const val available = false
    fun attach(view: View, log: LabLog, opened: () -> Unit): Unit =
        error("ONYX SDK is absent from the standalone Android baseline")
    fun enabled(value: Boolean) = Unit
    fun close() = Unit
}

internal object OnyxRefresh {
    fun partial(view: View): Unit = error("ONYX EPD SDK is absent from the baseline")
    fun full(view: View): Unit = error("ONYX EPD SDK is absent from the baseline")
}
