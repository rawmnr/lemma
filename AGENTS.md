# LEMMA — Development instructions

## Mission

Build an e-ink-first, pen-first personal learning environment. Optimize for an excellent real learning session on the BOOX Go 10.3, not feature count.

Read [product vision](docs/product.md), [architecture](docs/architecture.md), [roadmap](docs/roadmap.md) and the current phase specification before changing code.

## Current phase: P1.2-B — Persistent Tutor Conversations

Implement only P1.2-B in the [MVP specification](docs/mvp-spec.md) (MVP-014): extend contextual Ask into persistent multi-turn tutoring conversations anchored to immutable lesson content. Conversations have stable identity scoped to owner, document, revision and semantic block; turns reuse the existing contextual-ask run lifecycle (pg-boss admission, budgets, fenced completion) and Pi Durable persistent sessions (one SQLite file per conversation, root conversation resumed across turns and worker restarts — never a reconstructed prompt). PostgreSQL stays authoritative for ownership, conversation metadata, committed question/answer messages and runs; turns are serialized per conversation. Do not start RAG, a generic memory subsystem, a second execution engine, ONYX integration, ink, voice, or the learning core.

P1.1-A is software-qualified, P1.1-B is browser-qualified, P1.1-C is software-ready (`P1_1_C_SOFTWARE_READY`), P1.2-A is merged and P1.2-B is in progress on `p1/tutor-conversations` with fake-provider CI coverage. Physical BOOX validation (`BOOX_HARDWARE_PENDING`), live-server authentication and real-provider validation remain pending. The [conditional phase decision](docs/adr/0001-conditional-p1-0-transition.md) still sets `P0_SOFTWARE_READY` and `P0_HARDWARE_CONDITIONAL`. P1.0 limitations and physical BOOX qualification remain open.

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
