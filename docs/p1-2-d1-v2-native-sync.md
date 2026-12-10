# P1.2-D1 v2 — Native-authoritative annotation synchronization

**Status:** implemented on `p1/native-annotation-sync` (PR open, not merged). Remote sync is gated behind an experimental flag, **disabled by default**. Engineering decision: `NO_GO_REMOTE_SYNC_DISABLED` — see §10.

This document supersedes the client architecture of PR #15 (`p1/annotation-sync`, abandoned): PR #15 distributed durable state across Android and WebView and needed an increasingly complex cross-runtime acknowledgement protocol. v2 keeps **one** client-side source of truth: Android native. The WebView is exclusively an authenticated HTTP transport and UI layer; deleting all WebStorage cannot affect recoverability of unsynchronized ink.

## 1. Architecture and data ownership

| Owner | State |
|---|---|
| Android native (one SQLite DB per origin/account scope) | Original vector ink, stable annotation identities, page/layout identity, last acknowledged server sequences, pending immutable operations, tombstones, sync status, conflict state, restore validation, crash recovery |
| WebView (memory only) | In-flight request/response bytes, session-cookie HTTP relay, sync status display, explicit Retry button |
| PostgreSQL | Private `app.ink_annotations` rows, idempotent `app.ink_operations` log, per-annotation optimistic sequences, tombstones, owner-only FORCE RLS |

- Native store: `filesDir/ink-sync/<sha256(origin)>/<sha256(accountId)>/annotations.db` (SQLite via `android.database.sqlite`, WAL) — deliberately in an ISOLATED tree outside the legacy `ink/` logout-wipe tree, so experimental pending data survives enable → disable → logout. One database per scope = one authoritative local store; there is no second client-side copy anywhere. Legacy PageStore JSON files under `filesDir/ink/...` are only ever read (non-destructive import), never moved or deleted.
- Web relay: `apps/web/src/inkSyncTransport.ts` — relays only the two fixed endpoints (`POST /api/ink/operations`, `GET /api/ink/annotations` paged, chunked ≤160 KiB per transfer chunk) with the existing Better Auth session. No WebStorage/IndexedDB sync state, no retry state machine, no mirrored outbox. JS cannot choose URLs/methods/headers.
- Bridge: typed envelopes on the existing origin-restricted `window.lemmaInk` port (`InkMessages`): native→web `syncRequest{reqId,kind,body}` + `syncStatus`; web→native `syncResponse{reqId,ok,body}` + `syncRetry`. Every request/response carries a correlation id fenced to the session and page.

## 2. Storage decision (approach A) and transaction boundaries

Approach A was chosen for the **experimental** path: page vectors, sync metadata and frozen operations live in **one transactional SQLite store**, so there is no crash window between "ink durable" and "sync obligation durable" (the old approach-B gap between two AtomicFile writes is eliminated by construction). The capture engine (`InkView`/`Backend`/`CaptureSessions`) and its in-memory `Sheet` API are untouched. `ReaderInk` swaps the persistence backend (`PageStore`→`InkSyncStore`) **only when the web app sends `hello.syncEnabled=true`**; with the flag off (the default) the qualified P1.2-C `PageStore`/`AtomicPageWriter` path serves persistence unchanged and no `InkSyncStore` is ever opened — no SQLite file, no legacy migration, no coordinator, hence no remote requests, no restore and no sync-driven cleanup (see §8).

Schema (`InkSyncStore.SCHEMA`, version 1): `meta`, `pages(document_id,revision_id,layout_id,page_id, sheet_json, local_rev, sync_error, blocks_json)`, `annotations(annotation_id PK, page identity, anchor, base_seq, deleted, dirty, signature, frozen_signature, created_at_ms, state)`, `ops(op_id PK, req_id, annotation identity+page, kind, base_seq, request_json, frozen_signature, status, attempts, outcome, result_seq, reason, replayed, created_at_ms)`.

Each of these is exactly ONE SQLite transaction:

1. **Capture commit** (`commitPage`): lossless `SheetCodec` sheet + block map + local_rev+1, and per-anchor annotation upserts (fresh UUID for a new anchor; `dirty=1` when the content signature changed) + `sync_error` when the page cannot be expressed within limits.
2. **Clear** (`clearPage`): empty sheet + `local_rev+1` + every active annotation `deleted=1, dirty=1, signature=''` (blanked so an in-flight put's ack can never be mistaken for "tombstone is current").
3. **Op freeze** (`freezeOps`): inserts `pending` ops carrying the complete frozen request JSON.
4. **Ack apply** (`applyAck`): op outcome recorded + `base_seq` advanced only on `applied` + dirty cleared only when the frozen content is still current.
5. **Restore** (`applyRestore`): replace sheet + annotations + drop page ops, only when the page is clean and `local_rev` matches the fence captured when the fetch started.

Writes are enqueued on a single process-owned worker thread (same pattern as the old `PageStore`), so stylus input never blocks on disk I/O.

**Crash-window recovery matrix** (all verified on-device, see §7):

| Crash point | Recovery |
|---|---|
| after durable capture, before op freeze | sheet+annotations durable; next drain freezes ops from the stored sheet/blocks |
| after freeze, before send | op is `pending`; drain re-sends the identical `request_json` |
| after send, before ack | op `inflight`; `setEnabled` resets stale `inflight`→`pending` on restart; server replays recorded outcome if it committed |
| after ack, before persisting it | op still `pending` locally; resend replays the recorded outcome (never re-applies) |
| between Clear and sheet wipe | impossible: one transaction |
| corrupt/unreadable DB row | refused (`loadSheet`→null), never replaced with empty; original legacy files are never deleted |

**Migration:** on first open, legacy P1.2-C `PageStore` JSON files in the same scope dir are decoded, inserted in one transaction, re-read and verified; the original file is kept (never removed). Idempotent (existing page rows are skipped).

## 3. Durable state machine

Per annotation: `pending` (dirty, not submitted) → op `pending` (frozen) → op `inflight` (sent under `reqId`) → op `acked` with outcome `applied` (base_seq advances) / `stale`|`rejected` (annotation → `conflict`, both versions preserved, visible error, no auto-retry). `failed` after 5 transport attempts; explicit Retry resets it. Tombstoned (`deleted=1`) annotations never get a new op with the same id; new ink after Clear gets a fresh UUID (no resurrection). At most one **unresolved** (`pending`/`inflight`/`failed`) op per annotation: a dependent op (e.g. a delete after a put) is never frozen while an earlier op for the same annotation is unresolved — a put whose ACK was lost may already be committed remotely, so the unresolved op is replayed verbatim first and the dependent op is frozen only against the acknowledged base. A later edit stays dirty in `pages` and is frozen against the new base after the earlier op settles. A response missing/malformed acks for some in-flight ops sends those ops back to `pending` (replayed verbatim on the next drain) instead of stranding them in-flight.

## 4. Invariant coverage

| Invariant | Enforced by |
|---|---|
| I1 local durability | `commitPage` single transaction; WAL; verified reopen tests |
| I2 immutable operation | `ops.request_json` frozen before first send, resent verbatim |
| I3 idempotency | server `ink_operations` replay (recorded outcome), verified in PG tests + e2e |
| I4 correct commitment | `applyAck` advances `base_seq` only on `applied` |
| I5 concurrent edits | dirty survives ack when content changed; op never mutated in flight |
| I6 explicit deletion | `clearPage` transaction; delete deferred until the put's base is known |
| I7 no resurrection | tombstone-final server-side; fresh UUIDs after Clear; e2e assertion |
| I8 isolation | per-scope DB path; server RLS; e2e second-learner assertions |
| I9 conflict preservation | `conflict` state, no merge/rebase/last-write-wins |
| I10 complete restoration | whole-transfer validation, chunk reassembly, local-rev fence, clean-page-only |
| I11 lossless representation | `SheetCodec` locally (incl. ONYX source points), contract payloads exclude view-pixel `sourcePoint` |
| I12 WebView independence | zero durable web state; all recovery in SQLite |

## 5. Exact limits (mirrored in contracts, native codec, store and server CHECKs)

256 strokes/annotation, 4096 samples/stroke, 24 000 samples/annotation, 32 ops/batch, 128 KiB/annotation payload, 192 KiB/page snapshot, 1 MiB/request body, 160 KiB/restore chunk (≤64 chunks), 32 listed annotations per page (keyset-paginated until `nextAfter=null`), 5 transport attempts, 30 s request timeout. **Nothing is ever silently truncated**: an inexpressible page stays durable locally with a visible `sync_error` and no ops are frozen for it.

## 6. Conflict policy

Conservative optimistic concurrency (`baseSeq` must equal the row's `seq`). Stale/rejected → local state and the pending op with its failure evidence are preserved, remote intact, annotation marked `conflict`, visible error + Retry. No automatic merging, no prefix rebase, no last-write-wins, no invented ids. A retry resends the identical frozen op (the server replays the recorded refusal) or re-fetches remote state; it never silently authorizes overwriting newer remote content. Full conflict-resolution UX is out of scope; a visible unresolved conflict with both versions preserved is the MVP outcome.

## 7. Commands executed and test evidence

All on this branch; PostgreSQL 18.6 disposable instance (`TEST_DATABASE_URL`), BOOX Go 10.3 connected via ADB (`C1084226`).

- `pnpm --filter @lemma/contracts build && pnpm --filter @lemma/contracts test` → **27 passed** (12 ink contract tests).
- `TEST_DATABASE_URL=… pnpm --filter @lemma/server test` → **235 passed**, incl. `src/ink/ink.integration.test.ts` **21 passed** on real PostgreSQL (replay, fingerprint mismatch, stale/concurrent, RLS/ownership, tombstones, complete pagination, anchor validation). Two `runs/lifecycle` reconciliation tests flaked with 5 s timeouts under full-suite load on this box; they fail identically on unmodified `origin/main` here and pass in isolation — pre-existing environmental flake, not from this change.
- `pnpm --filter @lemma/web test` → **86 passed** (11 bridge + 4 transport relay tests incl. verbatim batch relay, full pagination, chunking, failure path).
- `./gradlew :reader:testDebugUnitTest` (also `-PonyxSdk=true`) → **112 passed** (codec, messages, scope isolation incl. `syncTreeIsIsolatedFromTheLegacyWipeTree`, coordinator state machine over an in-memory store double, incl. `lostAckThenRestartThenClearReplaysPutVerbatimThenDeletesOnAckedBase` and `responseMissingAnAckDoesNotStrandTheOpInFlight`). Executed locally (JDK 17) and green in Android CI.
- `./gradlew :reader:assembleDebug :reader:assembleDebugAndroidTest` (+ `-PonyxSdk=true`) → BUILD SUCCESSFUL; `:app:assembleDebug` SUCCESSFUL (lab untouched).
- On-device `am instrument` on the BOOX Go 10.3 (`C1084226`, baseline build, executed in the FINAL isolation round over ADB — the earlier corrective round added these tests but had no ADB and did NOT run them on hardware; that gap is now closed): `InkSyncStoreInstrumentedTest` **15 passed** over the REAL SQLite store (abandon/reopen crash simulation, legacy migration non-destructive + idempotent, corrupt-state refusal, freeze/send/ack crash windows, lost-ACK → restart → Clear → verbatim put replay → delete on acknowledged base, deferred delete, no-resurrection, restore fencing, empty-remote-page, scope isolation, oversized refusal, coordinator end-to-end); `ReaderInkIntegrationTest` **5 passed** (sync-enabled SQLite path + logout retention in the isolated `ink-sync` tree, default-off PageStore proof, flag-rollback+logout pending-data retention proof); `InkSyncIntegratedTest` capture/restore phases **OK**; `InkStageTouchTest` **7 passed** — no regressions. `AudioBridgeInstrumentedTest`/`NativeAudioCaptureInstrumentedTest` untouched by this round.
- Exact-head CI: Platform + Android workflows green on the final branch head (see PR #16).
- **Integrated recovery scenario** (real production path, `apps/server/ink-sync-e2e.driver.mts` + adb phases): device capture of synthetic strokes on two semantic blocks → simulated force-stop → restart → recovered frozen batch pulled via adb → POSTed to the real server (disposable PG, real migrations, real Better Auth sign-in) → first response dropped → identical re-POST returned `replayed` recorded outcomes with exactly one op-log row per op (applied once) → complete paged listing → pushed to a FRESH on-device scope → coordinator restore → **restored vector history matched byte for byte** → Clear → delete batch → server tombstones final (`deleted=true, payload=null`), replayed puts do not resurrect, fresh puts on tombstoned ids rejected, second learner sees nothing and its writes are rejected (RLS). Result: `UPLOAD PHASE OK`, `VERIFY-DELETE PHASE OK` (exit 0), disposable database dropped.

Mocks/synthetic: the coordinator JVM tests use an in-memory store double (the real SQLite store is covered on-device); the e2e transport leg device→server is bridged by adb file transfer of the exact bytes because the BOOX cannot reach a TLS origin from this environment; all other legs are production code. No physical pen input was used — pen-level checks remain `MANUAL_REQUIRED`.

## 8. Feature activation — hard default-off boundary

Activation chain: `VITE_INK_SYNC=true` at web build time (default off) → `DocumentView` starts the relay (`startInkSyncTransport`) and sends `hello.syncEnabled=true` → `ReaderInk.openScope(account, enableSync)` constructs the experimental path. The boundary is a single narrow seam in `ReaderInk`: a sealed `PagePersistence` interface with exactly two implementations.

- **Default off (`enableSync=false`, the shipped default):** `LegacyPagePersistence` wraps the qualified P1.2-C `PageStore(AtomicPageWriter(scopeDir))` — byte-identical local behavior to `main` (per-page AtomicFile JSON under `filesDir/ink/<sha256(origin)>/<sha256(account)>`). `InkSyncStore.open` is **never called**: no `annotations.db` is created, no legacy migration runs, no `InkSyncCoordinator` exists, so no `syncRequest` can be posted, no restore can be triggered, and `syncResponse`/`syncRetry` messages are inert no-ops. Sign-out wipes only the legacy `ink/` scope exactly as P1.2-C did — the experimental `ink-sync/` tree is outside that wipe tree, so experimental pending data survives enable → disable → logout.
- **Experimental on (`enableSync=true`):** the store is opened at `InkScope.syncAccountDir` (`filesDir/ink-sync/...`) with `legacyDir` = the legacy account dir for the non-destructive import. Leaving experimental mode (flag rollback, account/origin change, logout, destroy) disables and detaches the old coordinator immediately (`setEnabled(false)` + drop, also in `suspendAll`), and the transport is fenced on the current `syncEnabled` flag, so a queued coordinator task can never emit a `syncRequest` in default-off mode.
- **Experimental on (`enableSync=true`):** `SyncPagePersistence` wraps `InkSyncStore` (one SQLite DB per scope; legacy JSON files migrated non-destructively, originals kept) plus the coordinator. This switch happens only on an explicit flag from the web build, never silently; existing production data is never moved between engines behind the user's back.

Proof (default-off performs no remote annotation requests, restoration, synchronization-driven cleanup or experimental migration): `ReaderInkIntegrationTest.testDefaultOffUsesQualifiedPageStoreAndNeverSyncs` (executed on the BOOX) drives a full session with `syncEnabled=false` — stroke capture, restart-restore, Clear, sign-out — and first proves the bridge is really open (native posts reach the page), then asserts the per-page JSON file exists, `annotations.db` never exists, no `syncRequest`/`syncStatus` ever crosses the `window.lemmaInk` bridge, and logout wipes the legacy scope. Rollback proof: `testExperimentalPendingDataSurvivesFlagRollbackAndLogout` (executed on the BOOX) runs enable → capture+freeze (unresolved op durable in `ink-sync/`) → disable → off-mode activity → logout, and asserts no sync traffic after rollback, the legacy `ink/` scope is wiped, and the isolated `ink-sync/` store retains the sheet and the frozen op bytes verbatim. `InkScopeTest.syncTreeIsIsolatedFromTheLegacyWipeTree` (JVM) proves `wipeUnder(inkRoot, syncDir)` refuses. Web side: with `VITE_INK_SYNC` unset, `DocumentView` never subscribes the relay (`inkSyncTransport` tests cover the enabled path only). Enable the experimental path only in disposable qualification environments.

## 9. Residual limitations, activation blockers / manual checklist

### 9.1 Activation blockers (remote sync stays DISABLED until each is fixed and re-qualified)

Recorded from the PR #16 review; these defects are open **only behind** the proven default-off boundary above. None affects the default-off local application.

1. **Capture-trigger:** `ReaderInk` does not notify the coordinator after a durable capture commit; frozen ops are only drained on page-accept/retry, so fresh ink on the current page waits.
2. **Live restoration:** the coordinator applies a DB restore but only emits a status; it never updates or fences the visible `Sheet`, so subsequent strokes can overwrite restored remote ink.
3. **Remote refresh:** `pageNeedsRestore` never re-fetches previously acknowledged pages (including remote tombstones), and `pageIsClean` ignores `sync_error`; legacy-migrated local pages have no annotation rows and can be treated as clean — destructive restore of unreadable/unsupported/legacy-local data must be refused first.
4. **Transport cancellation:** `inkSyncTransport.relay` creates an `AbortController` but never passes its signal to the fetch; unsubscribe does not abort or fence a late response.
5. **Scope fencing / lifecycle:** partially addressed in the final isolation round — leaving experimental mode now disables+detaches the coordinator immediately (`suspendAll`/`openScope`) and the native transport is fenced on `syncEnabled`, and the experimental store lives in the isolated `ink-sync/` tree (regression: `testExperimentalPendingDataSurvivesFlagRollbackAndLogout`). Still open for the experimental path: the old store handle is not closed on scope replacement, worker posts go through the mutable bridge rather than a captured scope, and queued callbacks can target a new page/session. `DocumentView`'s relay effect must also fence on auth scope and document replacement with request timeouts.
6. **Evidence boundary:** `InkSyncIntegratedTest` uses direct store calls + `RecordingTransport`, and the adb e2e driver bridges the device→server leg by file transfer — useful split evidence, **not** the full production integrated path; no claim of complete integrated qualification is made from them. No physical pen input was used.

### 9.2 Manual checklist (unchanged)

- **BLOCKED in this environment:** the BOOX cannot open an HTTPS origin reachable from the test stack (LAN proxy unreachable from the device, host port bound to loopback), so the live device→server TCP leg of the integrated scenario was replayed byte-exactly through adb + the real server instead. A full live round-trip on-device remains for a session with proper TLS reachability.
- Physical pen/eraser/palm checks on the sync path: `MANUAL_REQUIRED` (no pen input used; all device input was synthetic MotionEvent/commitRaw).
- Conflict-resolution UX (choose local/remote) is not built; conflicts are visible and preserved.
- Restore is per-page on page-accept/retry, not a realtime feed; a page synced elsewhere won't appear until re-fetched.
- `MAX_OP_ATTEMPTS=5` then explicit retry; no background service (by design).
- Account deletion semantics: default-off sign-out wipes the legacy `ink/` scope exactly as P1.2-C; the experimental `ink-sync/` tree is never wiped by it (retention across flag rollback + logout). Account deletion semantics otherwise unchanged.

## 10. Engineering decision

Corrective round against the PR #16 review (default-off safety, CI, operation-dependency defect) is implemented on this branch: CI-blocking issues fixed (Prettier, TS4111 `DocumentView.tsx`, missing `InkAnnotationAckResponse` contract export, lint), the default-off boundary made hard (§8), and the dependent-operation defect fixed — an unresolved `pending`/`inflight`/`failed` op now blocks any dependent freeze (`InkSyncStore.hasOpenOp`), with the mandated lost-ACK scenario covered by `InkSyncCoordinatorTest.lostAckThenRestartThenClearReplaysPutVerbatimThenDeletesOnAckedBase` (JVM, CI-run) and `InkSyncStoreInstrumentedTest.testLostAckRestartClearReplaysPutVerbatimThenDeletesOnAckedBase` (real SQLite, on-device), plus `responseMissingAnAckDoesNotStrandTheOpInFlight` for malformed/missing acks.

Final isolation round (per the follow-up review on `9c60075`): experimental SQLite storage moved to the isolated `ink-sync/` tree outside the legacy `ink/` wipe tree (legacy import stays read-only; `InkScope.syncAccountDir`), leaving experimental mode disables+detaches the coordinator immediately and fences its transport, and the focused regression `testExperimentalPendingDataSurvivesFlagRollbackAndLogout` was executed on the BOOX proving enable → disable → logout preserves pending experimental bytes with zero sync traffic in off mode. Docs reconciled with `origin/main` (PR #17, P2 Learning Core spec — design only, no P2 work on this branch). Qualification claims corrected: the corrective-round instrumentation tests are now genuinely device-executed (§7); Android CI success alone is not on-device evidence.

Decision: `GO_FOR_MERGE_REMOTE_SYNC_DISABLED` — exact-head CI green and the default-off local application is the qualified P1.2-C path with a proven isolation boundary. Remote synchronization remains experimental and DISABLED by default: the activation blockers in §9.1, the live device↔server TLS leg and physical pen qualification remain open, so remote enablement is not qualified.

## 11. Production code footprint

Branch adds ~6 100 lines total (32 files, incl. tests/driver/docs). Production (non-test) additions: `packages/contracts/src/ink.ts` (221), server `ink/` (639) + `http/body.ts` (141) + migration (124), native `InkSyncStore.kt` (962), `InkSyncCoordinator.kt` (205), `InkAnnotationCodec.kt` (310), `InkMessages`/`ReaderInk` modifications (~200), web `inkSyncTransport.ts` (150) + bridge/api/UI modifications (~150). No new dependencies. One authoritative local store per scope. Persistence boundaries: exactly two (native SQLite; PostgreSQL) — no third copy exists in the WebView.

Commits: `b25b55c` (server foundation), `f080540` (native+web), `8643501` (e2e + fix).
