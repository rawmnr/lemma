# LEMMA — Development instructions

## Mission

Build an e-ink-first, pen-first personal learning environment. Optimize for an excellent real learning session on the BOOX Go 10.3, not feature count.

Read [product vision](docs/product.md), [architecture](docs/architecture.md), [roadmap](docs/roadmap.md) and the current phase specification before changing code.

## Current phase: P1.2-D2 — Multimodal contextual Ask (active increment on `p1/multimodal-ask`)

P1.2-D2 is the authorized active increment on `p1/multimodal-ask`: the existing contextual Ask pipeline gains optional typed attachments — a bounded immutable snapshot of natively selected original ink strokes, a deterministic monochrome PNG crop of the selected passage plus ink, and the raw STT transcription — delivered through the same Pi Durable conversation session to a vision-capable routed model, with explicit `VISION_NOT_SUPPORTED` on text-only routes. Handwritten-only submission (no typed question) is an explicit action. See [docs/p1-2-d2-multimodal-ask.md](docs/p1-2-d2-multimodal-ask.md). P1.2-D2 does not authorize P2, OCR, TTS or remote annotation-sync activation. Report status: `P1_2_D2_DEVICE_QUALIFIED_PROVIDER_PENDING` (physical BOOX Go 10.3 qualification passed on-device with a real pen stroke against the deterministic fake vision provider on 2026-12-10, incl. the migration-0012 fix for re-attaching an unchanged selection; a real vision provider and real speech remain unqualified).

The previous phase text (P1.3-B, kept for context): implement only P1.3-B on `p1/native-audio`: native push-to-talk capture in the Android reader shell, because the WebView microphone path fails on this firmware (see [docs/p1-boox-qualification.md](docs/p1-boox-qualification.md#microphone-diagnosis-2026-12-09-bounded)). A native `MediaRecorder` capture (AAC/m4a, 16 kHz, mono, 64 kbps, the configuration the on-device probe proved) streams the recording over a second narrow, origin-restricted typed WebView channel (`window.lemmaAudio`, same rules as `window.lemmaInk`), and the web app uploads it through the existing authenticated `POST /api/stt/transcribe` into the existing editable transcription flow. The browser keeps `getUserMedia` + `MediaRecorder` everywhere the shell is absent. Raw audio is never persisted, the shell deletes its temporary recording on every termination path, captures are bounded in duration and size, and a transcription is never auto-submitted. Do not start TTS, OCR, VAD, streaming or realtime protocols, a separate speech service, a generic JavaScript bridge, a second backend transcription pipeline, annotation synchronization or P2.

P1.1-A is software-qualified, P1.1-B is browser-qualified, P1.1-C is software-ready (`P1_1_C_SOFTWARE_READY`), P1.2-A and P1.2-B are merged (PR #10), P1.3-A is merged from `p1/speech-to-text` (PR #11) with a deterministic fake transcription provider in CI, P1.2-C (native ink in the production reader, experimental) is merged from `p1/native-ink` (PR #13), and P1.3-B is in progress on `p1/native-audio` (`P1_3_B_SOFTWARE_READY`, report: [docs/p1-3-b-native-audio.md](docs/p1-3-b-native-audio.md)). The physical BOOX Go 10.3 qualification ran on `p1/boox-qualification` (report: [docs/p1-boox-qualification.md](docs/p1-boox-qualification.md)): reader auth, rendering, pagination, Ask, offline, revocation, isolation and the microphone permission gate pass on-device; the WebView audio source fails on this firmware and pen/eraser/palm/panel-refresh checks remain manual. Native capture is verified on the physical device: real AAC bytes, a real WebView round trip, delivery fencing, permission denial/retry, the 120 s cap, and the deployed end-to-end flow (native capture → existing `/api/stt/transcribe` → deterministic fake provider → editable transcription → explicit Ask, with a provider-down control) on the local qualification stack. Real speech recognition quality remains BLOCKED: the configured route is the deterministic fake provider and no spoken input was used. P1.2-D1 v2 (native-authoritative annotation sync) is implemented on `p1/native-annotation-sync` (report: [docs/p1-2-d1-v2-native-sync.md](docs/p1-2-d1-v2-native-sync.md)): one SQLite store per origin/account scope owns all durable client state, the WebView is a stateless transport only, remote sync is gated behind `VITE_INK_SYNC` (default off; with the flag off the reader keeps the qualified P1.2-C PageStore persistence under `filesDir/ink/` and never opens the SQLite store, issues no sync requests and wipes the legacy scope on sign-out as before, while the experimental store lives in the isolated `filesDir/ink-sync/` tree so pending experimental data survives enable → disable → logout), and the abandoned PR #15 client architecture (WebView outbox, mirrored ledgers, cross-runtime watermarks) is superseded — do not revive it. The [conditional phase decision](docs/adr/0001-conditional-p1-0-transition.md) still sets `P0_SOFTWARE_READY` and `P0_HARDWARE_CONDITIONAL`. P1.0 limitations and physical BOOX qualification remain open.

## Engineering rules

- Prefer root-cause fixes, small verifiable changes and explicit module boundaries.
- Keep Android/Onyx specifics behind a narrow adapter; do not assume SDK compatibility.
- Keep domain state independent of agent transcripts and model providers.
- Never let model output execute arbitrary HTML, JavaScript or shell commands.
- Preserve immutable document revisions, stable block identifiers and original ink.
- Record measurement methodology, device/firmware, failure modes and reproducible steps. Never claim device validation from an emulator or mock.
- Add tests for deterministic behavior; label mocks and distinguish automated checks from real hardware checks.
- No root, bootloader unlock, firmware replacement or unsupported device changes without explicit approval.
- Never commit credentials, provider auth files, personal documents or handwritten learner data.
- Prefer the minimum dependencies needed for the current phase; pin verified versions when introduced.
- The repo is LF-only (`.gitattributes` `eol=lf`, prettier `endOfLine: lf`, CI runs `pnpm check:eol`). Never commit CRLF and never "fix" formatting with a repo-wide `prettier --write` from a CRLF worktree; set `core.autocrlf false` and re-checkout instead.
- Update documentation when decisions change. Do not mark a phase complete until its exit gate is met.

## Working method

1. Inspect the repository and current phase.
2. Define a narrow acceptance test before implementation.
3. Implement and verify one vertical slice.
4. Report commands, actual results, remaining risks and next decision.
5. Stop at phase boundaries unless the maintainer explicitly authorizes the next phase.

A future roadmap item is not authorization to implement it now.

## Agent skills

### Issue tracker

Issues are tracked in GitHub Issues for `rawmnr/lemma`. See `docs/agents/issue-tracker.md`.

### Triage labels

Triage uses the five default Matt Pocock skill labels. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout: root `GLOSSARY.md` and `docs/adr/`. See `docs/agents/domain.md`.
