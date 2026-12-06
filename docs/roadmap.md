# Roadmap and phase gates

Only one phase is active at a time. Later items are directional, not commitments.

## P0 — Hardware qualification (active)

- [ ] Build and sideload a standalone Android test APK.
- [ ] Compare standard Android stylus events and Onyx accelerated ink paths.
- [ ] Render a deterministic paginated local HTML fixture.
- [ ] Annotate, persist/reopen and resolve a semantic block.
- [ ] Show a canned contextual answer without shifting the original ink.
- [ ] Record real-device results and choose a client architecture.

Exit gate: reproducible physical-device evidence and an explicit GO / CONDITIONAL GO / BLOCKED decision. See [protocol](p0-hardware.md).

## P1 — Agentic reader (not started)

One vertical slice: publish a document to a self-hosted service, open on BOOX, annotate and submit a question, receive a contextual answer, reopen and retain the original ink and answer. Start with document-author and margin-tutor. Use a small web UI, a native pen adapter as qualified in P0, durable state, and a single configured agent/provider. Validate the actual reading experience before adding more tools.

Exit gate: successful real BOOX session, reliable persistence, handling of network interruption, no destructive reflow, clear errors and reproducible deployment.

## P2 — Learning core (not started)

Introduce topics, learner profile, diagnostic self-assessment, skill map, Socratic sessions and evidence-based progression. Resume from persistent learning state. Reuse the reader from P1.

Exit gate: complete diagnostic -> learning -> unaided assessment -> evidence-based progression -> resume loop, with tests rejecting unjustified promotions.

## Later (uncommitted)

Spaced review/FSRS, proactive research and document generation, richer exercises, cross-topic graph, MCP/CLI integration, portable exports, optional vector retrieval, advanced multi-device sync.

Do not implement these until core usage justifies them. Avoid premature multi-agent orchestration, graph databases, complex RAG, cloud accounts, and gamification.
