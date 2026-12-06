package org.lemma.hardwarelab

import android.content.Context
import android.util.AtomicFile
import java.io.File

internal class PageStore(private val context: Context) {
    private fun file(key: PageKey) = AtomicFile(File(context.filesDir, key.fileName()))
    fun load(key: PageKey): Sheet {
        val file = file(key)
        if (!file.baseFile.exists()) return Sheet()
        return SheetCodec.decode(key, file.readFully().toString(Charsets.UTF_8))
    }

    fun save(key: PageKey, sheet: Sheet) {
        val bytes = SheetCodec.encode(key, sheet).toByteArray(Charsets.UTF_8)
        val file = file(key)
        val stream = file.startWrite()
        try {
            stream.write(bytes)
            // AtomicFile.finishWrite logs sync failures rather than propagating them.
            stream.fd.sync()
            file.finishWrite(stream)
        } catch (e: Exception) {
            file.failWrite(stream)
            throw e
        }
    }
}
