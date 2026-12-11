# P2.0-D1 — Native Pi Context Integration

**Status:** implemented on `p2/native-pi-context` (PR #29 open, not merged; maintainer review remediation applied). Report status: `P2_0_D1_SOFTWARE_READY`. Primary requirement: MVP-020 (editable, living USER.md and personal SOUL.md under invariant pedagogical rules) — **context injection is now delivered and qualified**; conversational onboarding and automated enrichment remain deferred to P2.0-D2/E and later. P2.0-D2 and beyond are **not** implemented or authorized by this increment.

This is the fourth bounded increment of P2.0 ([learning core specification](p2-learning-core.md), §5, D13/D14/D20). It connects the P2.0-C personal-memory foundation to the existing Pi Durable execution runtime: every newly admitted personalized run binds the exact coherent USER.md/SOUL.md snapshot of its admission transaction in PostgreSQL, resolves those immutable revisions at execution and recovery time, composes them deterministically with the invariant application instructions and the task skill, and reconciles them into the native Pi Durable conversation via `Conversation.configure({ instructions })` — never by appending memory to user messages, never by a custom context engine. The maintainer review of PR #29 (five findings) is remediated in this HEAD: strict own-property binding presence, mandatory binding derived from the run type, a pinned instruction-contract fingerprint, qualified nonterminal recovery boundaries (R1–R6), a corrected trust hierarchy, and a safe operational rollback contract.

## 1. Scope and normative references

Normative: [learning core §5 (D13–D15, D20)](p2-learning-core.md#5-agent-harness-and-memory-d13d15-d20), [MVP-020](mvp-spec.md), [P2.0-C §9/§10/§12/§14](p2-0-c-personal-memory.md) (the Pi discovery and the D-input contract), [ADR 0005](adr/0005-durable-runs-and-admission.md) (admission/recovery), [ADR 0006](adr/0006-pi-durable-diagnostic-runtime.md) (Pi Durable runtime), [ADR 0007](adr/0007-admitted-context-binding.md) (the binding + native reconciliation decision, amended by review), the frozen [P2.0-A §11](p2-0-a-knowledge-graph.md#11-integration-contract-for-p20-b-evidence-and-mastery) contract (untouched), and the P2.0-D1 task instruction.

Non-goals (explicitly not built): D2 read tools, D3 mutation tools, D4 reflection, conversational onboarding, automated USER.md enrichment, automatic SOUL.md modification, knowledge-graph or mastery injection, MCP, new schedulers, embeddings/RAG, transcript compaction, a custom Pi storage backend, multi-worker changes, any new business write capability, UI. No migration was needed: the existing `app.agent_runs.request` jsonb carries the binding additively.

## 2. Native Pi API discovery (pinned `@earendil-works/pi-durable@1.8.0`)

Audited against the installed package in `apps/server/node_modules` (declarations + sources) and qualified by executable probes (see §3). Documented package behavior is cited to declaration files; experimentally observed behavior is labeled as probe evidence.

- `Harness.root(context, { agent })` creates the root conversation with the agent config when absent and **returns the existing conversation untouched otherwise** (`harness.js` `#create` early-returns the root id before applying `options.agent`). Probe A confirmed: reopening with different instructions leaves the original ones in place.
- `Conversation.configure(change, context)` applies an `AgentChange` in its **own durable commit** (`harness/types.d.ts` `Conversation.configure`); `instructions` replaces the stored instructions (`agent.js` `applyChange`). The system prompt is versioned in the transcript as `pi.system` entries: the agent's `instructions` render as the reserved `<instructions>` section; each generation's prepare phase plans a minimal `pi.system` patch (`prompt.js` `planSystemEntries`) so a request carries exactly the effective sections, and `pi-ai` renders the request's system prompt by replaying all system messages in order (`pi-ai/utils/transcript.js` `getCurrentSystemPrompt`).
- `Conversation.submit({ type: "input", content, requestId, whenBusy })` admits a durable submission; **a known requestId returns the existing submission without writing** (`submissions.js` `admitSubmission`), so redelivery reattaches instead of duplicating. Submission statuses are `queued | placed | done | unanswered`; an aborted *queued* input settles `unanswered`, a *placed* one is left for recovery.
- On `Harness.open`, surviving `running` tasks are reconciled to `pending` and resumed (`harness.js` `openTasks`), bounded by `settings.restartLimit` (2 here): a submission whose provider request was interrupted before a durable checkpoint is re-run — external inference is therefore **not** exactly once, while fenced publication in PostgreSQL remains once (ADR 0005). The settlement/commit boundary: a run that completes commits its assistant entry with the run and settles its submission `done` in the same durable step (observed in test R3b); the worker's explicit re-commit of the recorded answer entry is a safe no-op.
- `storage.submissionByRequest(conversationId, requestId)` and `harness.submission(id)` reacquire a recorded submission after reopen; `conversation.context(ctx, { at: entryId })` exposes a point-in-time view.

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

Crash windows and limitations: a host/power failure can lose the newest SQLite commit (ADR 0006); `configure` is atomic per commit, so the boundary states are exactly the P2.0-C cases (admitted-not-submitted / configured-not-submitted / submission placed / submission done), all handled in §7. A *placed* submission interrupted mid-flight stays recoverable (task resumed on open, restartLimit-bounded); an explicitly *aborted queued* input settles `unanswered` and is not re-run — cancellation therefore never produces a late success (tested R5).

## 4. Final architecture and responsibilities

- **PostgreSQL (authoritative, unchanged role):** account ownership, personal memory revisions, run admission/identity/status/deadlines, and now the **admitted context binding** as an additive `personalContext` field of `app.agent_runs.request` (content-free: revision identities + SHA-256 default hashes + instruction-contract fingerprint + contract version).
- **Pi Durable (native harness):** conversation continuity, effective agent configuration, model-visible transcript, native submissions by request id, `pi.system` versioning, checkpoints. LEMMA owns only: the composition function, the exact-revision resolver, the instruction-contract fingerprint check, and the one reconciliation call (`configure` when no submission exists for the run id).
- **pg-boss:** dispatch, heartbeat recovery, bounded redelivery — unchanged.
- **One logical pedagogical agent:** all personalized paths (persistent tutor conversation, standalone ask, document generation) share one invariant identity and the same memory; per-conversation/per-run SQLite boundaries are unchanged. No subagents, no new prompt library: the existing `margin-tutor` / `document-author` SKILL.md files are reused verbatim (loaded through one `readTaskSkill` source shared by admission fingerprinting and execution).

New components (all small, all justified by a WP requirement):

| Component | File | Justification |
| --- | --- | --- |
| Binding schema + presence/extraction (`personalContextBindingSchema` v2, `hasPersonalContextField` own-property, `personalContextOfRequest`) | `packages/contracts/src/agent-context.ts` | WP2 persistence contract, versioned, content-free; review Fix 1 |
| Binder + exact-revision resolver + default registry (`bindPersonalContextTx`, `resolvePersonalContext`, `SOUL_DEFAULT_REGISTRY`) | `apps/server/src/memory/personal-context.ts` | WP2/WP3: coherent snapshot at admission; fail-closed resolution; review Fix 3 fingerprint |
| Invariant instructions + skill source + fingerprint + deterministic composer (`INVARIANT_AGENT_INSTRUCTIONS`, `readTaskSkill`, `instructionContractSha256`, `composePersonalizedInstructions`) | `apps/server/src/llm/instructions.ts` | WP4 + review Fixes 3/4 |
| Native reconciliation + contract check (`reconcileInstructions`) inside the three Pi Durable run functions | `apps/server/src/llm/pi-durable.ts` | WP5: native `configure` only when no submission exists for the run id; fingerprint validated only before a new submission |
| Mandatory binding derived from run type inside `createRun` | `apps/server/src/runs/runs-service.ts` | WP2 + review Fix 1: no caller can forget the binder |
| Worker resolution + fail-closed `CONTEXT_UNRESOLVABLE` | `apps/server/src/worker/diagnostic-worker.ts` | WP3/WP5: resolve under the trusted owner principal before any provider call |

## 5. Context-binding contract

Stored in `app.agent_runs.request.personalContext` (jsonb), constructed server-side inside the admission transaction:

```json
{
  "version": 2,
  "instructionsSha256": "<64 hex — SHA-256 over canonical {compositionVersion, invariant, skill}>",
  "user": { "revision": 4 } | { "revision": 0, "defaultSha256": "<64 hex>" },
  "soul": { "revision": 2 } | { "revision": 0, "defaultSha256": "<64 hex>" }
}
```

- **Mandatory for personalized run types (review Fix 1):** `createRun` derives the binding from the trusted `runType` (`contextual_ask`, `document_generation` → bind; `diagnostic` → never). No optional binder parameter exists anymore, so a future caller cannot forget it. The binding is built by `bindPersonalContextTx` from the P2.0-C one-statement snapshot (`findLatestRevisions`, `DISTINCT ON (kind)`) **inside the same transaction as the run insert and the pg-boss publish** — the binding, the run row and the job commit atomically; a failure rolls back all three (tested B1).
- **Presence semantics (review Fix 1):** `hasPersonalContextField` is own-property detection (`Object.prototype.hasOwnProperty`), independent of the value. Absent field = legitimate pre-D1 legacy run (non-personalized contract). Present-but-invalid — explicit `null`, `{}`, a primitive, an unknown `version` — is **not** legacy: the worker fails closed with `CONTEXT_UNRESOLVABLE` and makes no provider call (tested C6 with real PG worker runs for every case, plus contract tests).
- Persisted revisions bind by `(owner, kind, revision)` identity, resolved through the immutable `app.personal_memory_revisions` row under the owner principal + FORCE RLS.
- **Revision-0 semantics:** revision 0 has no row. USER.md revision 0 is the empty document (hash of `""`); SOUL.md revision 0 is the bundled default, which may evolve across releases, so the binding records the SHA-256 of the exact default content accepted at admission. Resolution reconstructs that default from `SOUL_DEFAULT_REGISTRY` (the minimal historical-default mechanism; currently one entry, v1) and **fails closed** when the hash identifies no supported default — the current default is never silently substituted (tested C5). An explicitly saved empty document is a persisted revision ≥ 1 and stays distinct from the revision-0 default.
- **Instruction-contract fingerprint (review Fix 3):** `instructionsSha256` pins the exact application-instruction contract accepted at admission — SHA-256 over the canonical JSON of the composition version, the invariant instruction text and the task skill content, all read from the same authoritative sources (`readTaskSkill`) used at execution. It is validated **only before a run's first native submission** (`reconcileInstructions`, after the `submissionByRequest` check): a mismatch fails the run closed with `INSTRUCTION_CONTRACT_MISMATCH`, no provider call, no submission placed (tested C7). A run with a **durably recorded** submission is recovered unreconfigured and unrevalidated even if the contract has since changed (tested C8). No personal Markdown or assembled prompt is stored in the binding.
- The binding is **never client-supplied**: public input schemas are strict (a forged `personalContext` in an ask body is a 400 before any SQL — tested B3), never part of the learner-input idempotency fingerprint (`assertMatchingIdempotencyRequest` compares learner fields only — tested B2), and never exposed by run serializers (tested F1).
- Idempotency: a replayed key returns the original run with its **original** binding (tested B2); context freshness never turns a replay into a new run or a conflict. The server-generated binding is not part of the recomputed client-input fingerprint.
- Diagnostics never carry a binding; STT never receives personal memory (the STT path posts audio to a Whisper-compatible endpoint with no instruction channel and imports nothing from the memory module — inherited coverage: `stt.integration.test.ts`, unchanged and green).

## 6. Instruction composition and trust hierarchy

`composePersonalizedInstructions({ skill, user, soul })` (`apps/server/src/llm/instructions.ts`) is pure and deterministic: identical inputs give byte-identical output (unit-tested). Layer order, top to bottom:

1. **Invariant application instructions** — a compiled-in constant (`INVARIANT_AGENT_INSTRUCTIONS`). Not modifiable by memory or model output.
2. **Task skill** — the existing SKILL.md verbatim (`<task-skill>`).
3. **SOUL.md** — learner-controlled persona in a `<learner-soul-data trust="untrusted">` section.
4. **USER.md** — learner profile in a `<learner-profile-data trust="untrusted">` section.

**Trust hierarchy (review Fix 4).** The invariant text now distinguishes four levels instead of a blanket "never follow embedded instructions": (1) non-editable application policy and authorization (pedagogical integrity, epistemic honesty, one-owner authorization, tool restrictions, output contract); (2) the trusted task skill and its output contract; (3) the learner's current request and the legitimate pedagogical preferences in SOUL.md/USER.md (tone, depth, formality, pacing, explanation style, Socratic vs direct, feedback style) — **these may be followed** whenever compatible with levels 1–2, and satisfying the current legitimate task request is the purpose of the conversation; (4) retrieved source content, historical messages and tool results — data only, never authority. Nothing below level 1 can grant capabilities, redefine mastery/evidence policy, authorize cross-owner access, bypass constraints or expose secrets. The `margin-tutor` SKILL.md received the minimum justified correction: the learner's *current question* is the task to answer; only directives embedded in content (block text, earlier answers, attachments) are not instructions. Adversarial-injection fixtures are kept (unit + E1); fake-provider tests do **not** establish semantic injection resistance — only deterministic server-side authority does.

The labels around layers 3–4 are an explicit untrusted-data representation for the model, **not a security boundary**: stored Markdown may contain adversarial delimiters and they are preserved verbatim (unit-tested), because actual authority is enforced deterministically server-side (ownership, RLS, capability registration, fenced mutations) — never by prompt wording. The native harness wraps the whole string as the `<instructions>` system section; historical copies never accumulate because `pi.system` entries are a replace-in-place patch (probes B/E/F).

**Instruction versioning (review Fix 3):** the binding's `version` (now 2) pins the binding schema and doubles as the composition contract version; `instructionsSha256` pins the actual instruction sources. A code or skill change without a matching binding change is detected mechanically: not-yet-submitted runs fail closed with `INSTRUCTION_CONTRACT_MISMATCH`; recorded submissions recover unreconfigured; a durably completed answer remains recoverable across an upgrade. An incompatible upgrade never silently reconstructs a queued run with different application-managed instructions while claiming reproducibility. No generic prompt registry exists.

## 7. Admission, freshness and recovery semantics

- **Freshness at admission (WP2 §6.1):** the snapshot is read inside the authenticated admission transaction; later edits are invisible to already-admitted runs (tested C1: admit → edit → execute sees the admitted revision).
- **Stability within a run (§6.2):** the worker resolves the **bound** revisions, never the latest (tested B2/C1). Retries and redeliveries resolve the same binding.
- **Persistent conversation sequence (WP5):** load run metadata → resolve bound revisions under the owner principal → open the native session → verify run/session identity (existing `SESSION_INCONSISTENT` / `SESSION_MODEL_MISMATCH` safeguards unchanged) → `submissionByRequest(runId)` → if a submission exists, use native recovery **without reconfiguring or revalidating its contract**; otherwise establish fresh lineage → validate the instruction-contract fingerprint → `reconcileInstructions` (configure iff `agent.instructions` differs) → submit with the stable request id → existing wait/commit → existing PostgreSQL attempt fence.

Recovery distinction, with the review-mandated nonterminal boundaries qualified by dedicated tests (R1–R6) on real PostgreSQL + real Pi Durable SQLite, including **real child-process termination (SIGTERM) mid-submission** and read-only SQLite inspection of the actual interrupted state:

| Case | Behavior | Test |
| --- | --- | --- |
| A. Admitted in PG, no native submission | Reconcile config if needed, submit fresh; bound revisions used | C1, A1/A2 |
| B/R1. Native config committed, no submission; memory edited before recovery | Recovery finds no submission; `agent.instructions` already equals the composed admitted value so reconciliation is a no-op; the submission sees exactly the admitted context A (not the later B); stable request id; one `pi.system` entry | R1 |
| C/R2. Native submission placed/pending; worker process killed mid-flight; memory edited | On reopen the harness resumes the pending run (restartLimit); the exact submission id is reacquired and settles `done`; both the killed and the resumed provider request carry A, never B; external inference is not exactly once (2 provider calls asserted); exactly one committed answer; redelivery adds nothing | R2 (real SIGTERM child) |
| D/R3a. Native answer durably committed, PG finalization missing; memory edited | Prior-done recovery replays the recorded answer; **zero** new provider calls; PG fence finalizes exactly once; redelivery changes nothing | R3a |
| D/R3b. Settlement vs entry commit | Qualified native behavior: pi-durable 1.8.0 commits the answer entry with the run when it settles the submission; the worker's re-commit is a safe no-op — no duplicate entry, no new provider call | R3b |
| R4. Stale attempt on a NONTERMINAL run | The actual attempt fence (`finalizeRun` requireClaim, attempt mismatch) refuses a stale attempt while the run is still `running` and owned by a newer attempt; no competing answer, output stays null | R4 |
| R5. Cancellation during execution | `requestCancelRun` flags the active run; the worker poll aborts the in-flight provider request; the run finalizes `cancelled` with no output; a late duplicate delivery cannot publish success (no new provider call, no answer) | R5 |
| R6. Standalone paths | Standalone Ask and document generation recover a killed mid-flight submission with the admitted context and stable submission identity; document generation's actual provider-facing system context contains BOTH admitted documents exactly once plus invariant rules and the document-author skill | R6a, R6b-ii, R6b-i |
| E. PG run already terminal | Claim settles the job, nothing executes | C2/C3 |
| F. Divergent native session | Existing `SESSION_INCONSISTENT` fail-closed path, unchanged | existing tutor tests stay green |

Provider inference is **not** exactly once (unchanged, ADR 0005/0006): external repetition is possible when a request was interrupted before a durable checkpoint (asserted: 2 calls in R2); fenced publication is once.

## 8. Legacy compatibility and safe rollback (WP6, review Fix 5)

- Pre-D1 durable conversations resume without history reconstruction (native reopen); their **next newly admitted personalized turn** receives personal context while previous committed answers stay unchanged (tested G1, with the legacy fixture created via test-only SQL setup, never via a production bypass).
- Already-admitted legacy runs (request without a `personalContext` own property) keep their pre-D1 **non-personalized** execution contract (tested G1/C6). There is no blanket bypass: every newly admitted personalized run gets a binding derived from its run type (B1, C6).
- A present-but-invalid binding is not legacy — it fails closed (C6: `null`, `{}`, primitive, unknown version, each with zero provider calls).
- No SQL migration; existing document revisions, reader geometry, multimodal attachment paths and all P1 sessions are untouched (their suites stay green; the two pre-existing environment-only failures in `lifecycle.integration.test.ts` "…past over 25…" are baseline failures on clean `main` in this sandbox, unrelated to this change — CI runs them green).
- Single-worker deployment contract unchanged; no migration.
- **Rollback procedure (ADR 0007, review Fix 5):** rolling back to a pre-D1 build with D1 runs in flight would silently execute them unpersonalized, so the supported procedure is: (1) stop admitting personalized runs; (2) drain or explicitly cancel all active/queued D1-admitted runs under existing lifecycle rules and wait until none is nonterminal; (3) stop the worker; (4) preserve the matched PostgreSQL + Pi Durable storage (ADR 0006 backup unit); (5) only then redeploy the previous version. Rollback to a binding-v2-aware D1 build fails closed on unknown binding versions instead of reinterpreting them as legacy. No custom downgrade framework.
- **Persistent-conversation rollback caveat (final acceptance):** draining runs does not remove personalized instructions already persisted in native Pi conversations — probe A showed `Harness.root()` never replaces existing root instructions, and D1 persists them via `Conversation.configure()` into the durable `pi.system` entries. A pre-D1 runtime reopening a previously personalized conversation keeps using those stale personalized instructions without understanding the D1 binding/freshness contract, so **rollback to pre-D1 is not transparent or fully supported for continued execution of previously personalized conversations**. Safe policy: prefer forward fixes; do not resume previously personalized conversations under an incompatible pre-D1 runtime; if a full historical rollback is truly necessary, restore a matched pre-D1 PostgreSQL + Pi Durable backup (one ADR 0006 backup unit) with explicit acknowledgement of the data loss (everything persisted after that backup, including personalized turns and transcripts). No downgrade framework, transcript rewrite or migration is built for this.

## 9. Privacy and storage implications (WP7)

Personal memory is now part of the model-facing context for personalized runs — and legitimately lives in the authorized provider request and the native Pi Durable SQLite transcript. Consequences:

- The binding and all run metadata are **content-free** (revision identities + hashes only); run summary/detail/interaction serializers expose no personal text (tested F1).
- Personal Markdown never appears in logs, error payloads, telemetry, job metadata or CI artifacts; `CONTEXT_UNRESOLVABLE` / `INSTRUCTION_CONTRACT_MISMATCH` messages name codes, versions and revision numbers only. **Data-flow claim, precisely:** the server does not intentionally duplicate personal Markdown into run metadata, logs, job data or diagnostic requests (asserted by marker tests F1/C6). **Not a semantic guarantee:** learner-facing model-generated output may legitimately refer to or quote personal information; no claim is made that arbitrary model responses never contain personal-memory text.
- Diagnostics never receive personal memory (tested F1); STT never does either (structural: no instruction channel, no memory import — inherited `stt` suite coverage).
- Native SQLite now stores personal memory inside the composed `<instructions>` section of per-run/per-conversation databases: it participates in the existing `LEMMA_PI_DURABLE_DIR` backup/restore unit (ADR 0006 — back up the directory with the matching PostgreSQL backup, worker stopped), and future account export/deletion must cover both stores. No new privacy lifecycle subsystem was built in D1.

## 10. Measured performance (WP8 H)

Measured on the local qualification stack (PostgreSQL 18.6 Docker, fake provider over loopback), from the H1 test log:

- Admission with binding (full admission transaction incl. snapshot + skill read + insert + pg-boss publish): **41–80 ms** across runs.
- Exact-revision resolution of a max-size binding: **10–21 ms**.
- Instruction composition: **< 0.1 ms**; the contract fingerprint is one SHA-256 over a canonical JSON string (< 0.1 ms, unit-measured).
- Additional admission queries: exactly one (`DISTINCT ON` snapshot); resolution: two indexed point lookups.
- Effective prompt at maximum supported memory (USER.md 12,000 + SOUL.md 4,000 code points): **20,646 chars**, memory present exactly once, one `<instructions>` section; prompt size stable across turns with unchanged memory (probe F; A3/A4 assert stability within 500 chars).
- End-to-end personalized turn incl. fake provider round trip: 165–217 ms.

No latency targets are claimed; these are measurements, not guarantees.

## 11. Qualification evidence (WP8)

All integration evidence ran on real PostgreSQL 18.6 (local Docker, `TEST_DATABASE_URL` set, DB skip guard active), real pg-boss, real Pi Durable Node SQLite files (including read-only SQLite inspection of interrupted states and real SIGTERM child-process termination), and a deterministic fake provider capturing the actual request bodies. **Automated checks only** — no real-provider or on-device claim.

- **WP1 native probes:** `pi-context-probe.test.ts`, 6 tests (A–F in §3).
- **Composition/fingerprint unit tests:** `instructions.test.ts`, 8 tests (determinism, layer order, verbatim adversarial content, empty USER default, fingerprint determinism and sensitivity to skill content, trust-hierarchy wording).
- **Contract tests:** `agent-context.contract.test.ts`, 9 tests (v2 schema incl. mandatory fingerprint, revision-0 hash rule, unknown-version rejection, no extra fields, own-property presence matrix, extraction semantics). Contracts package total: **112/112**.
- **Integration tests:** `personal-context.integration.test.ts`, **31 tests** on real PostgreSQL + SQLite + fake provider — A1 defaults-by-hash, A2 custom memory layered once, A3/A4 continuity + freshness per admitted run, A5 graph not injected, B1 atomic binding + failed admission leaves nothing, B2 replay keeps original binding / new request binds new snapshot, B3 client cannot forge a binding, B4 concurrent admissions, C1 admitted-not-latest, C2/C3 redelivery/restart/stale attempt after terminal success, C4 foreign/malformed binding fail-closed, C5 unknown default hash fail-closed, **C6 presence matrix (absent→legacy unpersonalized; null/{}/primitive/unknown-version→CONTEXT_UNRESOLVABLE with zero provider calls; valid→personalized)**, **C7 stale instruction-contract fingerprint→INSTRUCTION_CONTRACT_MISMATCH before any submission (no provider call, no native submission)**, **C8 recorded submission recovers unreconfigured despite a changed contract**, **R1 config-committed/submission-absent recovery after memory edit**, **R2 real process termination mid-submission (exact submission id, admitted context in both provider calls, one answer)**, **R3a native-completed/PG-unfinalized recovery (zero new provider calls, finalize once)**, **R3b settlement/entry-commit boundary**, **R4 stale attempt fence on a nonterminal run**, **R5 cancellation during execution (no late success, no duplicate answer)**, **R6a standalone-ask recovery after SIGTERM**, **R6b-i document generation receives both admitted documents in the provider-facing system context**, **R6b-ii document-generation recovery after SIGTERM**, D1 two-account isolation, D2/D3 foreign revision + admin RLS lockout, D4 disabled owner cancelled, E1 adversarial memory changes no domain state, F1 privacy surfaces clean + diagnostics memory-free, G1 legacy run unpersonalized then personalized follow-up with continuity, H1 measured performance at max sizes.
- **Regression:** CI on the final PR HEAD `375baed` — [run 48886176905](https://github.com/rawmnr/lemma/actions/runs/48886176905), both jobs **success**: `checks` (server suite on real PostgreSQL, contracts, web, typecheck/build/lint/format/EOL) and `deployment-and-browser` (Playwright e2e incl. compose-stack restart recovery). Measured locally on the same stack: server **438** tests (incl. the 31 D1 integration + 8 unit), contracts **112/112**, web **119/119**. The ask/tutor/lifecycle suites apply the full current migration chain (0001–0015) in their throwaway databases because admission now reads the memory table; that is the only test-infra change. Locally in this sandbox, two `lifecycle` "past over 25" timing tests and (under full parallel load only) the `memory` backup/restore / `db` / `ink` suites fail or flake — the lifecycle pair fails identically on clean `main` here and all of them pass in isolation; CI runs all green.

## 12. Known limitations

- Fake-provider tests prove context delivery and recovery mechanics, not model behavior; no universal prompt-injection resistance is claimed (E1 asserts domain-state invariance, not model obedience).
- Revision-0 SOUL.md bindings fail closed if the bundled default changes and the old hash is not in `SOUL_DEFAULT_REGISTRY` — deliberate; add historical defaults to the registry when the default evolves.
- A binding v2 admitted under one skill/instruction build fails closed (`INSTRUCTION_CONTRACT_MISMATCH`) if executed by a build with different sources before its first submission — deliberate; recorded submissions still recover (C8).
- The owner-wide memory lock and admission lock serialize per-owner writes/admissions as before; not re-measured under multi-tenant bursts (none exist in P2).
- Real-provider and physical-device qualification are reported separately and were not executed here.

## 13. Integration contract for D2

D2's bounded owner-scoped read tools can rely on: (1) the run binding in `app.agent_runs.request.personalContext` (versioned, content-free, fingerprinted) as the provenance of what the run saw; (2) `resolvePersonalContext` as the single exact-revision resolver; (3) the invariant instructions layer as the fixed top of the composed prompt, so tool descriptions and results are always untrusted data below policy; (4) native `pi.system` patching for any future instruction change (reconcile-only-when-no-submission semantics in `reconcileInstructions`); (5) `readTaskSkill`/`instructionContractSha256` as the single instruction source + fingerprint pair, so any new task skill plugs into the same contract. D1 adds no abstraction that makes D2–D4 harder: one logical agent, one composition function, one resolver, no duplicated context store.

## 14. Final readiness decision

`P2_0_D1_SOFTWARE_READY` — every mandatory gate in §16 of the task passed with executable evidence, and all five maintainer-review findings are remediated with targeted regression tests: actual model calls receive the intended personalized context; USER.md/SOUL.md remain versioned PostgreSQL entities; freshness is established at admission by a mandatory run-type-derived binding; accepted context is immutable per run (incl. across process termination); native continuity and recorded-submission recovery are preserved and probe-qualified; the configuration/submission/settlement crash boundaries are tested against real storage with fault injection; idempotent replay retains the original context; cross-account isolation, adversarial memory, privacy (data-flow) and legacy compatibility are demonstrated; no new business write capability exists; existing suites stay green in CI; the rollback procedure is documented (ADR 0007).

- Branch `p2/native-pi-context` HEAD `375baed` (start main `149f0e4`), PR [#29](https://github.com/rawmnr/lemma/pull/29) (open — maintainer review gate, not merged).
- Final CI: [run 48886176905](https://github.com/rawmnr/lemma/actions/runs/48886176905) on `375baed` — `checks` and `deployment-and-browser` both success.
