# LEMMA — Development instructions

## Mission

Build an e-ink-first, pen-first personal learning environment. Optimize for an excellent real learning session on the BOOX Go 10.3, not feature count.

Read [product vision](docs/product.md), [architecture](docs/architecture.md), [roadmap](docs/roadmap.md) and the current phase specification before changing code.

## Current phase: P1.2-D1 — Annotation persistence and synchronization

Implement only P1.2-D1 on `p1/annotation-sync`: make native ink durable, server-backed
and offline-capable without changing the capture engine or the reader geometry (see
[docs/p1-2-d1-annotation-sync.md](docs/p1-2-d1-annotation-sync.md)). A versioned annotation
contract (`packages/contracts/src/ink.ts`) binds an annotation to (owner, document, revision,
layout, page, stable id) and preserves the ordered stroke history with page-normalized
vector samples, tool, time/pressure when available and the semantic anchor. PostgreSQL holds
private `app.ink_annotations` rows (composite immutable-revision foreign keys, bounded payload
CHECKs, owner-only FORCE RLS) plus an idempotent `app.ink_operations` log. Clients submit `put`
/ `delete` operations carrying a client `opId` and the acknowledged `baseSeq`; the server
applies them only at that sequence, so repeats return the recorded acknowledgement and stale or
conflicting destructive writes are refused. The web app owns a durable, account-scoped outbox
and all network work; native remains the capture source and only posts typed `annotations`
envelopes once a page is durably stored, and applies an acknowledged `restore` envelope (in
chunks, atomically, `last`-flagged) for the same page identity when it holds no local ink.

Three invariants are not negotiable in this increment: a snapshot that cannot be expressed
within the aligned transport limits is refused whole and visibly, never truncated (a clipped
snapshot reads as a deletion); every operation is persisted complete before its first send and
replayed with the same `opId`, with the server's fingerprint and recorded outcome deciding
applied/stale/rejected so a replayed refusal is never read as success; and a rebase onto newer
server state happens only on exact stroke/sample prefix equality, otherwise both states are
kept and the failure is visible. Local ink the web app has not durably queued is preserved
across logout, revocation and account switching inside the origin/account scope, and is never
synchronized under another identity.

Do not start CRDTs, WebSocket or realtime synchronization, a new service, handwriting
recognition, vision inference, OCR, a generic JavaScript bridge, an ink-engine rewrite, or P2.

P1.1-A is software-qualified, P1.1-B is browser-qualified, P1.1-C is software-ready
(`P1_1_C_SOFTWARE_READY`), P1.2-A and P1.2-B are merged (PR #10), P1.3-A is merged from
`p1/speech-to-text` (PR #11) with a deterministic fake transcription provider in CI, P1.2-C
(native ink in the production reader, experimental) is merged from `p1/native-ink` (PR #13),
P1.3-B (native audio capture) is merged from `p1/native-audio` (PR #14, report:
[docs/p1-3-b-native-audio.md](docs/p1-3-b-native-audio.md)), and P1.2-D1 is in progress on
`p1/annotation-sync` (`P1_2_D1_SOFTWARE_READY`, report:
[docs/p1-2-d1-annotation-sync.md](docs/p1-2-d1-annotation-sync.md)). The physical BOOX Go 10.3
qualification ran on `p1/boox-qualification` (report:
[docs/p1-boox-qualification.md](docs/p1-boox-qualification.md)): reader auth, rendering,
pagination, Ask, offline, revocation, isolation and the microphone permission gate pass
on-device; the WebView audio source fails on this firmware and pen/eraser/palm/panel-refresh
checks remain manual. Real speech recognition quality remains BLOCKED: the configured route is
the deterministic fake provider and no spoken input was used. P1.2-D1 is verified by real
PostgreSQL integration tests, deterministic client-protocol tests, a checked-in native fixture
that the shell encoder, the outbox and the server all replay byte for byte, and 24 on-device
instrumentation tests on the connected Go 10.3 (including a synthetic stroke driven through
durable persistence, the typed channel and the `synced` acknowledgement); no physical pen input
was used for it, so its pen-level checks stay `MANUAL_REQUIRED`. The [conditional phase decision](docs/adr/0001-conditional-p1-0-transition.md)
still sets `P0_SOFTWARE_READY` and `P0_HARDWARE_CONDITIONAL`. P1.0 limitations and physical
BOOX qualification remain open.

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
