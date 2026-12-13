# P2.0-D4 — Hybrid reflection

Status: `P2_0_D4_SOFTWARE_READY` pending the maintainer review gate (branch `p2/hybrid-reflection`; report, ADRs and roadmap updated on the exact final HEAD; CI run recorded in §8).

## 1. Goal and scope

Deferred reflection is the complement to D3 immediate workspace enrichment. LEMMA stays one logical agent with two enrichment mechanisms: relevant mutations during tutoring (D3) and a bounded deferred reflection over several newly committed learner interactions (D4).

Reflection is an independent durable run — dedicated `reflection` run type, its own task skill (`skills/workspace-reflection/SKILL.md`), its own native execution database (`<runId>.sqlite`), the same pg-boss queue, production worker, provider routing, fenced lifecycle and admitted USER.md/SOUL.md context (binding v4: read + mutation capability fingerprints). No new scheduler, queue, service, custom agent loop, MCP adapter or mutation engine exists; the trigger is one extra bounded sweep of the existing reconciler, and admission is one atomic per-owner PostgreSQL transaction. Reflection never blocks tutoring, never modifies its transcript and never invalidates an already committed answer.

## 2. Native discovery

The pinned Pi/Pi Durable 1.8.0 lifecycle was re-inspected (Harness/Conversation/submissions, `replay: "safe"` re-execution, request-id recovery) — the D3-qualified mechanisms. No native reflection hook exists, so per §5.3 of the learning-core spec the existing bounded reconciler was extended (sweep D) and reflection reuses the durable job mechanism with a minimal processed-source checkpoint. `runDurableReflection` (`apps/server/src/llm/pi-durable.ts`) executes the run through the same Harness machinery as ask/document runs, with the `lemma_workspace_reflection` task extension plus the D2-B read extension and the D3 mutation extension.

## 3. Architecture

```
reconciler sweep D (every LEMMA_RUN_RECONCILE_INTERVAL_SECONDS, bounded)
  → per-owner atomic admission tx (advisory lock first):
      trigger check → limit checks → FIFO eligible source selection (≤ 8)
      → INSERT app.reflection_sources (state 'admitted')  ┐
      → INSERT app.agent_runs (runType 'reflection',       │ one tx
      │   request.reflection = {sourceRunIds,kind,root},  │ (reservation +
      │   personalContext binding v4)                      │  admission +
      → pg-boss send + job_id/deadline + run_ownership     ┘  enqueue)
worker handleDiagnosticJob (runType 'reflection')
  → build 24 KiB-bounded source-context envelope (question/answer/D3 outcome)
  → runDurableReflection (own SQLite, workspace-reflection skill, read+mutation tools)
  → D3 unchanged: staging receipt → native lineage → fenced success tx
      (run success + answer + publishStagedProposalTx + usage
       + UPDATE app.reflection_sources → 'processed')   ← checkpoints atomic
```

Migration 0018 adds the `reflection` run-type gate, `app.reflection_sources` (composite ownership keys `(owner_id, reflection_run_id, source_run_id)`, FORCE RLS, column-scoped grants, cascade on run delete) and `run_ownership.created_at` (non-RLS activity ordering for the bounded sweep; `app.agent_runs` itself is FORCE RLS).

## 4. Trigger and source policy (deterministic, configurable server-side defaults)

| Policy | Default (env) | Enforced |
| --- | --- | --- |
| Trigger after N new committed interactions | 3 (`LEMMA_REFLECTION_TRIGGER_INTERACTIONS`) | admission tx |
| Inactivity trigger: ≥ M interactions after S seconds | 2 / 600 (`…_INACTIVITY_MIN_INTERACTIONS`, `…_INACTIVITY_SECONDS`) | admission tx |
| Max source interactions per batch | 8 (`LEMMA_REFLECTION_MAX_BATCH_SOURCES`) | admission tx, FIFO oldest-first |
| Max active reflections per learner | 1 | admission tx |
| Cooldown between automatic reflections | 900 s (`LEMMA_REFLECTION_COOLDOWN_SECONDS`) | admission tx |
| Max automatic reflections / rolling 24 h | 4 (`LEMMA_REFLECTION_DAILY_CAP`) | admission tx |
| Max injected source context | 24 KiB (`LEMMA_REFLECTION_MAX_SOURCE_CONTEXT_BYTES`) | envelope builder, deterministic truncation |

No LLM-based trigger classification. Eligible sources are succeeded `contextual_ask` runs (standalone Ask interactions and tutor conversation turns) without a `processed` checkpoint — per-source-run-id checkpointing, never a timestamp watermark, so late commits are never skipped. Failed runs, diagnostics, STT, document generation and reflection itself are excluded by the `run_type`/`status` filters (no recursive reflection).

## 5. Mutation and publication

The D3 staging, validation, lineage verification and fenced transactional publication pipeline is reused without duplicated business logic; all D3 limits, replay guarantees and error classification are unchanged. Reflection-specific restrictions are enforced twice — at staging (controlled `rejected` receipt) and again inside the publication fence:

- demonstrated evidence must cite a committed textual learner source within the admitted batch (`SOURCE_NOT_IN_BATCH` for out-of-batch ids and for `"current"`; the reflection run itself is never learner evidence);
- no deferred contrary mastery downgrades (`CONTRARY_NOT_ALLOWED`);
- declarations, deletions and SOUL.md mutations remain unrepresentable; USER.md updates keep the admitted expected-revision fence (concurrent learner edits → `STALE_REVISION`, never overwritten);
- semantic evidence deduplication is preserved (immediate D3 `current`-run evidence and deferred batch evidence for the same source/skill collide as `DUPLICATE_OBSERVATION`).

A standalone Ask's committed question (`app.ask_interactions`) resolves as the same committed textual learner source as a tutor conversation question when cited as demonstrated evidence (same succeeded-run gate, same ownership checks). Processed-source checkpoints commit atomically with successful reflection finalization, mutation outcome and usage. Authoritative successful outcomes: `no_change`, `published`, `rejected` (surfaced owner-scoped in run detail). Controlled rejection consumes the batch without automatic regeneration; internal errors roll back the entire publication transaction including the checkpoints. Explicit retry (`POST /api/runs/:id/retry`) re-admits the same sources with a fresh run, idempotent by idempotency key, bounded per batch (`LEMMA_REFLECTION_MAX_RETRIES`, default 2); successfully processed sources are never reconsidered.

## 6. Failure and visibility

Cancellation, deadline, authorization, attempt fencing and native recovery are the existing mechanisms (all reflection runs are ordinary fenced runs). Failed reflection never affects tutor answers and never causes unbounded automatic retries (cooldown + daily cap + max-one-active bound it). Owner-scoped visibility goes through the existing run-detail mechanism: `GET /api/runs/:id` returns the optional `reflection` block (source batch, kind, mutation outcome) plus status, safe error code and usage; `GET /api/runs?type=reflection` lists reflection runs. The web RunPanel shows the batch/outcome and a bounded retry button. No dashboard; Atlas integration is deferred to F.

## 7. Qualification

Real PostgreSQL 18 (migrations 0001–0018), actual Pi Durable SQLite, the production `handleDiagnosticJob` (in-process and as real spawned child processes terminated at exact boundaries), and a deterministic wire-capturing fake provider. 22 integration tests in `apps/server/src/reflection/reflection.integration.test.ts` plus 12 server unit tests (`reflection-policy.test.ts`) and 7 contract tests (`agent-reflection.contract.test.ts`):

- **Triggers/limits**: 3-interaction trigger; 2-after-10-min-inactivity trigger; no trigger below thresholds; batch cap 8 oldest-first; cooldown skip + re-admission after cooldown (no source loss); daily cap (4/24 h); concurrent `Promise.all` triggers admit exactly one reflection with one reservation set; reconciler sweep admits and re-passes are no-ops while active.
- **Atomic admission**: HR2 child aborts mid-admission → zero runs/reservations/jobs; fresh admission succeeds.
- **Execution/publication**: no-op reflection succeeds with outcome `no_change` and processed checkpoints; multi-section plan (graph addition + batch-sourced demonstrated observation + USER.md) publishes atomically (`published`); run detail exposes the reflection block; HR3 admission-committed-then-executed via fresh fetch.
- **Dedup/provenance/protection**: immediate-then-deferred duplicate → `DUPLICATE_OBSERVATION` controlled rejection, batch consumed; out-of-batch/`current`/contrary → staging rejections (`SOURCE_NOT_IN_BATCH`/`SOURCE_NOT_COMMITTED`/`CONTRARY_NOT_ALLOWED` on the wire); learner USER.md edit racing staging→publication → `STALE_REVISION`, learner edit intact; 24 KiB cap with large answers (deterministic truncation, ≤ 24 KiB user message on the wire).
- **Isolation/lifecycle**: FORCE RLS owner isolation on `reflection_sources`, cross-owner retry `RUN_NOT_FOUND`, cross-owner detail invisible; mid-run cancellation publishes nothing and leaves sources eligible; expired deadline → `RUN_TIMEOUT`; stale/terminal redelivery creates no duplicates.
- **Recovery matrix (real process termination)**:

| ID | Boundary | Result |
| --- | --- | --- |
| HR1 | Source committed before reflection discovery | reconciler sweep admits the batch; late commits stay eligible (no timestamp watermark) |
| HR2 | Interrupted reflection admission (child SIGABRT mid-tx) | full rollback: no run, no reservations, no job; fresh admission succeeds |
| HR3 | Admission committed before native execution | fresh fetch executes and publishes normally |
| HR4 | Staging committed before native tool result (child abort after staging tx) | row `staged`, no `ToolResultEntry`; redelivery replays `already_staged` on the wire, publishes exactly once, checkpoints processed once |
| HR5 | Native completion before PostgreSQL publication (child SIGTERM at post-tool request) | tool result durable, run not terminal; redelivery publishes exactly once with checkpoints |
| HR6 | Interruption after real business writes, before commit (child abort at `graph.addition`) | whole tx rolled back (run not terminal, proposal `staged`, zero mutations, checkpoints `admitted`); redelivery publishes the whole plan exactly once |
| HR7 | Redelivery after successful commit | no duplicate publication/observations/revisions/checkpoints/usage |
| HR8 | Terminal failure then explicit retry | `INVALID_OUTPUT` failure; retry with same sources + fresh admission; idempotent replay by key; succeeds, consumes batch once; retry limit `REFLECTION_RETRY_LIMIT` enforced; processed sources never re-admitted |

Exactly-once business publication and atomic source checkpointing are proven by the HR4–HR7 database assertions; exactly-once inference is NOT claimed.

- **Regressions**: full contracts/server/web suites on the exact final HEAD (see §8), including all D1–D3 suites (D3 M1–M7/M6b, D2-B RB1–RB7, D1 R1–R6, lifecycle, ask/tutor, memory, graph scale) unchanged and green; lint, typecheck, prettier, EOL and the Platform CI jobs green on the final HEAD.

## 8. Test counts and CI evidence (final HEAD)

- contracts: 158 tests / 10 files (incl. 7 new `agent-reflection.contract.test.ts`).
- server unit (non-integration): 213 tests / 21 files (incl. 12 new `reflection-policy.test.ts`).
- server full suite (real PostgreSQL): 570 tests / 38 files, of which 22 new D4 reflection integration tests; green (two pre-existing load-sensitive timeouts on a single shared local container pass in isolation and on CI runners; no assertion failures).
- web vitest: 119 tests / 13 files green.
- `pnpm check:eol` (LF-only), `pnpm format:check`, `pnpm lint`, and per-package `tsc --noEmit` green locally on the final HEAD.
- Platform CI on the exact final HEAD `d22ebf08a3d2ba64c5d4da1afe1807824fcfbfa5`: run [49043987317](https://github.com/rawmnr/lemma/actions/runs/49043987317) — `checks` green (2m20s: EOL, prettier, eslint, typecheck, contracts/server/web suites with real PostgreSQL 18) and `deployment-and-browser` green (3m30s: Playwright + clean-database dump/restore). PR #36.

## 9. Limitations

- Reflection inference and proposal execution may repeat after a crash (two stores cannot commit atomically); only business publication and checkpoints are exactly-once.
- The inactivity trigger measures inactivity by the last committed eligible interaction; other activity (e.g. reading) does not reset it.
- A publication-time controlled rejection cannot be corrected within the same run (by design); the batch is consumed and the next automatic reflection or an explicit retry can propose again.
- Reflection runs use the `general_reasoning` route (no dedicated role was added to the admin routing surface).
- Staging rows of reflection runs cascade-delete with their run row like D3; no retention janitor (deferred, as in D3).
- Real-provider and BOOX hardware qualification remain out of scope for this increment.
