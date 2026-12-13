# P2.0-D4 — Hybrid reflection

Status: `P2_0_D4_SOFTWARE_READY` pending the maintainer review gate (branch `p2/hybrid-reflection`; report, ADRs and roadmap updated on the exact final HEAD; CI run recorded in §8). Maintainer review round 1 findings R1–R9, round 2 residual findings R10–R12, and final-hardening findings R13–R14 are remediated and re-qualified on this branch (see §7); the phase stays at the review gate — no merge, no P2.0-E.

## 1. Goal and scope

Deferred reflection is the complement to D3 immediate workspace enrichment. LEMMA stays one logical agent with two enrichment mechanisms: relevant mutations during tutoring (D3) and a bounded deferred reflection over several newly committed learner interactions (D4).

Reflection is an independent durable run — dedicated `reflection` run type, its own task skill (`skills/workspace-reflection/SKILL.md`), its own native execution database (`<runId>.sqlite`), the same pg-boss queue, production worker, provider routing, fenced lifecycle and admitted USER.md/SOUL.md context (binding v4: read + mutation capability fingerprints). No new scheduler, queue, service, custom agent loop, MCP adapter or mutation engine exists; the trigger is one extra bounded sweep of the existing reconciler, and admission is one atomic per-owner PostgreSQL transaction. Reflection never blocks tutoring, never modifies its transcript and never invalidates an already committed answer.

## 2. Native discovery

The pinned Pi/Pi Durable 1.8.0 lifecycle was re-inspected (Harness/Conversation/submissions, `replay: "safe"` re-execution, request-id recovery) — the D3-qualified mechanisms. No native reflection hook exists, so per §5.3 of the learning-core spec the existing bounded reconciler was extended (sweep D) and reflection reuses the durable job mechanism with a minimal processed-source checkpoint. `runDurableReflection` (`apps/server/src/llm/pi-durable.ts`) executes the run through the same Harness machinery as ask/document runs, with the `lemma_workspace_reflection` task extension plus the D2-B read extension and the D3 mutation extension.

## 3. Architecture

```
reconciler sweep D (every LEMMA_RUN_RECONCILE_INTERVAL_SECONDS, bounded)
  → candidates: least-recently-SCANNED owners first (persisted cursor
    app.run_ownership.last_reflection_scan — fair, restart-safe, no starvation)
  → per-owner atomic admission tx (admission advisory lock first):
      limit checks → bounded indexed source selection (window count over the
      FULL pending set + LIMIT in SQL) → trigger check → INSERT
      app.reflection_sources (state 'admitted') ┐
      → INSERT app.agent_runs (runType 'reflection', │ one tx
      │   request.reflection = {sourceRunIds,kind,root}, │ (reservation +
      │   personalContext binding v4)                      │  admission +
      → pg-boss send + job_id/deadline + run_ownership     ┘  enqueue)
worker handleDiagnosticJob (runType 'reflection')
  → mandatory v4 binding check (R11: missing/invalid/older bindings fail
     closed before any inference)
  → build byte-bounded source-context envelope with the PINNED admission
     policy (R10: version + maxBytes recorded in request.reflection.sourceContext;
     on redelivery the rebuild must be byte-identical to the actual admitted
     native input recovered from the run's Pi Durable DB — any drift fails
     closed) — fail-closed binding check: exact reservation membership,
     succeeded contextual sources with committed question/answer records only
     (a legitimately empty attachment-only question is kept; a missing record
     fails closed) (R3/R11); strictly monotonic truncation with explicit
     metadata (R5)
  → runDurableReflection (own SQLite, workspace-reflection skill, read+mutation tools)
  → D3 unchanged: staging receipt → native lineage → fenced success tx
      (ADMISSION LOCK shared with admission → run success + answer +
       publishStagedProposalTx with reflection checks INSIDE the savepoint +
       exact-identity checkpoint verification → UPDATE app.reflection_sources
       → 'processed' + usage)                    ← checkpoints atomic
  → ANY terminal failure (post-claim, in-tx deadline/INVALID_OUTPUT,
     claim-time RUN_TIMEOUT/RUN_BUDGET_EXCEEDED, reconciler) goes through the
     ONE shared fenced finalizer finalizeFailedRunTx (R12), which reserves the
     batch ('failed') atomically with the failed transition; cancellation keeps
     sources eligible
```

Migration 0018 adds the `reflection` run-type gate, `app.reflection_sources` (composite ownership keys `(owner_id, reflection_run_id, source_run_id)`, FORCE RLS, column-scoped grants, cascade on run delete) and `run_ownership.created_at`. Migration 0019 (maintainer review) adds: the `failed` reservation state; the partial UNIQUE index `(owner_id, source_run_id) WHERE state = 'processed'` (database-level uniqueness of successfully processed source identities); the widened eligibility index (`state IN ('processed','failed')`); the indexed eligible-source selection path on `app.agent_runs (owner_id, run_type, status, created_at)`; and the persisted discovery cursor `run_ownership.last_reflection_scan`.

## 4. Trigger and source policy (deterministic, configurable server-side defaults)

| Policy | Default (env) | Enforced |
| --- | --- | --- |
| Trigger after N new committed interactions | 3 (`LEMMA_REFLECTION_TRIGGER_INTERACTIONS`) | admission tx |
| Inactivity trigger: ≥ M interactions after S seconds | 2 / 600 (`…_INACTIVITY_MIN_INTERACTIONS`, `…_INACTIVITY_SECONDS`) | admission tx |
| Max source interactions per batch | 8 (`LEMMA_REFLECTION_MAX_BATCH_SOURCES`) | admission tx, FIFO oldest-first, LIMIT in SQL |
| Max active reflections per learner | 1 | admission tx, checked BEFORE source selection |
| Cooldown between automatic reflections | 900 s (`LEMMA_REFLECTION_COOLDOWN_SECONDS`) | admission tx |
| Max automatic reflections / rolling 24 h | 4 (`LEMMA_REFLECTION_DAILY_CAP`) | admission tx |
| Max injected source context | 24 KiB (`LEMMA_REFLECTION_MAX_SOURCE_CONTEXT_BYTES`, floor 2048 = `REFLECTION_MIN_SOURCE_CONTEXT_BYTES`) | envelope builder, strictly monotonic exact-UTF-8 truncation |

No LLM-based trigger classification. Eligible sources are succeeded `contextual_ask` runs (standalone Ask interactions and tutor conversation turns) without a `processed` checkpoint and without a `failed` (reserved) reservation — per-source-run-id checkpointing, never a timestamp watermark, so late commits are never skipped. Failed runs, diagnostics, STT, document generation and reflection itself are excluded by the `run_type`/`status` filters (no recursive reflection). The eligible-source query transfers at most `maxBatchSources` rows (LIMIT in SQL) while the trigger count and inactivity timestamp are computed over the full pending set via window functions; the selection path is indexed (migration 0019). Candidate-owner discovery is bounded per pass (25) and fair: least-recently-scanned owners first, with the scan marker persisted in `app.run_ownership` so the cursor survives restarts and no owner starves.

## 5. Mutation and publication

The D3 staging, validation, lineage verification and fenced transactional publication pipeline is reused without duplicated business logic; all D3 limits, replay guarantees and error classification are unchanged. Reflection-specific restrictions are enforced twice — at staging (controlled `rejected` receipt) and again inside the publication savepoint (controlled rejection classified by the D3 controlled-rejection handler):

- demonstrated evidence must cite a committed textual learner source within the admitted batch (`SOURCE_NOT_IN_BATCH` for out-of-batch ids and for `"current"`; the reflection run itself is never learner evidence), and must not rest solely on incomplete learner text (`SOURCE_TEXT_TRUNCATED` when the source's committed question was truncated out of the injected envelope);
- no deferred contrary mastery downgrades (`CONTRARY_NOT_ALLOWED`);
- declarations, deletions and SOUL.md mutations remain unrepresentable; USER.md updates must equal the ADMITTED profile revision of the run's binding (in addition to the current-storage fence) at staging and at publication — a learner edit between admission and staging/publication yields `STALE_REVISION`, never an overwrite (a model proposing the newer revision is rejected);
- semantic evidence deduplication is preserved (immediate D3 `current`-run evidence and deferred batch evidence for the same source/skill collide as `DUPLICATE_OBSERVATION`).

The source binding is fail-closed everywhere: the context builder rejects missing, non-succeeded, duplicated or mismatched sources/reservations (`REFLECTION_SOURCE_INVALID`), and — distinguishing a legitimately empty attachment-only learner question (the question record exists with empty text) from a missing authoritative record — fails closed on any missing committed question or answer record. Reflection has no legitimate legacy execution mode: a valid v4 personal-context binding is mandatory before inference (missing, invalid or older bindings finalize `CONTEXT_UNRESOLVABLE` with no provider call). The publication transaction re-reads the run request and verifies the exact checkpoint identities before flipping them to `processed` (any mismatch fails the whole transaction closed). A standalone Ask's committed question (`app.ask_interactions`) resolves as the same committed textual learner source as a tutor conversation question when cited as demonstrated evidence (same succeeded-run gate, same ownership checks). Processed-source checkpoints commit atomically with successful reflection finalization, mutation outcome and usage; the partial unique index additionally guarantees at the database level that a source is successfully processed at most once per owner across all reflection runs. The source-context policy (version + byte budget) is pinned into the run request at admission; every redelivery rebuilds the envelope with the pinned policy and requires it to be byte-identical to the actual admitted native input recovered from the run's Pi Durable database, so evidence restrictions always correspond to the admitted native input even after configuration changes. Native-input verification fails closed (R13): only legitimate absence (no database file, no submission, or an unplaced queued input) proceeds; an unreadable existing database or an existing placed submission whose admitted user text cannot be extracted finalizes `NATIVE_INPUT_INVALID` without recovery. Failed-batch reservation (R12/R14) never depends on request validity: it reserves the admitted source rows directly from the trusted owner/run identity inside the shared fenced failure finalizer. The authoritative per-source D3 outcome is the published proposal when one exists, otherwise the latest (a rejected attempt followed by a published plan reports `published`), in both the injected source context and the run-detail reflection block.

Authoritative successful outcomes: `no_change`, `published`, `rejected` (surfaced owner-scoped in run detail). Controlled rejection consumes the batch without automatic regeneration; internal errors roll back the entire publication transaction including the checkpoints. A terminally FAILED reflection reserves its batch (`app.reflection_sources` state `failed`) for explicit retry only — automatic admission never re-admits reserved sources, while newer unrelated sources remain processable. Failed-batch settlement is centralized in the ONE shared fenced terminal-failure path (`finalizeFailedRunTx` in `worker/lifecycle.ts`): every failure path — worker post-claim, in-transaction deadline/INVALID_OUTPUT, claim-time RUN_TIMEOUT and RUN_BUDGET_EXCEEDED, reconciler — reserves the batch atomically with the successful failed transition; cancellation semantics are unchanged (cancelled runs keep their sources eligible). Explicit retry (`POST /api/runs/:id/retry`) re-admits the same sources with a fresh run, idempotent by idempotency key, bounded per batch (`LEMMA_REFLECTION_MAX_RETRIES`, default 2); successfully processed sources are never reconsidered.

## 6. Failure and visibility

Cancellation, deadline, authorization, attempt fencing and native recovery are the existing mechanisms (all reflection runs are ordinary fenced runs). Failed reflection never affects tutor answers and never causes unbounded automatic retries: a terminal failure reserves the batch for explicit bounded retry (cooldown + daily cap + max-one-active additionally bound automatic admissions), and cancelled runs leave their sources eligible again. Owner-scoped visibility goes through the existing run-detail mechanism: `GET /api/runs/:id` returns the optional `reflection` block (source batch, kind, mutation outcome) plus status, safe error code and usage; `GET /api/runs?type=reflection` lists reflection runs. The web RunPanel shows the batch/outcome and a bounded retry button. No dashboard; Atlas integration is deferred to F.

## 7. Qualification

Real PostgreSQL 18 (migrations 0001–0019), actual Pi Durable SQLite, the production `handleDiagnosticJob` (in-process and as real spawned child processes terminated at exact boundaries), and a deterministic wire-capturing fake provider. 40 integration tests in `apps/server/src/reflection/reflection.integration.test.ts` plus 17 server unit tests (`reflection-policy.test.ts`) and 7 contract tests (`agent-reflection.contract.test.ts`):

- **Triggers/limits/discovery**: 3-interaction trigger; 2-after-10-min-inactivity trigger; no trigger below thresholds; batch cap 8 oldest-first; bounded selection over a 40-row pending history (trigger counts the full set); fair discovery across bounded sweeps with 27 owners (every owner admitted exactly once; persisted scan cursor); cooldown skip + re-admission after cooldown (no source loss); daily cap (4/24 h); concurrent `Promise.all` triggers admit exactly one reflection with one reservation set; reconciler sweep admits and re-passes are no-ops while active.
- **R1 admission/finalization race**: admission and finalization share the admission advisory lock (both directions proven by holding the lock and observing admission/finalization block); a concurrent admission started inside the fenced publication tx serializes after commit and can never select stale sources; processed source identities are unique at the database level (partial unique index, 23505 on violation).
- **R2 admitted USER.md revision**: learner edit between admission and staging + model proposing the newer revision → controlled `STALE_REVISION` at staging, learner edit intact, batch consumed; the concurrent-edit-between-staging-and-publication case still rejects `STALE_REVISION` at publication.
- **R3 source-binding integrity**: context builder fails closed on missing/duplicated/mismatched/invalid sources and on reservation mismatch (unit-level and end-to-end, run failed `REFLECTION_SOURCE_INVALID`, zero partial checkpoints); exact checkpoint identities verified inside the publication transaction.
- **R5 truncation**: strictly monotonic termination on adversarial lengths (incl. the old 23-char fixed point), exact UTF-8 byte ceiling with multibyte text, eight-source batch at the 2048-byte minimum budget, deterministic output, explicit per-entry truncation flags; end-to-end `SOURCE_TEXT_TRUNCATED` staging rejection for evidence based solely on a truncated question.
- **R6 publication classification**: reflection-plan violations inside the savepoint are controlled rejections (qualified directly against `publishStagedProposalTx` independently of staging: `published: false, reason: SOURCE_NOT_IN_BATCH`, rejected receipt recorded, no business writes).
- **Atomic admission**: HR2 child aborts mid-admission → zero runs/reservations/jobs; fresh admission succeeds.
- **Execution/publication**: no-op reflection succeeds with outcome `no_change` and processed checkpoints; multi-section plan (graph addition + batch-sourced demonstrated observation + USER.md) publishes atomically (`published`); run detail exposes the reflection block; HR3 admission-committed-then-executed via fresh fetch.
- **Dedup/provenance/protection**: immediate-then-deferred duplicate → `DUPLICATE_OBSERVATION` controlled rejection, batch consumed; out-of-batch/`current`/contrary → staging rejections (`SOURCE_NOT_IN_BATCH`/`SOURCE_NOT_COMMITTED`/`CONTRARY_NOT_ALLOWED` on the wire); learner USER.md edit racing staging→publication → `STALE_REVISION`, learner edit intact; 24 KiB cap with large answers (≤ 24 KiB user message on the wire).
- **R7 authoritative outcomes**: rejected → corrected → published reports `published` in both the source-context entry and the run-detail reflection block.
- **R8 bounded terminal retries**: terminal failure (INVALID_OUTPUT, RUN_TIMEOUT, RUN_BUDGET_EXCEEDED via the shared finalizer) reserves the batch (`failed`); automatic re-admission is skipped; newer unrelated sources are admitted and processed normally; explicit retry of the reserved batch succeeds and consumes it; HR8/HR8b retry idempotency and `REFLECTION_RETRY_LIMIT` unchanged.
- **R10 replay-stable context**: the source-context policy (version + maxBytes) is pinned into the run request at admission; interruption after native completion, a changed budget and redelivery produce no provenance drift — no repeated inference, byte-identical rebuild (a drifted rebuild fails closed `REFLECTION_SOURCE_INVALID`), and an unchanged staging/publication decision.
- **R11 mandatory binding and source integrity**: missing, invalid or v3 bindings on a reflection run finalize `CONTEXT_UNRESOLVABLE` before any inference (no provider call); missing committed question/answer records fail closed while a legitimately empty attachment-only question is kept as `""`.
- **R13 fail-closed native-input verification**: `readAdmittedNativeInput` distinguishes legitimate absence from unreadable or invalid EXISTING native input. Absence means exactly: the database path does not exist (ENOENT only — EACCES/EPERM/EIO/ENOTDIR/ELOOP and any other filesystem error propagate and fail closed), no submission is recorded, or the input submission is still `queued` without an entry (the only lifecycle state that genuinely permits pre-input absence; an entry-less `unanswered` submission fails closed). Any open/read/scan error on an existing database, a non-input record under the run's request id, or a placed submission whose admitted user text cannot be extracted fails the run closed `NATIVE_INPUT_INVALID` with no provider call and the batch reserved — an existing submission is never recovered without validating its admitted context (regressions: unreadable database on first delivery; redelivery after native `done` with the placed user entry tampered; EACCES on the native path end-to-end, POSIX; entry-less `unanswered` submission end-to-end; reader-level coverage of ENOENT/empty-DB/queued/unanswered/done-with-text/garbage-file; legitimate absence with no database and with a submission-less database both still recover).
- **R14 request-independent failed-batch reservation**: `reserveFailedReflectionBatchTx` keys the reservation purely on the trusted `agent_runs.run_type` row and the admitted `reflection_sources` rows by owner/run identity — never on parsing the run request — so an invalid reflection payload that itself causes the terminal failure (`INVALID_REQUEST`) still reserves the admitted batch atomically with the fenced failed transition; regression: malformed request → failed run → all three sources `failed` → no automatic readmission, while newer unrelated sources are admitted normally.
- **Isolation/lifecycle**: FORCE RLS owner isolation on `reflection_sources`, cross-owner retry `RUN_NOT_FOUND`, cross-owner detail invisible; mid-run cancellation publishes nothing and leaves sources eligible; expired deadline → `RUN_TIMEOUT` + reserved batch; stale/terminal redelivery creates no duplicates.
- **Recovery matrix (real process termination)**:

| ID | Boundary | Result |
| --- | --- | --- |
| HR1 | Source committed before reflection discovery | reconciler sweep admits the batch; late commits stay eligible (no timestamp watermark) |
| HR2 | Interrupted reflection admission (child SIGABRT mid-tx) | full rollback: no run, no reservations, no job; fresh admission succeeds |
| HR3 | Admission committed before native execution | fresh fetch executes and publishes normally |
| HR4 | Staging committed before native tool result (child abort after staging tx) | row `staged`, no `ToolResultEntry`; redelivery replays `already_staged` on the wire, publishes exactly once, checkpoints processed once |
| HR5 | Native completion before PostgreSQL publication (child SIGTERM at post-tool request) | tool result durable, run not terminal; redelivery publishes exactly once with checkpoints |
| HR5-native (R9) | Native submission status `done` before PostgreSQL publication (child SIGABRT after `onNativeSubmissionDone`) | submission `done` with durable tool result, no publication; redelivery recovers WITHOUT repeated inference (provider request count unchanged), publishes exactly once with usage and source checkpoints; further redelivery changes nothing |
| HR6 | Interruption after real business writes, before commit (child abort at `graph.addition`) | whole tx rolled back (run not terminal, proposal `staged`, zero mutations, checkpoints `admitted`); redelivery publishes the whole plan exactly once |
| HR7 | Redelivery after successful commit | no duplicate publication/observations/revisions/checkpoints/usage |
| HR8 | Terminal failure then explicit retry | `INVALID_OUTPUT` failure reserves the batch; retry with same sources + fresh admission; idempotent replay by key; succeeds, consumes batch once; retry limit `REFLECTION_RETRY_LIMIT` enforced; processed sources never re-admitted |

Exactly-once business publication and atomic source checkpointing are proven by the HR4–HR7 database assertions; HR5-native additionally proves recovery without repeated inference at the native-completion boundary; exactly-once inference is NOT claimed in general (two stores cannot commit atomically).

- **Regressions**: full contracts/server/web suites on the exact final HEAD (see §8), including all D1–D3 suites (D3 M1–M7/M6b, D2-B RB1–RB7, D1 R1–R6, lifecycle, ask/tutor, memory, graph scale) unchanged and green; lint, typecheck, prettier, EOL and the Platform CI jobs green on the final HEAD.

## 8. Test counts and CI evidence (final HEAD)

- contracts: 158 tests / 10 files (incl. `agent-reflection.contract.test.ts`).
- server unit (non-integration): 218 tests / 21 files (incl. 17 `reflection-policy.test.ts`).
- server full suite (real PostgreSQL): 600 tests / 38 files, of which 47 D4 reflection integration tests (one POSIX-only EACCES regression runs on Linux CI); green on CI (on a single shared local container, load-sensitive hook/test timeouts and one local pg_dump backup/restore test fail under full parallel load but pass in isolation / on CI runners, and the backup/restore test fails identically on the unmodified reviewed HEAD in this environment; no assertion failures).
- web vitest: 119 tests / 13 files green.
- `pnpm check:eol` (LF-only), `pnpm format:check`, `pnpm lint`, and per-package `tsc --noEmit` green locally on the final HEAD.
- Platform CI is green on every pushed HEAD of `p2/hybrid-reflection`, both jobs (`checks`: EOL, prettier, eslint, typecheck, contracts/server/web suites on real PostgreSQL 18; `deployment-and-browser`: Playwright + clean-database dump/restore): run [49084097006](https://github.com/rawmnr/lemma/actions/runs/49084097006) on round-1 code HEAD `d2925c2`; run [49087404937](https://github.com/rawmnr/lemma/actions/runs/49087404937) on the R10–R12 remediation code HEAD `80bc11d`; run [49087881137](https://github.com/rawmnr/lemma/actions/runs/49087881137) on `5e50a15`; run [49088244165](https://github.com/rawmnr/lemma/actions/runs/49088244165) on `7f9bc99` (both jobs `success`; its first `checks` attempt failed only on a single unhandled teardown error — FATAL 57P01 from `pg_terminate_backend` in `memory.integration.test.ts`'s own `afterAll` database drop racing a pooled connection — after all 593 server tests and 38 files had passed, and the rerun of the failed job on the same SHA is green; that file's environment sensitivity is pre-existing, see above); run [49089307975](https://github.com/rawmnr/lemma/actions/runs/49089307975) on `4bfeedb`, both jobs `success`; run [49101870202](https://github.com/rawmnr/lemma/actions/runs/49101870202) on the R13–R14 final-hardening code HEAD `444327d` — server 597/38, contracts 158/10, web 119/13, both jobs `success`; run [49109652106](https://github.com/rawmnr/lemma/actions/runs/49109652106) on the R13 micro-fix code HEAD `821ea66` — server 600/600 (incl. the POSIX EACCES regression), contracts 158/10, web 119/13, both jobs `success` on the first attempt. The green run for the final pushed branch tip is also linked in the PR #36 description. PR #36.

## 9. Limitations

- Reflection inference and proposal execution may repeat after a crash (two stores cannot commit atomically); only business publication and checkpoints are exactly-once. HR5-native qualifies the no-repeated-inference recovery specifically at the native-completion boundary (request-id recovery). The source-context envelope is replay-stable only under the admission-pinned policy; a redelivery whose rebuilt envelope diverges from the admitted native input fails closed rather than proceeding.
- The inactivity trigger measures inactivity by the last committed eligible interaction; other activity (e.g. reading) does not reset it.
- A publication-time controlled rejection cannot be corrected within the same run (by design); the batch is consumed and the next automatic reflection or an explicit retry can propose again.
- A terminally failed batch is reserved for explicit retry and is not automatically reconsidered (by design, R8); cancelled runs leave their sources eligible.
- Reflection runs use the `general_reasoning` route (no dedicated role was added to the admin routing surface).
- Staging rows of reflection runs cascade-delete with their run row like D3; no retention janitor (deferred, as in D3).
- Real-provider and BOOX hardware qualification remain out of scope for this increment.
