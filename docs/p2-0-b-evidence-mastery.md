# P2.0-B — Evidence and mastery engine

**Status:** implemented on `p2/evidence-mastery-engine` (PR open, not merged). Report status: `P2_0_B_SOFTWARE_READY`. Primary requirement: MVP-022 (evidence and mastery); structural foundations for MVP-024 (implicit evidence gates). P2.0-C and later are **not** implemented or authorized by this increment.

This is the second bounded increment of P2.0 ([learning core specification](p2-learning-core.md)): the authoritative learner-skill mastery model. An append-only observation ledger and a materialized projection in the authoritative PostgreSQL, a pure deterministic transition policy over the four mastery states and three provenance values, trusted-source admission with source-level deduplication, exactly-once mutations reusing the P2.0-A protocol, and the minimal authenticated HTTP surface for inspection and explicit learner corrections. No LLM invocation, agent tool, MCP adapter, UI, forgetting engine or semantic grading exists in this increment; its qualification is software-level only.

## 1. Scope and normative references

Normative: [learning core §2.1 (mastery projection, evidence)](p2-learning-core.md#21-atomic-units-d01d03-d06-d11d12), [§3 (learner model and evidence policy, D04–D05, D08, D16–D17)](p2-learning-core.md#3-learner-model-and-evidence-policy-d04d05d08-d16d17), [P2.0-A §11 integration contract](p2-0-a-knowledge-graph.md#11-integration-contract-for-p20-b-evidence-and-mastery), and the P2.0-B task instruction (maintainer decisions). Everything below implements those decisions; where the instruction left an implementation ambiguity, the resolution is recorded in §13.

Non-goals (explicitly not built): USER.md/SOUL.md, conversational onboarding, Pi tools, MCP adapter, agentic inference execution, reflection, Socratic tutoring, exercise generation, semantic answer grading, provider calls, document-skill links, goals, recommendations, Atlas/Home UI, mastery visualization, spaced repetition, forgetting curves, numeric confidence, prerequisite mastery propagation, event-sourcing framework, scheduler, worker, graph database, new infrastructure, P1 refactors, account deletion.

## 2. Exact persistence model

Migration `0014_evidence_mastery.sql` (idempotent, run as `lemma_migrator`, additive on top of current main; no existing table, grant or P2.0-A path is touched).

### 2.1 `app.skill_observations` — append-only ledger

| Column | Constraint |
|---|---|
| `id uuid` | PK |
| `owner_id text` | FK `public."user"(id)` ON DELETE RESTRICT |
| `skill_id uuid` | composite FK `(skill_id, owner_id) → graph_skills(id, owner_id)` ON DELETE RESTRICT |
| `seq integer` | `>= 1`, `UNIQUE (owner_id, skill_id, seq)` — the server-assigned monotonic per-skill order |
| `op_key uuid` | NULL; the stable logical operation identity (`graph_operations.op_key`) for direct audit |
| `provenance text` | `inferred` \| `declared` \| `demonstrated` |
| `source_kind text` | `agent_inference` \| `learner_declaration` \| `tutor_question` |
| `source_run_id uuid` | NULL; composite FK `(source_run_id, owner_id) → agent_runs(id, owner_id)` |
| `assessment_run_id uuid` | NULL; same composite FK shape |
| `outcome text` | NULL; `correct` \| `partial` \| `incorrect` |
| `autonomy text` | NULL; `independent` \| `assisted` |
| `proposed_estimate text` | NULL; `unknown`…`acquired` |
| `contrary_target text` | NULL; `not_acquired` \| `partial` |
| `rationale text` | NULL; 1..2000 code points when present |
| `policy_version text` | `= '1'` |
| `from_state`, `from_provenance` | previous estimate; unknown ⇔ provenance NULL (CHECK-coupled) |
| `to_state`, `to_provenance` | resulting estimate; same coupling |
| `reason text` | machine-readable policy reason (18-value CHECK) |
| `created_at timestamptz` | server-recorded |

Coupling CHECKs (enforced by the database even below the service): provenance↔source_kind is one consistent story (only a committed `tutor_question` may carry `demonstrated`); only a declaration needs no source run; only a demonstrated observation carries outcome/autonomy/contrary; only inferred/declared carry an explicit proposed estimate; inferred/demonstrated require a non-empty rationale (a declaration is its own evidence and may carry an optional note); an inference never proposes `unknown`; unknown estimates never carry provenance.

Indexes: `UNIQUE (id, owner_id, skill_id)` (FK target for projections — see §10), `UNIQUE (owner_id, skill_id, source_kind, source_run_id) WHERE source_run_id IS NOT NULL` (source-level dedup, §6), partial `(owner_id, skill_id, created_at DESC) WHERE provenance='demonstrated' AND outcome='correct' AND autonomy='independent'` (derived last-demonstration date), and the `(owner_id, skill_id, seq)` unique index (history order + seq assignment).

The runtime role has `SELECT, INSERT` only — no `UPDATE`, no `DELETE`. Invalid or inadmissible proposals never enter this ledger (a policy rejection rolls the whole transaction back); admitted observations may leave the projection unchanged and are retained as legitimate evidence history.

### 2.2 `app.skill_mastery` — sparse materialized projection

`PRIMARY KEY (owner_id, skill_id)`; composite FK to `graph_skills(id, owner_id)` ON DELETE RESTRICT; `state` (four-value CHECK); `provenance` (NULL ⇔ `state='unknown'`, CHECK-coupled); `supporting_observation_id` (FK `(supporting_observation_id, owner_id, skill_id)` into the ledger's unique index — a projection can never cite another skill's observation, even within the same owner); `revision integer >= 0` (≡ the latest admitted observation's seq); `updated_at`. The runtime role has `SELECT, INSERT` plus a column-scoped `UPDATE (state, provenance, supporting_observation_id, revision, updated_at)`; no `DELETE`.

A newly created skill is logically unknown with **no row** (sparse; P2.0-A creation is untouched). Reads synthesize `{state: unknown, provenance: null, supportingObservationId: null, revision: 0, lastDemonstratedAt: null, updatedAt: null}`. The last successful independent demonstration date is **derived** from the ledger (`MAX(created_at)` over the partial index), never stored.

Both tables: `ENABLE` + `FORCE ROW LEVEL SECURITY`, one policy `mastery_owner_isolation: owner_id = app.principal()` (USING and WITH CHECK) — deny-by-default without a principal, administrators included.

## 3. Source admission trust boundaries

The server never accepts a client-supplied provenance label, owner id, run id excerpt or fabricated metadata as proof. The pipeline is:

1. **Untrusted structured proposal** — strict Zod contracts (`packages/contracts/src/mastery.ts`): no owner id exists in any input; provenance is assigned by the operation, never parsed; the demonstrated source is a discriminated union with exactly one supported kind (`tutor_question` + run id); text is bounded in code points (zod 4 counts them exactly like `char_length`) and rejected verbatim on NUL or unpaired surrogates; UUIDs are lowercased to the PostgreSQL canonical form.
2. **Authoritative source resolution** (`resolveAdmission`): the skill must exist and be owned; every cited run must be owned and have reached `status='succeeded'`; a demonstrated observation must resolve the committed learner-authored question message of the cited tutor turn — `(run_id, owner_id)` identity plus the deterministic `role='question'` rule backed by the `tutor_messages` partial unique index. An agent answer is structurally not a citable source kind; a failed/cancelled/queued run is rejected (`422 SOURCE_NOT_COMMITTED` / `ASSESSMENT_RUN_NOT_SUCCEEDED`); a missing or foreign run is `404`. A non-tutor succeeded run (no question message) is rejected as well.
3. **Deterministic validation** — the pure policy (§4) decides admissibility and the transition; a rejection is a controlled `422 POLICY_REJECTED` and nothing is persisted.
4. **Transactional persistence** — §5.

Supported source kinds: `agent_inference` (optional run reference for auditability and dedup; trusted internal op only), `learner_declaration` (the declaration is its own source; reachable over HTTP only through the explicit correction endpoint), `tutor_question` (the only demonstrated path of P2.0-B). Unsupported kinds — including multimodal ink/attachment/transcription sources — are rejected at the contract level, not exposed as functional. Raw STT, ink snapshots and image crops are deliberately excluded: unreviewed transcription cannot qualify as an independent demonstration, and the P1.2-D2 pipeline is untouched.

**Division of labor, recorded honestly:** the database itself enforces ownership (composite FKs), provenance/source coupling, the append-only grants and the owner-only FORCE RLS, but it cannot express "the cited run succeeded and carries a committed learner question" as a CHECK or foreign key. Run-status and learner-authorship validation is therefore a service-level invariant of the only ledger write path (`resolveAdmission`); the trusted runtime role (`lemma_app`, non-BYPASSRLS, no direct SQL surface) is the documented boundary below it. If the maintainer ever wants belt-and-braces at the storage level, a BEFORE INSERT trigger asserting the run status and question existence would close the residual gap noted by the independent review.

**Structural fixtures, honestly labeled:** the integration tests insert the real persisted source chain (document generation run → document → revision → tutor conversation → contextual ask run → question message) directly as the runtime role; no real provider was invoked and no semantic assessment is claimed.

## 4. Transition decision table

`apps/server/src/mastery/policy.ts` — `evaluateObservation(current, observation) → reject | admit-no-change | admit-change(next)`, pure (no PostgreSQL, HTTP, Pi, provider, wall clock or UI), version `'1'`. The current estimate is `{state, provenance|null}` with `unknown ⇔ provenance null`. Machine-readable reasons are enumerated in the contracts and stored on every admitted observation.

### Current: `unknown/null`
| Observation | Decision → next |
|---|---|
| inference → N/A/P/A | **change** `inference_established` → estimate/inferred |
| declaration → NA/P/A | **change** `declaration_established` → estimate/declared |
| declaration → unknown | admit-no-change `declaration_confirmed` |
| demonstration correct+independent | **change** `demonstration_established` → acquired/demonstrated |
| demonstration correct+assisted or partial (any autonomy) | **change** `assisted_established` → partial/demonstrated |
| demonstration incorrect (no contrary) | admit-no-change `failure_recorded` |
| demonstration incorrect + contrary | **reject** `contrary_requires_capability` |

### Current provenance `inferred` (state NA/P/A)
| Observation | Decision |
|---|---|
| inference → same state | admit-no-change `inference_confirmed` |
| inference → different state | **change** `inference_revised` → estimate/inferred |
| declaration → any state | **change** (`declaration_revised`, or `declaration_withdrew_estimate` for unknown) → estimate/declared (or unknown/null) |
| demonstration correct+independent | **change** `demonstration_superseded` → acquired/demonstrated |
| assisted/partial performance | **change** `assisted_established` (NA) / `assisted_rebased` (P) → partial/demonstrated |
| incorrect (no contrary) | admit-no-change `failure_recorded` |
| incorrect + contrary | **reject** `contrary_requires_capability` (nothing acquired to contradict) |

### Current provenance `declared` (state NA/P/A)
| Observation | Decision |
|---|---|
| inference → anything | admit-no-change `inference_preserves_estimate` — **inference never silently overwrites a declared estimate** (the observation is retained as history) |
| declaration → same state | admit-no-change `declaration_confirmed` |
| declaration → other state | **change** `declaration_revised` / `declaration_withdrew_estimate` |
| demonstration correct+independent | **change** `demonstration_superseded` → acquired/demonstrated |
| assisted/partial | NA: **change** `assisted_established`; P: **change** `assisted_rebased` (re-based to demonstrated provenance); A: admit-no-change `assisted_no_downgrade` |
| incorrect (no contrary) | admit-no-change `failure_recorded` |
| incorrect + contrary (target ≠ current, or provenance not demonstrated) | **reject** `contrary_requires_capability` for NA; **change** `contrary_revision` for P/A |

### Current provenance `demonstrated`
| Observation | Decision |
|---|---|
| inference → anything | admit-no-change `inference_preserves_estimate` |
| declaration → any state | **change** `declaration_revised` — an explicit correction is authoritative about the current self-report; the prior demonstration stays in the ledger |
| demonstration correct+independent | admit-no-change `demonstration_confirmed` (acquired) / **change** `demonstration_superseded` (partial) |
| assisted/partial against acquired | admit-no-change `assisted_no_downgrade` — **assisted or partial successes never downgrade an acquired estimate** |
| assisted/partial against partial | admit-no-change `assisted_confirmed` (or `assisted_rebased` when only the provenance differs is unreachable here — partial/demonstrated is already the target) |
| incorrect (no contrary) | admit-no-change `failure_recorded` — **an ordinary failure never demotes** |
| incorrect + contrary → P | **change** `contrary_revision` → partial/demonstrated; contrary → NA from acquired: **change** `contrary_revision` → not_acquired/demonstrated |
| incorrect + contrary equal to current (P/P demonstrated) | admit-no-change `contrary_confirmed` |

### Rejections (never enter the ledger)
- `contrary_requires_failure`: a contrary claim built on a correct/partial outcome — a material contradiction must be a failed performance; incomplete performances take the no-downgrade path.
- `contrary_requires_capability`: a contrary claim against an unknown or not-acquired skill — there is no capability claim to contradict.
- `inference_target_unknown`: an inference that reaches no conclusion is not an observation (also structurally prevented by the contracts and the migration CHECK).

Fixed pedagogical facts proven by the table-driven policy tests: one correct independent demonstration is sufficient (never two); assisted/partial performances never reach acquired and never accumulate into it (five repeated partials stay partial); unknown is distinct from not_acquired; time is not a policy input and cannot influence any transition; the policy operates on exactly one skill (nothing in its input names another skill, edge or prerequisite — no cross-skill propagation is expressible).

## 5. Observation/projection transaction semantics

Every mutation runs through the P2.0-A `runMutation` (now exported from `graph-service.ts` and reused, not duplicated): `withPrincipal` transaction with RLS GUCs → `lockUserBanned` takes the account row `FOR SHARE` and refuses a disabled/missing owner (`403 OWNER_DISABLED`) → the **same** owner-wide transaction-local advisory lock `pg_advisory_xact_lock(hashtextextended('lemma:graph-mutation:' || owner, 0))` → claim-or-replay on `graph_operations` (kinds `mastery.inference|declaration|demonstration|correction`) → source resolution → dedup → current estimate read → policy → ledger append (`seq = MAX(seq)+1`) → projection upsert → settle → commit. The observation, the projection and the idempotency result commit together or not at all; there is no second lock namespace, no distributed lock, no queue, no retry infrastructure.

The projection write: the revision always advances to the admitted observation's seq; `state`/`provenance`/`supporting_observation_id` change only when the policy changed the estimate (the supporting observation then names the new observation). The stored mutation result (observation + post-transaction projection) is what the idempotency log records, so a replay returns the original result verbatim without reapplying a stale transition against newer state.

## 6. Idempotency and source-level deduplication

Two independent duplication protections:

1. **Transport/operation replay** — `(owner_id, op_key)` in `graph_operations` with the SHA-256 content fingerprint: same key + same canonical content → replay of the recorded result (`replayed: true`, no new row); same key + different content → `409 OPERATION_CONFLICT`; a rejected operation's claim disappears with its rolled-back transaction, so a retry is re-evaluated. Idempotency keys are optional at the service boundary (as in P2.0-A single mutations); trusted future callers must mint one stable key per logical operation per the P2.0-A §11.8 contract.
2. **Semantic source dedup** — the partial unique index `(owner_id, skill_id, source_kind, source_run_id) WHERE source_run_id IS NOT NULL`: the same committed source cannot produce two observations of the same kind for the same skill, whatever key was minted (`409 DUPLICATE_OBSERVATION`, including a conflicting proposed interpretation — immutable evidence is never silently replaced). Learner declarations and run-less inferences are deliberately outside this index: each explicit learner action is a distinct logical operation, and repeated corrections are legitimate; their retry safety is the operation replay. One source can still support separately justified observations for different skills (tested). The dedup identity deliberately excludes the assessment run id, so re-assessing the same committed response through a new assessment run cannot bypass it.

## 7. Concurrency and stale revision behavior

All mastery writes serialize on the owner-wide graph advisory lock, so per-skill sequence assignment is consistent and two concurrent writers can never interleave a projection update (proven by the concurrent tests: duplicate concurrent submissions yield exactly one observation and one `409`; three concurrent distinct observations produce a consistent serial order whose projection equals the ledger replay). The lock order is identical to every graph mutation, so graph and mastery writes cannot deadlock with each other.

Optimistic concurrency: every skill carries a monotonic revision (the latest admitted observation's seq, bumped by every admission including no-change ones). The HTTP correction requires `expectedRevision` (the UI's loaded revision): a mismatch is `409 STALE_REVISION` with nothing applied; the service-level operations accept an optional `expectedRevision` for callers that want the same fence. Future agent writes based on an outdated snapshot are revalidated inside the lock against the current authoritative state — the policy sees what is true now (an inference against a since-declared skill becomes a no-change history entry, not an overwrite), and this is the documented stale-proposal behavior for P2.0-D integration.

## 8. Reconstruction semantics

The ledger is the authoritative history; the projection is derived. `verifySkillMasteryProjection` loads all admitted observations in `seq` order, folds them through the same versioned policy starting from the default unknown estimate, and reproduces the estimate, provenance, supporting observation, revision and derived last-demonstration date; an observation under an unsupported `policy_version`, or one the policy now rejects, is reported explicitly (`UNSUPPORTED_POLICY_VERSION` / `PROJECTION_DRIFT`) and never silently skipped. There is no background projector, event bus or eventual consistency: the projection is updated synchronously in every admission transaction, no destructive rebuild endpoint exists, and this verification is a transport-free service operation used by the qualification tests and future audits. The full integration suite asserts `matches: true` for every observed skill in its fixture, and the scale suite reconstructs a 50-observation history in 16.1 ms.

## 9. HTTP and internal service contracts

Service operations (`apps/server/src/mastery/mastery-service.ts`, transport-free, owner always from the trusted principal):

| Operation | Contract |
|---|---|
| `getSkillMastery` | projection of one owned skill (sparse unknown default; 404 for a missing skill) |
| `getSkillMasteryBatch` | ≤100 ids, one statement (no N+1), only owned existing skills returned |
| `listSkillObservations` | bounded newest-first history, keyset cursor over the per-skill seq (default 25, max 100) |
| `recordInferredEstimate` | trusted internal; provenance inferred; optional run reference; optional expectedRevision |
| `recordLearnerDeclaration` | provenance declared; the declaration is the source |
| `recordDemonstratedObservation` | trusted internal; provenance demonstrated; requires the committed tutor-question source; optional assessment-run lineage |
| `correctSkillMastery` | the explicit learner correction; `expectedRevision` required |
| `verifySkillMasteryProjection` | deterministic reconstruction/verification (§8) |

HTTP (`/api/mastery`, authenticated; `POST` additionally same-origin via the shared `makeRequireUser`):

| Route | Purpose |
|---|---|
| `GET /api/mastery/skills/:skillId` | current projection (with derived last-demonstration date) |
| `GET /api/mastery/skills/:skillId/observations?after=&limit=` | bounded inspectable history |
| `GET /api/mastery/skills?ids=uuid(,uuid)` | bounded batch read for the future Atlas |
| `POST /api/mastery/skills/:skillId/corrections` | explicit learner correction; server assigns declared provenance |

**No public endpoint records inferred or demonstrated evidence** — those are internal trusted service capabilities for the future Pi integration (tested: an attempted demonstrated submission over HTTP is an unmatched 404, and a correction cannot smuggle provenance or evidence fields; a contract-valid empty note is normalized to no note at the service boundary). The correction input is strict: `estimate` (all four states, `unknown` = withdrawing the estimate), optional `note`, optional `idempotencyKey`, required `expectedRevision`.

Error codes: `VALIDATION_ERROR`/`INVALID_REQUEST` (400), `NOT_FOUND` (404), `OWNER_DISABLED`/`ORIGIN_REQUIRED`/`ORIGIN_NOT_TRUSTED` (403), `STALE_REVISION`/`DUPLICATE_OBSERVATION`/`OPERATION_CONFLICT` (409), `POLICY_REJECTED`/`SOURCE_NOT_COMMITTED`/`ASSESSMENT_RUN_NOT_SUCCEEDED` (422).

Contracts (`packages/contracts/src/mastery.ts`): mastery state, provenance, source kind, outcome, autonomy, admit/reject reason enums; demonstrated source discriminated union; inferred/declaration/correction/demonstrated input schemas; observation view, projection, mutation result, history page, batch result and projection-match schemas. Text bounds are storage-aligned (code points, exactly what `char_length` counts), NUL/unpaired surrogates rejected verbatim, the history cursor bounded by `MAX_MASTERY_CURSOR_LENGTH` (64, derived: a `{"seq":<int4>}` envelope cannot exceed it) and fully validated before SQL.

## 10. Ownership and authorization

- Composite ownership keys throughout: `(skill_id, owner_id) → graph_skills(id, owner_id)`; `(source_run_id, owner_id) / (assessment_run_id, owner_id) → agent_runs(id, owner_id)`; `owner_id → public."user"(id)` ON DELETE RESTRICT.
- The projection's supporting observation FK targets `(id, owner_id, skill_id)` — a projection cannot cite another skill's observation even within the same owner (tested at the constraint level).
- FORCE RLS on both tables with `owner_id = app.principal()`; the runtime role is not BYPASSRLS, so an ordinary administrator principal reads zero learner rows and cannot write a learner's ownership (tested at the database level).
- All operations derive the owner from the authenticated session; cross-owner skill and source references resolve as 404 for the wrong owner (tested in both directions), and the HTTP surface keeps two accounts fully isolated.
- Grants: `SELECT, INSERT` on observations; `SELECT, INSERT, UPDATE(five projection columns)` on `skill_mastery`; no `DELETE` anywhere; no new grants on P2.0-A tables, which remain append-only.
- Privacy/account deletion remains a separate explicit lifecycle requirement; nothing here implements it.

## 11. Test matrix with actual results

All evidence ran on a real PostgreSQL 18.6 instance (Docker, this workstation) with the mandatory DB skip guard. Labeled **automated checks**; no claim of on-device or real-provider qualification.

- **Contract tests** (`packages/contracts/src/mastery.contract.test.ts`, 15 tests): four-state/three-provenance enums and rejections; inference targets never unknown; contrary targets only not_acquired/partial; outcome/autonomy enums; the tutor-question source as the only citable kind (agent answers, attachments and fabricated kinds rejected); no owner id or client-supplied provenance in any input (strict rejection); correction requires its expected revision; canonical UUID lowercasing; rationale/note bounds in code points at the exact storage limits (ASCII and astral boundaries); NUL and unpaired surrogates rejected verbatim with valid international text preserved; observation/projection shape round-trips with the unknown⇔provenance coupling; history page and cursor bounds.
- **Policy tests** (`apps/server/src/mastery/policy.test.ts`, 23 tests): the complete transition matrix of §4 as table-driven cases over all nine legal current estimates — inference establishes/revises/preserves; declarations establish/revise/withdraw/confirm; one independent demonstration establishes acquired/demonstrated from every current state and supersedes inferred/declared/earlier-demonstrated estimates; assisted/partial establish partial from unknown/not_acquired, re-base partial, and never reach acquired (five repeated partials stay partial); ordinary failures never demote; contrary revisions require an acquired/partial current and a failed performance (both rejections covered); time is not an input (same inputs decide identically; nothing ages out); unknown never carries provenance in any decision output; the policy's decision shape names no other skill (no cross-skill propagation is expressible).
- **Mastery integration tests** (`apps/server/src/mastery/mastery.integration.test.ts`, 35 tests, real PostgreSQL): sparse unknown default with no eager row; inferred/declared/demonstrated observations with distinct provenance and server-assigned fields; projection + newest-first history; explicit correction preserving the prior demonstration and its date; one skill reused by two domains with exactly one mastery row (no per-domain duplication); one source supporting separately justified observations for two skills and never twice for one; unobserved prerequisites untouched; nonexistent/uncommitted/non-tutor and agent-authored sources rejected; cross-owner skill/source/supporting-reference rejections at service and constraint level; failed/cancelled/queued/running assessment lineage rejected; administrator lockout at database and HTTP level; disabled-owner refusal; no fabricated demonstrated/inferred evidence over HTTP (unmatched route + strict input) with nothing recorded; atomic rollback on policy rejection (no observation, no projection change, idempotency claim gone); idempotent replay with the original result and key-content conflict; duplicate source under a fresh key (including a conflicting interpretation) rejected; concurrent duplicate submissions arbitrated to exactly one observation; three concurrent distinct observations with a projection equal to its replay; stale expected revisions rejected with the current state untouched and replays unaffected by newer observations; stable 30-observation pagination walk plus invalid cursors/limits; canonical mixed-case UUID identities end to end; the contract-valid empty note normalized to no note (review remediation); NUL and unpaired-surrogate rejection at HTTP with international text preserved byte-identically; restart persistence through a fresh pool/app instance; backup/restore round-trip of graph skills, runs, operation log, ledger and projection into a fresh database with RLS re-verified and the projection still equal to its replay; batch reads bounded, owner-scoped and synthesized; per-skill reconstruction `matches: true` for the whole fixture.
- **Scale qualification** (`mastery.scale.integration.test.ts`, 7 tests): see §12.
- **Regression:** the full server suite (unit + every integration suite) passes **357/357** on real PostgreSQL; `pnpm check:eol`, `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, the contracts suite (84/84) and the web suite pass; CI re-runs the same matrix plus the deployment/browser workflow. The P2.0-A graph scale qualification passes unchanged, proving the shared `runMutation` extraction is non-regressive.

## 12. Measured scale evidence (A11)

Fixture seeded in **0.8 s**: **10,000 skills**, 2,050 succeeded agent runs, **7,550 observations** — 2,000 skills on the full inferred→declared→demonstrated journey, 1,000 with a single inference, 500 with a single declaration, one skill with 50 demonstrated observations. All numbers are **measured locally** (PostgreSQL 18.6, Docker, this workstation) through the production service path (pool round trip and contract parse included):

| Operation | Measured |
|---|---|
| Batch mastery lookup (100 mixed skills) | 51.6 ms |
| Point projection with derived demonstration date | 7.0 ms |
| Observation history page (25 of 50) | 15.6 ms |
| Learner correction mutation (expected revision) | 28.5 ms |
| Declaration from the unknown default | 22.9 ms |
| Projection reconstruction over 50 observations | 16.1 ms |

`EXPLAIN (ANALYZE, BUFFERS)` (as the runtime role under the owner's principal): the projection query is an index-only scan on `graph_skills_id_owner_unique` + PK lookup on `skill_mastery_pkey`, with the last-demonstration subquery served by the partial `skill_observations_last_demonstrated_idx` (index-only scan, LIMIT 1) — ~0.09 ms execution. The history page is an `Index Scan Backward` on `skill_observations_skill_seq_unique` — 0.19 ms execution, 4 buffers. **Index decision:** no additional index was added; every observed access pattern is served by the shipped unique/partial indexes, and no infrastructure was introduced to optimize the benchmark.

## 13. Implementation decisions recorded (ambiguity resolutions)

1. **Tutor source must be a succeeded turn.** The demonstrated path requires the cited contextual ask run to be in its successful terminal state: the question is committed at admission, but a failed/cancelled turn is not a completed exchange a demonstrated observation may cite. Assessment-run lineage (`assessment_run_id`, the future P2.0-D reflection path) is optional and validated the same way when present.
2. **Inference against a declared/demonstrated estimate is admitted as no-change history**, not rejected: the spec forbids *silently overwriting*, and the agent's hypothesis is legitimate inspectable evidence; the projection is untouched and the revision advances.
3. **Revision ≡ latest admitted observation seq** and bumps on every admission, including no-change ones: any newer observation invalidates a client's expected revision, and replay reproduces the revision exactly.
4. **A learner may correct to `unknown`** (withdrawing their estimate): correction is authoritative about the current self-report, and "no adequate information" is a legitimate self-reported state; the result is `unknown/null` with the withdrawal as the supporting observation.
5. **Contrary evidence requires `outcome='incorrect'`**: a partial performance against an acquired estimate is an incomplete performance (no-downgrade path), not material contrary evidence; only the trusted classification's explicit contrary claim may revise downward.
6. **Declarations are outside the source-dedup index**: each explicit learner action is a distinct logical operation; repeated identical declarations are confirmed, never conflated, and retry safety is the operation replay. Run-bound inferences dedup on `(owner, skill, kind, run)`.
7. **A repeated source with a conflicting interpretation is a `409`**, never a silent replacement (tested).
8. **`runMutation` is exported from `graph-service.ts` and reused** rather than duplicated or extracted into a new module: one lock order, one idempotency mechanism, no second subsystem; the unchanged P2.0-A suites (including its scale qualification) demonstrate non-regression.
9. **zod 4 string bounds count code points**, exactly like PostgreSQL's `char_length` — the mastery text contracts rely on this alignment (raw + refined bounds both count code points), so every accepted value satisfies the migration CHECK by construction.

## 14. Future Pi/Pi Durable integration contract

- The mastery service operations are the **only** write path for evidence. A future owner-scoped agent tool must call them under `withPrincipal` with the run-derived principal (never a model-provided owner id), mint one stable `idempotencyKey` per logical operation (P2.0-A §11.8), and carry an optional `expectedRevision` when it needs to fence against concurrent learner corrections. Provenance and source resolution remain server-side.
- **P2.0-D in-flight publication must share the authoritative successful-run transaction and the existing attempt fence** (`settleDiagnosticJob`/run finalization): a demonstrated observation must never be publishable through a stale, cancelled, failed or unauthorized assessment execution. P2.0-B's `assessment_run_id` validation (succeeded + owned) is the structural half of that contract; no second lifecycle is implemented here.
- An inference carrying `runId` dedups on that run: one reflection run produces at most one inference per skill; a later run may revise it.
- The policy validates the trusted assessment classification (outcome/autonomy/contrary) — the agent judges semantics against the existing skill criterion; the server never claims semantic truth (§5.3 of the instruction).
- Generated exercises and frozen rubrics (future): the exercise criterion and rubric must be fixed **before** the answer is evaluated; P2.0-B spontaneous observations assess against the existing stable skill criterion only.

## 15. Requirements for safe P2.0-C and P2.0-D integration

- P2.0-C (personal memory) must not touch the ledger or projection: USER.md/SOUL.md are qualitative profile documents, not mastery evidence; inferred estimates may draw on them as rationale text, but the observation admission path is unchanged.
- P2.0-D (agentic runtime) must (a) use the service operations only, (b) mint stable operation keys, (c) treat `POLICY_REJECTED`/`STALE_REVISION`/`DUPLICATE_OBSERVATION` as authoritative refusals (never retry with a fresh key to force a duplicate), (d) publish evidence only inside the fenced successful-run transaction, and (e) never map reading completion, agent answers, bare agreement or unreviewed multimodal transcription onto the demonstrated path. The supported source kinds of this increment are exhaustive: new kinds (reviewed multimodal material, generated exercises) require a new migration decision and a maintainer review, not a runtime flag.
- The sparse projection and derived demonstration date are load-bearing for the Atlas: P2.0-F must read through `getSkillMasteryBatch` (bounded, one statement) and must not invent per-domain mastery or completion percentages.

## 16. Known limitations

- The demonstrated source path supports committed tutor questions only; spontaneous evidence in other committed learner-authored material (documents, reviewed multimodal) is future work with its own source-kind decision.
- The agent-authored answer and activity surfaces are structurally not evidence; no heuristic scans transcripts for candidate observations (that is the future trusted assessment mechanism's job).
- The owner-wide advisory lock serializes all graph and mastery mutations of one learner — the intended minimal serialization for a personal learning graph (unchanged from P2.0-A, where it is measured at scale); it has not been measured under multi-tenant write bursts (none exist in P2).
- Assessment-run lineage is validated but not produced: no reflection run exists yet, so `assessment_run_id` is exercised with structural fixtures.
- Semantic correctness of learner responses is out of scope by design; P2.0-B qualification is software-level, with no on-device or real-provider claim.
- Backup/restore is proven for the ledger/projection tables and their lineage; the full-instance privacy lifecycle (export/deletion) remains an explicit MVP requirement outside this increment.
