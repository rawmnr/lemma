package org.lemma.hardwarelab

import androidx.test.platform.app.InstrumentationRegistry
import android.util.AtomicFile
import android.util.Log
import junit.framework.TestCase
import java.io.File

class PageStoreInstrumentedTest : TestCase() {
    private fun store() = PageStore(InstrumentationRegistry.getInstrumentation().targetContext)
    private fun atomic(page: String) = AtomicFile(File(InstrumentationRegistry.getInstrumentation().targetContext.filesDir,
        PageKey("p0-atomic-test", "r1", "test-layout", page).fileName()))
    private val page = PageKey("p0-atomic-test", "r1", "test-layout", "interrupted")

    fun testInterruptedAtomicWriteRestoresPreviousSheet() {
        val file = atomic(page.page)
        try {
            val original = Sheet(mutableListOf(Stroke("saved", Tool.PEN, listOf(
                Sample(Point(.2f, .3f), 1L, .5f), Sample(Point(.25f, .35f), 2L, .6f)))))
            store().save(page, original)
            val partial = file.startWrite()
            partial.write("partial".toByteArray(Charsets.UTF_8))
            file.failWrite(partial)
            assertEquals(original.strokes, store().load(page).strokes)
        } finally {
            file.delete()
        }
    }

    fun testMalformedPageRemainsUntouchedWhenLoadRejectsIt() {
        val key = page.copy(page = "malformed")
        val file = atomic(key.page)
        try {
            val malformed = "{malformed".toByteArray(Charsets.UTF_8)
            file.startWrite().also { it.write(malformed); file.finishWrite(it) }
            val before = file.readFully()
            try {
                store().load(key)
                fail("Malformed page must not be accepted")
            } catch (_: Exception) {
                // Decode failure is surfaced; the source bytes must remain available for recovery.
            }
            assertTrue(before.contentEquals(file.readFully()))
        } finally {
            file.delete()
        }
    }
    fun testSyntheticFullSheetPersistenceCostOnDevice() {
        val key = page.copy(page = "benchmark")
        val file = atomic(key.page)
        try {
            val sheet = Sheet((0 until 500).mapTo(mutableListOf()) { stroke ->
                Stroke("s$stroke", Tool.PEN, (0 until 24).map { sample ->
                    Sample(Point((sample % 100) / 100f, (stroke % 100) / 100f),
                        (stroke * 24L + sample), sample / 23f)
                })
            })
            val store = store()
            store.save(key, sheet) // Warm-up; exclude it from the reported distribution.
            val timings = List(40) { store.save(key, sheet) }
            fun median(values: List<Long>): Long {
                val sorted = values.sorted()
                return (sorted[sorted.size / 2 - 1] + sorted[sorted.size / 2]) / 2
            }
            fun p95(values: List<Long>): Long = values.sorted()[(values.size * 95 + 99) / 100 - 1]
            fun stats(label: String, values: List<Long>) =
                "$label p50=${median(values) / 1_000}us p95=${p95(values) / 1_000}us"
            Log.i("LemmaLab", "Synthetic full-sheet save: 500 strokes × 24 samples; 40 synchronous writes; ${timings.last().byteCount} B; " +
                listOf(
                    stats("encode", timings.map { it.encodeNanos }),
                    stats("open", timings.map { it.openNanos }),
                    stats("write", timings.map { it.writeNanos }),
                    stats("fsync", timings.map { it.syncNanos }),
                    stats("finish", timings.map { it.finishNanos }),
                    stats("total", timings.map { it.encodeNanos + it.openNanos + it.writeNanos + it.syncNanos + it.finishNanos }),
                ).joinToString("; "))
        } finally {
            file.delete()
        }
    }
}
