package org.lemma.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ServerConfigTest {

    private class MemoryStore : StringStore {
        var value: String? = null
        override fun get(): String? = value
        override fun put(value: String?) {
            this.value = value
        }
    }

    @Test
    fun `setServerUrl persists only normalized https origins`() {
        val store = MemoryStore()
        val config = ServerConfig(store)
        assertNull(config.getServerUrl())
        assertEquals("https://lemma.example.org", config.setServerUrl(" https://lemma.example.org/ "))
        assertEquals("https://lemma.example.org", config.getServerUrl())
    }

    @Test
    fun `setServerUrl rejects invalid input without touching the stored value`() {
        val store = MemoryStore()
        val config = ServerConfig(store)
        config.setServerUrl("https://lemma.example.org")
        assertNull(config.setServerUrl("http://insecure.example.org"))
        assertEquals("https://lemma.example.org", config.getServerUrl())
    }

    @Test
    fun `clear removes the setting`() {
        val store = MemoryStore()
        val config = ServerConfig(store)
        config.setServerUrl("https://lemma.example.org")
        config.clear()
        assertNull(config.getServerUrl())
    }
}
