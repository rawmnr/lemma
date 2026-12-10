# P1.2-D1 — Annotation persistence and synchronization

Status: `P1_2_D1_SOFTWARE_READY` on `p1/annotation-sync`. Software-qualified only;
physical pen qualification of the capture path stays with P1.2-C, and the
on-device flow of this increment is automated instrumentation, not a maintainer
pen session (see [Manual qualification](#manual-qualification-checklist)).

## Goal

Make native ink annotations durable, server-backed and offline-capable without
changing the capture engine or the reader geometry. P1.2-C already persisted each
page sheet on the device; this increment adds a private server copy and a durable
synchronization protocol on top of the same local capture source.

The single rule that shapes every decision below: **a snapshot the client could
not fully express is never sent, and an operation the server refused is never
reported as applied.** Losing ink is worse than refusing a write.

## Annotation contract (version 1)

`packages/contracts/src/ink.ts` is the single contract, shared by the server, the
web app and (by mirroring) the Android shell.

An **annotation** is one independently versioned ink unit on one page of one
immutable document revision. Identity is
(owner, document, revision, layout, page, annotation id): the id is
client-generated and stable, and can never be read or written under another
owner, document, revision, layout or page.

The native shell derives a fresh id from
`lemma-ink|1|origin|account|document|revision|layout|page|anchor|epoch`, but it
keeps the id it already published (or the id the server restored) in per-page
metadata, so re-emits and restored server ids keep the exact same identity. An
explicit Clear bumps the **epoch**: ink drawn afterwards is a new annotation, so
a tombstoned identity is never resurrected. The server refuses a `put` against a
tombstone for the same reason.

The payload preserves what the capture engine recorded:

- the ordered stroke history with every vector sample (page-normalized `x`,`y`),
- the pen/eraser tool per stroke,
- `timeMs` (ms from the stroke's first sample) and `pressure` when the digitizer
  provided them (both nullable, never invented),
- each stroke's `order`, its position in the page's stroke history, so a restore
  replays strokes in the recorded sequence even when they are split across
  annotations (erasing is order-dependent),
- the semantic anchor: one block id, or the page itself,
- capture timestamps: `createdAtMs` is bound to the annotation identity and the
  server keeps the earliest one it has seen, `updatedAtMs` advances only when the
  content actually changed.

An anchor whose ink was fully erased stays an **empty-strokes payload**, never a
missing annotation: a snapshot that merely omitted it would read as an explicit
deletion.

ONYX view-pixel `sourcePoint`s are deliberately not synchronized: they are
layout-relative and would relocate ink on another layout. Eraser operations are
ordinary strokes in the ordered history, so a restoring client replays the same
history through the same deterministic erase rule instead of trusting a second,
divergent erase model.

### Bounds (one alignment, four layers)

| Limit                        | Value                   | Enforced by                              |
| ---------------------------- | ----------------------- | ---------------------------------------- |
| strokes per annotation       | 256                     | contract, server, native builder         |
| samples per stroke           | 4096                    | contract, server, native builder         |
| samples per annotation       | 24 000                  | contract, server, native builder         |
| bytes per annotation payload | 128 KiB                 | contract, native builder, DB CHECK       |
| whole-page snapshot          | 192 KiB                 | contract, native builder, bridge message |
| restore chunk                | 160 KiB, 16 annotations | contract, web chunker, native envelope   |
| operation batch              | 1 MiB, 32 operations    | contract, server (before JSON parsing)   |
| listed annotations per read  | 32                      | contract, server, client paging          |

Every one of these is a **hard failure, never a truncation**. The native builder
returns a refusal (surfaced to the learner and logged) instead of clipping
strokes or samples, and the web app rejects an unencodable payload instead of
queueing a lossy one. A clipped snapshot would read as a partial page, and a
partial page is a deletion.

### Operations

Synchronization is an idempotent operation log, not a realtime protocol:

- `put` carries the latest full snapshot of one annotation;
- `delete` is an explicit tombstone of one annotation.

Each operation carries a client-generated `opId` and a `baseSeq` — the server
sequence the client last acknowledged, `0` for "never synchronized". The server
applies an operation only when `baseSeq` equals the row's current `seq`, and every
applied operation increments that sequence by exactly one.

Acknowledgements are the server's verdicts, never a client-side interpretation:
`outcome` is `applied`, `stale` or `rejected`, plus `replayed` and the recorded
`annotationId`. The server fingerprints the canonical request (SHA-256 over the
whole operation), stores it with the operation log row, and:

- a repeated `opId` with the same fingerprint is answered with its **original
  outcome and sequence** (`replayed: true`) and changes nothing;
- a repeated `opId` with different content is `rejected` and changes nothing;
- a `stale` (older `baseSeq`) or `rejected` operation is stored as such, so a
  lost acknowledgement can never turn a refusal into a success on replay.

The web app keys on `outcome`, so `replayed: true` with `outcome: "stale"` stays a
refusal.

## Persistence

Migration `apps/server/migrations/0010_ink_annotations.sql`:

- `app.ink_annotations` — one row per annotation identity, `seq`/`version`,
  `payload jsonb`, `deleted`, `deleted_at_ms`, timestamps. Composite foreign keys
  pin `(document_id, owner_id)` to `app.documents` and `(revision_id, owner_id)`
  to `app.document_revisions` (adding the missing `(id, owner_id)` unique key),
  so an annotation can only reference this owner's immutable published revision.
  CHECK constraints bound the layout/page identity shape, the payload size
  (`octet_length(payload::text) <= 163840`) and the tombstone invariant
  (`deleted` ⇔ `payload IS NULL`).
- `app.ink_operations` — the idempotency log keyed by `(owner_id, op_id)` with the
  fingerprint of the request and the acknowledgement it produced (`outcome`,
  `result_seq`, `reason`). The row is claimed before the ink is applied, so a
  repeated op is answered from the log and a concurrent repeat serializes on the
  unique key instead of applying twice.
- Owner-only `FORCE ROW LEVEL SECURITY` on both tables (admin isolation included),
  explicit per-table grants, `DELETE` granted to nobody.

Server-side validation on every operation: authenticated session, account not
disabled (`lockUserBanned`), document/revision ownership (composite identity, not
a bare foreign key), a **semantic block anchor checked against the immutable
revision AST** (`app.document_revisions.ast->blocks`), the annotation id bound to
its page identity, the payload against the shared contract, and optimistic
concurrency through `baseSeq`. Request bodies are bounded (1 MiB) and read with a
deadline **before** JSON parsing, so an oversized body is `413 REQUEST_TOO_LARGE`
rather than a parse error over unbounded memory.

## Synchronization

### Native shell (capture source)

`apps/android/reader` still owns capture and local durability; nothing was added
to the ink path.

- A page is reported to the web app only after `PageStore` confirms **that exact
  revision** is durable. A queued write is not a durable write.
- Per-page metadata (`InkPageMetaStore`: epoch, `createdAtMs`, `updatedAtMs`,
  content signature, `emitSeq`, `ackedEmitSeq`, anchor → annotation id) is written
  with the same durability rules as page files (explicit `fd.sync()`, verified
  replacement, throws on failure) **before** the snapshot is handed over, so a
  restart resends the same snapshot instead of inventing a second identity.
- Every snapshot carries `complete` and a monotonic `emitSeq`; the web app answers
  `synced{emitSeq}` once it is durably queued, and only that acknowledgement
  advances `ackedEmitSeq`.
- A snapshot whose bridge message was dropped (channel not opened yet), or that a
  process kill interrupted, is re-emitted when the page is opened again: the page
  is already durable, so re-emitting cannot invent ink, and unchanged content is a
  no-op for the outbox.
- Storage failures are explicit: the emit is skipped, the learner sees an error,
  and the page stays dirty for the next submit. A metadata write failure also
  skips the emit rather than sending state the device could not record.
- Sign-out clears local ink **only when this account has nothing left to
  synchronize** (no local changes, no unconfirmed snapshot, no metadata marker).
  Otherwise the account scope stays on disk, isolated under
  `ink/<sha256(origin)>/<sha256(account)>`, and a later sign-in of the same account
  delivers it. It is never read or sent under another identity.

### Durable handoff: queued is not committed

Three promises are tracked separately, per page, in native metadata: the snapshot
handed to the bridge, the one the web app durably queued (`synced`), and the one
the _server_ committed (`committed`, only when every operation derived from that
snapshot was applied or tombstoned). Sign-out deletes the device copy only when
every page in the scope is server-committed; anything queued, cleared-but-unsent,
locally captured or _unreadable_ keeps the whole scope. Unreadable metadata is
never treated as clean, and a metadata write failure skips delivery instead of
reporting a snapshot the device did not record.

The web outbox is mirrored into that same origin/account scope (`outbox.json`) on
every change and re-imported when browser storage is missing, so a server switch
(which clears WebStorage) cannot destroy the only unsent operation; imports only
add work and never overwrite newer local state. A local queue write therefore
survives storage loss, and a lost Clear snapshot is re-emitted after a restart
from the durable clear intent.

### Per-page fencing and clear recovery

Delivery state is per page, not per controller: one durable watcher per page (a
save of page B never cancels page A's), a scope-bound ledger that is closed on
account or origin switch so late workers, late page loads and delayed
acknowledgements become no-ops, and metadata writes that persist the _current_
cached state so a queued write cannot resurrect an older generation. The shell
re-emits a page on load whenever it owes the server something, including an empty
page whose Clear tombstones never arrived, and the web app answers `committed`
only for the snapshot it actually converged.

### Web app (durable outbox and network)

`apps/web/src/annotationSync.ts` — a durable, account-scoped outbox in
`localStorage` under one key (`lemma-ink-annotations:v2`), with every record bound
to its owning account.

- **Immutable operations.** The complete operation (op id, annotation id,
  `baseSeq`, payload) is persisted before its first send and resent byte for byte
  with the same op id. A lost acknowledgement is a replay, not a new write.
- **Serialized and fenced.** One drain per account; an acknowledgement is applied
  only to the record holding that exact in-flight operation (op id and annotation
  id), and the recorded outcome is authoritative.
- **Edits during an in-flight request survive.** The desired state is separate
  from the in-flight operation; the drain loops until no work remains (bounded per
  round, resumable), so ink committed while a request was open is sent next.
- **Exact-prefix rebase only.** A retry rebases onto the current server sequence
  only when every server stroke appears identically (id, tool, order, and each
  sample's coordinates, time and pressure) at the same index in the local history,
  and the local capture time is not newer than the server's. Otherwise both states
  are preserved (`remote` copy kept), the record is `failed` with a visible
  message, and nothing is overwritten. Conservative refusal over merge.
- **No inference from partial state.** A snapshot marked `complete: false` never
  deletes anything; tombstones come only from a complete snapshot that no longer
  contains a locally-known native annotation (an explicit Clear, which is a new
  epoch on the device).
- **Restoration is paged and chunked.** The client reads one page identity with a
  keyset cursor until `nextAfter` is null (never a silently short first page),
  records what it read as already-synchronized, and hands it to native in chunks
  that fit one bridge message, the last one flagged `last`. Native applies the page
  atomically only when the final chunk arrives and the sheet is empty; an invalid
  chunk is refused whole and reported.
- **Errors are visible.** A storage (quota) failure raises `InkStorageError`, the
  reader shows it, and no `synced` acknowledgement is sent for a snapshot the
  device could not queue. Revoked sessions block instead of retrying under another
  identity.
- **Reload after awaits.** Every asynchronous completion re-reads the current
  records and the current authenticated scope before writing, so a stale snapshot
  is never written back over newer state, and asynchronous work is fenced by the
  account generation.
- Restoration and pending work are retried on `online` and by an explicit
  **Retry ink sync** action (which also retries a restore that failed offline).

Clear ink stays explicit: the cleared sheet is a complete, empty page snapshot
plus a new device epoch, which the outbox turns into tombstones for the
annotations this client holds. Tutor conversations are untouched and independent
of annotation lifecycle.

## Verification record (this branch)

Automated, deterministic (all commands run in this session):

- `packages/contracts` — 27 tests: payload versioning, sample bounds and
  finiteness, duplicate stroke ids, tool enum, byte ceilings, empty-strokes
  payloads, the operation union, the `applied|stale|rejected` + `replayed`
  acknowledgement and the page listing cursor.
- `apps/server` — 21 ink integration tests against **real PostgreSQL** (throwaway
  database and roles, reviewed migrations 0001–0007 + 0010): first put and update
  at the acknowledged sequence, replay answered from the log, reused op id with
  different content refused, a recorded refusal replayed as that refusal,
  malformed geometry rejected at the boundary, oversized body rejected before
  parsing, several independent annotations with complete paging, AST block-anchor
  validation, foreign revision rejected, id relocation rejected, tombstone
  convergence, no resurrection, cross-owner isolation, disabled account, read-path
  guards, **the shared native fixture applied and read back byte for byte on a
  fresh client**, and capture time preserved against a later writer. Whole server
  suite: 235 tests, of which one pre-existing run-lifecycle timing test
  (`advances disabled-owner reconciliation past over 25 settled runs`) flaked once
  under full-suite load and passes twice in isolation; nothing in this increment
  touches that code path.
- `apps/web` — 107 vitest tests, 22 of them for the outbox: immutable operation
  persisted before sending, restart recovery, lost acknowledgement (applied /
  stale / rejected), reused id, edits during an in-flight request, concurrent
  drains, storage failure (no `synced`), incomplete snapshot never deleting,
  stable timestamps, account isolation, revocation, resurrection refusal, paged
  restore and chunking, deletion of restored ink, exact-prefix rebase in both
  directions, remote-delete refusal, restore retry, scope separation, status
  summary, and **the shared native fixture drained as immutable operations with
  nothing resent on a second drain**.
- `apps/android` — `:reader:testDebugUnitTest` 21 annotation tests (of 112 reader
  JVM tests): semantic anchoring, preserved samples/time/pressure, stable
  anchor/page/epoch identity, empty page as a complete empty snapshot, published
  ids reused and emptied anchors kept as empty payloads, stable capture timestamps
  with `updatedAtMs` advancing only on change, refusals for oversized groups,
  samples, page cardinality and bridge budget (no truncation anywhere), erase-rule
  replay, strict restore (invalid stroke, duplicates, empty), chunked restore
  envelope, `synced` envelope, metadata codec round trip, page-name scoping, and
  **the shared fixture reproduced by the shell encoder**.
- The fixture itself is checked in at `fixtures/ink/native-annotation-payload.json`
  and is the same file all three tiers read: the native test proves the encoder
  still produces it, the server test posts it and restores it byte for byte on a
  fresh client, the web test drains it through the outbox. That is the
  native → durable outbox → PostgreSQL → fresh-client path, on synthetic ink,
  without a human.
- ADB-driven on the connected physical BOOX Go 10.3 (`C1084226`, `Go103`,
  firmware `2026-05-19_22-31_4.2-rel_0519_c76f35cef`): 24
  `:reader:connectedDebugAndroidTest` tests pass, including a new
  `testNativeSnapshotReachesTheChannelAndTheAcknowledgementIsRecorded` that drives
  a synthetic stroke through the real capture path, waits for the durable
  confirmation, asserts the `annotations` envelope (`complete`, `emitSeq`,
  anchor, vectors) arriving in a real WebView page, asserts the metadata file
  records the page's `synced` acknowledgement, and asserts that sign-out then wipes
  the acknowledged scope. The existing P1.2-C surface (touch routing, coordinate
  transforms, persistence across navigation and simulated process restart,
  origin/account isolation, explicit Clear, origin restriction) still passes, with
  the logout semantics updated to "preserve what is not yet synchronized".

Post-review corrective round (client data-loss paths):

- 10 new device-free fence tests (`InkPageLedgerTest`): the three promises
  (handed over / queued / committed), rejected future and zero sequences, a Clear
  intent that is durable before the page is saved, sign-out retention for queued,
  unreadable and locally captured state, a closed scope ignoring late workers and
  delayed acknowledgements, current-state persistence, failed metadata writes and
  origin/account isolation, plus restore-transfer assembly (in-order completion,
  a chunk-count change, an early chunk, bounds, and an empty page transfer).
- 8 new web regressions: local handoff versus server commitment, a page staying
  uncommitted while one annotation is unsent, recovery after browser storage is
  wiped by a server switch (same operation id, other account refused), imports
  never overwriting newer state, reverting to the acknowledged content, a drain
  stopping on logout with its delayed acknowledgement ignored and the retry
  replaying the same id, a restore completing after an account switch writing
  nothing, and an unreadable queue being refused instead of overwritten.
- One new **integrated recovery slice** against real PostgreSQL
  (`apps/server/src/ink/ink.client-recovery.integration.test.ts`): the real web
  outbox module, the real HTTP surface and real rows — offline capture, server
  switch with browser storage gone, re-import from the device mirror, reconnect,
  acknowledgement, and a fresh client restoring the native fixture's vectors byte
  for byte. Only the native capture is synthetic; no tier is stubbed.
- Device: `ReaderInkIntegrationTest` now also proves that a _queued_ snapshot does
  not authorize deletion while a server `committed` marker does, that a Clear
  whose bridge message was lost is re-emitted as an empty snapshot after a process
  restart while the other page keeps its ink, that a delayed acknowledgement from
  a previous account is ignored, and that an incomplete restore transfer is
  refused instead of applied.

Also verified: `assembleDebug` + `assembleDebugAndroidTest` for the baseline and
`-PonyxSdk=true` variants, `npx vite build` for the web app, `tsc --noEmit` for web
and server, and `eslint` clean on `apps/web/src`, `apps/server/src` and
`packages/contracts/src`. Prettier is clean on every file this branch touches
(`--end-of-line crlf`, because this checkout is CRLF; the repository-wide
`format:check` also flags untouched files on a Windows checkout).

Not claimed: physical pen input for this increment (the automated on-device checks
drive synthetic strokes through the real capture path and the real WebView
channel), real network conditions beyond the local stack, multi-device concurrent
editing beyond the stale/conflict paths above, and the manual panel-refresh and
palm-rejection checks below.

## Manual qualification checklist

To be completed by the maintainer in a later session with the device connected.
Automation must never substitute for this list.

1. [ ] `MANUAL_REQUIRED` — Draw two strokes on two different blocks and one in the
       margin of a lesson page; expect three annotations on that page (two block
       anchors, one page anchor), a brief `Ink pending (N)` and then no pending
       indicator. Confirm in the server with
       `select id, layout_id, page_id, seq, deleted from app.ink_annotations where owner_id = '<id>'`.
2. [ ] `MANUAL_REQUIRED` — Enable airplane mode, draw, force-stop the app, relaunch,
       disable airplane mode: expect the ink restored locally and the pending
       annotations acknowledged without duplicate strokes.
3. [ ] `MANUAL_REQUIRED` — Press **Clear ink** (2 steps): expect the ink gone on the
       device and the page's annotations tombstoned on the server (`deleted = true`),
       with the tutor conversations on that lesson untouched. Draw again on the same
       block afterwards: expect a _new_ annotation id, never the deleted one.
4. [ ] `MANUAL_REQUIRED` — Sign out with unsynchronized ink (airplane mode), sign in
       as a second learner, open the same lesson: expect no ink from the first
       account, and after signing back in as the first learner expect the pending ink
       still there and then synchronized.
5. [ ] `MANUAL_REQUIRED` — Confirm a fresh authorized client restores the
       acknowledged annotations of a page it has never opened on that device.
6. [ ] `MANUAL_REQUIRED` — Physical eraser (if the stylus provides one) and palm
       rejection: strokes and eraser operations synchronize as recorded, without
       relocating ink.
7. [ ] `MANUAL_REQUIRED` — Draw while the network is slow (or the server is
       stopped) and keep drawing: capture must stay responsive, the status line must
       report the pending work, and the ink must arrive in one piece after recovery.

## Boundaries

No CRDT, no WebSocket or realtime protocol, no new service, no handwriting
recognition, vision inference, OCR or P2 work. The capture engine, the reader
geometry, Ask and native audio are unchanged: the native additions are one payload
builder, one metadata file per page, two typed envelopes plus one acknowledgement
envelope, and the controller wiring. No generic JavaScript bridge was introduced.
Raw audio is untouched and still never persisted.
