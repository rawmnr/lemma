# Roadmap and phase gates

Only one phase is active at a time. Later items are directional, not commitments.

## P0 — Software ready; physical hardware qualification pending (active)

P0-S and P0-H are independent gates. `P0_SOFTWARE_READY` does not mean global P0 completion; `P0_HARDWARE_PENDING` remains active until the final APK is physically qualified.

### P0-S — Software qualification

- [x] Build baseline and optional ONYX APKs and compile Android instrumentation tests.
- [x] Pass deterministic model, capture-lifecycle, persistence-ordering, recovery and retry tests.
- [x] Execute safe synthetic Android integration tests where a device/emulator is available.
- [x] Configure and report pull-request CI for both variants.
- [x] Document dependency integrity, notices, unresolved redistribution obligations, and process-kill durability limits.

### P0-H — Physical hardware qualification

- [ ] Final-APK ONYX raw callbacks and live ink during motion.
- [ ] Pen-to-visible-ink latency against stock BOOX Notes; visible refresh/ghosting.
- [ ] Fresh physical annotation anchoring, native eraser and palm rejection.
- [ ] At least ten minutes of physical reading/writing and an airplane-mode device check.

Exit gate: both software and physical gates pass before P0 is complete. See [protocol](p0-hardware.md) and [qualification report](p0-result-template.md).

## P1 — Agentic reader (not started)

One vertical slice: publish a document to a self-hosted service, open on BOOX, annotate and submit a question, receive a contextual answer, reopen and retain the original ink and answer. Start with document-author and margin-tutor. Use a small web UI, a native pen adapter as qualified in P0, durable state, and a single configured agent/provider. Validate the actual reading experience before adding more tools.

Exit gate: successful real BOOX session, reliable persistence, handling of network interruption, no destructive reflow, clear errors and reproducible deployment.

## P2 — Learning core (not started)

Introduce topics, learner profile, diagnostic self-assessment, skill map, Socratic sessions and evidence-based progression. Resume from persistent learning state. Reuse the reader from P1.

Exit gate: complete diagnostic -> learning -> unaided assessment -> evidence-based progression -> resume loop, with tests rejecting unjustified promotions.

## Later (uncommitted)

Spaced review/FSRS, proactive research and document generation, richer exercises, cross-topic graph, MCP/CLI integration, portable exports, optional vector retrieval, advanced multi-device sync.

Do not implement these until core usage justifies them. Avoid premature multi-agent orchestration, graph databases, complex RAG, cloud accounts, and gamification.
