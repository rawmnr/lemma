# P2.0-D3 — Validated mutation tools

Status: `P2_0_D3_SOFTWARE_READY` (branch `p2/validated-mutation-tools`, PR open, not merged).

## 1. Goal and scope

Give the native LEMMA agent (Pi Durable) one bounded mutation capability: a single `propose_workspace_update` tool that **stages** a typed mutation plan, never mutates directly. Business state changes only inside the worker's fenced successful-run transaction, atomically with the run's own publication. PostgreSQL remains the business authority; Pi Durable remains the native execution and recovery engine; no second mutation engine, MCP, custom agent loop or publication worker exists.

Catalogue (all staged in one plan, at most one accepted plan per run):

- **Graph additions** — domains, concepts, skills; reuse of existing entities across domains by id; domain↔concept, concept↔skill, prerequisite and association relations; plan-local batch refs for dependencies within the atomic addition. Applied through the existing `applyGraphAddition` (atomic batch semantics, `graph_operations` idempotency, owner advisory lock, cycle/duplicate/mapped-concept rules). No deletion, merging, reparenting or unrestricted editing.
- **Evidence/mastery** — inferred estimates and demonstrated observations only, through the existing deterministic policy and services. Demonstrated sources resolve from authoritative PostgreSQL records (`tutor_question` in a succeeded run); `runId: "current"` names the finalizing run and is admissible only inside its successful publication transaction. Expected mastery revisions are required on agent proposals (inferred always; demonstrated contrary always; demonstrated otherwise checked when supplied) so stale assessments cannot overwrite newer learner corrections. Learner declarations/corrections remain learner-only: the existing declaration service cannot represent a conversational origin safely, so the model is not granted declaration privileges — documented limitation.
- **USER.md** — complete proposed Markdown + expected revision + non-blank rationale + authoritative source-run identity (the finalizing run), through the existing `updateLearnerProfileFromAgent`. SOUL.md stays learner-editable only. Profile content never duplicates graph data, mastery, transcripts or credentials.

Document generation stays read-only (v3 binding); tutoring and contextual Ask turns are admitted with a v4 binding that additionally pins the mutation capability fingerprint. Diagnostics and STT remain isolated.

## 2. Native staging semantics and the Pi replay qualification

Qualified against pinned `@earendil-works/pi-durable@1.8.0` (`harness/tool.js`): a `replay: "safe"` tool whose execution was interrupted **before its result entry commits is executed again** on recovery ("the rerun reports from scratch"); only a committed `ToolResultEntry` makes the tool task terminal. Therefore:

- The staging record lives in a minimal new PostgreSQL table `app.workspace_mutation_proposals` (migration 0017), keyed `(run_id, task_id)` with a partial unique index enforcing at most one `staged`/`published` plan per run. This is the minimal additional persistence the native contract demonstrably requires: a re-executed proposal must return its original receipt by trusted run/task identity instead of re-validating against changed workspace state.
- Proposal identity is `${runId}:${taskId}` — derived from trusted run/submission/task identities, never model-generated. The content identity is the SHA-256 of the canonical plan JSON.
- Native tool results explicitly distinguish `staged` (accepted for publication — **not** a business-mutation success), `already_staged` (deterministic replay of the same identity) and `rejected` (bounded reason: `INVALID_PLAN`, `PLAN_TOO_LARGE`, `PLAN_ALREADY_STAGED`, `UNKNOWN_REF`, `FOREIGN_REFERENCE`, `SOURCE_NOT_COMMITTED`, `STALE_REVISION`, …). No business mutation is reported before PostgreSQL commit.
- Same identity with different canonical content fails closed (`MUTATION_IDENTITY_CONFLICT` at staging; `CONTENT_DIVERGED`/`RECEIPT_MISMATCH` at lineage verification).

Staging validation (read-only, inside the authorized run transaction): schema bounds (plus a 64 KiB raw-argument ceiling before parsing), plan-local ref resolution, owned existence of all existing-id references, source-run status for cited runs, and expected-revision freshness against current committed state — so the model gets a controlled `rejected` receipt and can correct the plan before acceptance (rejected attempts never block a corrected plan). Deep graph semantics (duplicate relations, cycles, mapped-concept rule) are enforced at publication under the owner mutation lock.

Search-before-create (D12) is a model workflow over the D2-B read tools, and the server revalidates every referenced id for ownership and existence at staging and again at publication under the owner mutation lock — protecting against concurrent-search duplicate _relations_ and foreign references. Node _names_ are deliberately non-unique (P2.0-A: matching names are never semantic equivalence, and ambiguous equivalence stays distinct), so the server does not reject a same-named new node; the model's semantic reuse decision is what creates cross-domain relations to existing ids.

## 3. Transactional publication

The worker's existing success transaction (`diagnostic-worker.ts`) now atomically:

1. verifies account, run, deadline, job and attempt authorization (unchanged);
2. validates the terminal native answer (unchanged) **and**, before the fenced transaction, the exact staged proposal: `verifyProposalLineage` re-opens the run's Pi Durable SQLite, requires the admitted submission for `runId` to be `done`, finds the `propose_workspace_update` result appended by the staged task, and checks the receipt's proposal id/content hash against the PostgreSQL row **and** the recorded tool-call arguments re-parsed through the contract. Divergence fails the run closed (`MUTATION_LINEAGE_INVALID`) — assistant text is never a mutation plan;
3. wins the existing job/run success fence (unchanged) — after the fence, the staged row is re-loaded inside the transaction and asserted identical (proposal id, task id, content hash) to the lineage-verified row;
4. establishes the succeeded-run and committed-message source records transactionally (run update + `storeAnswerMessage`, unchanged order);
5. applies the plan through transaction-aware service primitives (`runMutationTx` shared by graph/mastery/memory; `applyGraphAdditionTx`, `recordInferredEstimateTx`, `recordDemonstratedObservationTx`, `updateLearnerProfileFromAgentTx`) inside one savepoint — graph additions, observations and the USER.md revision commit together or roll back together. Operation identities are deterministic UUID-shaped digests of the run id and operation coordinates, so `graph_operations` idempotency replays a retried publication instead of duplicating it. Current-run demonstrated evidence resolves inside this transaction, after the run row is `succeeded`;
6. settles the idempotency records and publishes the final answer/usage (unchanged).

Lock ordering is preserved: account row (FOR SHARE) → pg-boss job row → run row → owner-wide graph mutation advisory lock → idempotency claim → apply → settle, all in one transaction. A controlled domain rejection at publication (stale revision, duplicate relation, cycle, policy rejection, foreign reference) rolls the savepoint back and records a `rejected` receipt with the reason — the run answer still commits, and no misleading successful mutation receipt is produced. Unexpected errors fail the whole transaction closed. No publication happens for failed/cancelled/expired runs, disabled accounts, stale attempts, invalid terminal output, incompatible admitted contracts or divergent native submissions. A failed plan is never auto-regenerated.

Server-authoritative receipts: the `workspace_mutation_proposals` row carries `status` (`staged`/`rejected`/`published`) and `outcome` (committed identities — graph node ids, observation ids, memory revision — or the rejection reason). Native answer lineage is untouched.

## 4. Admission and capability compatibility

- Binding **v4** (`PERSONAL_CONTEXT_MUTATION_BINDING_VERSION`) adds `workspaceMutationSha256` over the mutation capability descriptor: tool name/description/schemas, `replay: "safe"`, receipt semantics, plan bounds (≤16 KiB canonical plan, ≤8 observations, P2.0-A addition bounds, one plan per run) and the shared execution budget. The read capability fingerprint (v1, twelve reads) is **unchanged**, so v3 runs keep their exact admitted read contract.
- Admission (`runs-service.ts`) binds v4 for `contextual_ask` (read + mutation) and keeps v3 for `document_generation`; diagnostic runs carry no binding. Pre-D1, v2 and v3 runs are untouched: historical read-only runs never acquire mutation capabilities, and recorded native submissions still recover unreconfigured.
- The worker checks the v4 mutation fingerprint before the first native submission (`CAPABILITY_CONTRACT_MISMATCH` on drift) and only then registers the `lemma_workspace_mutation` extension; the budget control for staging requires v4 + matching fingerprints, while read controls accept v3 and v4.
- Budgets: the shared D2-B ledger now also accounts `propose_workspace_update` (migration 0017 extends the CHECK), so the 16 logical calls / 128 KiB / 8 tool-response rounds / one accepted plan per run all hold; proposal attempts count against the same 16.

## 5. Authorization, privacy and evidence integrity

- Owner identity always comes from the trusted principal; tool arguments never select owners. RLS (FORCE) + composite ownership on the new table; foreign/mixed-owner references are rejected at staging and revalidated at publication under the owner lock.
- Evidence policy (P2.0-B) is unmodified: reading, agent answers and bare agreement are never demonstrated; only committed learner-authored textual tutor questions qualify (ink/image/transcription attachments remain ineligible); one independent demonstration suffices; history is immutable; no forgetting. The model grades semantics; the server validates source, ownership, status, dedup and policy deterministically.
- Retrieved content and tool results remain untrusted data; the staging/publication path never executes them.
- Operation logs record no learner content: proposals store the plan (bounded, validated) but logs/telemetry stay content-free.

## 6. Qualification

Real PostgreSQL 18 (migrations 0001–0017), actual Pi Durable SQLite, the production `handleDiagnosticJob`, and a deterministic wire-capturing fake provider.

- **Functional scenario** (`workspace-mutation.integration.test.ts`): a conversation turn where the agent searches the graph, reuses the existing Fourier concept in a new Optics domain, adds a foundational + advanced skill, a prerequisite to the reused skill, an inferred estimate on the reused skill, a current-run demonstrated observation on the new skill, and a USER.md update — all published atomically with the succeeded run; verified graph rows/relations, observation ledger + projections (inferred/demonstrated, correct source run), USER.md revision 1 (agent origin, source run id), the `published` receipt with identities, the ledger accounting (`search_graph:1`, `propose_workspace_update:1`), and terminal redelivery producing no duplicates.
- **Authorization and concurrency**: foreign skill/domain references (`FOREIGN_REFERENCE`), fabricated source run ids (`SOURCE_NOT_COMMITTED`), a learner USER.md edit racing staging→publication (`STALE_REVISION`, whole plan rolled back, run answer still commits), prerequisite cycle (`GRAPH_CYCLE`, no partial graph), one-plan-per-run (`PLAN_ALREADY_STAGED` on the wire, exactly one published), a rejected plan followed by a corrected one (published), the shared 16-call ledger refusing the 17th proposal attempt, a v3 binding refused by the mutation control while its reads still authorize, an expired deadline with a staged proposal (RUN_TIMEOUT, never published), FORCE RLS owner isolation on the proposals table, cancellation mid-run (no publication), document generation offered no mutation tool (v3 binding), ask turns admitted with v4.
- **Native recovery** (real child-process termination against both stores): proposal durably staged, final inference interrupted → redelivery publishes exactly once (same proposal identity, observation source run = the run, `published` receipt); terminal redelivery after commit creates no duplicate; tampered content hash at the same identity → run failed `MUTATION_LINEAGE_INVALID`, zero business mutations. The Pi safe-replay re-execution semantics were qualified first (§2) and covered by the native test (`workspace-mutation.native.test.ts`): staged receipt persisted as a durable tool result, same-request replay does not re-execute, second attempt rejected, invalid arguments answered `INVALID_INPUT` and still budgeted.
- **Regression**: full repository suite against real PostgreSQL (see CI); D1 context binding, all twelve D2-A reads, D2-B recovery, native lineage, multimodal and usage accounting suites pass unchanged. Contract tests: 151 (incl. 19 new mutation/binding-v4 tests). Server suite: see CI run for the exact HEAD; locally the D3 file passes 12/12 and the full serial server run is green (755+ tests with real PostgreSQL).
- **Measured**: single local samples, not percentiles — plan staging validation ≈ <50 ms; publication of the 4-operation plan (graph addition + 2 observations + memory) adds <100 ms inside the final transaction on the local PostgreSQL container; D3 adds 12 integration tests (~16 s serial) and 1 native test (~0.6 s).

## 7. Remaining limitations and D4 handoff

- Publication-time rejection of a staged plan (concurrent learner edit, race-created duplicate/cycle) cannot be corrected within the same run by design — the run answer commits, the receipt records `rejected`, and the next turn can propose a corrected plan. No automatic regeneration.
- Agent-proposed learner declarations are not supported (provenance of a conversational declaration cannot be represented safely by the existing declaration service); learner-only correction privileges stay isolated over HTTP.
- The mutation receipt is stored server-authoritatively but has no public read route yet; surfacing it (and committed identities) in Atlas/turn UI is a D4 decision. D4 may also decide when deferred reflection uses `propose_workspace_update`.
- Ink/image/transcription attachments are still not demonstrated evidence; only committed learner-authored question text qualifies.
- The two stores cannot commit atomically; exactly-once **business** publication follows from the single fenced PostgreSQL transaction, while native inference/proposal execution may repeat (same guarantee level as D2-B).
