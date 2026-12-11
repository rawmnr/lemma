# P1.2-D2 — Multimodal contextual Ask (native ink + deterministic crop + durable vision tutoring)

**Status:** `P1_2_D2_DEVICE_QUALIFIED_PROVIDER_PENDING`
**Branch:** `p1/multimodal-ask` · **Spec:** the P1.2-D2 increment brief (MVP-013/014/015/017)

One contextual Ask pipeline, extended with optional typed attachments. Text-only
Ask is unchanged. The original vector ink stays the authoritative artifact; the
PNG crop is a derived representation; both are persisted immutably per accepted
turn and delivered through the existing Pi Durable conversation session.

## Architecture decisions

- **One pipeline.** No vision chatbot, no second runtime. The existing
  `contextual_ask` run, pg-boss queue, admission, conversation serialization,
  fencing and Pi Durable sessions are reused. The ask contract gains an optional
  `attachments` array (`packages/contracts/src/ask.ts`); `question` may be empty
  only when at least one attachment is present (handwritten-only submission).
- **Attachments, not queue payloads.** Large binary never enters the job message:
  the run request stores only content fingerprints (`kind/mime/sha256/size`);
  the bytes/payload live in a new immutable `app.ask_attachments` table
  (`bytea` for the PNG — the deployment has no assets volume and containers are
  read-only, and `encrypted_secrets.payload` is the existing precedent — plus
  `jsonb` for ink/transcription). Rows are written once in the admission
  transaction and never updated/deleted (no DELETE grant); they cascade with the
  run and are covered by the existing pg_dump/asset backup drill because they
  live in PostgreSQL.
- **Idempotency covers content.** The fingerprints are part of the stored run
  request, so `assertMatchingIdempotencyRequest` (now comparing canonical
  attachment summaries) rejects a reused key with changed attachment bytes
  (409 `IDEMPOTENCY_KEY_REUSED`) and converges same-key/same-payload retries.
- **Native ink stays authoritative.** With `VITE_INK_SYNC=false` nothing changes:
  the qualified P1.2-C PageStore path is untouched and the experimental SQLite
  store is never opened. Attaching a selection snapshot to one question is
  independent of global annotation synchronization.
- **Vision is capability-routed, never hardcoded.** The worker checks the routed
  model's probed `capabilities.image`; a multimodal turn on a text-only model
  fails explicitly with `VISION_NOT_SUPPORTED` (no silent cloud fallback, no
  silent image omission — `runDurableAsk`/`runDurableConversationTurn` also
  refuse an image when the constructed pi-ai model lacks `input: ["image"]`).

### Alternatives rejected

- **SVG foreignObject rasterization for the crop** — rejected after measurement:
  this Chromium (and therefore the BOOX WebView) taints any canvas drawn from
  an SVG image containing `foreignObject`, so `toBlob` throws `SecurityError`
  and no PNG can be exported (verified with a minimal repro in Playwright
  Chromium: plain SVG ok, foreignObject tainted). The crop is rendered with
  `html2canvas@1.4.1` (pinned; manual element rendering, no foreignObject)
  instead.
- **Server-side rendering service for crops** — not needed; the web renderer
  has the frozen page, geometry and vectors.
- **Client-computed native signature over canonical JSON** — replaced by a
  shared browser-safe `canonicalJson` in `@lemma/contracts`; the web app signs
  the snapshot at submit time and the server recomputes the identical digest.
- **Storing crops in a new assets volume** — `bytea` in the existing DB keeps
  backup/restore and orphan-cleanup trivially correct for the bounded 2 MiB
  cap; a `storage_ref`-style migration path remains possible later.

## Checkpoint A — Pi Durable qualification (evidence)

Installed and inspected: `@earendil-works/pi-ai@1.8.0`, `pi-durable@1.8.0`,
`chord@1.8.0`. Findings, verified by
`apps/server/src/llm/pi-multimodal.test.ts` (5 tests, deterministic fake
OpenAI-compatible SSE provider, real per-conversation SQLite):

- `UserMessage.content` is `string | (TextContent | ImageContent)[]` and the
  durable `submit({type:"input", content})` accepts that union natively
  (`UserInput = UserMessage["content"]`).
- `ImageContent = {type:"image", data: base64, mimeType}`; the
  openai-completions adapter forwards it as
  `{type:"image_url", image_url:{url:"data:<mime>;base64,<data>"}}` **only
  when `model.input` includes `"image"`** — so the worker gate +
  `DiagnosticModelRef.vision` (which sets `input: ["text","image"]`) are
  load-bearing; without it images would be silently omitted.
- Image blocks persist in the per-conversation SQLite session and replay on
  harness reopen; a follow-up turn shows the first turn's image exactly once
  (no duplication after restart); a crashed-then-replayed run recovers by
  `requestId` without a new provider call.
- Model capability metadata is `model.input: ModelInputModality[]`; the admin
  `models.capabilities.image` flag is the routed source of truth.

## Checkpoint B — native selection + immutable ink snapshot

- `InkMessages.Out.Selection` gains an optional `snapshot`
  (`pageKey{ document, revision, layout, page }`, candidate `blocks`, ordered
  page-normalized `strokes` as `[x,y,timeMs|null,pressure|null]` rows, same
  shape as the P1.2-D1 codec; view-pixel `sourcePoint`s are never sent). The
  encoder self-caps at 128 KiB and falls back to the bare legacy form — never
  truncates (`InkMessages.kt`, `SelectionSnapshotCodec.kt`,
  `ReaderInk.onStroke`).
- Web: `decodeOut` strictly validates the snapshot (identity regexes, ≤64
  strokes, ≤8 blocks, ≤4096 samples/stroke, 0..1 units, byte cap) and drops the
  whole envelope when malformed (`apps/web/src/inkBridge.ts`). The snapshot is
  fenced to the current document/revision anchor and cleared on page, document,
  revision or account change (`DocumentView.tsx`).
- Server: `validateInkSnapshot` requires the page identity to equal the ask
  anchor, every referenced block to exist in the immutable revision AST, the
  primary anchor block to be included, and the client signature to equal the
  server-recomputed canonical sha256.

## Checkpoint C — deterministic visual crop

`apps/web/src/selectionCrop.ts`: the visible page article is cloned into an
off-viewport fixed-size container (page content only — never app chrome or a
full-screen screenshot), rendered monochrome (black on white override) with
`html2canvas` at fixed `CROP_SCALE=2`, cropped to the union of the selected
block boxes and stroke bounds plus 24 px padding, clamped to the page, capped at
2048 px per dimension and 2 MiB; the original vector strokes are drawn on top
in order. Output is a PNG with explicit width/height and sha256.
`cropRegion`/`strokeBounds` are pure and unit-tested (incl. page-boundary
clamping). Visual regression fixtures: `apps/web/e2e/multimodal.spec.ts` asserts
a real PNG (`iVBOR…` magic) preview over a French lesson with `$E=mc^2$` and a
display equation.

## Checkpoint D — admission, persistence, worker delivery

- `POST /api/ask` now reads the body with a hard cap (`MAX_ASK_BODY_BYTES` =
  4 MiB, `parseBoundedBody`) before JSON parsing.
- Migration `0011_ask_attachments.sql`: `app.ask_attachments` with composite
  owner FK to `agent_runs`, FORCE RLS owner policy, unique `(run_id, kind)`,
  CHECKs mirroring the contract caps; SELECT/INSERT only.
- Migration `0012_ask_attachments_owner_sha_lookup.sql`: drops the
  `(owner_id, sha256)` UNIQUE index from 0011 and replaces it with a plain
  lookup index. Found during physical BOOX qualification: storage never
  dedupes across runs (each accepted turn persists its own immutable copy,
  bounded by the per-attachment caps), so the unique index turned a
  legitimate follow-up turn re-attaching the unchanged pen selection into a
  unique-violation HTTP 500. Regression test: "admits a new turn that
  re-attaches identical attachment bytes" (`ask.integration.test.ts`).
- Admission (`createContextualAsk`) validates and fingerprints attachments
  (PNG magic + IHDR dimension match + sha256 + byte cap; ink signature; anchor
  checks), persists rows in the same transaction, and stores fingerprints in the
  run request. `GET /api/ask/turns/:runId/attachments/:kind` returns the stored
  attachment to the owner only. Interaction/turn DTOs carry attachment
  summaries.
- Worker re-loads only the accepted turn's attachments under the owner
  principal, enforces the vision gate, and submits
  `[{type:"text", text: JSON(question+block+ink)}, {type:"image", …}]` to the
  existing durable session (plain string when no image — legacy shape).

## Checkpoint E — vision provider integration

Capability routing reuses `models.capabilities.image` (admin-probed) and the
`margin_tutoring` route; no model is hardcoded and no automatic switching
inside a pinned conversation occurs (the existing `SESSION_MODEL_MISMATCH`
rule is untouched). CI uses the deterministic fake provider, which now asserts
the real delivered structure: `image_url` data URL with the exact submitted
bytes, the ink vectors in the text part, exactly one image across a two-turn
conversation, and `VISION_NOT_SUPPORTED` on a text-only route. No credentials
or image contents are logged (only request-body captures in tests).

## Checkpoint F — e-ink-first Ask experience

`AskPanel.tsx`: attachment chip (stroke/block counts) with an inspectable PNG
preview and a Remove/Reattach control (removal never erases page ink), the raw
transcription stays a separate attachment and distinguishable note, submit is
enabled with no typed text when attachments exist, and the idempotency draft
key covers the attachment fingerprints. Monochrome, no animation, large
targets, explicit submit only. Desktop keeps text + browser dictation without
the ink channel (bridge absent → no attachments).

## Validation results (this branch)

- `packages/contracts`: `src/ask.test.ts` — 9 tests (text-only compat,
  ink-only, combined, duplicate kinds, stroke/sample/signature bounds, image
  bounds, DTO summaries). All pass.
- Server, real PostgreSQL 18.6 (`TEST_DATABASE_URL`): **249 tests, 17 files,
  248 pass**; the ask suites (`ask.integration.test.ts` + `tutor.integration.test.ts`,
  22 tests incl. the P1.2-D2 set: multimodal admission + provider delivery +
  persistence + cross-account `getRunAttachment`; ink-only; idempotency
  converge/reject; malformed/mismatched matrix; forged/truncated/corrupt PNG
  matrix; manifest verifier; multimodal conversation turn + text follow-up;
  3-turn provider-wire follow-up test; re-attach identical bytes after 0012)
  and the 5-test Pi probe `pi-multimodal.test.ts` all pass. The only 2 failures
  in the full run are `runs/lifecycle.integration.test.ts` reconciliation tests
  that time out identically on the base commit in this local environment
  (pre-existing, unrelated).
- Web: 107 vitest pass (incl. 12 new attachmentPrep lifecycle/fencing tests and the selectionMode envelope test) (incl. new `inkBridge` snapshot decode cases and
  `selectionCrop` geometry). Playwright (Chromium, vite preview): 29/31 pass;
  the 2 failures are `platform.spec.ts` tests that require the full Compose
  stack with real admin sign-in (CI-only), unrelated to this change. New
  `e2e/multimodal.spec.ts`: 3/3 pass (attach+submit payload, ink-only + remove,
  stale-revision fencing).
- Android: `:reader:testDebugUnitTest` + `testReleaseUnitTest` — **121 tests
  pass** (incl. `SelectionSnapshotTest` codec build/refusals/encoding and the
  new `InkSelectionModeTest`: marquee hits, accumulation order, two-block
  ambiguity, atomic 64-stroke cap, multi-stroke snapshot, selectionMode
  parsing). Both variants build: `:reader:assembleDebug` baseline and
  `-PonyxSdk=true` ONYX. On-device instrumented `SelectionSnapshotIntegrationTest`
  → **OK (2 tests)** on the physical BOOX: single-stroke snapshot and the
  multi-stroke marquee case through the real WebView `lemmaInk` channel. Both
  inject strokes synthetically (`commitRaw` / synthetic stylus events) —
  labeled synthetic, not real-pen validation; the real-pen evidence is below.

## Physical BOOX Go 10.3 qualification (2026-12-10, device `C1084226`, firmware `2026-05-19_22-31_4.2-rel_0519_c76f35ce8`)

Setup: local qualification stack (`deploy/compose.yaml` + `compose.test.yaml`,
rebuilt from this branch; migration 0012 applied) behind an HTTPS proxy on
`127.0.0.1:8443` via `adb reverse`; debug reader APK prefilled (gitignored
`prefill.local`) with a disposable learner; TLS accepted through the debug
network-security-config user-CA trust (`Prefill sign-in HTTP 200`, no
certificate errors). Lesson: seeded French 9-page document
`20000000-…-0002` / revision `30000000-…-0002` ("La conservation de l'énergie",
with equations). Routes: `margin_tutoring` → `lemma-fake-vision`
(`capabilities.image=true`), STT → `whisper-fake`. `VITE_INK_SYNC=false`
(default): logcat shows `Ink scope set … (sync disabled: P1.2-C PageStore
persistence)`.

Scenario executed on-device (real pen stroke drawn by the operator; everything
else driven through the debug WebView CDP):

| # | Step | Result | Evidence |
|---|------|--------|----------|
| 1 | Open lesson, tap equation block `∫₀¹ x² dx = 1/3` | Ask panel opens anchored on the block | `shots/d2-ask-open.png` |
| 2 | Draw one stroke with the physical pen over the equation | Selection event with snapshot; chip "Handwriting attached: 1 stroke on 2 blocks" + PNG crop preview in the panel; `PEN end, 184 samples`; PageStore `…-page-1 r1 queued (1 strokes)` | logcat `LemmaLab`; `shots/d2-ink-attached.png`; crop `data:image/png` 61,750 b64 chars |
| 3 | Type "Pourquoi cette intégrale vaut-elle 1/3 ? Explique le calcul." and press Ask | Turn admitted (HTTP 201), run `774e14f6-…` `succeeded` on model `lemma-fake-vision`; `app.ask_attachments` rows: `ink` 13,195 B sha `16a0842a…`, `image/png` 46,294 B sha `c530fe3a…`; `ask_interactions.question` = typed text; fake provider logged `chat image parts=1 dataBytes=61750` (metadata-only counter added to `deploy/fake-provider.mjs`) — the real crop reached the provider as an `image_url` part | PostgreSQL queries; `docker logs lemma-fake-provider-1`; `shots/d2-final.png` |
| 4 | Answer displayed, then close and reopen the turn from "Previous asks on this block" | Persistent tutor answer reopens with "Attached: image, ink"; text-only turns also reopen | `shots/d2-final.png` |
| 5 | Original ink after submit/reopen | Unchanged: 1 stroke still persisted and rendered (PageStore), attachment removal not used | logcat persistence line; `shots/d2-ink-on-page.png` |
| 6 | Ink-only submission (no typed question) with attachments | Admitted and answered (run `ababcbab-…`, `Attached: image, ink`) | `app.agent_runs` / `app.ask_attachments` |
| 7 | Follow-up turn re-attaching the SAME unchanged selection | Initially HTTP 500 (unique `(owner_id, sha256)` violation) → fixed by migration 0012 → 201 and succeeded on-device | curl replay of the captured panel payload before/after 0012; run `ea881d6d-…` |
| 8 | Review-follow-up re-check on the corrective build (2026-12-11): "Select ink" toggle → native `Selection mode ON` in logcat; text-only Ask still succeeds on the new build; multi-stroke marquee proven by the on-device instrumented test (synthetic input) | PASS_DEVICE (toggle + text-only live; marquee via instrumented test) | logcat `Selection mode ON`; run `Explique cette intégrale étape par étape. — Succeeded`; `am instrument … SelectionSnapshotIntegrationTest` → OK (2 tests) |

All of the above ran with remote annotation synchronization disabled; the
experimental SQLite sync store was never opened.

## Review #18 corrective follow-ups (commits `6cbaf6b`, `029ab84`, `c4e9adc`, `3e9b05b`)

1. **Native multi-stroke selection** — new typed `selectionMode{active}` bridge
   message; while active a pen stroke is a marquee over previously written
   visible ink and is never persisted. `ReaderInk.onMarquee` accumulates all
   touched visible pen strokes into a native-authoritative set and posts one
   Selection event with the bounded snapshot of the whole set (identities,
   order, page-normalized coordinates). Atomic cap: a marquee exceeding 64
   strokes is refused whole with an explicit error — no silent truncation.
   Web: "Select ink" toggle in the reader toolbar. On-device:
   `SelectionSnapshotIntegrationTest` OK (2 tests) on the physical BOOX —
   a 3-stroke expression selected by one marquee as a single 3-stroke snapshot
   (synthetic input, labeled; real-pen marquee `MANUAL_REQUIRED`); the toggle
   was also exercised live on-device (`Selection mode ON` in logcat).
2. **Atomic attachment preparation** — `attachmentPrep.ts` state machine
   (none → preparing → ready | failed) bound to the exact selection scope;
   crop rendering and signing run as one `Promise.all`; submit is blocked while
   handwriting is displayed unless ready; failures show Retry/Remove; removal
   is sticky per selection (no silent reattach after conversation switches).
   12 unit tests: delayed crop, failed render/sign, selection replacement,
   early-submission gating.
3. **Full PageKey fencing** — selection events, the crop callback and the
   AskPanel prop now validate documentId+revisionId+layoutId+pageId (in the
   native-sanitized form); late same-revision events from another page/layout
   are rejected and never rasterized over the visible page; pending preparation
   is invalidated on any anchor/layout/page change; ambiguous multi-block
   selections keep the snapshot pending until the learner explicitly confirms
   the primary anchor. e2e: wrong page/layout snapshots ignored, live-keyed
   snapshot attaches. Final review correction (6295367861): a snapshot-bearing
   selection event whose full PageKey does not match the active page is now
   discarded ENTIRELY — it no longer changes the selected block, clears the
   live attachment or opens ambiguous candidates; bare legacy selection
   events (no snapshot) are processed as before. e2e: valid selection B
   followed by delayed snapshot A leaves B and its preview unchanged.
4. **Multimodal conversation continuity** — `runDurableConversationTurn` now
   sends a follow-up's own question + new ink vectors (+ server-resolved
   excerpts of additional selected blocks) in the NEW user message, with the
   native image block; plain text follow-ups keep the exact legacy bare-question
   shape. Provider-wire test: text turn → multimodal turn with distinct stroke
   IDs → resume after session reopen, asserting each new user message carries
   its own vectors and image.
5. **PNG validation + manifest integrity** — `decodePngCrop` now walks the PNG
   chunk list with per-chunk CRC checks, chunk/pixel ceilings, mandatory
   IHDR-first/IDAT/IEND and no trailing bytes: forged 24-byte prefixes,
   truncated and corrupt files all rejected (400). The worker verifies the
   loaded attachment rows against the accepted run-request manifest and fails
   closed (`ATTACHMENT_MISSING` / `ATTACHMENT_MANIFEST_MISMATCH`) when an
   accepted image is missing or drifted. Final review correction (6295367861):
   content fingerprints and sizes are RECOMPUTED from the loaded binary or
   canonical JSON payload (never trusted from the duplicated metadata columns),
   and the known integrity failures after the run claim are finalized through
   the fenced `finalizePostClaim` path with the exact error code persisted —
   no queue retry, no generic RUN_UNSETTLED reconciliation, no provider
   invocation, no committed answer (worker integration test on PostgreSQL).
6. **Synchronous attachment validity (review 6295367861)** — AskPanel derives
   ONE effective attachment-ready state in render (`readyAttachment` =
   inkDisplayed && prep.status === 'ready' && prep.scope === inkScope) and
   uses it for the preview, submit gating and payload assembly, so a removed,
   replaced or page-invalidated selection can never submit a stale attachment
   even in the transition commit before passive effects run. Component-level
   regression tests (jsdom) assert the actual submitted payload for: ready A →
   removal (text-only), ready A → replacement B (B's payload, stale submit
   refused), page invalidation while ready (text-only), ink-only submit.

## Not qualified here (explicit gates)

- **Real vision provider**: the configured route on device and in CI is the
  deterministic fake provider; no real multimodal inference was run →
  `PROVIDER_PENDING`. Transport qualification (image_url parts with the exact
  submitted bytes reaching the provider) is proven on-device and in tests; real
  multimodal inference is not claimed.
- **Real speech / real-pen marquee**: STT route is the deterministic fake (no
  spoken input used) → `BLOCKED` as in P1.3-B. The real-pen multi-stroke
  marquee on the live UI is `MANUAL_REQUIRED` (the on-device marquee test uses
  synthetic input, labeled as such).
- **Offline queued multimodal submission** remains an MVP-017 gap by design:
  local ink is preserved offline, but Ask needs connectivity and never claims
  server acknowledgement before durable admission (existing behavior, kept).

## Security / privacy / backward compatibility

- All submitted content is untrusted learner data: strict zod validation at the
  route and again at the service, PNG magic/IHDR/sha256 verification, DB CHECK
  caps, owner-only FORCE RLS, composite owner FKs, bounded body read, no DELETE
  grant. Cross-account attachment access is impossible (worker path re-joins
  `agent_runs` ownership; the fetch endpoint returns 404 for non-owners).
- Explicit submit is consent to send the displayed context; no background
  upload of annotations; removing an attachment never touches page ink.
- Backward compatible: old clients send no `attachments` (all optional, DTOs
  default to `[]`), old shells send the bare `selection` message, legacy runs
  without attachments parse unchanged, and text-only tutoring works without a
  vision provider.
