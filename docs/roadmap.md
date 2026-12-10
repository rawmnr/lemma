# Roadmap and phase gates

Only one implementation increment is active at a time. Later items are directional, not commitments.

## P0 — Software ready; physical hardware conditional

`P0_SOFTWARE_READY` and `P0_HARDWARE_CONDITIONAL` are independent. The [maintainer decision](adr/0001-conditional-p1-0-transition.md) authorizes P1.0 backend and web work without marking global P0 complete.

### P0-S — Software qualification

- [x] Build baseline and optional ONYX APKs and compile Android instrumentation tests.
- [x] Pass deterministic model, capture-lifecycle, persistence-ordering, recovery and retry tests.
- [x] Execute safe synthetic Android integration tests where a device/emulator is available.
- [x] Configure and report pull-request CI for both variants.
- [x] Document dependency integrity, notices, unresolved redistribution obligations, and process-kill durability limits.

### P0-H — Physical hardware qualification

- [x] Maintainer reported aligned live ONYX ink, anchoring, reopen persistence, palm rejection, sustained use and airplane-mode operation on the original Go103.
- [ ] Objective latency against stock BOOX Notes, final-session callback counts, and explicit GU/GC panel observations.
- [ ] Native eraser qualification and ONYX redistribution clearance.

Remaining gates still apply to production Android. See [protocol](p0-hardware.md) and [qualification report](p0-result-template.md).

## P1.0 — Self-hosted platform foundation (`P1_0_IN_PROGRESS`)

Ship a Docker Compose deployment with PostgreSQL migrations, local account isolation, provider administration, explicit routing and one persisted educational diagnostic run. No production Android reader or learning core.

Exit gate: fresh install, two learner accounts isolated from each other and from ordinary admin access, authorized provider execution, durable runs across restart, tested backup/restore, and an Android authentication compatibility assessment. Record mock and real-provider evidence separately.
P1.0 provisions, disables and resets accounts but does not delete/export account-owned learning data. Track deletion and portable export as explicit account-lifecycle requirements; do not claim the full MVP lifecycle until both are delivered.

## P1.1 — Agentic reader

### P1.1-A — Document generation (`P1_1_A_SOFTWARE_QUALIFIED`)

Generate a structured scientific lesson through Pi Durable. Review the private draft, publish one immutable revision, and reopen it in the private desktop library. Use the existing provider route and durable worker. Fake-provider evidence is automated evidence, not provider qualification.

Software qualification passed for valid and invalid output, owner isolation, replay-safe publication, immutable revisions, and the browser generate/preview/publish/reopen flow. Real-provider validation remains pending. P1.1-A does not complete global P0 or the full P1.1 exit gate.

### P1.1-B — Scientific reader (`P1_1_B_BROWSER_QUALIFIED`)

Deliver the desktop browser reader for published lessons. Use one versioned BOOX-oriented viewport profile, fixed measured pagination, safe local math rendering, semantic block IDs, page geometry, navigation, and local position recovery.

Exit gate for this increment: the French scientific fixture passes the browser pagination, math-safety, content-coverage, geometry-stability, navigation, and reopen checks. This browser gate is met; it does not qualify the physical BOOX or the full reader MVP.

### P1.1-C — BOOX reader integration (`P1_1_C_SOFTWARE_READY`; `BOOX_HARDWARE_PENDING`)

Deliver an installable production Android app (`org.lemma.app`, Gradle module `apps/android/reader`; the Hardware Lab `:app` stays unchanged) that loads the existing web app in a hardened WebView: one persistent HTTPS server URL (Tailscale Serve compatible), same-origin Better Auth cookie sessions, navigation and network requests restricted to the configured origin, TLS never bypassed, no file access or JavaScript bridges. Offline reopen of explicitly downloaded immutable lessons reuses browser storage (Cache API + service worker shell), partitioned by server origin and account, cleared on logout/account switch and on revoked sessions. The reader shell adapts to the tablet viewport (minimal chrome, monochrome, no animation) without changing the `boox-go103-v1` layout contract.

Software gate met on `p1/boox-reader`: the `:reader` APK (`org.lemma.app`) builds from the pinned toolchain; the WebView shell restricts navigation/network to the configured HTTPS origin and never bypasses TLS; the service worker covers public shell/static assets only while downloaded lessons are read through owner-scoped browser-storage keys; private cache is cleared on logout, account switch and revoked (401) sessions and survives a failed-network logout without resurrecting the account; reconnect/resume revalidates the session; downloaded lessons are reachable from a cold offline launch at `/` with compact library/sign-out navigation. Automated evidence: reader JVM tests, web vitest, Playwright offline/cold-start/revocation e2e, Android and platform CI.

Physical BOOX Go 10.3 run completed on `p1/boox-qualification` — see the [qualification report](p1-boox-qualification.md): cold launch, HTTPS origin, deployed-server auth, lesson rendering/pagination/position recovery, Ask, offline cold reopen, revocation, account isolation and origin guard all PASS_DEVICE; the WebView cannot start the microphone on this firmware (FAIL_DEVICE, manual mic check pending). Real-provider validation remains pending. P0-H hardware gates remain open.

### P1.2-A — Contextual Ask (`P1_2_A_SOFTWARE_READY` on `p1/contextual-ask`)

Select a semantic block in a published lesson, ask a question, receive a contextual answer through Pi Durable and reopen the interaction later. The web reader adds block selection (visual state only — pagination, layout identity and block geometry are untouched) and a separate Ask panel with context preview, question input, safe math rendering of the answer and per-block interaction history. Submission carries document ID, revision ID, block ID, question and an idempotency key; the server resolves and authorizes the source content from the immutable revision at admission and again in the worker, then runs the `margin-tutor` skill through the existing pg-boss queue, provider routing (`margin_tutoring` role), execution budgets and run lifecycle. Questions, semantic anchors and answers persist in PostgreSQL (`app.ask_interactions` plus the run row; answers are exposed only for succeeded runs). The interaction contract is independent of input modality: handwriting, vision and voice reuse the same path later. Single independent questions only — no multi-turn conversations.

Software gate: fake-provider integration tests cover select → ask → answer → reopen, authorized-context delivery to the provider, rejection of invalid revision/block combinations and cross-account requests, idempotent retries, and failed/cancelled/stale runs never publishing answers; browser e2e covers the reader flow and layout stability; existing reader/offline tests stay green. Real-provider validation and physical BOOX qualification remain pending (`BOOX_HARDWARE_PENDING`).

### P1.2-B — Persistent tutor conversations (`P1_2_B_MERGED`, PR #10)

Extend independent contextual Ask interactions into persistent multi-turn tutoring conversations anchored to immutable lesson content. A conversation has a stable identity scoped to (owner, document, revision, block); each turn is a `contextual_ask` run carrying the conversation id, admitted through the same pg-boss queue, budgets and idempotency as standalone asks, and executed in a per-conversation Pi Durable session (one SQLite file per conversation; the root conversation is created on the first turn and resumed on every later one, so the provider sees the committed transcript without the server rebuilding the prompt). PostgreSQL owns the conversation row, the committed question/answer messages (`app.tutor_conversations`, `app.tutor_messages`) and the run lifecycle; turn admission locks the conversation row and refuses a second active turn (409 `CONVERSATION_BUSY`), and the partial unique message indexes plus the fenced run transition make retries, cancellation and stale attempts unable to duplicate or reorder committed answers. Answers are committed only by a won fenced success; failed/cancelled/stale turns never publish one. The Ask panel gains conversation start/open/resume with chronological turns and follow-up input; standalone Ask interactions and their history are preserved unchanged; the reader layout stays immutable. The margin-tutor skill now supports follow-ups, clarification and progressive depth while keeping the selected block as the sole document source and treating source text as untrusted data.

Software gate: fake-provider integration tests cover multi-turn continuity (the provider transcript contains earlier Q&A), conversation independence on the same block, per-conversation turn serialization, anchor-mismatch and cross-account rejection, idempotent retries, and no answer committed for failed/cancelled turns; browser e2e covers new conversation → ask → follow-up → reload → resume in both mocked and real-stack runs. Real-provider validation and physical BOOX qualification remain pending (`BOOX_HARDWARE_PENDING`).

### P1.2-C — Native ink in the production reader (`P1_2_C_MERGED`, PR #13; experimental)

Integrate the P0-qualified Hardware Lab ink engine into the `:reader` shell without rewriting it: the module compiles the lab engine sources directly (only the lab entry points are excluded). A native vector overlay (`InkStage` + lab `InkView`) sits over the WebView and is aligned to the real page geometry reported by the web reader through one narrow, origin-restricted typed channel (`WebMessageListener` port `window.lemmaInk`, allowed-origin-rules = the configured server origin only, every envelope validated by `InkMessages.parseIn`; no unrestricted JavaScript bridge). Pen/finger separation keys on pointer tool type; capture-session lifecycle, stale-callback sealing and ONYX raw drawing reuse the lab `CaptureSessions`/`Backend`/adapter, with an optional `-PonyxSdk=true` ONYX reader build (`org.lemma.app.onyx`) and the Android MotionEvent baseline. Every annotation carries an immutable document/revision/layout/page `PageKey`; sheets persist locally under `filesDir/ink/<sha256(origin)>/<sha256(accountId)>/` and are restored after navigation and process restart. Committed pen strokes resolve to semantic block IDs with explicit 0/1/many ambiguity and open the existing contextual Ask panel; the page layout is untouched when questions or answers appear. (P1.2-C originally wiped the scoped directory on logout/account switch/401; P1.2-D1 v2 changed this to retention — the durable data stays in its scope and is never exposed to another account.) See [P1.2-C notes and physical pen test](p1-2-c-native-ink.md).

### P1.2-D1 v2 — Native-authoritative annotation sync (`p1/native-annotation-sync`, PR open; experimental, flag off)

Make native ink durable, server-backed and offline-capable with exactly one client-side source of truth: a per-(origin, account) SQLite store (`annotations.db`) owns vectors, annotation identities, acknowledged sequences, frozen immutable operations, tombstones and conflict state; each of capture/Clear/freeze/ack/restore is one transaction. The WebView relays native-frozen `put`/`delete` batches to `POST /api/ink/operations` and pages `GET /api/ink/annotations` with the Better Auth session — stateless transport only, no WebStorage sync state. PostgreSQL (`app.ink_annotations` + idempotent `app.ink_operations`, owner-only FORCE RLS) replays recorded outcomes and refuses stale/conflicting writes. Sync is gated behind `VITE_INK_SYNC` (default off). Supersedes the abandoned PR #15 WebView-outbox architecture. Verified by 21 real-PostgreSQL integration tests, 105 reader JVM tests, 14+4 on-device instrumentation tests on the connected Go 10.3, and an adb-driven integrated recovery chain (device capture → force-stop → recovered frozen batch → real server → lost-response replay applied once → fresh-device restore byte-exact → Clear → final tombstones → second-learner isolation). Live device→server TLS leg and physical pen checks remain open (`MANUAL_REQUIRED`/`BLOCKED` here). See [docs/p1-2-d1-v2-native-sync.md](p1-2-d1-v2-native-sync.md).

Software gate on this branch: 53 reader JVM tests (message validation, CSS→view coordinate transforms incl. scroll offsets and density ratio, origin/account isolation, selection resolution/ambiguity), 41 unchanged lab JVM tests, both Gradle variants building APKs + instrumentation APKs, 9/9 on-device instrumentation tests on the connected Go 10.3 for both baseline and ONYX variants (`InkStageTouchTest` + `ReaderInkIntegrationTest`), web vitest/tsc/eslint/prettier/vite build green. Physical pen qualification remains pending (`BOOX_HARDWARE_PENDING`); synthetic input is not device validation.

### P1.3-A — Speech-to-Text (`P1_3_A_MERGED`, PR #11)

Add push-to-talk dictation to the existing Ask panel (browser `getUserMedia` + `MediaRecorder`, explicit pending/recording/transcribing states, unique operation tokens, auto-stop through the normal transcription path) and a bounded server-side transcription endpoint (`POST /api/stt/transcribe`) that authenticates and rejects disabled accounts before consuming audio, authorizes the anchor, enforces small fixed per-owner/global in-flight and rate admission limits, and reads the upload as a stream with a hard byte cap and upload deadline (a lying or missing Content-Length cannot bypass it). Audio format and magic bytes are validated, duration metadata is checked best-effort (exact WAV, Matroska ticks via TimestampScale for WebM) and only enforced when present and valid — the hard bounds are bytes, deadlines, timeouts, admission and the browser cap. The endpoint resolves the `speech_to_text` capability route (audio-capable models only) through the existing admin routing table and calls a configured Whisper-compatible provider over the same SSRF-hardened pinned transport with encrypted stored credentials, a byte-capped response read and a hard execution timeout — no ambient keys, no silent fallback. Raw audio is never persisted and temporary resources are released after transcription; the run is independent of Pi Durable and the reasoning model. The raw transcription is placed into the editable question input and kept distinguishable from the learner-edited text; it never submits by itself — submission stays an explicit Ask action with the same anchor and conversation identity, and stale transcriptions are discarded on conversation/block switches. Missing configuration, microphone denial, unsupported formats, offline mode and provider failure are explicit client states.

Software gate: deterministic fake Whisper-compatible provider in CI covers transcribe → edit → submit → tutor answer, dictated follow-ups in an existing conversation, no inference without explicit submission, stale-result discard on conversation switch, rejection of unauthorized/malformed/oversized audio, timeout/cancellation, missing STT configuration and provider failure; unit tests cover audio validation and the recorder state machine; existing Ask, conversation, reader and offline tests stay green. The reader shell now gates WebView audio permission requests (audio-only, exact configured HTTPS origin, RECORD_AUDIO runtime permission, lifecycle-safe cancellation) — see [qualification report](p1-boox-qualification.md): permission grant/denial PASS_DEVICE on the physical Go 10.3, the STT endpoint answers from the device, but the WebView cannot start the audio source on firmware `2026-05-19_22-31_4.2-rel_0519_c76f35ce8` (FAIL_DEVICE, manual stock-recorder check pending). Real microphone, real STT provider and physical BOOX WebView microphone qualification remain pending (`BOOX_HARDWARE_PENDING`).

### P1.3-B — Native audio capture (`P1_3_B_HARDWARE_QUALIFIED` on `p1/native-audio`, PR #14)

Replace only the microphone source that this firmware's WebView cannot open. The Android reader shell records with a native `MediaRecorder` at the configuration the on-device probe proved (AAC/m4a, 16 kHz, mono, 64 kbps), enforces a 120-second duration cap and a 4 MiB size cap, keeps one capture (and one in-flight `RECORD_AUDIO` runtime request) at a time, and releases the recorder plus deletes the temporary recording on stop, cancel, cap, navigation, server switch, backgrounding and process restart. The bytes reach the page as bounded base64 chunks over a second narrow, origin-restricted typed channel (`window.lemmaAudio`, built on the same `OriginChannel` as `window.lemmaInk`, envelopes admitted by `AudioMessages.parseIn`, no callable native method). The page reassembles them into the same `Recording` shape and uploads them to the existing authenticated `POST /api/stt/transcribe`, so provider routing, admission limits, the editable transcription and the explicit-Ask rule are unchanged. Browsers keep `getUserMedia` + `MediaRecorder`; no backend, contract or dependency change. Report: [p1-3-b-native-audio.md](p1-3-b-native-audio.md).

Software gate: reader JVM tests cover the capture state machine (one capture at a time, stale-operation rejection, delivery invalidation), the envelope contract, the bounds/chunking and the shared single-runtime-request permission slot including denial-then-retry and abandon-while-the-dialog-is-up (90 tests); web tests cover the native recorder state machine, ordering, transport cap, lost stop, missing terminal, declared-size mismatch, empty payload, MIME/duration validation and implementation selection (81 tests); browser e2e drives the fake native port through Ask → existing fake STT → edit → explicit Ask and rejects an inconsistent recording before upload (3 specs); both Gradle variants build APKs plus instrumentation APKs; 11/11 on-device instrumentation tests on the connected Go 10.3 prove a real WebView round trip (isolated local HTTPS origin, no TLS bypass), real recorded bytes (m4a `ftyp`, > 1 KiB, contiguous chunks, declared size equals delivered size), reply binding to the originating attachment, cancel, the busy refusal, foreground eligibility, delivery invalidation after stop, stale-cancel isolation, permission denial/retry, the 120 s automatic cap and startup cleanup, with the runtime permission granted and restored by the harness. The deployed end-to-end flow was then run on the hardware against the local qualification stack: prefill sign-in, native capture (manual stop and the 120 s automatic cap, 967 181 bytes / 120 001 ms) → the existing authenticated `/api/stt/transcribe` → the deterministic fake provider → the editable transcription with the review note, a provider-down control that surfaced the explicit failure, and a learner-edited question submitted once and answered on the same block (`PASS_DEVICE`). Real speech recognition still needs a real provider (`BLOCKED`). Synthetic silence is not speech validation.

### Future increments (not started)

Qualify the browser layout and page-local ink geometry on a physical BOOX Go 10.3. Native ink, annotation sync and richer tutoring are authorized only in later increments. P0 hardware limitations remain open.

## P2 — Learning core (design specified; implementation not started)

The proposed [P2 Learning Core specification](p2-learning-core.md) consolidates the maintainer's design decisions. This is design work only, not phase authorization.

- P2.0 — Personal learning model and atlas: onboarding, USER.md/SOUL.md, personal progressive graph, four mastery states and provenance, owner-scoped tools.
- P2.1 — Agentic tutoring, practice and reflection: reuse reader and Pi Durable, optional Socratic dialogue, implicit evidence, deterministic mastery gates.
- P2.2 — Goals, discovery, home and resume: Learn/Explore, bounded deterministic candidates and semantic recommendations, editorial e-ink navigation and continuity.

Exit gate: complete an optional-goal learning/exploration loop with an independent demonstration, admissible evidence update and durable resume; prove isolation, rejection of unjustified promotions and non-blocking prerequisites. Existing P0/P1 device, provider and lifecycle gates still apply. No compulsory diagnostic or two-check policy.

## Later (uncommitted)

Spaced review/FSRS, proactive research and document generation, richer exercises, advanced cross-topic visualization, external MCP/CLI integration, portable exports, optional vector retrieval, advanced multi-device sync.

Do not implement these until core usage justifies them. Avoid premature multi-agent orchestration, graph databases, complex RAG, cloud accounts, and gamification.
