# LEMMA — Development instructions

## Mission

Build an e-ink-first, pen-first personal learning environment. Optimize for an excellent real learning session on the BOOX Go 10.3, not feature count.

Read [product vision](docs/product.md), [architecture](docs/architecture.md), [roadmap](docs/roadmap.md) and the current phase specification before changing code.

## Current phase: P1.3-A — Speech-to-Text

Implement only P1.3-A in the [MVP specification](docs/mvp-spec.md) (MVP-015 voice input): push-to-talk dictation in the existing Ask panel (browser MediaRecorder), a bounded server-side transcription endpoint (`POST /api/stt/transcribe`) routed through the existing `speech_to_text` capability, provider administration and encrypted credential storage, and the transcription returned to the editable question input — never auto-submitted. Raw audio is never persisted; the original transcription stays distinguishable from the learner-edited text; stale results are discarded on conversation/block switches. STT stays independent of Pi Durable and the reasoning model. Do not start TTS, OCR, VAD, WebSocket streaming, realtime voice protocols, a separate speech service container, native Android changes, or the next increment.

P1.1-A is software-qualified, P1.1-B is browser-qualified, P1.1-C is software-ready (`P1_1_C_SOFTWARE_READY`), P1.2-A and P1.2-B are merged (PR #10), P1.3-A is merged from `p1/speech-to-text` (PR #11) with a deterministic fake transcription provider in CI, and P1.2-C (native ink in the production reader, experimental) is in progress on `p1/native-ink` per maintainer authorization. The physical BOOX Go 10.3 qualification ran on `p1/boox-qualification` (report: [docs/p1-boox-qualification.md](docs/p1-boox-qualification.md)): reader auth, rendering, pagination, Ask, offline, revocation, isolation and the microphone permission gate pass on-device; the WebView audio source fails on this firmware and pen/eraser/palm/panel-refresh checks remain manual. Real microphone, real STT provider and real-provider validation remain pending. The [conditional phase decision](docs/adr/0001-conditional-p1-0-transition.md) still sets `P0_SOFTWARE_READY` and `P0_HARDWARE_CONDITIONAL`. P1.0 limitations and physical BOOX qualification remain open.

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
