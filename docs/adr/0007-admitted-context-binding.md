# ADR 0007: Immutable admitted context binding and native configure() reconciliation

- **Status:** Accepted for P2.0-D1
- **Date:** 2026-12-12

## Context

P2.0-C delivered versioned USER.md/SOUL.md in PostgreSQL and documented that P2.0-D must bind each admitted run to its accepted personal-memory revisions. Pi Durable 1.8.0 owns conversation continuity: `Harness.root()` applies agent instructions only at creation, `Conversation.configure({ instructions })` replaces them in a durable commit, the system prompt is versioned as `pi.system` transcript entries, and submissions are recorded by request id. The open question was how a run's accepted memory reaches the model exactly once, freshly per admission, immutably per run, and recoverably across crashes — without a custom context engine.

## Decision

Bind at admission, resolve at execution, reconcile natively:

1. **Admission binding.** Inside the run-admission transaction (same transaction as the run row and the pg-boss publish), read both current documents with the P2.0-C one-statement snapshot and store a content-free binding — `personalContext: { version, user: {revision} | {revision: 0, defaultSha256}, soul: … }` — in `app.agent_runs.request`. Revision-0 defaults are identified by the SHA-256 of the exact bundled default content, resolvable through a small registry of supported historical defaults; unreconstructable defaults fail closed. The binding is never client-supplied and never part of the learner-input idempotency fingerprint, so replays keep the original binding.
2. **Exact-revision resolution.** The worker resolves the binding under the trusted run-owner principal (RLS re-checked) to the exact immutable revision contents, or fails closed (`CONTEXT_UNRESOLVABLE`) — never the latest memory, never truncation, never writes.
3. **Deterministic composition.** One pure function composes invariant application instructions + task SKILL.md + SOUL.md + USER.md (the last two as labeled untrusted data, verbatim) into the agent's single `instructions` string. The binding version pins the composition contract version.
4. **Native reconciliation.** In the Pi Durable run functions, only when no native submission exists for the run id, call `Conversation.configure({ instructions })` iff the stored agent instructions differ; then submit with the stable request id. Recorded submissions are recovered by request id and never reconfigured. Unchanged memory across turns produces no new configuration entries (probe-qualified: one baseline `pi.system` entry, one `<instructions>` section, stable prompt size).

## Consequences

- PostgreSQL remains authoritative for what a run was admitted with; Pi Durable remains the conversation harness. No second context store, no prompt registry, no transcript reconstruction; USER.md/SOUL.md are never appended to user messages.
- Personal memory now legitimately reaches the provider request and the native SQLite transcript; run metadata stays content-free, diagnostics and STT stay memory-free, and backup/export must cover both stores (future lifecycle work).
- A software upgrade that changes invariant instructions or the composition version fails queued runs with an unsupported binding version closed, instead of silently reconstructing them; in-flight runs keep their bound revisions.
- Legacy pre-D1 runs (no binding field) execute unpersonalized, preserving conversation continuity; newly admitted personalized runs always carry a binding.

## Verification

WP1 probes (`apps/server/src/llm/pi-context-probe.test.ts`, 6 tests) qualify the native semantics against real SQLite and a fake provider; `apps/server/src/memory/personal-context.integration.test.ts` (19 tests) qualifies admission binding, idempotency, recovery matrix, isolation, adversarial memory, privacy and legacy compatibility on real PostgreSQL. See [P2.0-D1 report](../p2-0-d1-native-pi-context.md).
