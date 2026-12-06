package org.lemma.hardwarelab

import android.os.Build
import android.os.SystemClock
import android.util.Log
import android.view.InputDevice
import android.view.MotionEvent

internal class LabLog {
    private val lines = ArrayDeque<String>()
    private val input = linkedMapOf<String, InputStats>()
    private class InputStats(var packets: Int = 0, var samples: Int = 0, var history: Int = 0,
                             var pressureMin: Float? = null, var pressureMax: Float? = null)

    @Synchronized fun event(message: String) {
        val line = "${SystemClock.uptimeMillis()} ms  $message"
        if (lines.size == 120) lines.removeFirst()
        lines.addLast(line)
        Log.i("LemmaLab", line)
    }

    @Synchronized fun sample(backend: String, tool: Tool, current: Boolean, historical: Boolean, pressure: Float?) {
        val stats = input.getOrPut("$backend $tool", ::InputStats)
        if (current) stats.packets++
        if (historical) stats.history++
        stats.samples++
        if (pressure != null) {
            stats.pressureMin = minOf(stats.pressureMin ?: pressure, pressure)
            stats.pressureMax = maxOf(stats.pressureMax ?: pressure, pressure)
        }
    }

    @Synchronized fun export(metrics: android.util.DisplayMetrics, orientation: Int, backend: String, onyx: String) = buildString {
        appendLine("${Build.MANUFACTURER} ${Build.MODEL} (${Build.DEVICE})")
        appendLine("Android ${Build.VERSION.RELEASE}, API ${Build.VERSION.SDK_INT}")
        appendLine("Build: ${Build.DISPLAY}; incremental: ${Build.VERSION.INCREMENTAL}")
        appendLine("Display: ${metrics.widthPixels} × ${metrics.heightPixels} px, ${metrics.densityDpi} dpi; " +
            if (orientation == 1) "portrait" else "landscape/other ($orientation)")
        appendLine("Selected path: $backend")
        appendLine("ONYX: $onyx")
        val devices = InputDevice.getDeviceIds().asSequence().mapNotNull { InputDevice.getDevice(it) }.filter {
            it.supportsSource(InputDevice.SOURCE_STYLUS) || it.supportsSource(InputDevice.SOURCE_TOUCHSCREEN)
        }.toList()
        if (devices.isEmpty()) appendLine("No stylus/touchscreen source enumerated.")
        devices.forEach { device ->
            val pressure = device.getMotionRange(MotionEvent.AXIS_PRESSURE)
            val tilt = device.getMotionRange(MotionEvent.AXIS_TILT)
            appendLine("Input source stylus=${device.supportsSource(InputDevice.SOURCE_STYLUS)} " +
                "touch=${device.supportsSource(InputDevice.SOURCE_TOUCHSCREEN)}; " +
                "pressure=${pressure?.let { "${it.min}…${it.max}" } ?: "not advertised"}; tilt=${tilt != null}")
        }
        input.forEach { (key, s) ->
            appendLine("$key: ${s.packets} packets, ${s.samples} samples, ${s.history} historical; " +
                "pressure ${s.pressureMin ?: "n/a"}…${s.pressureMax ?: "n/a"}")
        }
        appendLine("Palm rejection / actual eraser availability require hands-on testing.")
        appendLine("onDraw timing is app-side; it does not measure visible panel ink.")
        lines.forEach { appendLine(it) }
    }
}
