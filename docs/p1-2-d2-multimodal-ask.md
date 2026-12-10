# P1.2-D2 — Multimodal contextual Ask (native ink + deterministic crop + durable vision tutoring)

**Status:** `P1_2_D2_SOFTWARE_READY_PROVIDER_DEVICE_PENDING`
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
  owner FK to `agent_runs`, FORCE RLS owner policy, unique `(run_id, kind)` and
  `(owner_id, sha256)`, CHECKs mirroring the contract caps; SELECT/INSERT only.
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
- Server, real PostgreSQL 18.6 (`TEST_DATABASE_URL`): **245 tests, 17 files,
  all pass**, including 5 new P1.2-D2 integration tests in
  `ask.integration.test.ts` (multimodal admission + provider delivery +
  persistence + cross-account `getRunAttachment`; ink-only; idempotency
  converge/reject; malformed/mismatched attachment matrix; multimodal
  conversation turn + text follow-up with single image) and the 5-test Pi
  probe `pi-multimodal.test.ts`.
- Web: 95 vitest pass (incl. new `inkBridge` snapshot decode cases and
  `selectionCrop` geometry). Playwright (Chromium, vite preview): 29/31 pass;
  the 2 failures are `platform.spec.ts` tests that require the full Compose
  stack with real admin sign-in (CI-only), unrelated to this change. New
  `e2e/multimodal.spec.ts`: 3/3 pass (attach+submit payload, ink-only + remove,
  stale-revision fencing).
- Android: `:reader:testDebugUnitTest` + `testReleaseUnitTest` — **115 tests
  pass** (incl. new `SelectionSnapshotTest`: codec build/refusals, snapshot
  encoding, oversized fallback). Both variants build:
  `:reader:assembleDebug{,AndroidTest}` baseline and `-PonyxSdk=true` ONYX
  (APK + instrumentation APK).

## Not qualified here (explicit gates)

- **Physical BOOX Go 10.3**: not available in this session. The native
  snapshot emission, the WebView round trip and the end-to-end device flow
  (handwrite → select → preview → submit → persistent answer → reopen, with
  sync disabled) are `MANUAL_REQUIRED`.
- **Real vision provider**: the configured route in CI is the deterministic
  fake provider; no real multimodal inference was run → `PROVIDER_PENDING`.
  Real speech recognition remains `BLOCKED` as in P1.3-B.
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
