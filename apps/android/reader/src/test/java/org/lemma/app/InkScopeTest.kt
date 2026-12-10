package org.lemma.app

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class InkScopeTest {

    @get:Rule
    val temp = TemporaryFolder()

    @Test
    fun accountDirIsScopedByOriginAndAccount() {
        val filesDir = temp.newFolder("files")
        val o1 = InkScope.originDir(filesDir, "https://a.example")
        val a1 = InkScope.accountDir(filesDir, "https://a.example", "user-1")
        val a2 = InkScope.accountDir(filesDir, "https://a.example", "user-2")
        val b1 = InkScope.accountDir(filesDir, "https://b.example:8443", "user-1")
        assertTrue(a1.path.startsWith(File(filesDir, "ink").path))
        assertEquals(o1, a1.parentFile)
        assertNotEquals(a1, a2) // account isolation
        assertNotEquals(a1, b1) // origin isolation
        // hashed directory names, 64 hex chars, never the raw strings
        for (dir in listOf(a1, a2, b1)) {
            assertTrue(dir.name.matches(Regex("[0-9a-f]{64}")))
            assertTrue(dir.parentFile.name.matches(Regex("[0-9a-f]{64}")))
        }
        assertNotEquals(a1.parentFile, b1.parentFile)
    }

    @Test
    fun wipeUnderOnlyDeletesInsideTheInkRoot() {
        val filesDir = temp.newFolder("files2")
        val root = InkScope.inkRoot(filesDir)
        val account = InkScope.accountDir(filesDir, "https://a.example", "user-1")
        account.mkdirs()
        File(account, "doc_rev_layout_page.json").writeText("{}")
        assertTrue(InkScope.wipeUnder(root, account))
        assertFalse(account.exists())
        // the root itself is refused
        assertFalse(InkScope.wipeUnder(root, root))
        // anything outside the root is refused, even if it exists
        val outside = temp.newFolder("outside")
        File(outside, "keep.txt").writeText("x")
        assertFalse(InkScope.wipeUnder(root, outside))
        assertTrue(File(outside, "keep.txt").exists())
        // non-existent inside-root path is a no-op success
        assertTrue(InkScope.wipeUnder(root, File(root, "nope")))
    }

    @Test
    fun syncTreeIsIsolatedFromTheLegacyWipeTree() {
        val filesDir = temp.newFolder("files3")
        val legacy = InkScope.accountDir(filesDir, "https://a.example", "user-1")
        val sync = InkScope.syncAccountDir(filesDir, "https://a.example", "user-1")
        // same origin/account scoping, hashed names
        assertNotEquals(legacy, sync)
        assertTrue(sync.name.matches(Regex("[0-9a-f]{64}")))
        // the sync tree lives OUTSIDE the legacy ink root...
        assertFalse(sync.canonicalFile.toPath().startsWith(InkScope.inkRoot(filesDir).canonicalFile.toPath()))
        // ...so the qualified P1.2-C logout wipe can never delete it
        sync.mkdirs()
        File(sync, "annotations.db").writeText("pending-bytes")
        assertFalse("wipeUnder must refuse the sync tree", InkScope.wipeUnder(InkScope.inkRoot(filesDir), sync))
        assertTrue(File(sync, "annotations.db").exists())
        // and origin/account isolation holds there too
        assertNotEquals(sync, InkScope.syncAccountDir(filesDir, "https://a.example", "user-2"))
        assertNotEquals(sync, InkScope.syncAccountDir(filesDir, "https://b.example", "user-1"))
    }
}
