# LEMMA — Development instructions

## Mission

Build an e-ink-first, pen-first personal learning environment. Optimize for an excellent real learning session on the BOOX Go 10.3, not feature count.

Read [product vision](docs/product.md), [architecture](docs/architecture.md), [roadmap](docs/roadmap.md) and the current phase specification before changing code.

## Current phase: P1.0 — Self-hosted platform foundation

Implement only the P1.0 increment in the [MVP specification](docs/mvp-spec.md): PostgreSQL, local accounts, provider administration, durable diagnostic agent runs, minimal web UI and self-hosted deployment. Do not start the production Android client, document generation, the reader, or the learning core.

The [conditional phase decision](docs/adr/0001-conditional-p1-0-transition.md) sets `P0_SOFTWARE_READY`, `P0_HARDWARE_CONDITIONAL` and `P1_0_IN_PROGRESS`. Preserve the standalone Hardware Lab and its CI; this decision does not permit ONYX redistribution or waive production Android qualification.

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
