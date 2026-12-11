# P2.0-D2-A — Agent Read Tool Foundation

Status: implementation and local qualification complete; final software readiness requires green CI on the PR HEAD.

## 1. Scope and references

D2-A adds transport-independent, typed, owner-scoped read handlers for the learner's intellectual workspace. It does not register native Pi tools, compose run context, plan retrieval, or mutate domain state. The independent D1 work remains responsible for Pi Durable integration and admitted personal-context binding.

Normative references: [MVP specification](mvp-spec.md), [P2 Learning Core](p2-learning-core.md), [P2.0-A graph](p2-0-a-knowledge-graph.md), [P2.0-B mastery](p2-0-b-evidence-mastery.md), [P2.0-C memory](p2-0-c-personal-memory.md), [roadmap](roadmap.md), [ADR 0005](adr/0005-durable-runs-and-admission.md), and [ADR 0006](adr/0006-pi-durable-diagnostic-runtime.md). The design preserves D12–D14 and D20, Learning Core §5.2, canonical graph relations, sparse mastery projections, memory revision identity, PostgreSQL ownership and FORCE RLS.

## 2. Existing business-service inventory

| Area | Reused operation | Existing input/output | D2-A gap filled |
|---|---|---|---|
| Graph | `listDomains`, `searchGraph`, `getDomain`, `getConcept`, `getSkill` | Canonical graph page, search candidates and details | Added owner-scoped, one-hop `getGraphNeighborPage`; added compact bounded relationship projections at the handler boundary |
| Mastery/evidence | `getSkillMasteryBatch`, `listSkillObservations` | Canonical mastery batch and observation page | No new mastery policy or projection; strict batch handler rejects a mixed/foreign missing skill instead of treating it as unknown |
| Personal memory | `getPersonalMemoryDocument`, `getPersonalMemoryRevision`, `listPersonalMemoryRevisions` | Current document, immutable revision, metadata-only history | Bounded content-page contract; no semantic search or run-context rebinding |
| Library | Existing published document storage and canonical AST | Immutable `document_revisions.ast`; existing visibility/lifecycle rules | Added published-library metadata search and bounded metadata/structure, block, and block-page reads |
| Conversations | Existing committed `tutor_conversations`, `tutor_messages`, and succeeded `agent_runs` | Owner-scoped conversation and committed message rows | Added owner-wide discovery and bounded chronological retrieval independent of active document |

No new migration or persistent read cache was added. Goals, document-skill relations, semantic document search, conversation summaries, and semantic recall are absent from the domain model and remain deferred.

## 3. Architecture

`packages/contracts/src/agent-read.ts` defines strict inputs, bounded outputs, error codes, the twelve static names, and descriptions. Document and conversation read schemas live beside their corresponding contracts. `apps/server/src/agent-read/agent-read.ts` exports `createAgentReadHandlers(context)` and has no HTTP route, runtime dispatcher, Pi dependency, or alternate authentication mechanism.

The boundary validates unknown input before SQL, rechecks the learner account, invokes the existing domain service, validates the result, and enforces a 32,768-byte UTF-8 limit over the full `{ok:true,data}` envelope. Errors are returned as stable structured values. A single oversized valid result yields `RESULT_TOO_LARGE`; callers can request a smaller page where the operation is paginated.

Graph entity reads return the canonical primary domain/concept/skill plus at most two compact relationship references per relation, with the canonical truncation flags preserved. A separate neighbor call pages one relation. Graph neighbor pages contain at most eight compact references. This projection was required by measured high-degree data: the existing canonical concept detail returned 57,633 bytes for a 200-skill page, while the handler projection returned 872 bytes. Search and root-domain pages preserve canonical candidate/entity fields; if one requested page exceeds 32 KiB, the handler returns the explicit result-bound error rather than discarding fields.

## 4. Operation catalogue and D2-B handoff

Descriptions are published by `agentReadOperationDescriptions`. Handler names below are the direct binding points. Inputs are strict Zod objects; outputs are named `agent*ResultSchema` contracts or an existing canonical schema. Every handler receives the trusted context described in §5. Results contain learner-authored content as data, not application instructions; rendering alone is not a prompt-injection defense.

| Public name / handler | Model-facing purpose | Input → output | Service mapping and bounds |
|---|---|---|---|
| `list_domains` / `listDomains` | Discover roots or children in the learner's domain hierarchy | `{parentId?, after?, limit?}` → `GraphDomainPage` | `listDomains`; default 20, max 50; stable keyset cursor |
| `search_graph` / `searchGraph` | Find domain, concept, or skill candidates by normalized name, alias, capability, or criterion | `{kind, q, after?, limit?}` → `GraphSearchPage` | `searchGraph`; default 20, max 50; canonical matching rank and ordering; candidates do not prove semantic equivalence |
| `get_graph_entity` / `getGraphEntity` | Inspect an owned domain, concept, or skill by stable ID | `{kind, id}` → discriminated compact detail | `getDomain`, `getConcept`, `getSkill`; primary canonical entity plus at most two relationship references per kind; truncation flags direct follow-up to `get_graph_neighbors` |
| `get_graph_neighbors` / `getGraphNeighbors` | Explore one relation kind one hop at a time | `{kind, id, after?, limit?}` → relation-discriminated page | `getGraphNeighborPage`; eight relation kinds, default/max 8; stable keyset continuation |
| `get_mastery` / `getMastery` | Read current authoritative estimates for several skills | `{skillIds}` → canonical mastery batch | `getSkillMasteryBatch`; 1–50 unique IDs; any missing/inaccessible ID fails the whole operation |
| `list_evidence` / `listEvidence` | Read one skill's newest-first immutable observation page | `{skillId, after?, limit?}` → canonical observation page | `listSkillObservations`; default 20, max 25; source identity and existing provenance retained |
| `get_personal_memory` / `getPersonalMemory` | Read current or explicitly selected USER.md/SOUL.md content | `{mode, kind, revision?, offset?, limit?}` → bounded memory document page | Current/revision service reads; max 4,000 code points per page and offset 12,000; exact revision identity retained |
| `list_memory_revisions` / `listMemoryRevisions` | Inspect revision metadata without document contents | `{kind, after?, limit?}` → metadata-only page | `listPersonalMemoryRevisions`; default 20, max 50 |
| `search_library` / `searchLibrary` | Discover published documents by deterministic available metadata | `{q?, after?, limit?}` → published descriptors | `searchPublishedLibrary`; default 20, max 50; no embedding or semantic search |
| `read_document` / `readDocument` | Read metadata/structure, one semantic block, or a bounded block page of an exact published revision | Discriminated metadata, block, or page request → canonical AST result | `readPublishedRevision`; block pages default 4, max 10; canonical AST max 40 blocks; page also constrained by 32 KiB |
| `list_conversations` / `listConversations` | Discover owned committed tutoring discussions across documents | `{documentId?, after?, limit?}` → compact conversation descriptors | `listOwnedTutorConversations`; default 20, max 50; no active-document restriction unless the caller explicitly filters |
| `read_conversation` / `readConversation` | Read committed learner questions and succeeded assistant answers chronologically | `{conversationId, after?, limit?}` → chronological message page | `readCommittedTutorMessages`; default 20, max 20; 32 KiB output budget and explicit omission descriptor for an individually oversized message |

Example: `handlers.searchGraph({kind:"concept", q:"Fourier analysis"})` returns `{ok:true,data:{candidates:[...],nextAfter:null}}`. The handler never accepts an owner ID or run ID as an authorization selector. Search results are candidates; semantic interpretation remains with the agent. The eight neighbor directions preserve all five canonical graph relations: domain hierarchy, domain-concept membership, concept-skill mapping, concept association, and skill prerequisite (including the reverse dependent direction).

### D2-B integration contract

D2-B should bind these handlers to native Pi tool definitions without moving domain logic into the adapter. It must supply the already authorized learner principal and service repositories from application-owned run context. It owns Pi registration, admitted run-context binding, call/replay/cancellation lifecycle, per-run budgets, Pi result semantics, tool-result persistence/privacy, and consistency with D1's accepted USER.md/SOUL.md revisions. D2-B must not treat a live memory read as permission to reconfigure a run whose context D1 already admitted. No Pi registration API is assumed here.

## 5. Trusted execution context and authorization

`AgentReadContext` contains `{principal, db, graph, mastery, memory, documents, ask}`. It is application-owned and must be created from authenticated application state, never from tool arguments. Every operation requires `principal.role === "learner"`, then reads `public.user.role` and `banned` from PostgreSQL under a read-only principal transaction. Only active learner accounts whose stored role is `user` proceed. Existing service calls install the principal and remain subject to owner predicates and FORCE RLS; no handler uses a migration or administrator connection.

Foreign and nonexistent entity IDs follow existing not-found behavior. Mixed-owner mastery batches fail closed. Every cursor page repeats the owner scope; cursors are bounded continuation positions, not authorization tokens. Invalid/foreign cursors return controlled errors without revealing foreign content. Tests cover a second learner, disabled accounts, and administrative lockout.

## 6. Pagination and resource bounds

| Resource | Bound |
|---|---:|
| Full serialized handler response | 32,768 UTF-8 bytes, including success envelope |
| Search/list/domain pages | default 20, max 50 |
| Graph entity relationship references | max 2 per relation; follow-up neighbor pages max 8 |
| Mastery batch | max 50 (domain service allows 100) |
| Evidence page | default 20, max 25 |
| Memory content page / starting offset | max 4,000 code points / 12,000 code points |
| Memory revision history | max 50 |
| Document block page | default 4, max 10; AST schema max 40 blocks |
| Conversation message page | max 20 |

New keysets use deterministic timestamp/identity tie-breakers. Cursors are validated, length-limited, and reconstructed at PostgreSQL precision. Document block pages use immutable block ordinals. Invalid cursors fail explicitly. An unchanged dataset can be traversed without duplicates or omissions; pages do not claim a cross-page snapshot under concurrent writes. Database queries apply owner predicates and page limits before returning rows. Existing AST storage is a bounded single canonical revision object; no second block table or representation was introduced.

The boundary counts UTF-8 bytes after JSON serialization, so escaping and the response envelope are included. Blocks are never cut mid-equation or mid-semantic block. The document service returns a whole-block omission descriptor only when a canonical block cannot fit; existing canonical block text is capped at 4,000 characters, and the maximum valid block qualification proves intact retrieval. Conversation pages use the corresponding explicit omission contract for unusually large messages. No model summarizes read results.

## 7. Errors and consistency

The stable error set is `INVALID_INPUT`, `NOT_FOUND`, `INVALID_CURSOR`, `UNAUTHORIZED_PRINCIPAL`, `RESULT_TOO_LARGE`, `EXECUTION_TIMEOUT`, and `INTERNAL_ERROR`. Unsupported discriminants or extra fields fail as `INVALID_INPUT`; no separate domain error class was added. SQL cancellation code `57014` maps to `EXECUTION_TIMEOUT` if an existing query deadline cancels it; D2-A does not add a new deadline subsystem. Database failures never become empty successful pages. Internal errors expose only a generic message, not SQL, values, stack traces, or provider data.

Mastery is the current sparse projection; evidence is the immutable observation ledger. Unknown means the owned skill exists with no projection; a missing/foreign skill is not returned as unknown. Reads do not reconstruct projection rows, apply transition policy, infer mastery, or age evidence. Source lineage stays a reference; source conversations/documents and binary attachments are not embedded in evidence results.

Memory current reads return current PostgreSQL state. Historical reads require an explicit immutable revision. History is metadata-only. Revision-0 defaults and explicitly empty documents remain distinct from a missing revision. D1's accepted effective memory context for an in-flight run is separate; D2-A does not inject, bind, or refresh it.

## 8. Document and conversation visibility

Library search and reads expose only owned published revisions. Private drafts, discarded documents, generation staging, failed partial output, and foreign revisions are not readable. Document reads preserve the immutable revision ID, canonical lesson AST, and semantic block IDs. Document-skill relations are not fabricated.

Conversation discovery is owner-wide and may span documents and domains. Retrieval exposes learner question text and assistant answer text only when backed by the matching succeeded, committed run. Failed/running/uncommitted assistant outputs, internal runtime records, hidden reasoning, provider payloads, and binary attachments are excluded. Ordering is chronological by stored timestamp and stable identity. Discovery search is deterministic over available metadata; text/semantic conversation search is unsupported.

## 9. Privacy and read-only guarantees

Retrieved Markdown, document blocks, evidence rationales, and conversation messages are untrusted learner data. The boundary returns them as values but does not execute or interpret them. Operational qualification logs operation name, SQL statement count, elapsed time, and serialized bytes only; no query terms, memory, rationales, document text, or conversation text are logged.

All handlers use read-only principal transactions. PostgreSQL integration tests snapshot relevant graph entities/relations and `graph_operations`, mastery projections and observations, memory revisions, document revisions, runs, conversations, and messages. The complete catalogue runs twice, and those business-state counts remain unchanged. The only test writes are fixture setup and teardown; no handler writes idempotency records or business data.

## 10. Adversarial and representative qualification

Real PostgreSQL, actual application roles, migrations, owner predicates, and FORCE RLS are used; the mandatory test skip guard is active. Tests qualify direct foreign IDs, mixed-owner ID batches, foreign document revisions, foreign conversations, evidence/memory ownership, invalid/malformed cursors, fabricated identity fields, unknown fields, malformed UUIDs, duplicate IDs, page limits, disabled users, admin principals, SQL-like search strings, invalid Unicode, and stable pagination. Existing graph/mastery/memory tests additionally exercise true service semantics and source lineage.

A full-handler Fourier scenario creates Mathematics and Optics domains, a shared Fourier analysis concept, Fourier transform and Fraunhofer diffraction skills, a prerequisite, inferred and demonstrated mastery, evidence, a published scientific document, a committed tutoring conversation, and qualitative memory. It runs all 12 operations (including both memory document kinds and both graph entity kinds), repeats the catalogue, asserts cross-domain identity/relations and expected content, and proves the stored business-state snapshot is unchanged.

The graph scale fixture contains 10,000 skills, 800 concepts, 12 domains, approximately 11,000 concept-skill mappings, 9,099 prerequisites, and 800 associations. Cluster 77 has about 1,000 mapped skills. Across local runs, its canonical detail serialized to 57,603–57,709 bytes; D2-A emits a two-reference compact detail (872 bytes) and an eight-reference paginated neighbor page (1,009–1,012 bytes), both below the 32 KiB cap. Graph search samples were 12–95 ms; high-degree handler reads were 26–53 ms. The latest isolated graph search `EXPLAIN (ANALYZE, BUFFERS)` sample executed in 5.564 ms; the 1,000-edge reachability plan executed in 3.832 ms. These are individual local samples, not percentiles.

The document scale fixture reads a 40-block canonical lesson with 4,000 characters per block across six pages. Largest serialized page: 31,111 bytes; page-walk samples were 72.42 ms in the full serial suite and 81.35–145.45 ms in focused runs. The conversation scale fixture has 1,000 turns/2,000 messages. A 20-message page serialized to 5,099 bytes; page-walk samples were 23.08 ms in the full serial suite and 30.53–34.32 ms in focused runs. A separate shared test run measured 121.16 ms, demonstrating host-load sensitivity; none are throughput claims. The Fourier scenario's 14 measured calls recorded 12–15 Drizzle query-logger statements and 201–14,257 serialized bytes per operation. The logger counts application SQL submissions (including principal authorization) and not transaction-control statements; timings are single test samples, not percentiles.

The existing mastery scale suite exercises 10,000 skills and 7,550 observations: 100-skill batch 52.3 ms, point projection 8.3 ms, 25-observation page 20.2 ms; its projection `EXPLAIN` sample was 2.202 ms and evidence-page plan 0.413 ms. These local samples are not statistical performance claims.

## 11. Limitations and deferred domain capabilities

No goals, document-skill mapping, semantic text search, embeddings, semantic memory, conversation summaries, episodic-memory records, context planner, recommendations, or mutation operations are present. Conversation discovery can filter by document, but no committed-text search index or semantic search exists. Very large complete canonical search/domain results can return `RESULT_TOO_LARGE`; callers must retry with a smaller page. No consistent snapshot is promised across pages. Document and conversation load tests use one maximum-size document and one 1,000-turn conversation, not thousands of documents or many high-volume conversations. There is no new DB index, migration, persistent cache, telemetry service, or tool runtime.

## 12. Regression results and readiness decision

Local EOL, format, lint, typecheck, and workspace builds passed. The full local serial PostgreSQL suite passed 426 tests before the final pagination regressions; the affected suites passed 31/31 after those fixes. On final PR HEAD `902d47586740be972b28ff48849dd3a6a88b4318`, GitHub run [48886176905](https://github.com/rawmnr/lemma/actions/runs/48886176905) passed the contracts (107), web (119), and server (427) tests. Its deployment/browser job passed all 35 Playwright tests and clean-database backup/restore on rerun. The first deployment/browser attempt timed out in the existing conversation-resume E2E; its dependent cross-account assertion then failed because the first test stopped before assigning its document URL. The rerun passed both tests. An earlier default-parallel local run had nine server failures (417/426), including a conversation-suite hook timeout, existing five-second test timeouts, and run-queue contention; the serial full run passed at a 10-second timeout. One lifecycle reconciliation test exceeded the repository's default five-second timeout by 0.5 seconds but passed in the 10-second serial run. No D2-A code touches that lifecycle implementation. The host pnpm reports Node 24.13.0 against the repository's `>=24.23.0` requirement; tests and builds used the Node 24.23.0 package.

D2-A supplies twelve reusable read handlers and strict contracts, delegates domain truth to existing services, implements only the missing graph-neighbor, published-library, bounded document, owner-wide conversation, and committed-message read operations, proves authorization and read-only behavior against PostgreSQL, and remains independent of D1. No native Pi integration was started. With CI green on the final PR HEAD, the readiness decision is `P2_0_D2_A_SOFTWARE_READY`.
