package org.lemma.hardwarelab

import android.content.Context
import android.os.SystemClock
import android.util.AtomicFile
import java.io.File

internal data class SaveTiming(
    val byteCount: Int,
    val encodeNanos: Long,
    val openNanos: Long,
    val writeNanos: Long,
    val syncNanos: Long,
    val finishNanos: Long,
)

internal class PageStore(private val context: Context) {
    private fun file(key: PageKey) = AtomicFile(File(context.filesDir, key.fileName()))

    fun load(key: PageKey): Sheet {
        val file = file(key)
        if (!file.baseFile.exists()) return Sheet()
        return SheetCodec.decode(key, file.readFully().toString(Charsets.UTF_8))
    }

    fun save(key: PageKey, sheet: Sheet): SaveTiming {
        val encodeStart = SystemClock.elapsedRealtimeNanos()
        val bytes = SheetCodec.encode(key, sheet).toByteArray(Charsets.UTF_8)
        val encodeNanos = SystemClock.elapsedRealtimeNanos() - encodeStart
        val file = file(key)
        val openStart = SystemClock.elapsedRealtimeNanos()
        val stream = file.startWrite()
        val openNanos = SystemClock.elapsedRealtimeNanos() - openStart
        try {
            val writeStart = SystemClock.elapsedRealtimeNanos()
            stream.write(bytes)
            val writeNanos = SystemClock.elapsedRealtimeNanos() - writeStart
            // Explicit sync makes durability failure observable; AtomicFile.finishWrite completes replacement.
            val syncStart = SystemClock.elapsedRealtimeNanos()
            stream.fd.sync()
            val syncNanos = SystemClock.elapsedRealtimeNanos() - syncStart
            val finishStart = SystemClock.elapsedRealtimeNanos()
            file.finishWrite(stream)
            val finishNanos = SystemClock.elapsedRealtimeNanos() - finishStart
            return SaveTiming(bytes.size, encodeNanos, openNanos, writeNanos, syncNanos, finishNanos)
        } catch (e: Exception) {
            file.failWrite(stream)
            throw e
        }
    }
}
