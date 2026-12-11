# LEMMA — Development instructions

## Mission

Build an e-ink-first, pen-first personal learning environment. Optimize for an excellent real learning session on the BOOX Go 10.3, not feature count.

Read [product vision](docs/product.md), [architecture](docs/architecture.md), [roadmap](docs/roadmap.md) and the current phase specification before changing code.

## Current phase: P2.0-D1 — Native Pi context integration (active increment on `p2/native-pi-context`)

P2.0-D1 is the authorized active increment on `p2/native-pi-context` (PR #29, maintainer review remediation applied): personal memory (USER.md/SOUL.md from P2.0-C) is injected into the native Pi Durable runtime for every newly admitted personalized run — a mandatory, immutable, content-free context binding in `app.agent_runs.request` (derived from the run type inside the admission transaction; v2 carries an instruction-contract fingerprint; present-but-invalid bindings fail closed by own-property presence) — exact-revision resolution under the owner principal at execution/recovery, a deterministic invariant+skill+SOUL+USER instruction composition, and native `Conversation.configure()` reconciliation only when no submission exists for the run id. See [docs/p2-0-d1-native-pi-context.md](docs/p2-0-d1-native-pi-context.md) (report status: `P2_0_D1_SOFTWARE_READY`) and [ADR 0007](docs/adr/0007-admitted-context-binding.md). P2.0-D1 does **not** authorize P2.0-D2 or any later increment: no workspace read tools, mutation tools, reflection, conversational onboarding, automatic USER.md enrichment, MCP adapter, Atlas UI or unrelated P1 refactors. Do not implement a later increment even if it looks straightforward.

The previous phase (P2.0-C, merged through PR #28): two durable, editable, learner-owned Markdown documents — USER.md and SOUL.md — as one append-only versioned document per (owner, kind) in PostgreSQL (`app.personal_memory_revisions`, migration `0015_personal_memory.sql`), with sparse revision-0 defaults, optimistic revision fencing, exactly-once mutations reusing the P2.0-A lock/claim protocol, a trusted internal agent boundary for USER.md only, a coherent personal-context snapshot, and the minimal authenticated `/api/memory` surface (report: [docs/p2-0-c-personal-memory.md](docs/p2-0-c-personal-memory.md), status `P2_0_C_SOFTWARE_READY`). P2.0-C did **not** authorize P2.0-D or any later increment.

The previous phase (P2.0-B, merged through PR #27, accepted HEAD `22112da78739802ced6a73abef0c20d32894b71f`, qualification 568/568 tests, both CI jobs green): the authoritative learner-skill mastery model in PostgreSQL — an append-only observation ledger (`app.skill_observations`) and a sparse materialized projection (`app.skill_mastery`, migration `0014_evidence_mastery.sql`) with exactly four mastery states (unknown, not_acquired, partial, acquired) and three independent provenance values (inferred, declared, demonstrated), a pure deterministic versioned transition policy, trusted-source admission with source-level deduplication and succeeded-run lineage validation, exactly-once mutations reusing the P2.0-A lock/claim protocol, deterministic projection reconstruction from the ledger, and the minimal authenticated `/api/mastery` surface (reads plus explicit learner corrections with server-assigned declared provenance). Report: [docs/p2-0-b-evidence-mastery.md](docs/p2-0-b-evidence-mastery.md), status `P2_0_B_SOFTWARE_READY`.

The previous phase (P2.0-A, merged through PR #26): the authoritative personal knowledge graph — domains, concepts and skills with stable per-learner identities, the five known relations, owner isolation via composite ownership keys and FORCE RLS, owner-scoped advisory-lock cycle prevention, deterministic search-before-create primitives, a transport-free typed business-service layer, bounded atomic graph additions with idempotent replay, and the minimal authenticated HTTP surface under `/api/graph` (report: [docs/p2-0-a-knowledge-graph.md](docs/p2-0-a-knowledge-graph.md), status `P2_0_A_SOFTWARE_READY`, accepted qualification 480/480 tests, both CI jobs green; its §11 integration contract is frozen).

The previous phase text (P1.2-D2, merged and kept for context): multimodal contextual Ask on `p1/multimodal-ask` — typed attachments (native ink snapshot, deterministic PNG crop, raw STT transcription) through the same Pi Durable conversation session to a vision-capable routed model, `VISION_NOT_SUPPORTED` on text-only routes, handwritten-only submission as an explicit action (report: [docs/p1-2-d2-multimodal-ask.md](docs/p1-2-d2-multimodal-ask.md), status `P1_2_D2_DEVICE_QUALIFIED_PROVIDER_PENDING`). P1.3-B (native push-to-talk capture in the Android reader shell, `window.lemmaAudio` channel, no raw audio persistence, never auto-submitted) is `P1_3_B_SOFTWARE_READY` on `p1/native-audio` (report: [docs/p1-3-b-native-audio.md](docs/p1-3-b-native-audio.md)). P1.2-D1 v2 (native-authoritative annotation sync behind `VITE_INK_SYNC`, default off) is on `p1/native-annotation-sync` (report: [docs/p1-2-d1-v2-native-sync.md](docs/p1-2-d1-v2-native-sync.md)); the abandoned PR #15 client architecture is superseded — do not revive it. P1.1-A is software-qualified, P1.1-B is browser-qualified, P1.1-C is software-ready, P1.2-A/B are merged (PR #10), P1.3-A is merged (PR #11), P1.2-C is merged (PR #13), and the physical BOOX Go 10.3 qualification report is [docs/p1-boox-qualification.md](docs/p1-boox-qualification.md). The [conditional phase decision](docs/adr/0001-conditional-p1-0-transition.md) still sets `P0_SOFTWARE_READY` and `P0_HARDWARE_CONDITIONAL`. P1.0 limitations and physical BOOX qualification remain open.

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
