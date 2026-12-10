package org.lemma.app

import org.lemma.hardwarelab.PageKey

/**
 * Scope-bound annotation delivery ledger (P1.2-D1).
 *
 * One instance exists per (origin, account) scope. Everything that can be fenced
 * is fenced here, so a late worker, a delayed acknowledgement or an old page load
 * can never clear newer pending data:
 *
 *  - metadata is cached per page and written through [InkMetaWriter] with the
 *    *current* cached value, so a queued write cannot resurrect an older state;
 *  - [close] makes every later mutation a no-op, which is what happens on an
 *    account or origin switch;
 *  - unreadable metadata is tracked as uncertain and never treated as clean, so
 *    sign-out keeps the scope instead of deleting data it cannot reason about.
 *
 * Every transition is synchronized: the ledger is touched from the main thread and
 * from the writer executor, and the clear/new-capture path must not race an older
 * callback. Kept free of Android types so the fencing rules are unit-testable.
 */
internal class InkPageLedger(
    val origin: String,
    val accountId: String,
    private val writer: InkMetaWriter?,
) {

    /** Durable metadata sink of this scope (visible so sign-out can sweep it). */
    val sink: InkMetaWriter? get() = writer

    private val metas = HashMap<String, InkPageMeta>()
    private val uncertain = HashSet<String>()
    private val touched = HashSet<String>()
    private var closed = false

    val usable: Boolean get() = !closed

    /** Invalidates this ledger permanently (account or origin switch). */
    fun close() {
        closed = true
        metas.clear()
        uncertain.clear()
        touched.clear()
    }

    /** Current metadata of one page; unreadable storage is uncertain, never "clean". */
    @Synchronized
    fun meta(name: String): InkPageMeta {
        metas[name]?.let { return it }
        val stored = writer?.read(name)
        if (stored == null) uncertain.add(name)
        val value = stored ?: InkPageMeta()
        metas[name] = value
        return value
    }

    fun uncertain(name: String): Boolean = uncertain.contains(name)

    /** Local capture on this page: the scope must be preserved until it is committed. */
    @Synchronized
    fun localChange(name: String) {
        if (!closed) touched.add(name)
    }

    /** Explicit Clear: new identity plus a durable clear intent, before the page is saved. */
    @Synchronized
    fun clearedPage(name: String): InkPageMeta {
        val cleared = meta(name).cleared()
        if (!closed) {
            metas[name] = cleared
            touched.add(name)
        }
        return cleared
    }

    @Synchronized
    fun record(name: String, meta: InkPageMeta) {
        if (!closed) metas[name] = meta
    }

    /** The web app durably queued snapshot [seq]; false when the sequence is not ours. */
    @Synchronized
    fun queued(name: String, seq: Long): Boolean {
        if (closed) return false
        val next = meta(name).withQueued(seq) ?: return false
        metas[name] = next
        return true
    }

    /** The server committed snapshot [seq]; false when the sequence is not ours. */
    @Synchronized
    fun committed(name: String, seq: Long): Boolean {
        if (closed) return false
        val next = meta(name).withCommitted(seq) ?: return false
        metas[name] = next
        return true
    }

    /** True when this page still owes the server a snapshot, a Clear or a re-read. */
    fun owesServer(name: String): Boolean {
        if (uncertain.contains(name)) return true
        val meta = meta(name)
        return meta.clearPending || meta.emitSeq > meta.committedEmitSeq
    }

    /**
     * Sign-out keeps the whole scope unless every page is settled: local ink, a
     * pending Clear, an uncommitted snapshot, unreadable metadata or any page file
     * the metadata does not cover all count as work in progress.
     */
    fun retainOnLogout(deep: Boolean = true): Boolean {
        if (touched.isNotEmpty() || uncertain.isNotEmpty()) return true
        if (metas.values.any { it.clearPending || it.emitSeq > it.committedEmitSeq }) return true
        return deep && writer?.uncommitted()?.isNotEmpty() == true
    }

    /**
     * Durably records the current cached metadata of one page. Writing the current
     * value (not a captured snapshot) is what keeps a late worker from overwriting a
     * newer generation. Returns false when the write failed or the scope is closed.
     */
    @Synchronized
    fun persist(name: String): Boolean {
        if (closed) return false
        val value = metas[name] ?: return true
        val target = writer ?: return true
        return try {
            target.write(name, value)
            uncertain.remove(name)
            true
        } catch (e: Exception) {
            false
        }
    }
}

/**
 * Ordered, identified restore transfer (P1.2-D1).
 *
 * A complete page is never inferred from a shorter transfer: chunks carry one
 * transfer id and their position, and the page is applied only when every chunk
 * arrived, in order, for the same page identity. A dropped, reordered or partial
 * transfer is refused instead of applied as a page that lost annotations.
 */
internal class InkRestoreTransfer {

    sealed interface Result {
        data class Pending(val transfer: String, val received: Int, val of: Int) : Result
        data class Complete(val transfer: String, val docs: List<InkMessages.RestoreDoc>) : Result
        data class Rejected(val reason: String) : Result
    }

    private var page: PageKey? = null
    private var transfer: String? = null
    private var of = 0
    private var received = 0
    private val docs = mutableListOf<InkMessages.RestoreDoc>()

    fun reset() {
        page = null
        transfer = null
        of = 0
        received = 0
        docs.clear()
    }

    fun offer(
        page: PageKey,
        transfer: String,
        index: Int,
        of: Int,
        chunk: List<InkMessages.RestoreDoc>,
    ): Result {
        if (transfer.isBlank()) return Result.Rejected("restore transfer has no identifier")
        if (of < 1 || of > MAX_CHUNKS) {
            return Result.Rejected("restore transfer declares $of chunks (limit $MAX_CHUNKS)")
        }
        if (index < 1 || index > of) {
            return Result.Rejected("restore chunk $index is outside 1..$of")
        }
        if (this.transfer != transfer || this.page != page) {
            reset()
            this.transfer = transfer
            this.page = page
            this.of = of
        }
        if (this.received > 0 && this.of != of) {
            val declared = this.of
            reset()
            return Result.Rejected("restore transfer changed its chunk count from $declared to $of")
        }
        if (index != received + 1) {
            val expected = received + 1
            reset()
            return Result.Rejected("restore chunk $index arrived out of order (expected $expected)")
        }
        docs += chunk
        received = index
        if (received < of) return Result.Pending(transfer, received, of)
        val complete = docs.toList()
        reset()
        return Result.Complete(transfer, complete)
    }

    companion object {
        /** One page snapshot is at most 192 KiB, so a page can never need many chunks. */
        const val MAX_CHUNKS = 32
    }
}
