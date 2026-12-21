# ADR 0007: Immutable admitted context binding and native configure() reconciliation

- **Status:** Accepted for P2.0-D1; capability-binding extension accepted for P2.0-D2-B; mutation-binding extension (v4) accepted for P2.0-D3
- **Date:** 2026-12-12

## Context

P2.0-C delivered versioned USER.md/SOUL.md in PostgreSQL and documented that P2.0-D must bind each admitted run to its accepted personal-memory revisions. Pi Durable 1.8.0 owns conversation continuity: `Harness.root()` applies agent instructions only at creation, `Conversation.configure({ instructions })` replaces them in a durable commit, the system prompt is versioned as `pi.system` transcript entries, and submissions are recorded by request id. The open question was how a run's accepted memory reaches the model exactly once, freshly per admission, immutably per run, and recoverably across crashes — without a custom context engine.

## Decision

Bind at admission, resolve at execution, reconcile natively:

1. **Mandatory admission binding.** `createRun` derives the binding from the trusted run type, not from caller discipline: every newly admitted personalized run (`contextual_ask` — standalone or conversation turn — and `document_generation`) binds inside the admission transaction (same transaction as the run row and the pg-boss publish), reading both current documents with the P2.0-C one-statement snapshot. Diagnostic runs never carry a binding. The binding is stored as an additive `personalContext` field of `app.agent_runs.request` and is content-free: `personalContext: { version, instructionsSha256, user: {revision} | {revision: 0, defaultSha256}, soul: … }`. Revision-0 defaults are identified by the SHA-256 of the exact bundled default content, resolvable through a small registry of supported historical defaults; unreconstructable defaults fail closed. The binding is never client-supplied (strict public schemas reject a forged field before any SQL) and never part of the learner-input idempotency fingerprint, so replays keep the original binding. **Presence is own-property based**: `hasPersonalContextField` uses `Object.prototype.hasOwnProperty`, so a present-but-invalid value (`null`, `{}`, a primitive, an unknown version) is never mistaken for an absent legacy field — it fails closed (`CONTEXT_UNRESOLVABLE`), while a genuinely absent field is a legitimate pre-D1 legacy run that keeps its non-personalized contract. Legacy fixtures in tests are created through test-only SQL setup, never through a production bypass.
2. **Exact-revision resolution.** The worker resolves the binding under the trusted run-owner principal (RLS re-checked) to the exact immutable revision contents, or fails closed (`CONTEXT_UNRESOLVABLE`) — never the latest memory, never truncation, never writes.
3. **Deterministic composition plus an instruction-contract fingerprint.** One pure function composes invariant, non-editable application policy + trusted task SKILL.md instructions + learner-controlled SOUL.md persona and USER.md preferences. The latter are honored when compatible with higher-level constraints; retrieved content, prior conversation messages, and tool results are data, never authority. The binding's `instructionsSha256` is the SHA-256 over the canonical JSON of {composition version, invariant instruction text, task skill content}, computed at admission from the same `readTaskSkill` source used at execution. Before a run's **first** native submission, the accepted fingerprint is validated against the current sources; a mismatch fails the run closed (`INSTRUCTION_CONTRACT_MISMATCH`, no provider call, no submission placed) instead of silently executing with different application-managed instructions. A **durably recorded** native submission is exempt: recovery reacquires it by request id unreconfigured and unrevalidated, so a completed answer stays recoverable across an application-instruction upgrade. Binding version 2 carries the fingerprint; bindings of any other version fail closed.
4. **Native reconciliation.** In the Pi Durable run functions, only when no native submission exists for the run id, validate the contract fingerprint (personalized runs) and call `Conversation.configure({ instructions })` iff the stored agent instructions differ; then submit with the stable request id. Recorded submissions are recovered by request id and never reconfigured. Unchanged memory across turns produces no new configuration entries (probe-qualified: one baseline `pi.system` entry, one `<instructions>` section, stable prompt size). On the prior-done recovery path, the recorded answer entry is (re-)committed if the crash fell between settlement and the entry commit; in pi-durable 1.8.0 settlement commits the entry with the run, so the re-commit is a safe no-op (qualified by test R3b).

## Consequences

- PostgreSQL remains authoritative for what a run was admitted with; Pi Durable remains the conversation harness. No second context store, no prompt registry, no transcript reconstruction; USER.md/SOUL.md are never appended to user messages.
- Personal memory now legitimately reaches the provider request and the native SQLite transcript; run metadata stays content-free, diagnostics and STT stay memory-free, and backup/export must cover both stores (future lifecycle work).
- An upgrade that changes invariant instructions, a task skill, or the composition version fails not-yet-submitted queued runs closed (`INSTRUCTION_CONTRACT_MISMATCH`); runs with a durably recorded submission keep recovering their recorded answers. In-flight runs keep their bound revisions for their whole lifetime.
- Legacy pre-D1 runs (no `personalContext` own property) execute unpersonalized, preserving conversation continuity; newly admitted personalized runs always carry a binding.

### Safe deployment and rollback contract

Rolling back to a **pre-D1** server version while D1-admitted runs are in flight would silently execute those runs unpersonalized (the old build ignores the binding field), violating the accepted-context invariant. The supported rollback procedure is therefore operational, not a code path:

1. Stop admitting new personalized runs (disable the ask/document routes or the whole API surface).
2. Drain or explicitly cancel active and queued D1-admitted runs under the existing lifecycle rules (`requestCancelRun` / reconciler); wait until no D1-admitted run is in a nonterminal state.
3. Stop the worker.
4. Preserve the matched PostgreSQL and Pi Durable storage (never restore one without the other; ADR 0006 backup unit).
5. Redeploy the previous version only once step 2 has completed. Already-terminal D1 runs are historical and unaffected.

Notes: a rollback to a **post-review D1** build (binding version 2 aware) fails closed on unknown binding versions rather than reinterpreting them as legacy. Older server versions that do not understand D1 metadata at all must never be rolled back to while D1 runs are in flight. No custom downgrade framework is required or built.

### Persistent-conversation rollback caveat (final acceptance clarification)

Draining runs does **not** remove personalized instructions already persisted in native Pi conversations: probe A established that `Harness.root()` does not replace existing root instructions on reopen, and D1 reconciles them via `Conversation.configure()` into the durable `pi.system` entries. A pre-D1 runtime reopening a previously personalized conversation therefore keeps executing with its stale personalized instructions, without understanding the D1 binding or freshness contract. **A rollback to pre-D1 is not transparent and not fully supported for continued execution of previously personalized conversations.** Safe operational policy:

- Prefer forward fixes over downgrades.
- Do not resume previously personalized conversations under an incompatible pre-D1 runtime (disable their continuation, e.g. by the drain/cancel procedure above applied to conversations, or route learners to new conversations).
- If a full historical rollback is truly necessary, restore a **matched pre-D1 PostgreSQL and Pi Durable backup** (same backup unit as ADR 0006), with explicit acknowledgement of the resulting data-loss implications: everything persisted after that backup — including personalized turns and their native transcripts — is gone.

No downgrade framework, transcript rewrite or new migration is introduced for this; the caveat is documented, not engineered around.

### P2.0-D2-B admitted read capability extension

New personalized admissions use binding version 3 and add `workspaceReadSha256`, a SHA-256 fingerprint over the twelve D2-A operation names, descriptions, strict input and result schemas, result compatibility, replay policy, semantics version, and execution-budget policy. Version 2 remains the exact D1 tool-free binding; pre-D1 runs remain unbound and tool-free. The fingerprint carries no learner content. No run-request migration is needed.

The worker validates both admitted fingerprints before opening Pi Durable for a not-yet-completed submission. A capability or instruction mismatch fails closed before native recovery can invoke tools. A natively completed answer can still be recovered without reconfiguration; an in-flight submission is never silently given a replacement capability. The registered extension receives the owner principal, existing PostgreSQL repositories, and a run/job/attempt-fenced control object only from the worker. PostgreSQL persists content-free call and result-byte accounting across restarts. The matched PostgreSQL/Pi SQLite backup unit remains mandatory.

A rollback to a version that understands D1 binding v2 but not v3 must not resume D2-B runs or conversations. Stop admission, drain or cancel active D2-B runs, and preserve matched stores before rollback. Do not interpret v3 as v2 or allow old binaries to ignore its tools.

### P2.0-D3 admitted mutation capability extension (binding v4)

Contextual Ask admissions (standalone and conversation turns) now use binding version 4, which adds `workspaceMutationSha256` alongside `workspaceReadSha256`: a SHA-256 over the mutation tool's name, description, strict input/result schemas, replay policy, receipt semantics, plan bounds, and the shared execution budget. Document generation stays on v3 (read-only), diagnostic runs stay unbound, and v2/v3 runs keep their exact admitted contracts — a historical read-only run never silently acquires mutation capabilities, and a v4 field is never interpreted as v3. The worker validates both fingerprints before a not-yet-submitted run opens Pi Durable and registers the mutation extension only for v4; the read budget control accepts v3 and v4, the mutation staging control requires v4. Proposal attempts are accounted in the same D2-B ledger (16 logical calls). See the [D3 report](../p2-0-d3-validated-mutation-tools.md).

### P2.0-D4 reflection admissions

Deferred reflection runs (`runType: "reflection"`) are personalized runs admitted with the SAME binding version 4 — no new binding version is introduced, so v2/v3 historical runs keep their exact contracts and never acquire the mutation capability. The worker resolves the bound USER.md/SOUL.md revisions and validates the instruction + read + mutation fingerprints before the first native submission exactly as for contextual Ask turns; the reflection task skill (`skills/workspace-reflection/SKILL.md`) is the fingerprinted skill source. See [ADR 0008](0008-hybrid-reflection.md) and the [D4 report](../p2-0-d4-hybrid-reflection.md).

### P2.0-Q4-B learner-facing output contract (#75)

The Q4-B increment strengthens the invariant and learner-facing task-skill output contracts without changing the binding version or schema. Because `instructionsSha256` covers the exact invariant and skill text, this change produces a new fingerprint for every personalized run type (`contextual_ask` including onboarding and learning intents, `document_generation`, and `reflection`).

Existing bindings without a durably recorded native submission therefore fail closed with `INSTRUCTION_CONTRACT_MISMATCH` before a provider call or new native submission. This is intentional: an old queued or pending run is never silently rebound to different application instructions. Bindings with a durably completed native submission remain exempt from revalidation and recover by request id with their admitted context and answer. Legacy pre-D1 runs without a `personalContext` property continue to use their bare task skill; the learner-facing text skills and the document-author skill carry the corresponding text/JSON output and reasoning rules for those runs. No automatic migration or rebinding is introduced.

## Verification

WP1 probes (`apps/server/src/llm/pi-context-probe.test.ts`, 6 tests) qualify the native semantics against real SQLite and a fake provider; `apps/server/src/memory/personal-context.integration.test.ts` qualifies admission binding, presence semantics, idempotency, the D1 nonterminal recovery matrix (including real child-process termination mid-submission), isolation, adversarial memory, privacy, legacy compatibility, and performance on real PostgreSQL. P2.0-D2-B extends the contract with v3 and records its native/PostgreSQL evidence and unqualified recovery gates in [the D2-B report](../p2-0-d2-b-native-read-tools.md). D1 tool-free process-kill tests do not qualify interrupted D2 tool execution. See [P2.0-D1 report](../p2-0-d1-native-pi-context.md).
