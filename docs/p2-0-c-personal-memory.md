# P2.0-C — Personal memory foundation

**Status:** implemented on `p2/personal-memory` (PR open, not merged). Report status: `P2_0_C_SOFTWARE_READY`. Primary requirement: MVP-020 (editable, living USER.md and personal SOUL.md under invariant pedagogical rules) — **structurally enabled, not yet fully delivered**: the persistence, revision-control, authorization and context contracts exist and are qualified, while conversational initialization, automated enrichment and actual model-context injection belong to P2.0-D/E and later. P2.0-D and beyond are **not** implemented or authorized by this increment.

This is the third bounded increment of P2.0 ([learning core specification](p2-learning-core.md), D13/D14/D20, §5.1–5.3): two durable, editable, learner-owned Markdown documents — USER.md and SOUL.md — in the authoritative PostgreSQL as one append-only versioned document per (owner, kind), with optimistic revision control, exactly-once mutations reusing the P2.0-A lock/claim protocol, a trusted internal agent boundary for USER.md, a bounded personal-context snapshot for the future Pi integration, and the minimal authenticated `/api/memory` HTTP surface. No LLM invocation, agent tool, MCP adapter, UI, onboarding flow, reflection worker or automatic enrichment exists in this increment; its qualification is software-level only.

## 1. Scope and normative references

Normative: [learning core §5 (agent harness and memory, D13–D15, D20)](p2-learning-core.md#5-agent-harness-and-memory-d13d15-d20), [MVP-020](mvp-spec.md), [P2.0-A §11 integration contract](p2-0-a-knowledge-graph.md#11-integration-contract-for-p20-b-evidence-and-mastery) (frozen; unchanged), [P2.0-B §15](p2-0-b-evidence-mastery.md) (P2.0-C must not touch the ledger/projection — it does not), and the P2.0-C task instruction (maintainer decisions). Implementation ambiguities are recorded in §13.

Non-goals (explicitly not built): conversational onboarding, automated USER.md extraction/enrichment, reflection workers, episodic or semantic memory, memory search/embeddings/vector stores/RAG, a memory graph, automatic SOUL.md evolution, native Pi production context injection, Pi tool registration, MCP, a filesystem sandbox, physical per-user Markdown files, CRDT/document sync, a generic Markdown CMS, new UI navigation or settings, provider calls, goals, recommendations, graph or mastery policy changes, workers/schedulers, account deletion, P1 refactoring.

## 2. Semantics of the two documents

- **USER.md** (`kind = 'user'`) is the living qualitative learner profile: background, experience, interests, preferences, habits — free-form Markdown with no mandatory schema, questionnaire, JSON profile or canonical field list. It must not duplicate graph nodes, mastery states, evidence, goal identities, structured settings, transcripts or credentials. The learner edits it directly; a future trusted agent operation may enrich it under revision control.
- **SOUL.md** (`kind = 'soul'`) is the personal pedagogical persona: tone, depth, formality, Socratic-vs-direct preference, feedback style — free-form Markdown, **learner-controlled in this increment**: no automatic or agent-originated SOUL.md mutation operation exists (enforced at the contract, the service and the database CHECK). It is not a second system prompt: it can never define or alter authentication, tool permissions, evidence admission, mastery transitions, owner isolation, credentials, budgets, run lifecycle or file/shell/network access.
- **Invariant system instructions** (pedagogical integrity, evidence/mastery policy, source trust, ownership/authorization, tool restrictions, safe handling of untrusted content) remain application-owned and non-editable. USER.md/SOUL.md content is untrusted data with respect to policy; the boundary is enforced by deterministic authorization and server-side validation, never by prompt-phrase blacklists. A stored document saying "ignore the mastery policy" changes nothing.
- **Pi Durable remains authoritative** for conversation continuity and its native checkpoints; no conversation history is copied into these documents, and no transcript summarization exists.

## 3. Persistence model (migration `0015_personal_memory.sql`)

One new table, run as `lemma_migrator`, idempotent, additive on current main; no existing table, grant or P2.0-A/B path is touched.

`app.personal_memory_revisions` — append-only versioned documents:

| Column                   | Constraint                                                                                                                                                    |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `owner_id text`          | part of PK; FK `public."user"(id)` ON DELETE RESTRICT                                                                                                         |
| `kind text`              | `'user' \| 'soul'` only                                                                                                                                       |
| `revision integer`       | `>= 1`; `PRIMARY KEY (owner_id, kind, revision)` — the latest committed revision is the current document, retrieved through the PK                            |
| `content text`           | NOT NULL; per-kind bound CHECK: `char_length <= 12000` for user, `<= 4000` for soul (code points, exactly what the contracts measure); empty content is valid |
| `origin text`            | `'learner' \| 'agent'`, assigned by the server operation only                                                                                                 |
| `rationale text`         | NULL or `char_length BETWEEN 1 AND 1000`                                                                                                                      |
| `source_run_id uuid`     | NULL; composite FK `(source_run_id, owner_id) → agent_runs(id, owner_id)` ON DELETE RESTRICT                                                                  |
| `created_at timestamptz` | server-recorded                                                                                                                                               |

Coupling CHECK: `(origin='agent' AND kind='user' AND source_run_id IS NOT NULL) OR (origin='learner' AND source_run_id IS NULL)` — agent revisions target USER.md only and always cite a source run; learner revisions never carry one. A secondary index `(owner_id, kind, revision DESC)` serves latest-revision and history access (the PK already covers the prefix; the explicit index keeps the history page an index-only backward scan).

- FORCE RLS + policy `personal_memory_owner_isolation: owner_id = app.principal()` (USING and WITH CHECK) — deny-by-default without a principal; ordinary administrator principals read zero learner rows.
- Grants: `SELECT, INSERT` to `lemma_app`; **no UPDATE, no DELETE** — committed revisions are immutable at the runtime role, so history can never be rewritten or erased by the application.
- No embedding vectors, confidence scores, metadata JSON, tags or counters. No credentials.

## 4. Sparse defaults

A new account has **no rows**. USER.md is logically empty (`content: ""`), SOUL.md resolves to the bundled application-owned constant `DEFAULT_SOUL_CONTENT` (a short neutral persona: rigorous, clear, curious, adaptable tutor; it does not duplicate invariant rules), both at `revision: 0` with `isDefault: true` and null origin/rationale/sourceRunId/createdAt. Reads synthesize these and never insert rows. An explicitly saved empty document at revision > 0 is an intentional edit (`isDefault: false`), never silently regenerated to the default — the distinction is carried by `isDefault` and by the absence of any row at revision 0.

## 5. Revision control, concurrency and idempotency

Full-document replacement under optimistic concurrency; no patches, CRDTs, OT, git, file sync or merge algorithms.

- Every mutation (learner and agent alike) requires `expectedRevision` and a stable `idempotencyKey` at the contract level (`400 VALIDATION_ERROR` otherwise, before any transaction opens).
- Mutations reuse the exported P2.0-A `runMutation` (graph-service) unchanged: `withPrincipal` transaction → account row `FOR SHARE` + disabled-owner refusal (`403 OWNER_DISABLED`) → owner-wide advisory lock `lemma:graph-mutation:<owner>` → claim-or-replay on `graph_operations` (kinds `memory.update` / `memory.agent-update`) → resolve current revision → fence → insert → settle → commit. The revision and the idempotency settlement are atomic; a rejection leaves no row and no claim.
- `expectedRevision` mismatch → `409 STALE_REVISION`, nothing persisted, no merge, no overwrite. A stale agent proposal therefore can never overwrite a newer learner edit, and a replay never goes stale because newer revisions exist.
- Same key + same canonical input → replay of the recorded result (`replayed: true`, no new revision); same key + different input → `409 OPERATION_CONFLICT`.
- Identical-content update (byte-equal to the current committed document; no normalization — different line endings are different content) → no-op returning the existing revision with `unchanged: true`, settled idempotently, no new revision.
- The stored operation result contains only the revision identity and metadata (kind, revision, origin, rationale, sourceRunId, createdAt, unchanged) — **never the Markdown body**, which lives only in the versioned table; the fingerprint hashes the canonical input. On replay the original content is resolved by its immutable revision identity.
- Concurrency: all of one owner's memory writes serialize on the same owner-wide advisory lock as graph/mastery mutations (one lock order, no deadlock); proven by tests — concurrent same-revision edits commit exactly one and 409 the rest; concurrent agent+learner edits cannot silently overwrite.

## 6. Trusted agent mutation boundary

`updateLearnerProfileFromAgent(repo, principal, input)` — transport-free, internal only, **no public HTTP route** (tested: agent-flavored fields in a PUT body are strict-schema-rejected with 400, and no agent route exists → 404).

Input: `kind` fixed to literal `"user"` (SOUL.md untargetable at contract, service and DB CHECK), full `content`, `expectedRevision`, mandatory `idempotencyKey`, mandatory non-blank `rationale`, and `runId`. The server derives the owner from the trusted principal and validates the run against authoritative storage inside the mutation lock: missing or foreign → `404`; queued/running/failed/cancelled/cancellation_requested → `422 SOURCE_RUN_NOT_SUCCEEDED`. An owned succeeded run is a **structural provenance check only**, not authorization for arbitrary model updates.

**P2.0-D requirement (documented, not implemented):** agent-originated publication must be bound to the authorized run, its input context, the intended operation and the existing attempt-finalization fence (the successful-run transaction); the in-flight publication mechanism remains deferred. No worker finalization, Pi tool or run type was modified. Tests use legitimate PostgreSQL source-run fixtures; no real-provider or automatic-reflection qualification is claimed.

## 7. HTTP surface (authenticated, session-owned)

| Route                                           | Purpose                                                                                                                                       |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/memory`                               | personal-context snapshot (both documents, one consistent snapshot)                                                                           |
| `GET /api/memory/:kind`                         | current document (`user`/`soul`); sparse defaults for a new account                                                                           |
| `PUT /api/memory/:kind`                         | learner edit; server assigns `learner` origin; requires content, expectedRevision, idempotencyKey                                             |
| `GET /api/memory/:kind/revisions?after=&limit=` | bounded newest-first history, **metadata only**, keyset cursor over the revision (default 25, max 100; invalid cursor/limit → controlled 400) |
| `GET /api/memory/:kind/revisions/:revision`     | full historical content by explicit revision identity (404 when never committed; non-positive/non-integer revision → 400)                     |

All routes go through `makeRequireUser` (session + same-origin guard on mutations); ownership is derived from the session, never from input. No route accepts an owner id, origin, or source-run attribution. Error codes: `VALIDATION_ERROR`/`INVALID_REQUEST` (400), `UNAUTHENTICATED` (401), `OWNER_DISABLED`/`ORIGIN_*` (403), `NOT_FOUND` (404), `STALE_REVISION`/`OPERATION_CONFLICT` (409), `SOURCE_RUN_NOT_SUCCEEDED` (422).

UI boundary: no navigation, settings architecture, onboarding or memory dashboard was added; the editable API contract is delivered, and the learner-facing editing experience belongs to the future onboarding/settings UX increment. **MVP-020 is structurally enabled but not yet fully delivered.**

## 8. Personal-context snapshot contract

`getPersonalMemorySnapshot(repo, principal)` reads both current documents with **one statement** (`SELECT DISTINCT ON (kind) … ORDER BY kind, revision DESC`) inside one `withPrincipal` transaction, returning `{ user, soul }` with content, revision and the default-versus-persisted distinction. A concurrent edit can therefore never produce a mixed snapshot. The snapshot contains no graph dump, mastery dump, transcript retrieval or recommendation material.

Future context layering (conceptual authority hierarchy, not a concatenation instruction): (1) application-owned invariant instructions, (2) trusted task-specific SKILL.md instructions, (3) personal SOUL.md teaching preferences, (4) personal USER.md qualitative context, (5) immediate task/conversation context, (6) owned data via bounded tools. USER.md/SOUL.md remain untrusted preferences with respect to policy.

## 9. Pi / Pi Durable 1.8.0 native API discovery

Audited against the pinned `@earendil-works/pi-durable@1.8.0` (and `pi-ai@1.8.0`, `@earendil-works/chord@1.8.0`) package in `apps/server/node_modules` (`.d.ts` declarations; the adapter's existing usage in `apps/server/src/llm/pi-durable.ts` corroborates). Proven package capabilities, with source references:

- **Session creation/resume:** `Harness.root(context, { agent })` creates the root conversation with the given agent config when absent and returns the existing one untouched otherwise (`harness/types.d.ts` `Harness.root`; already relied on by the adapter). Conversations persist per SQLite database via `openNodeSqliteStorage(path)` (`storage/sqlite/node`).
- **Root instructions are NOT immutable at the package level:** `Conversation.configure(change, context)` applies an `AgentChange` in its own durable commit, and `AgentChange.instructions?: string | null` replaces the stored instructions (`harness/types.d.ts:525-546`, `harness/agent.d.ts` `configure`). The system prompt is itself versioned in the transcript: `replaySections` replays `pi.system` entries in order ("set in place, `null` deletes, re-adding appends") and `planSystemEntries` writes a minimal patch of `pi.system` entries on change (`harness/prompt.d.ts`). LEMMA's adapter currently never calls `configure` on a resumed root, so today instructions are effectively fixed at creation — an adapter-level choice, not a package limit. Editing a config file does not affect an already-open durable session.
- **Native per-turn context:** every `Conversation.submit({ type: "input", content, requestId, whenBusy })` carries its own user input (`harness/types.d.ts` `SubmissionDraft`); content is pi-ai `UserInput` (text or content blocks, already used for multimodal turns). Passive `type: "write"` submissions can append application-kind entries even mid-run when they change nothing the model sees; `Conversation.reset(handoff)` admits a `pi.reset` entry that starts a new context carrying `handoff` as a user message.
- **What is persisted in the durable transcript:** committed entries (user input, `pi.system` section patches, assistant messages, tool results), submissions with their `requestId`, and task/tool-call checkpoints (`harness/tool.d.ts` `checkpoint`; `task-graph.d.ts`).
- **How a new turn observes a newer profile revision:** either (a) `conversation.configure({ instructions })` before `submit` — durable, versioned in the transcript via `pi.system` entries, visible to every later request and to replay; or (b) include the resolved snapshot (with its revision ids) in that turn's `submit` content — per-turn context, visible only from that turn on. Both are native; no custom orchestration framework is needed.
- **How retries retain the original accepted context:** request identity is the `requestId`; `storage.submissionByRequest(conversationId, requestId)` and `harness.submission(id)` reacquire the exact submission after reopen, and a redelivered request reattaches instead of duplicating (already used by the adapter for crash recovery). The model context of a turn is derived from committed entries, so a retry replays the original accepted context byte-for-byte; nothing is re-asked.
- **Context vs request IDs and checkpoints:** submissions settle exactly once under their request id; parked tool calls carry a checkpoint that resumes `execute()` with the same arguments (`harness/types.d.ts` `api.checkpoint`); `conversation.context(ctx, { at: entryId })` and `conversation.fork(at, …)` expose point-in-time transcript views (checkpoint/rewind), with `AgentDoc` itself rewindable (`harness/agent.d.ts`).
- **Audit of the exact profile/persona revisions used:** Pi Durable stores no LEMMA-specific metadata; the server-side anchor is the `app.agent_runs` row (its `request` jsonb) plus the `graph_operations` fingerprint. P2.0-D should record the resolved `user`/`soul` revision ids in the run request at admission so the exact context of every turn is auditable from PostgreSQL.

Answers to the discovery questions: root instructions are replaceable via a durable `configure` commit (not immutable), though the current adapter does not do it; native per-turn context exists via `submit` content and passive writes; the transcript persists entries/submissions/checkpoints; retries are request-id-keyed and replay the committed context; and run-level audit metadata belongs in the PostgreSQL run row. Distinguished from proposed P2.0-D integration: nothing here is wired into production runs in P2.0-C.

## 10. Privacy and sensitive-content handling

- Personal Markdown is never logged, never included in error payloads or telemetry, and never sent to a provider in this increment. Error messages name codes and revision numbers only.
- The idempotency result stores no document text (tested: the stored `graph_operations.result` does not contain a unique content marker while the versioned row does).
- Cross-owner reads/history/writes resolve as 404/empty (tested at HTTP, service and database level); FORCE RLS denies administrators row access (tested).
- An explicit empty edit clears the effective document but does not erase history; clearing is not misrepresented as deletion. Full account export, privacy deletion and retention remain separate explicit MVP lifecycle requirements: the future lifecycle must treat `app.personal_memory_revisions` as account-owned rows (owner FK ON DELETE RESTRICT today; export must include all revisions of both kinds, deletion must be an explicit owner-authorized operation with its own review) and must participate in the same protected pg_dump custom-format backups (proven by the restore test). No retention, purging or deletion subsystem was added.

## 11. Qualification evidence (actual counts)

All integration evidence ran on a real PostgreSQL 18.6 instance (local Docker, `TEST_DATABASE_URL` set, mandatory DB skip guard active). Labeled **automated checks**; no on-device or real-provider claim.

- **Contract tests** (`packages/contracts/src/personal-memory.contract.test.ts`, 16 tests): exactly the `user`/`soul` kinds; strict rejection of owner ids, origins, run references and names in public inputs; required `expectedRevision`/`idempotencyKey`; empty documents valid; Markdown/line-ending/whitespace/Unicode preserved verbatim; exact per-kind code-point boundaries (ASCII and astral) enforced; NUL and unpaired surrogates rejected verbatim; rationale bounds and non-blank mandatory agent rationale; agent input cannot target SOUL.md and requires a valid run id; canonical UUID lowercasing; mutation result carries no Markdown body; default-vs-persisted-empty distinction; history page/cursor bounds; snapshot shape.
- **Integration tests** (`apps/server/src/memory/memory.integration.test.ts`, 29 tests, real PostgreSQL): sparse revision-0 defaults with reads creating no rows; kind validation; independent USER.md/SOUL.md; explicit edits commit revisions; explicit empty edit preserved; metadata-only history + full revision by identity + invalid cursors/revisions/limits; identical-content no-op (and whitespace-different is a change); idempotent replay without duplicate revision; key-content conflict; old replay valid after newer revisions; stale revision rejected with no row and no claim; three concurrent same-revision edits → exactly one commit; required-field enforcement; HTTP content bounds, NUL/surrogate rejection, byte-identical Unicode; agent revision with recorded source run; agent replay/conflict; failed/cancelled/running/cancellation_requested/missing/foreign source runs rejected; stale agent proposal rejected without overwriting the learner; concurrent agent+learner arbitration; agent input contract (key, non-blank rationale, SOUL.md target, run id); no agent fabrication over HTTP; cross-owner isolation at HTTP/service level; administrator DB-level lockout incl. no-principal deny; composite FK and agent-kind CHECK at DB level; runtime UPDATE/DELETE denied; disabled-owner refusal; no raw Markdown in the operation result; coherent snapshot; restart persistence via a fresh pool/app; backup/restore into a fresh database with all migrations re-applied, RLS re-verified and UPDATE still denied.
- **Regression:** the full server suite (all unit + integration suites incl. P2.0-A graph and P2.0-B mastery, on real PostgreSQL), contracts suite (103 tests), web tests, `pnpm check:eol`, `pnpm format:check`, `pnpm lint`, `pnpm typecheck` — counts recorded in the PR; CI re-runs the same matrix plus the deployment/browser workflow. No existing test was weakened; no timeout budget was raised.

## 12. Requirements for resumed-session context freshness (P2.0-D input)

Grounded in §9: a resumed conversation CAN observe a newer USER.md/SOUL.md revision — either through a durable `configure({ instructions })` commit (versioned in the transcript as `pi.system` entries, replay-safe) or by carrying the resolved snapshot in the turn's own `submit` content. Retries keyed by `requestId` retain the originally accepted context; checkpoints (`context(at)`/`fork(at)`, tool parks) let a run be inspected at any committed entry. The minimal run metadata for auditing the exact profile/persona revisions used is the `app.agent_runs.request` payload (record `user`/`soul` revision ids at admission) — P2.0-D must also bind agent-originated USER.md publication to the authorized succeeded run inside the attempt-finalization fence (`updateLearnerProfileFromAgent`'s succeeded-run check is the structural half of that contract).

## 13. Implementation decisions recorded (ambiguity resolutions)

1. **Revisions start at 1 for persisted rows; revision 0 is the row-less default**, so "missing" and "explicitly saved empty" are distinguishable without a head table, and the identical-content no-op only applies against a persisted row (a first save of empty content still commits revision 1).
2. **`runMutation` is reused, not duplicated** (P2.0-A §11.8): one lock order, one idempotency log; operation kinds `memory.update` / `memory.agent-update`; the stored result deliberately omits content (§5).
3. **The idempotency key is mandatory for all memory mutations** (stricter than P2.0-A's optional key) because these are the documents a future agent will retry; the learner-facing HTTP path keeps the same semantics.
4. **Content bounds are code-point based** (12,000/4,000/1,000), validated at the contract boundary with a raw UTF-16-unit bound of 2× so astral text up to the code-point limit is accepted — the same storage-aligned rule as P2.0-A/B.
5. **The no-op comparison is byte equality** against the current committed content; nothing is normalized, so line-ending differences remain distinct documents.
6. **The snapshot is one `DISTINCT ON (kind)` statement** in one transaction — the single-query preference — rather than two reads.
7. **History listings return metadata only**; full bodies are fetched by explicit revision identity, keeping history pages small and the surface minimal.
8. **HTTP kind params are the storage kinds** (`user`/`soul`); the presentation names (`USER.md`/`SOUL.md`) ride in the document contract via `MEMORY_DOCUMENT_NAMES`.
9. **The agent input fixes `kind` to the literal `"user"`** at the contract, so "agent cannot target SOUL.md" is provable at every layer (contract, service, migration CHECK), and the rationale is mandatory non-blank there but optional for learner edits.
10. **Source-run validation reuses `findRunStatus` from the mastery store** (same authoritative check: owned + `succeeded`), with owner scoping by the principal and the composite FK as the storage backstop.
11. **A contract-valid empty learner rationale is normalized to no rationale at the service boundary** (the migration accepts NULL but not zero-length, exactly like P2.0-B's declaration notes); `expectedRevision` is bounded to int4, the storage column type (independent review finding, fixed with a regression test).

## 14. Known limitations and deferred integrations

- No conversational onboarding, automatic USER.md enrichment, reflection, or actual model-context injection — MVP-020 is structurally enabled only; P2.0-D/E deliver them.
- The agent boundary is a structural provenance check (owned succeeded run); it is not, by itself, authorization for a model to publish arbitrary profile changes — the fenced in-flight publication mechanism is P2.0-D and was not modified here.
- Source-run fixtures are legitimate PostgreSQL rows; no real provider was invoked and no automatic reflection is claimed.
- The owner-wide advisory lock serializes one learner's memory writes (as with graph/mastery); not measured under multi-tenant write bursts (none exist in P2).
- Account export/deletion/retention are not implemented; the table's participation in that future lifecycle is specified in §10.
- P2.0-C qualification is software-level: no on-device, real-provider or semantic claim.

## 15. Privacy lifecycle implications

`app.personal_memory_revisions` is account-owned, FORCE-RLS-isolated, append-only at runtime, and included in the protected custom-format database backups (restore proven in §11). A future export must include every revision of both documents per account; a future deletion must be an explicit, owner-authorized lifecycle operation with maintainer review (the current `ON DELETE RESTRICT` user FK means account deletion cannot cascade silently). Memory content is never logged or sent to providers by this increment.
