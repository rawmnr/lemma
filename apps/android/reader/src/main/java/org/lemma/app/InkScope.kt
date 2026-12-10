package org.lemma.app

import java.io.File
import java.security.MessageDigest

/**
 * Local ink persistence scope. Sheets live under
 * `filesDir/ink/<sha256(origin)>/<sha256(accountId)>/`, so strokes are
 * isolated per server origin and per learner account: a server switch or
 * account switch can never expose another scope's files, and the raw
 * origin/account strings never appear as directory names.
 */
internal object InkScope {

    fun inkRoot(filesDir: File): File = File(filesDir, "ink")

    fun originDir(filesDir: File, origin: String): File =
        File(inkRoot(filesDir), sha256(origin))

    fun accountDir(filesDir: File, origin: String, accountId: String): File =
        File(originDir(filesDir, origin), sha256(accountId))

    /**
     * Annotation identity/delivery metadata for one account scope. It sits beside
     * the page files (same scope, same wipe) but in its own directory, so page
     * reads and writes never see it.
     */
    fun metaDir(filesDir: File, origin: String, accountId: String): File =
        File(accountDir(filesDir, origin, accountId), "meta")

    /**
     * Mirror of the web outbox for one account. It lives in the same origin/account
     * scope as the ink, so losing browser storage (a server switch, eviction) cannot
     * destroy the only unsent operation, and it can never be read by another identity.
     */
    fun outboxFile(filesDir: File, origin: String, accountId: String): File =
        File(accountDir(filesDir, origin, accountId), "outbox.json")

    private fun sha256(value: String): String =
        MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }

    /**
     * Deletes [dir] recursively, but only when it is inside [root] (canonical-path
     * check). Returns false and deletes nothing otherwise.
     */
    fun wipeUnder(root: File, dir: File): Boolean {
        val rootPath = root.canonicalFile.toPath()
        val dirPath = dir.canonicalFile.toPath()
        if (!dirPath.startsWith(rootPath) || dirPath == rootPath) return false
        if (!dir.exists()) return true
        var ok = true
        dir.walkBottomUp().forEach { file ->
            if (!file.delete()) ok = false
        }
        return ok
    }
}
