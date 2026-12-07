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

## P1.1–P1.3 — Agentic reader (not started)

Publish a document, read it on BOOX and desktop, annotate and ask about it, then resume with the original ink, geometry and reply intact. Follow the [MVP increment gates](mvp-spec.md#7-delivery-sequence-and-exit-gates). Production BOOX acceptance still requires its physical evidence.

## P2 — Learning core (not started)

Introduce topics, learner profile, diagnostic self-assessment, skill map, Socratic sessions and evidence-based progression. Resume from persistent learning state. Reuse the reader from P1.

Exit gate: complete diagnostic -> learning -> unaided assessment -> evidence-based progression -> resume loop, with tests rejecting unjustified promotions.

## Later (uncommitted)

Spaced review/FSRS, proactive research and document generation, richer exercises, cross-topic graph, MCP/CLI integration, portable exports, optional vector retrieval, advanced multi-device sync.

Do not implement these until core usage justifies them. Avoid premature multi-agent orchestration, graph databases, complex RAG, cloud accounts, and gamification.
