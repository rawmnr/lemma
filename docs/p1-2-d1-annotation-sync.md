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

## Annotation contract (version 1)

`packages/contracts/src/ink.ts` is the single contract, shared by the server, the
web app and (by mirroring) the Android shell.

An **annotation** is one independently versioned ink unit on one page of one
immutable document revision. Identity is
(owner, document, revision, layout, page, annotation id): the id is
client-generated, stable, and derived natively from
`lemma-ink|1|origin|account|document|revision|layout|page|anchor`, so ink can
never be read or written under another owner, document, revision, layout or page.

The payload preserves what the capture engine recorded:

- the ordered stroke history with every vector sample (page-normalized `x`,`y`),
- the pen/eraser tool per stroke,
- `timeMs` (ms from the stroke's first sample) and `pressure` when the digitizer
  provided them (both nullable, never invented),
- each stroke's `order`, its position in the page's stroke history, so a restore
  replays strokes in the recorded sequence even when they are split across
  annotations (erasing is order-dependent),
- the semantic anchor: one block id, or the page itself,
- capture timestamps.

ONYX view-pixel `sourcePoint`s are deliberately not synchronized: they are
layout-relative and would relocate ink on another layout. Eraser operations are
ordinary strokes in the ordered history, so a restoring client replays the same
history through the same deterministic erase rule instead of trusting a second,
divergent erase model.

Bounds (mirrored by CHECK constraints and by the Android builder):
256 strokes per annotation, 4096 samples per stroke, 24 000 samples per
annotation, 512 KiB per payload, 32 operations per batch, 400 listed annotations
per read.

### Operations

Synchronization is an idempotent operation log, not a realtime protocol:

- `put` carries the latest full snapshot of one annotation;
- `delete` is an explicit tombstone of one annotation.

Each operation carries a client-generated `opId` (idempotent acknowledgement) and
a `baseSeq` — the server sequence the client last acknowledged, `0` for
"never synchronized". The server applies an operation only when `baseSeq` equals
the row's current `seq`, and every applied operation increments that sequence by
exactly one. Deletes keep the row as a tombstone with `payload = NULL`, so a
deletion survives client restarts and cannot be silently resurrected.

## Persistence

Migration `apps/server/migrations/0010_ink_annotations.sql`:

- `app.ink_annotations` — one row per annotation identity, `seq`/`version`,
  `payload jsonb`, `deleted`, `deleted_at_ms`, timestamps. Composite foreign keys
  pin `(document_id, owner_id)` to `app.documents` and `(revision_id, owner_id)`
  to `app.document_revisions` (adding the missing `(id, owner_id)` unique key),
  so an annotation can only reference this owner's immutable published revision.
  CHECK constraints bound the layout/page identity shape, the payload size and the
  tombstone invariant (`deleted` ⇔ `payload IS NULL`).
- `app.ink_operations` — the idempotency log keyed by `(owner_id, op_id)` with the
  acknowledgement it produced (`outcome`, `result_seq`, `reason`). The row is
  claimed before the ink is applied, so a repeated op is answered from the log and
  a concurrent repeat serializes on the unique key instead of applying twice.
- Owner-only `FORCE ROW LEVEL SECURITY` on both tables (admin isolation included),
  explicit per-table grants, `DELETE` granted to nobody.

Server-side validation on every operation: authenticated session, account not
disabled (`lockUserBanned`), document/revision ownership, the annotation id bound
to its page identity, the payload against the shared contract (geometry, tool,
sample bounds, size) and optimistic concurrency through `baseSeq`.

## Synchronization

The native engine stays the local capture source. After a page's sheet is durably
submitted, `ReaderInk` hands the web app the page's annotation payloads over the
existing typed `window.lemmaInk` channel (new `annotations` envelope; the new
`restore` envelope goes the other way). The web app owns the network:

- `apps/web/src/annotationSync.ts` — a durable, account-scoped outbox in
  `localStorage` under one key (`lemma-ink-annotations:v1`), with every record
  bound to its owning account and its in-flight operation id.
- States: `local` (pending), `syncing` (in flight), `synced` (acknowledged),
  `failed` (refused or blocked). The reader shows a minimal status line and an
  explicit **Retry ink sync** action, next to the existing Clear ink control.
- Retries reuse the same `opId`, so a lost acknowledgement converges instead of
  duplicating ink; a transport failure keeps the record pending, and a revoked
  session (`401`/`403`) blocks it until an explicit retry or the next sign-in.
- A stale acknowledgement marks the record `failed` and never overwrites newer
  state. Explicit retry rebases a `put` only when the local snapshot is a
  prefix-superset of the server's stroke list; a destructive operation is never
  rebased over newer ink.
- Logout, revocation and account switching preserve pending private ink: records
  keep their account id, the sync loop only ever reads the current account's
  records, and nothing is synchronized under another identity.
- Restoration: on `pageAccepted` the web app reads the acknowledged annotations of
  that exact document/revision, filters to the exact layout/page, records them as
  already-synchronized and posts them to native as a `restore` envelope. Native
  applies them only when the page identity matches and the page holds no local
  ink, so a restore never overwrites work captured on the device and ink is never
  relocated onto another layout identity. Ink the server already holds for a page
  this client never touched is never tombstoned by this client.
- Everything above is off the ink path: enqueueing is synchronous storage work
  after the durable local submit, and network work happens in `syncInk`.

Clear ink stays explicit: the cleared sheet produces an empty page snapshot, which
the outbox turns into tombstones for the annotations this client created. Tutor
conversations are untouched and independent of annotation lifecycle.

## Verification record (this branch)

Automated, deterministic:

- `packages/contracts` — 27 tests (12 new): payload versioning, sample bounds and
  finiteness, duplicate stroke ids, tool enum, byte ceiling, operation union and
  batch bounds.
- `apps/server` — 15 new integration tests against **real PostgreSQL** (throwaway
  database and roles, reviewed migrations 0001–0007 + 0010): first put and update
  at the acknowledged sequence, repeated `opId` returning the recorded
  acknowledgement without a second application, stale put refused with the newer
  row intact, destructive operation refused at a newer sequence, tombstone
  convergence, explicit rewrite after deletion, several independent annotations
  on one page, mixed batch ordering, foreign document revision rejected,
  annotation id relocation rejected, malformed geometry rejected at the boundary,
  cross-owner isolation (reads empty, writes rejected), disabled account (`403`
  `OWNER_DISABLED`) and the read-path parameter guard. Whole server suite with
  `TEST_DATABASE_URL` set: 229 tests, 0 failures.
- `apps/web` — 102 vitest tests (30 new/updated: 17 outbox, 4 bridge): capture → durable local
  persistence → acknowledgement → reload, offline capture across a simulated
  process restart with the same operation id, lost acknowledgement converging
  through the duplicate acknowledgement, several annotations per page, newer
  version of an acknowledged annotation, tombstones for cleared ink, no tombstone
  for server-origin ink, stale write refused, retry rebasing only a
  prefix-superset, destructive retry refused, server rejection not retried,
  revoked session blocking, cross-account isolation (nothing submitted, first
  account's ink preserved), server restore filtered to the exact layout/page,
  restore never overwriting unsynced local ink, status summary, and `tsc
  --noEmit` clean.
- `apps/android` — `:reader:testDebugUnitTest` 103 JVM tests, 0 failures (12 new
  in `InkAnnotationSyncTest`): semantic anchoring (single block vs page, ambiguity
  falls back to the page), preserved samples/time/pressure, stable
  anchor-and-page-scoped ids (distinct per layout, revision, account and origin),
  empty page producing no payload, stroke ceilings keeping the newest strokes,
  restore replaying the ordered history through the same erase rule (including a
  page-level eraser restored from a different annotation than the stroke it
  erases), malformed restored strokes dropped, typed/bounded `restore` envelope (unknown version,
  missing payload, too many annotations), and the `annotations` envelope
  including the empty case that becomes tombstones. The unchanged lab module still
  passes its own 41 JVM tests.
- Both Gradle variants still assemble (`assembleDebug`, `assembleDebugAndroidTest`
  baseline and `-PonyxSdk=true`) and the reader instrumentation APK installs.
- ADB-driven on the connected physical BOOX Go 10.3 (`C1084226`, `Go103`,
  firmware `2026-05-19_22-31_4.2-rel_0519_c76f35cef`):
  `:reader:connectedDebugAndroidTest` — see the run log below.

Recorded in this session:

```
$ ./gradlew :reader:connectedDebugAndroidTest --console=plain
Starting 23 tests on Go103 - 12
Go103 - 12 Tests 23/23 completed. (0 skipped) (0 failed)
Finished 23 tests on Go103 - 12
BUILD SUCCESSFUL in 2m 52s
```

23/23 instrumentation tests pass on the connected device (`org.lemma.app` debug
variant, synthetic MotionEvents through the real WebView channel). They cover the
P1.2-C surface (touch routing, coordinate transforms, persistence across page
navigation and simulated process restart, origin/account isolation, explicit
Clear, origin restriction) and now run with the annotation builder and the two new
envelopes compiled into the shell. The annotation payload paths themselves are
covered by the JVM tests above; driving pen strokes into them on the device would
require the physical pen, which this session did not use.

Also verified: `assembleDebug` + `assembleDebugAndroidTest` for the baseline and
`-PonyxSdk=true` variants, `npx vite build` for the web app, `tsc --noEmit` for web
and server, and `eslint` clean on `apps/web/src`, `apps/server/src` and
`packages/contracts/src`. Prettier is clean on every file this branch touches
(`--end-of-line crlf`, because this checkout is CRLF; the repository-wide
`format:check` also flags untouched files on a Windows checkout).

Not claimed: physical pen input for this increment (the automated on-device
checks drive synthetic MotionEvents through the real WebView channel), real
network conditions beyond the local stack, and multi-device concurrent editing
beyond the stale/conflict paths above.

## Manual qualification checklist

To be completed by the maintainer in a later session with the device connected.
Automation must never substitute for this list.

1. [ ] `MANUAL_REQUIRED` — Draw two strokes on two different blocks and one in the
   margin of a lesson page; expect three annotations on that page (two block
   anchors, one page anchor) and `Ink pending (N)` briefly, then no pending
   indicator. Confirm in the server with
   `select id, layout_id, page_id, seq, deleted from app.ink_annotations where owner_id = '<id>'`.
2. [ ] `MANUAL_REQUIRED` — Enable airplane mode, draw, force-stop the app, relaunch,
   disable airplane mode: expect the ink restored locally and the pending
   annotations acknowledged without duplicate strokes.
3. [ ] `MANUAL_REQUIRED` — Press **Clear ink** (2 steps): expect the ink gone on the
   device and the page's annotations tombstoned on the server (`deleted = true`),
   with the tutor conversations on that lesson untouched.
4. [ ] `MANUAL_REQUIRED` — Sign out, sign in as a second learner, open the same
   lesson: expect no ink from the first account, and confirm the first account's
   pending ink was preserved (not synchronized, not exposed).
5. [ ] `MANUAL_REQUIRED` — Confirm a fresh authorized client restores the
   acknowledged annotations of a page it has never opened on that device.
6. [ ] `MANUAL_REQUIRED` — Physical eraser (if the stylus provides one) and palm
   rejection: strokes and eraser operations synchronize as recorded, without
   relocating ink.

## Boundaries

No CRDT, no WebSocket or realtime protocol, no new service, no handwriting
recognition, vision inference, OCR or P2 work. The capture engine, the reader
geometry, Ask and native audio are unchanged: the only native changes are one
payload builder, two typed envelopes and the controller hooks. No generic
JavaScript bridge was introduced. Raw audio is untouched and still never
persisted.
