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
     * Experimental P1.2-D1 v2 sync-store root: `filesDir/ink-sync/<sha256(origin)>/<sha256(accountId)>/`.
     * Deliberately OUTSIDE the legacy `ink/` tree, so the qualified P1.2-C logout
     * wipe ([wipeUnder] over [inkRoot]) can never delete the experimental
     * `annotations.db` — pending experimental data survives enable → disable →
     * logout. Legacy PageStore files under [accountDir] are only ever READ
     * (non-destructive import), never moved or deleted.
     */
    fun syncRoot(filesDir: File): File = File(filesDir, "ink-sync")

    fun syncOriginDir(filesDir: File, origin: String): File =
        File(syncRoot(filesDir), sha256(origin))

    fun syncAccountDir(filesDir: File, origin: String, accountId: String): File =
        File(syncOriginDir(filesDir, origin), sha256(accountId))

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
