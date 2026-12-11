# P2.0-D1 — Native Pi Context Integration

**Status:** implemented on `p2/native-pi-context` (PR open, not merged). Report status: `P2_0_D1_SOFTWARE_READY`. Primary requirement: MVP-020 (editable, living USER.md and personal SOUL.md under invariant pedagogical rules) — **context injection is now delivered and qualified**; conversational onboarding and automated enrichment remain deferred to P2.0-D2/E and later. P2.0-D2 and beyond are **not** implemented or authorized by this increment.

This is the fourth bounded increment of P2.0 ([learning core specification](p2-learning-core.md), §5, D13/D14/D20). It connects the P2.0-C personal-memory foundation to the existing Pi Durable execution runtime: every newly admitted personalized run binds the exact coherent USER.md/SOUL.md snapshot of its admission transaction in PostgreSQL, resolves those immutable revisions at execution and recovery time, composes them deterministically with the invariant application instructions and the task skill, and reconciles them into the native Pi Durable conversation via `Conversation.configure({ instructions })` — never by appending memory to user messages, never by a custom context engine.

## 1. Scope and normative references

Normative: [learning core §5 (D13–D15, D20)](p2-learning-core.md#5-agent-harness-and-memory-d13d15-d20), [MVP-020](mvp-spec.md), [P2.0-C §9/§10/§12/§14](p2-0-c-personal-memory.md) (the Pi discovery and the D-input contract), [ADR 0005](adr/0005-durable-runs-and-admission.md) (admission/recovery), [ADR 0006](adr/0006-pi-durable-diagnostic-runtime.md) (Pi Durable runtime), [ADR 0007](adr/0007-admitted-context-binding.md) (new: the binding + native reconciliation decision), the frozen [P2.0-A §11](p2-0-a-knowledge-graph.md#11-integration-contract-for-p20-b-evidence-and-mastery) contract (untouched), and the P2.0-D1 task instruction.

Non-goals (explicitly not built): D2 read tools, D3 mutation tools, D4 reflection, conversational onboarding, automated USER.md enrichment, automatic SOUL.md modification, knowledge-graph or mastery injection, MCP, new schedulers, embeddings/RAG, transcript compaction, a custom Pi storage backend, multi-worker changes, any new business write capability, UI. No migration was needed: the existing `app.agent_runs.request` jsonb carries the binding additively.

## 2. Native Pi API discovery (pinned `@earendil-works/pi-durable@1.8.0`)

Audited against the installed package in `apps/server/node_modules` (declarations + sources) and qualified by executable probes (see §3). Documented package behavior is cited to declaration files; experimentally observed behavior is labeled as probe evidence.

- `Harness.root(context, { agent })` creates the root conversation with the agent config when absent and **returns the existing conversation untouched otherwise** (`harness.js` `#create` early-returns the root id before applying `options.agent`). Probe A confirmed: reopening with different instructions leaves the original ones in place.
- `Conversation.configure(change, context)` applies an `AgentChange` in its **own durable commit** (`harness/types.d.ts` `Conversation.configure`); `instructions` replaces the stored instructions (`agent.js` `applyChange`). The system prompt is versioned in the transcript as `pi.system` entries: the agent's `instructions` render as the reserved `<instructions>` section; each generation's prepare phase plans a minimal `pi.system` patch (`prompt.js` `planSystemEntries`) so a request carries exactly the effective sections, and `pi-ai` renders the request's system prompt by replaying all system messages in order (`pi-ai/utils/transcript.js` `getCurrentSystemPrompt`).
- `Conversation.submit({ type: "input", content, requestId, whenBusy })` admits a durable submission; **a known requestId returns the existing submission without writing** (`submissions.js` `admitSubmission`), so redelivery reattaches instead of duplicating.
- `storage.submissionByRequest(conversationId, requestId)` and `harness.submission(id)` reacquire a recorded submission after reopen; `conversation.context(ctx, { at: entryId })` exposes a point-in-time view.
- Re-committing an already-committed assistant entry via `tx.entry(AssistantEntry, answer)` is a safe no-op (probed: redelivered ask reattach + recommit succeeds).

## 3. Experimental probe results (WP1)

Executable probes in `apps/server/src/llm/pi-context-probe.test.ts` (6 tests, real on-disk Node SQLite per scenario, deterministic fake OpenAI-compatible provider capturing every request body, close/reopen cycles simulating process termination). All pass.

| Probe | Question | Observed result |
| --- | --- | --- |
| A | Does `Harness.root()` with new instructions replace existing root instructions on reopen? | **No.** Root creation applies `agent` only when absent; reopen returns the existing conversation with instructions unchanged. The next submission's provider request still carries the original instructions. |
| B | `Conversation.configure({ instructions })` semantics | Replaces stored instructions in its own durable commit; persists across close/reopen; conversation id and committed user/assistant messages preserved; adds **no** synthetic messages or transcript entries; repeated identical `configure` adds no entries; the next provider request carries the new instructions exactly once (`<instructions>` appears once). |
| C | Configure committed, then "crash" before submission | On reopen: no submission exists for the new request id, `agent.instructions` is already the new value, and the subsequent submission's provider request sees exactly the configured instructions (one occurrence). Safe reconciliation is possible: compare `agent.instructions` with the desired string and configure only on difference. |
| D | Recorded submission recovery | `submissionByRequest`/`harness.submission` reacquire the exact submission after reopen; resubmitting the same requestId returns the same submission id with **no new provider call**; transcript counts unchanged (1 user, 1 assistant). |
| E | Later personal-memory edits | After `configure(B)` + a second turn, the current effective system prompt (all `pi.system` entries replayed) contains B only — superseded memory does not remain active. `context({ at: <first turn's assistant entry> })` still shows A: historical submission context and current configuration are distinct. Provider requests: turn 1 saw A, turn 2 saw B. |
| F | Unchanged memory across turns | Three consecutive turns with unchanged instructions: one baseline `pi.system` entry total, `<instructions>` exactly once per request, system prompt length stable (no accumulation). An explicit identical `configure` between turns adds nothing. |

Crash windows and limitations: a host/power failure can lose the newest SQLite commit (ADR 0006); `configure` is atomic per commit, so the boundary states are exactly the four P2.0-C cases (admitted-not-submitted / configured-not-submitted / submission placed / submission done), all handled in §7.

## 4. Final architecture and responsibilities

- **PostgreSQL (authoritative, unchanged role):** account ownership, personal memory revisions, run admission/identity/status/deadlines, and now the **admitted context binding** as an additive `personalContext` field of `app.agent_runs.request` (content-free: revision identities + SHA-256 default hashes + contract version).
- **Pi Durable (native harness):** conversation continuity, effective agent configuration, model-visible transcript, native submissions by request id, `pi.system` versioning, checkpoints. LEMMA owns only: the composition function, the exact-revision resolver, and the one reconciliation call (`configure` when no submission exists for the run id).
- **pg-boss:** dispatch, heartbeat recovery, bounded redelivery — unchanged.
- **One logical pedagogical agent:** all personalized paths (persistent tutor conversation, standalone ask, document generation) share one invariant identity and the same memory; per-conversation/per-run SQLite boundaries are unchanged. No subagents, no new prompt library: the existing `margin-tutor` / `document-author` SKILL.md files are reused verbatim.

New components (all small, all justified by a WP requirement):

| Component | File | Justification |
| --- | --- | --- |
| Binding schema + extraction (`personalContextBindingSchema`, `personalContextOfRequest`, `hasPersonalContextField`) | `packages/contracts/src/agent-context.ts` | WP2 persistence contract, versioned, content-free |
| Binder + exact-revision resolver + default registry (`bindPersonalContextTx`, `resolvePersonalContext`, `SOUL_DEFAULT_REGISTRY`) | `apps/server/src/memory/personal-context.ts` | WP2/WP3: coherent snapshot at admission; fail-closed resolution |
| Invariant instructions + deterministic composer (`INVARIANT_AGENT_INSTRUCTIONS`, `composePersonalizedInstructions`) | `apps/server/src/llm/instructions.ts` | WP4: one pure composition function |
| Native reconciliation (`reconcileInstructions`) inside the three Pi Durable run functions | `apps/server/src/llm/pi-durable.ts` | WP5: native `configure` only when no submission exists for the run id |
| Admission hook parameter (`bindContext`) in `createRun`; wired by `createContextualAsk` and `createDocumentGenerationRun` | `apps/server/src/runs/runs-service.ts`, `apps/server/src/ask/ask-service.ts` | WP2: binding inside the admission transaction |
| Worker resolution + fail-closed `CONTEXT_UNRESOLVABLE` | `apps/server/src/worker/diagnostic-worker.ts` | WP3/WP5: resolve under the trusted owner principal before any provider call |

## 5. Context-binding contract

Stored in `app.agent_runs.request.personalContext` (jsonb), constructed server-side inside the admission transaction:

```json
{
  "version": 1,
  "user": { "revision": 4 } | { "revision": 0, "defaultSha256": "<64 hex>" },
  "soul": { "revision": 2 } | { "revision": 0, "defaultSha256": "<64 hex>" }
}
```

- Built by `bindPersonalContextTx` from the P2.0-C one-statement snapshot (`findLatestRevisions`, `DISTINCT ON (kind)`) **inside the same transaction as the run insert and the pg-boss publish** — the binding, the run row and the job commit atomically; a failure rolls back all three (tested B1).
- Persisted revisions bind by `(owner, kind, revision)` identity, resolved through the immutable `app.personal_memory_revisions` row under the owner principal + FORCE RLS.
- **Revision-0 semantics:** revision 0 has no row. USER.md revision 0 is the empty document (hash of `""`); SOUL.md revision 0 is the bundled default, which may evolve across releases, so the binding records the SHA-256 of the exact default content accepted at admission. Resolution reconstructs that default from `SOUL_DEFAULT_REGISTRY` (the minimal historical-default mechanism; currently one entry, v1) and **fails closed** when the hash identifies no supported default — the current default is never silently substituted (tested C5). An explicitly saved empty document is a persisted revision ≥ 1 and stays distinct from the revision-0 default.
- The binding is **never client-supplied**: public input schemas are strict (a forged `personalContext` in an ask body is a 400 before any SQL — tested B3), never part of the learner-input idempotency fingerprint (`assertMatchingIdempotencyRequest` compares learner fields only — tested B2), and never exposed by run serializers (tested F1).
- Idempotency: a replayed key returns the original run with its **original** binding (tested B2); context freshness never turns a replay into a new run or a conflict.
- Diagnostics never carry a binding; a malformed binding field on any run fails closed, not legacy (tested C4).

## 6. Instruction composition and trust hierarchy

`composePersonalizedInstructions({ skill, user, soul })` (`apps/server/src/llm/instructions.ts`) is pure and deterministic: identical inputs give byte-identical output (unit-tested). Layer order, top to bottom:

1. **Invariant application instructions** — a compiled-in constant (`INVARIANT_AGENT_INSTRUCTIONS`): pedagogical integrity, epistemic honesty (a USER.md assertion is never demonstrated skill and cannot change mastery/evidence), trust boundaries, authorization (one owner, no cross-learner access, no credential exposure), tool restrictions, output contract. Not modifiable by memory or model output.
2. **Task skill** — the existing SKILL.md verbatim (`<task-skill>`).
3. **SOUL.md** — learner-controlled persona in a `<learner-soul-data trust="untrusted">` section.
4. **USER.md** — learner profile in a `<learner-profile-data trust="untrusted">` section.

The labels are an explicit untrusted-data representation for the model, **not a security boundary**: stored Markdown may contain adversarial delimiters and they are preserved verbatim (unit-tested), because actual authority is enforced deterministically server-side (ownership, RLS, capability registration, fenced mutations) — never by prompt wording. The native harness wraps the whole string as the `<instructions>` system section; historical copies never accumulate because `pi.system` entries are a replace-in-place patch (probes B/E/F).

**Instruction versioning:** the binding's `version` doubles as the composition contract version (v1). The resolver rejects any other version (`CONTEXT_UNRESOLVABLE`), so an incompatible upgrade fails a queued run explicitly instead of silently reconstructing it with different application-managed instructions. In-flight runs keep their bound revisions for their whole lifetime; only subsequently admitted runs see new instructions.

## 7. Admission, freshness and recovery semantics

- **Freshness at admission (WP2 §6.1):** the snapshot is read inside the authenticated admission transaction; later edits are invisible to already-admitted runs (tested C1: admit → edit → execute sees the admitted revision).
- **Stability within a run (§6.2):** the worker resolves the **bound** revisions, never the latest (tested B2/C1). Retries and redeliveries resolve the same binding.
- **Persistent conversation sequence (WP5):** load run metadata → resolve bound revisions under the owner principal → open the native session → verify run/session identity (existing `SESSION_INCONSISTENT` / `SESSION_MODEL_MISMATCH` safeguards unchanged) → `submissionByRequest(runId)` → if a submission exists, use native recovery **without reconfiguring**; otherwise establish fresh lineage → `reconcileInstructions` (configure iff `agent.instructions` differs) → submit with the stable request id → existing wait/commit → existing PostgreSQL attempt fence.

Recovery distinction (A–F of WP5 §9), all covered by tests:

| Case | Behavior | Test |
| --- | --- | --- |
| A. Admitted in PG, no native submission | Reconcile config if needed, submit fresh; bound revisions used | C1, A1/A2 |
| B. Native config committed, no submission | Recovery finds no submission; `agent.instructions` already equals the composed value, so reconciliation is a no-op; submit sees exactly the accepted context | probe C, A3/A4 |
| C. Native submission placed/pending | Reacquired by request id, `whenBusy: "reject"` preserved; never reconfigured | probe D, C2/C3 |
| D. Native answer committed, PG finalization missing | Prior-done recovery replays the recorded answer; no new provider call; PG fence commits at most once | C2/C3 (duplicate delivery + stale attempt: one provider call, one answer) |
| E. PG run already terminal | Claim settles the job, nothing executes | C2/C3 |
| F. Divergent native session | Existing `SESSION_INCONSISTENT` fail-closed path, unchanged | existing tutor tests stay green |

Provider inference is **not** exactly once (unchanged, ADR 0005/0006): external repetition is possible; fenced publication is once.

## 8. Legacy compatibility (WP6)

- Pre-D1 durable conversations resume without history reconstruction (native reopen); their **next newly admitted personalized turn** receives personal context while previous committed answers stay unchanged (tested G1).
- Already-admitted legacy runs (request without `personalContext`) keep their pre-D1 **non-personalized** execution contract — executed with the bare skill instructions, exactly as before (tested G1). There is no blanket bypass: every newly admitted personalized run gets a binding (B1).
- A present-but-invalid binding is not legacy — it fails closed (C4).
- No SQL migration; existing document revisions, reader geometry, multimodal attachment paths and all P1 sessions are untouched (their suites stay green; the three pre-existing environment failures in `lifecycle.integration.test.ts` "advances … past over 25 …" are baseline failures on clean main in this environment, unrelated to this change).
- Single-worker deployment contract unchanged; no migration; rollback = redeploy previous version (in-flight runs then execute unpersonalized per the legacy policy).

## 9. Privacy and storage implications (WP7)

Personal memory is now part of the model-facing context for personalized runs — and legitimately lives in the authorized provider request and the native Pi Durable SQLite transcript. Consequences:

- The binding and all run metadata are **content-free** (revision identities + hashes only); run summary/detail/interaction serializers expose no personal text (tested F1).
- Personal Markdown never appears in logs, error payloads, telemetry, job metadata or CI artifacts; `CONTEXT_UNRESOLVABLE` messages name codes and revision numbers only.
- Diagnostics and STT never receive personal memory (tested F1 for diagnostics; STT path untouched).
- Native SQLite now stores personal memory inside the composed `<instructions>` section of per-run/per-conversation databases: it participates in the existing `LEMMA_PI_DURABLE_DIR` backup/restore unit (ADR 0006 — back up the directory with the matching PostgreSQL backup, worker stopped), and future account export/deletion must cover both stores. No new privacy lifecycle subsystem was built in D1.

## 10. Measured performance (WP8 H)

Measured on the local qualification stack (PostgreSQL 18.6 Docker, fake provider over loopback), from the H1 test log:

- Admission with binding (full admission transaction incl. snapshot + insert + pg-boss publish): **40.7 ms / 79.5 ms** across runs.
- Exact-revision resolution of a max-size binding: **9.7 ms / 21.0 ms**.
- Instruction composition: **< 0.1 ms**.
- Additional admission queries: exactly one (`DISTINCT ON` snapshot); resolution: two indexed point lookups.
- Effective prompt at maximum supported memory (USER.md 12,000 + SOUL.md 4,000 code points): **20,646 chars**, memory present exactly once, one `<instructions>` section; prompt size stable across turns with unchanged memory (probe F; A3/A4 assert stability within 500 chars).
- End-to-end personalized turn incl. fake provider round trip: 165–217 ms.

No latency targets are claimed; these are measurements, not guarantees.

## 11. Qualification evidence (WP8)

All integration evidence ran on real PostgreSQL 18.6 (local Docker, `TEST_DATABASE_URL` set, DB skip guard active), real pg-boss, real Pi Durable Node SQLite files, and a deterministic fake provider capturing the actual request bodies. **Automated checks only** — no real-provider or on-device claim.

- **WP1 probes:** `pi-context-probe.test.ts`, 6 tests (A–F above).
- **Composition unit tests:** `instructions.test.ts`, 5 tests (determinism, layer order, verbatim adversarial content, empty USER default).
- **Contract tests:** `agent-context.contract.test.ts`, 5 tests (binding schema, revision-0 hash rule, version pinning, no extra fields, extraction).
- **Integration tests:** `personal-context.integration.test.ts`, 19 tests on real PostgreSQL + SQLite + fake provider — A1 defaults-by-hash, A2 custom memory layered once, A3/A4 continuity + freshness per admitted run, A5 graph not injected, B1 atomic binding + failed admission leaves nothing, B2 replay keeps original binding / new request binds new snapshot, B3 client cannot forge a binding, B4 concurrent admissions, C1 admitted-not-latest, C2/C3 redelivery/restart/stale attempt (one provider call, one answer), C4 foreign/malformed binding fail-closed, C5 unknown default hash fail-closed, D1 two-account isolation, D2/D3 foreign revision + admin RLS lockout, D4 disabled owner cancelled, E1 adversarial memory changes no domain state, F1 privacy surfaces clean + diagnostics memory-free, G1 legacy run unpersonalized then personalized follow-up with continuity, H1 measured performance at max sizes.
- **Regression:** CI on the PR HEAD (run 48863478620, both jobs green after one runner-flake rerun): `checks` job — server suite **423/423** on real PostgreSQL, contracts **108/108**, web **119/119**, plus typecheck/build/lint/format/EOL; `deployment-and-browser` job — **35/35** Playwright e2e including the compose-stack restart recovery. The ask/tutor/lifecycle suites had to apply the full current migration chain (0013–0015) in their throwaway databases, because admission now reads the memory table; that is the only test-infra change. Locally, 3 tests fail only in this sandbox (two `lifecycle` "past over 25" timing tests fail identically on clean `main` here, and one `memory` backup/restore flake under full parallel load that passes in isolation on main and branch) — CI runs all 423 green.

## 12. Known limitations

- Fake-provider tests prove context delivery and recovery mechanics, not model behavior; no universal prompt-injection resistance is claimed (E1 asserts domain-state invariance, not model obedience).
- Revision-0 SOUL.md bindings fail closed if the bundled default changes and the old hash is not in `SOUL_DEFAULT_REGISTRY` — deliberate; add historical defaults to the registry when the default evolves.
- The owner-wide memory lock and admission lock serialize per-owner writes/admissions as before; not re-measured under multi-tenant bursts (none exist in P2).
- In-flight runs during a software upgrade keep their bound revisions; a composition-version bump fails queued v1 runs closed rather than reconstructing them (documented contract).
- Real-provider and physical-device qualification are reported separately and were not executed here.

## 13. Integration contract for D2

D2's bounded owner-scoped read tools can rely on: (1) the run binding in `app.agent_runs.request.personalContext` (versioned, content-free) as the provenance of what the run saw; (2) `resolvePersonalContext` as the single exact-revision resolver; (3) the invariant instructions layer as the fixed top of the composed prompt, so tool descriptions and results are always untrusted data below policy; (4) native `pi.system` patching for any future instruction change (reconcile-only-when-no-submission semantics in `reconcileInstructions`). D1 adds no abstraction that makes D2–D4 harder: one logical agent, one composition function, one resolver, no duplicated context store.

## 14. Final readiness decision

`P2_0_D1_SOFTWARE_READY` — every mandatory gate in §16 of the task passed with executable evidence: actual model calls receive the intended personalized context; USER.md/SOUL.md remain versioned PostgreSQL entities; freshness is established at admission; accepted context is immutable per run; native continuity and recorded-submission recovery are preserved; crash boundaries are probe-qualified; idempotent replay retains the original context; cross-account isolation, adversarial memory, privacy and legacy compatibility are demonstrated; no new business write capability exists; existing suites stay green (modulo the two pre-existing environment failures noted in §8).
