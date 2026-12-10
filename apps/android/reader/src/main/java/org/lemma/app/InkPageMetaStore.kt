package org.lemma.app

import android.util.AtomicFile
import java.io.File
import java.io.FileInputStream
import java.io.IOException
import java.security.MessageDigest
import org.json.JSONObject
import org.lemma.hardwarelab.PageKey

/**
 * Durable per-page annotation identity and delivery state (P1.2-D1).
 *
 * The page file holds ink; this holds the few facts a page snapshot alone cannot
 * recover after a process restart, and it lives in the same origin/account
 * scoped directory so it can never cross accounts:
 *
 *  - [epoch] is bumped by an explicit Clear. Ink drawn afterwards is a new
 *    annotation identity, so a deleted annotation is never resurrected;
 *  - [clearPending] survives a clear whose snapshot never reached the server, so a
 *    restart still delivers the tombstones instead of silently keeping the ink;
 *  - [anchors] maps a semantic anchor key to the annotation id already published
 *    for it, so re-emits and server-restored ids keep the exact same identity
 *    instead of being re-derived and duplicated;
 *  - [createdAtMs]/[updatedAtMs] keep capture timestamps stable across restarts
 *    (an unchanged page is not re-dated, and [signature] is what decides
 *    "unchanged": content only, never timestamps);
 *  - [emitSeq], [queuedEmitSeq] and [committedEmitSeq] are three different
 *    promises: the snapshot handed to the bridge, the one the web app durably
 *    queued locally, and the one the server actually committed. Only the last one
 *    makes the device copy safe to delete, so a lost browser storage or a server
 *    switch cannot drop the only remaining unsent operation.
 */
internal data class InkPageMeta(
    val epoch: Long = 0,
    val createdAtMs: Long = 0,
    val updatedAtMs: Long = 0,
    val signature: String = "",
    val emitSeq: Long = 0,
    val queuedEmitSeq: Long = 0,
    val committedEmitSeq: Long = 0,
    val clearPending: Boolean = false,
    val anchors: Map<String, String> = emptyMap(),
) {
    /** True while a snapshot handed to the bridge is not yet server-committed. */
    val uncommitted: Boolean get() = emitSeq > committedEmitSeq && !clearPending || clearPending

    /** True when nothing about this page still needs delivery. */
    val settled: Boolean get() = emitSeq <= committedEmitSeq && !clearPending

    /** The web app durably queued [seq]; only sequences this shell emitted are accepted. */
    fun withQueued(seq: Long): InkPageMeta? =
        if (seq <= 0 || seq > emitSeq) null else copy(queuedEmitSeq = maxOf(queuedEmitSeq, seq))

    /** The server committed [seq]; only sequences this shell emitted are accepted. */
    fun withCommitted(seq: Long): InkPageMeta? {
        if (seq <= 0 || seq > emitSeq) return null
        val committed = maxOf(committedEmitSeq, seq)
        return copy(
            committedEmitSeq = committed,
            clearPending = if (committed >= emitSeq) false else clearPending,
        )
    }

    /** Explicit Clear: new ink identity, no carried-over anchors, and a durable clear intent. */
    fun cleared(): InkPageMeta = copy(
        // The clear reserves a snapshot slot: an acknowledgement of an *older*
        // sequence can never clear the intent, only a snapshot after the clear.
        emitSeq = emitSeq + 1,
        epoch = epoch + 1,
        createdAtMs = 0,
        updatedAtMs = 0,
        signature = "",
        clearPending = true,
        anchors = emptyMap(),
    )
}

internal object InkPageMetaCodec {

    const val VERSION = 2

    fun encode(meta: InkPageMeta): String {
        val anchors = JSONObject()
        for ((anchor, id) in meta.anchors) anchors.put(anchor, id)
        return JSONObject()
            .put("version", VERSION)
            .put("epoch", meta.epoch)
            .put("createdAtMs", meta.createdAtMs)
            .put("updatedAtMs", meta.updatedAtMs)
            .put("signature", meta.signature)
            .put("emitSeq", meta.emitSeq)
            .put("queuedEmitSeq", meta.queuedEmitSeq)
            .put("committedEmitSeq", meta.committedEmitSeq)
            .put("clearPending", meta.clearPending)
            .put("anchors", anchors)
            .toString()
    }

    /** Null when the file is unreadable or from an unsupported version; the caller stays conservative. */
    fun decode(raw: String): InkPageMeta? = try {
        val root = JSONObject(raw)
        if (root.optInt("version", -1) != VERSION) {
            null
        } else {
            val stored = root.optJSONObject("anchors")
            val anchors = LinkedHashMap<String, String>()
            if (stored != null) {
                for (anchor in stored.keys()) {
                    val id = stored.optString(anchor)
                    if (id.isNotEmpty()) anchors[anchor] = id
                }
            }
            InkPageMeta(
                epoch = root.optLong("epoch", 0L).coerceAtLeast(0L),
                createdAtMs = root.optLong("createdAtMs", 0L).coerceAtLeast(0L),
                updatedAtMs = root.optLong("updatedAtMs", 0L).coerceAtLeast(0L),
                signature = root.optString("signature"),
                emitSeq = root.optLong("emitSeq", 0L).coerceAtLeast(0L),
                queuedEmitSeq = root.optLong("queuedEmitSeq", 0L).coerceAtLeast(0L),
                committedEmitSeq = root.optLong("committedEmitSeq", 0L).coerceAtLeast(0L),
                clearPending = root.optBoolean("clearPending", false),
                anchors = anchors,
            )
        }
    } catch (e: Exception) {
        null
    }
}

/** Durable-metadata seam: the production writer uses [AtomicFile], tests inject a fake. */
internal interface InkMetaWriter {
    /** Stored metadata for one page; null when unreadable (never treated as clean). */
    fun read(name: String): InkPageMeta?

    /** Durably replace one page's metadata; throws on any failure. */
    fun write(name: String, meta: InkPageMeta)

    /** Page names whose delivery was never server-committed (unreadable metadata counts). */
    fun uncommitted(): List<String>
}

/**
 * Production [InkMetaWriter] over Android's [AtomicFile], with the same durability
 * rules as the page writer: explicit `fd.sync()` (Android 12+ `finishWrite`
 * swallows sync/rename failures) and a verified replacement. A failed write
 * throws, so [InkAnnotationSync] never reports a snapshot as handed over when the
 * device could not record it.
 */
internal class AtomicInkMetaWriter(private val dir: File) : InkMetaWriter {

    private fun file(name: String) = File(dir, "$name.json")

    private fun contentMatches(file: File, expected: ByteArray): Boolean {
        if (file.length() != expected.size.toLong()) return false
        return FileInputStream(file).use { input ->
            val buffer = ByteArray(8 * 1024)
            var offset = 0
            var matches = true
            while (matches && offset < expected.size) {
                val count = input.read(buffer, 0, minOf(buffer.size, expected.size - offset))
                if (count <= 0) {
                    matches = false
                } else {
                    for (index in 0 until count) {
                        if (buffer[index] != expected[offset + index]) {
                            matches = false
                            break
                        }
                    }
                    offset += count
                }
            }
            matches && input.read() == -1
        }
    }

    override fun read(name: String): InkPageMeta? {
        val base = file(name)
        val backup = File(dir, "${base.name}.bak")
        if (!base.exists() && !backup.exists()) return InkPageMeta()
        return try {
            InkPageMetaCodec.decode(AtomicFile(base).readFully().toString(Charsets.UTF_8))
        } catch (e: Exception) {
            null
        }
    }

    override fun write(name: String, meta: InkPageMeta) {
        dir.mkdirs()
        val base = file(name)
        val new = File(dir, "${base.name}.new")
        val backup = File(dir, "${base.name}.bak")
        val bytes = InkPageMetaCodec.encode(meta).toByteArray(Charsets.UTF_8)
        val atomic = AtomicFile(base)
        val stream = atomic.startWrite()
        try {
            stream.write(bytes)
            stream.fd.sync()
            atomic.finishWrite(stream)
            val verified = base.exists() && !new.exists() && !backup.exists() && contentMatches(base, bytes)
            if (!verified) throw IOException("AtomicFile replacement not verified for ${base.name}")
        } catch (e: Exception) {
            try {
                atomic.failWrite(stream)
            } catch (cleanup: Exception) {
                if (cleanup !== e) e.addSuppressed(cleanup)
            }
            throw e
        }
    }

    override fun uncommitted(): List<String> {
        val names = dir.list() ?: return emptyList()
        return names
            .filter { it.endsWith(".json") }
            .map { it.removeSuffix(".json") }
            .filter { read(it)?.settled != true }
            .sorted()
    }
}

internal object InkPageMetaStore {

    /** Filesystem-safe, collision-free metadata name for one page identity. */
    fun name(page: PageKey): String {
        val raw = listOf(page.document, page.revision, page.layout, page.page).joinToString("|")
        return MessageDigest.getInstance("SHA-256").digest(raw.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }
    }
}
