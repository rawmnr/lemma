# LEMMA — MVP product specification and feature roadmap

**Version:** 0.1 · 2026-12-07  
**Status:** Accepted product baseline; only P1.0 implementation is authorized.  
**Scope:** MVP product design; later increments require explicit authorization.

This specification extends the [product vision](product.md), [architecture](architecture.md) and [roadmap](roadmap.md). PostgreSQL supersedes the earlier provisional server-side SQLite assumption. The [conditional transition](adr/0001-conditional-p1-0-transition.md) keeps the Hardware Lab separate and does not change the remaining production Android qualification requirements.

## 1. Product intent

LEMMA is a long-term, self-hosted intellectual companion, not a chatbot with a notebook attached. It builds an increasingly useful, inspectable model of what a learner knows, what they can demonstrate, what they may have forgotten, and what they could learn next.

**North star:** Open LEMMA, find something worth learning, think with pen or voice, receive personalized guidance, and return later to durable evidence of intellectual progress.

The durable value is the learner-owned knowledge graph, assessment evidence, learning artifacts and history. Model providers and runtimes are interchangeable execution infrastructure, not the source of truth.

### Design principles

- E-ink-first, pen-first, voice-friendly; desktop is also a first-class administrative and learning interface.
- Curiosity and agency: learner selects goals, pace, direct explanation versus Socratic questioning; no compulsory daily streak.
- Evidence before mastery: declarations, inference and observed performance never collapse into one score.
- Preserve originals: immutable document revisions, original vector ink, provenance and separate derived interpretations.
- Local-first reading and capture, server-authoritative synchronized records.
- Multi-user by construction, private by default, self-hosted without mandatory SaaS.
- One thin vertical slice at a time; ship the first useful session before optimizing the entire learning ecosystem.

## 2. MVP definition

The MVP is the combination of P1 (functional agentic reader) and P2 (learning core), not all future features. It must support one complete learning loop for at least two isolated local accounts:

1. Administrator deploys the instance, creates accounts and configures a text/vision-capable provider and optional speech endpoint.
2. Learner describes their background, interests and a concrete learning goal conversationally.
3. LEMMA proposes relevant skills and prerequisite hypotheses, which the learner can inspect or correct.
4. A document is generated, published to the library and opened on BOOX or desktop.
5. Learner annotates a passage, asks a question with ink/text/voice, and receives a contextual answer without reflowing the page.
6. Learner enters a Socratic or practice activity, answers independently or with hints, and receives feedback.
7. The system records evidence and validates any proposed mastery transition.
8. Learner sees what changed in the skill map, resumes later and receives a small next-step recommendation.

A text-only provider may support text questions, but image-dependent interpretation must be explicitly unavailable rather than pretending to understand ink. A configured speech-to-text provider is required to exercise the MVP voice workflow; a missing provider must not prevent text/pen learning.

### Functional requirements

IDs are stable planning references; no feature is implied to exist today. MUST requirements must pass before MVP release; SHOULD items are desirable but not release blockers unless promoted explicitly.

#### Foundation and administration (P1)

- **MVP-001 MUST — Installation.** Docker Compose deployment with persistent volumes, a documented first-run workflow, health checks, versioned migrations, upgrades and a tested backup/restore procedure. No mandatory external login or cloud database.
- **MVP-002 MUST — Accounts.** Bootstrap one administrator, invite or create learner accounts, sign in/out, revoke sessions, disable accounts and reset credentials through a secure admin workflow. No public registration by default. Learners can export/delete their own data with explicit confirmation; documented backup retention applies. Admin role controls infrastructure and accounts, not unrestricted routine access to learner notes.
- **MVP-003 MUST — Provider administration.** Add/edit/test/disable provider connections and models via desktop settings. Support API-key and custom OpenAI-compatible endpoints first (local llama.cpp/llama-swap or a gateway such as LiteLLM included if compatible). Pi's supported provider integrations are reused behind an adapter. Display actual capabilities, configured defaults, health, timeouts, last test and usage/errors. No credentials in client responses/logs.
- **MVP-004 MUST — Capability routing.** Configure separate defaults for tutor/reasoning, document generation, structured assessment/graph proposals, vision, STT and optional OCR. A single model may fill several roles. User overrides only from allowed models. Missing capability produces an explicit degraded mode; no silent cloud fallback. For each run retain provider/model, skill/policy version, time and available token/cost metadata (unknown is unknown).
- **MVP-005 MUST — Durable execution.** Long-running document and agent tasks survive client disconnection, expose queued/running/succeeded/failed/cancelled status, support retry/cancel where meaningful, and use idempotent writes. Partial streamed text is not a committed artifact.

#### Library and agentic reader (P1)

- **MVP-010 MUST — Library.** Browse/search own documents, organize by topic and status, open/resume, create via prompt, import plain Markdown or text, archive and export Markdown plus structured annotation data. Support French and English content and UI strings designed for localization.
- **MVP-011 MUST — Publication.** Generate a validated structured document from a learning goal and permitted learner context; title, summary, headings, prose, math, code, figures, examples, exercises, source metadata and stable block IDs. Mark generated assertions and sources accurately; no fabricated citations. Allow the learner to reject or revise content. Publishing makes an immutable revision; editing creates a new revision.
- **MVP-012 MUST — Reading.** Fixed, versioned pagination, high contrast, readable math, no animation, explicit page turns and stable ink geometry. BOOX uses the P0-qualified native ink adapter plus shared WebView rendering. Desktop supports reading and contextual selection; native pen acceleration is not required on desktop. Cache opened pages and support offline capture with visible pending state.
- **MVP-013 MUST — Ink and annotations.** Store original stroke samples, pressure/time if available, eraser operations, annotation IDs, document/revision/layout/page IDs and semantic block anchors. Multiple independent annotations and replies per page. Never silently relocate ink on layout change. Ambiguous selections require confirmation. Clear/delete is an explicit user action; retain earlier answers unless explicitly deleted.
- **MVP-014 MUST — Contextual Ask.** Select ink/block(s), optionally add text or voice, preview context, submit explicitly and view reply in a separate stable pane/dialog. Persist question and answer threads independently of the page. Support direct answer, clarification and a Socratic follow-up. Send the relevant block text and cropped visual context, not an entire private library.
- **MVP-015 MUST — Multimodal input.** Text, original vector ink plus a deterministic rendered crop, and push-to-talk voice can be combined in one response. The user can correct STT text and see/review what is submitted; distinguish raw transcription from corrected text. Preserve mathematical/diagram spatial meaning via vision; do not treat OCR text as the original.
- **MVP-016 SHOULD — OCR adapter.** Optional configured handwriting recognition endpoint, independent of the LLM and vision provider. Store derived transcription and confidence if returned. OCR is useful for search but is not a mandatory extra service. Permit text correction and preserve original ink. Do not invent OCR confidence or infer exact math from uncertain handwriting.
- **MVP-017 MUST — Offline and recovery.** Already cached documents remain readable without network. Durable locally queued ink/questions survive restart; reconnect retries with client-generated operation IDs. Explicit local/syncing/synced/failed state; no silent conflict overwrite. No claim that a pending local write is durable until confirmed. AI answers require a reachable configured provider.

#### Learner model and learning loop (P2)

- **MVP-020 MUST — Conversational onboarding.** Enter goals, background, studies, experience, interests and self-reported skills in natural language. Import optional pasted CV/course outline as untrusted text. Agent proposes a compact relevant graph rather than asking for an exhaustive inventory; learner can correct, accept or reject. Credentials and background inform hypotheses, not mastery proof.
- **MVP-021 MUST — Topics, concepts and skills.** Create/archive topics; distinguish conceptual entities from assessable competencies (verb + object + context + criteria). A skill can appear in several topics. Typed edges support prerequisites, related concepts and contextual application; no automatic equivalence based on names or embeddings. User-approved merge/alias/split with provenance. Prerequisite edges are acyclic; other relationships may be cyclic.
- **MVP-022 MUST — Evidence and mastery.** Keep self-assessment, inferred estimate, demonstrated level, confidence/quality of evidence, last demonstrated date, evidence history and optional retention status separate. Evidence includes task, answer reference, rubric, hints, assessor, source, timestamp, outcome and policy version. Unknown is not level zero. Learner can inspect and dispute an assessment.
- **MVP-023 MUST — Socratic tutor.** Diagnostic placement with a few targeted questions; propose a bounded learning goal and prerequisites; ask one question at a time; adjust difficulty and hints; avoid giving the solution prematurely in assessment mode. Support free text, voice and pen responses. Explicit switch to direct explanation without treating explanation as mastery evidence.
- **MVP-024 MUST — Practice and assessment.** Generate bounded exercises and rubric before seeing the answer. Distinguish spontaneous/assisted/unaided/transfer attempts. Provide feedback, track misconceptions as revisable hypotheses, and permit retry. The agent proposes evidence and a transition; deterministic service gates validate admissibility and state changes. No agent has direct write access to mastery tables.
- **MVP-025 MUST — Progress view.** Show an inspectable, filterable topic/skill map with inferred versus demonstrated mastery, last checked date, prerequisites and evidence drill-down. Provide a compact monochrome tree/list on BOOX and interactive graph on desktop. Do not reduce the learner to a single global intelligence score.
- **MVP-026 MUST — Home and resume.** Show resume last activity, one next recommended action and recent demonstrated progress. Permit short or extended sessions and free exploration. Recommendations must give a reason and be dismissible. A simple deterministic ranking over goal, prerequisites and freshness is sufficient; no autonomous research scheduler required.
- **MVP-027 SHOULD — Simple goals and milestones.** A learner-defined goal with a small set of skills and progress milestones. Reward substantive work; avoid XP inflation, leaderboard, streak penalties and artificial locks. Full quest generation and XP ledger are post-MVP.

### Primary screens

- BOOX: Home / Resume, Library, Reader + Ask, Tutor / Practice, Skills / Progress, Profile / Settings. Few persistent navigation destinations; modes are contextual actions, not a proliferation of menus.
- Desktop: same learner capabilities plus richer graph exploration and account/provider administration. Same API, data model and document renderer; not two independently implemented products.
- Admin: instance health, accounts/invitations, provider connections, routing, usage and job errors. Restrict access to sensitive learner content.

## 3. Pedagogical model

### Mastery scale

Use the existing six-level rubric, with **unassessed** represented separately.

| Level | Demonstrated capability |
| --- | --- |
| 0 | Does not recognize the concept in an appropriate diagnostic |
| 1 | Recognizes and identifies |
| 2 | Can follow and explain a guided example |
| 3 | Can solve with assistance |
| 4 | Can solve independently |
| 5 | Can teach, transfer and handle edge cases |

Store declared and inferred levels separately from last demonstrated level. Confidence at MVP is an explainable qualitative status (unassessed/low/medium/high) derived from provenance, independence, diversity and recency; do not claim calibrated probabilities without validation.

Proposed initial promotion policy (versioned; subject to evaluation): two distinct successful checks at the target level, with at least one unaided check for levels 4–5; level 5 additionally requires explanation plus transfer/edge-case evidence. An assisted success cannot count as unaided. No promotion solely on reading, confidence, a diploma, a model assertion or a previously revealed answer. An incorrect answer can trigger a targeted reassessment; repeated credible contrary evidence may revise mastery with a recorded explanation. A single failure should not erase a historical achievement. Policy changes and learner corrections are auditable; keep historical evidence and previous derived states subject to deletion policy.

For MVP, show freshness as last assessed date and needs-review status, not a fictitious forgetting curve. Later introduce calibrated retention/retrievability estimates and spaced review; absence of recent evidence is not proof of forgetting.

### Graph model

A directed typed graph, scoped to a learner's workspace. Separate topics (goals/collections), concepts (knowledge objects), skills (assessable capabilities), and learner-skill state. Use stable UUIDs and aliases. The same Fourier transform concept can connect optics, acoustics and signal processing; competence in calculation is not equivalent to competence in optical interpretation.

Example: concept Fourier transform -> contextualized skill interpret optical transfer function -> prerequisite skill reason about spatial frequency. When recommending a lesson on Fourier optics, traverse relevant prerequisites and inspect evidence/confidence before skipping foundational material.

Graph updates are proposed structured operations. Validate IDs, ownership, edge types, self-edges, duplicates and prerequisite cycles transactionally. Serialize conflicting prerequisite edits per workspace or otherwise enforce acyclicity under concurrency. Show proposed changes and make corrections reversible by recorded events. Do not infer the entirety of a person's knowledge or add thousands of speculative nodes.

## 4. Recommended technical stack

**Decision proposed:** PostgreSQL as the authoritative server database; TypeScript modular monolith; Pi as a restricted interchangeable runtime; Kotlin/WebView Android shell with qualified native ink. Pin exact supported versions after a compatibility spike and lock dependency resolution. No production code is required by this document.

| Layer | Recommended default | Reason |
| --- | --- | --- |
| Runtime | Node.js 24 LTS (supported patch), TypeScript strict, pnpm workspaces | Predictable server ecosystem; compatible with embedded Pi; no Bun-specific dependency required |
| HTTP | Hono on Node.js, REST + SSE, Zod contracts / OpenAPI | Small framework, typed boundaries, streaming without mandatory WebSockets |
| Web | React + Vite + TypeScript, shared CSS design tokens, TanStack Query when needed | Reusable static frontend and renderer; no SSR requirement |
| Documents | Markdown authoring -> validated AST (remark/unified candidate), KaTeX, controlled SVG/raster assets, deterministic pagination | Scientific content, semantic anchors and safe rendering |
| Graph UI | React Flow (candidate) or simple accessible list/tree | Rich desktop exploration; e-ink gets simplified read-only representation initially |
| Android | Existing Kotlin / AndroidX WebKit shell and P0-qualified ink adapter; Room/SQLite for client cache and outbox when needed | Offline client storage; no change to hardware qualification |
| Database | PostgreSQL 18, supported minor release | Multi-user transactions, graph edges, JSONB, full-text search |
| DB access | Drizzle ORM + node-postgres, reviewed SQL migrations | Type-safe ordinary queries; explicit SQL for graph traversal and RLS |
| Auth | Better Auth candidate, local credentials, admin provisioning, DB-backed sessions | Self-hosted, integrates with Hono; qualify native device sign-in/revocation before adoption |
| Agent | Pi SDK adapter; prefer lower-level agent and provider primitives when sufficient | Provider abstraction and skill execution without inheriting unrestricted coding tools |
| Jobs | pg-boss on PostgreSQL, separate worker process using same code/image | Durable jobs/retries/scheduling without Redis; idempotent handlers |
| Assets | Local mounted content-addressed volume, DB ownership/reference metadata | Simple backup and portable deployment; optional S3-compatible backend later |
| Tests | Vitest, real PostgreSQL integration tests (Testcontainers or CI service), Playwright, existing Android JVM/instrumentation suite | Exercise real boundaries, not only mocks |
| Deployment | Docker Compose in Ubuntu 24.04 LTS Linux VM on Proxmox; existing HTTPS reverse proxy or private Tailscale access | Isolation, straightforward operations and upgrades |

Node rather than Bun is a conservative production default, not a prohibition on Bun developer tooling. Compare startup/runtime performance only if it becomes relevant. PostgreSQL 18 is a deliberate mature-major baseline, not a claim that it is the latest version.

### Why PostgreSQL, not SQLite or a graph database?

SQLite served the standalone P0 prototype well and remains a client-side option. For the shared server, accounts, concurrent worker writes, evidence history, authorization and durable jobs justify PostgreSQL. Foreign keys, unique constraints and transactions maintain referential integrity; recursive CTEs traverse prerequisite edges; JSONB handles versioned structured content; GIN full-text indexes support search (choose language configuration explicitly for multilingual documents).

Neo4j is unnecessary for expected personal/small-group graphs. Benchmark actual graph query shapes and volumes before considering a dedicated graph engine. PostgreSQL + pgvector is an optional future semantic retrieval path, not an MVP dependency or a substitute for canonical edges. No Redis, Elasticsearch, Qdrant, MinIO, Kubernetes or separate graph service in the default deployment. Add infrastructure only after demonstrated need.

### Runtime boundaries

The service owns domain data and authorization. Pi is an adapter inside the worker, not a long-lived shared personal coding session. Use only explicit pedagogical tools with validated arguments, user scope and capability limits. Disable shell, unrestricted filesystem, arbitrary network/tool execution, uncontrolled extensions and package loading. If embedding the full coding SDK, prove these defaults are disabled; prefer lower-level Pi APIs if that is simpler. Per-run context and credentials are isolated; avoid shared global provider auth files. Record run metadata and enforce concurrency, time/token budgets and cancellation. Treat imported documents, OCR, voice and external content as untrusted data. Persist domain evidence outside Pi transcripts; reconstruct context from canonical records and bounded relevant history.

Three initial skills: document-author, margin-tutor, socratic-tutor. Assessment/graph proposals are structured outputs within these workflows initially, not a new swarm of agents. Tools: get learner/topic context, retrieve document/block/annotation, propose document, publish validated revision, post reply, propose skill/edge changes, submit assessment evidence, propose mastery transition. All mutations validated by the domain service. MCP is later a thin authorized adapter over these same operations.

### Provider and modality contracts

ProviderConnection: owner scope (instance or private account if enabled later), protocol, base URL, secret reference, enabled flag, request policy, health. Model: provider ID, model identifier, capabilities (text, image input, tools, structured output), limits and availability; probe actual support. RoleRouting: capability/task -> allowed model or endpoint, explicit fallback policy. No promise that a provider supports every modality or OAuth mode.

Text/vision: Pi supported APIs, including custom compatible endpoints. STT: independent adapter for a Whisper-compatible multipart transcription endpoint or explicitly supported provider protocol, with language hints, timeouts, duration/size limits and editable result. OCR: optional independent image/ink adapter, with source geometry and structured result. TTS: later. No mandatory GPU inference on the application VM.

API keys first; provider OAuth is optional later, only after validating the exact provider's authorized use, flow, secure per-account refresh and revocation. A subscription intended for a CLI must not be assumed usable by a shared hosted service. No credential reuse across learners without authorized administrator configuration. No raw bearer tokens in browser storage, logs, Pi session exports or committed files.

Custom endpoints are administrator-managed and intentionally may target private LAN services. Prevent SSRF with explicit destination policy/allowlist, DNS/redirect checks, deny metadata and loopback targets unless deliberately approved; restrict egress where practical. Do not give the agent access to arbitrary endpoint configuration. Always show whether raw ink/audio will leave the instance; explicit submission and per-provider policy required. Audio retained only as long as needed by default, optional user retention; original ink remains canonical.

## 5. Data architecture

Conceptual entities, not frozen DDL. Each user-owned record carries an owner/workspace key; use composite foreign keys or equivalent constraints to prevent cross-owner references. Default to one workspace per user in MVP, no organizations or sharing model yet.

| Area | Entities and ownership |
| --- | --- |
| Identity | users, sessions, invitations; admin role separated from learner data |
| Configuration | provider_connections, encrypted_secrets, models, role_routing, usage_events |
| Learner | profiles, goals, learning_preferences, profile_claims with provenance |
| Graph | topics, concepts, skills, topic_skills, graph_edges, aliases, graph_change_events |
| Assessment | assessment_tasks, attempts, evidence, mastery_state, mastery_events, misconceptions |
| Documents | documents, immutable document_revisions, semantic_blocks or indexed block projection, immutable layout_profiles/pages |
| Ink | annotations, stroke batches/operations, question_threads, messages, asset_refs |
| Activity | learning_sessions, activities, progress_events, recommendations |
| Execution | agent_runs, job state, tool/action audit, idempotency records, schema version |

Relational columns for ownership, keys, statuses, timestamps, edge types, evidence links and constraints. JSONB for validated revision AST, structured rubric/output, stroke batches and capability metadata where their schema is versioned. Do not put everything in a single JSON blob. Store vector strokes as appendable batches (or bounded annotation payloads), never a single SQL row per input sample unless a measured use case justifies it. Large binary crops/audio/figures in assets volume; metadata, checksum, MIME/size, ownership and references in DB. Use generated asset keys, atomic publish and orphan collection; serve through authorized routes, not a public directory. Keep deletion/ref-count behavior tenant-safe.

Index owner + status/time for library/history, owner + source/target/type for edges, owner + skill for mastery, unique client operation IDs per owner. Use transactional evidence insertion + mastery update + audit event. Store immutable evidence and a current-state projection rather than full event-sourcing architecture. Explicit deletion/privacy overrides historical retention.

Security boundary: application-level authorization on every route and worker/tool call, with PostgreSQL RLS as defense in depth on learner-owned tables. Use non-owner non-BYPASSRLS application roles, separate migration/admin roles, transaction-local verified principal with pooled connections, and adversarial cross-account tests; RLS is not a substitute for API checks. Never authorize from a user-supplied owner ID. Shared instance credentials are not readable by learners. Account switching clears or partitions local device cache. Secrets encrypted at rest using an externally mounted master key; key backup/rotation and restore documented.

### Document and synchronization invariants

Canonical authored document is a versioned AST with stable semantic IDs and source references. HTML is a trusted generated representation, not arbitrary executable agent output. Fix layout identity to document revision + renderer/font/layout version + viewport profile and preserve page geometry; capture actual geometry. Reflow creates a distinct layout; original annotations remain accessible and only explicit validated re-anchoring is allowed. No remote active HTML/SVG, script injection or arbitrary WebView bridges.

Client operations have unique IDs and base revisions. Server acknowledges committed state only; duplicate submissions return the existing result. Cache and outbox partitioned by account. Immutable revisions plus append operations avoid most conflicts; for conflicting destructive operations, preserve both states and ask for resolution. Keep initial offline scope to cached pages and pending annotations/questions, not arbitrary bidirectional editing. No CRDT initially.

## 6. Self-hosted deployment

```mermaid
flowchart TD
    B["BOOX Android / native ink"] --> H["HTTPS reverse proxy / tailnet"]
    W["Desktop browser"] --> H
    H --> A["LEMMA app: Hono API + built web UI"]
    A --> D[("PostgreSQL: domain + durable jobs")]
    A --> V["Private assets volume"]
    D <--> J["Worker: Pi adapter + pedagogical workflows"]
    J --> V
    J --> M["Configured LLM / vision endpoints"]
    J --> S["Optional STT / OCR endpoints"]
```

Default Compose runtime: app, worker (same image, different entrypoint), db. A one-shot migration command/service runs before app/worker startup. Proxy is existing infrastructure or optional Compose profile. Expose only HTTPS/reverse-proxy-facing application port; DB and worker remain private. No Docker socket mounted. Run non-root containers where supported; least privilege, health/readiness endpoints, graceful shutdown, job retry with bounded backoff, structured logs with secret/content redaction, pinned image tags/digests, reproducible builds. The DB may be external to Compose if deliberately configured.

Recommended Proxmox starting envelope for a small private instance: Ubuntu 24.04 LTS VM, 2–4 vCPU, 4 GB RAM (8 GB comfortable for concurrent jobs), 32–64 GB SSD expandable for documents/audio; these are planning estimates, not measured capacity. No GPU if inference is remote; optional local STT/LLM service on another host. Prefer VM over nested privileged LXC/Docker for predictable isolation. Private tailnet by default, reverse proxy with TLS, no publicly exposed DB/admin panel. Application authentication required even on a private network. Browser secure HttpOnly/SameSite cookies and CSRF protection; native sign-in via supported device/session exchange or system browser, scoped revocable tokens in Android Keystore-backed storage, never credentials exposed to arbitrary WebView content. Validate BOOX Android 12 compatibility in P1 foundation.

Data volumes: PostgreSQL data and private assets, plus encrypted configuration/master-key backup separately protected. Document consistent DB + asset backup (quiesce writers or coordinated manifest/snapshot), daily logical pg_dump and asset copy as proposed small-instance default, encrypted off-host copy, retention policy and restore drill. Proxmox VM backups supplement but do not replace application-level consistent backup. Target RPO 24h / RTO 2h for private instance, qualify by restore test. Provide first-run admin setup without default credentials, config example with no secrets, upgrade notes and migration rollback/restore strategy.

### Operational targets (proposed, not measured)

- Local ink capture never waits on model inference or network. Preserve P0 pen-to-visible-ink goals subject to hardware evidence.
- Cached page opening and ordinary API reads target p95 < 500 ms on the reference private instance/LAN, excluding model calls and cold boot; benchmark and refine before release.
- Server operations return durable job ID quickly; SSE reconnect resumes state from persisted job/result, not from assumptions about a stream.
- Test two learners concurrently, account deletion/export, provider outage, worker crash/restart, interrupted sync and DB restore. No silent loss of acknowledged data; disclose local unacknowledged/process-kill limits.
- Collect privacy-respecting operational metrics (job durations, error rate, queue lag, storage, token usage when available). No mandatory telemetry.

## 7. Delivery sequence and exit gates

P0 remains a prerequisite for physical BOOX product acceptance. The [conditional transition](adr/0001-conditional-p1-0-transition.md) authorizes P1.0 backend and web implementation. P1.1-A is separately authorized for private structured lesson generation, review, publication, and desktop retrieval only. It does not authorize P1.1-B, Android changes, or a claim that the P1.1 reader exit gate is complete.

| Increment | Feature slice | Exit gate |
| --- | --- | --- |
| P0-S / P0-H | Software + physical hardware qualification | Existing protocol and decision; no new claim in this document |
| P1.0 | Compose, PostgreSQL, migrations, auth, provider registry and minimal web admin | Fresh install, two accounts isolated, provider probe, restore, authenticated Android API spike |
| P1.1 | Generate/publish/read document using one configured text model | Real durable document on desktop and BOOX, stable revision/layout and offline cache |
| P1.2 | Ink Ask, vision, thread, synchronization and job durability | Real contextual question/answer from BOOX; reopen, retry, no reflow or lost acknowledged ink |
| P1.3 | Push-to-talk STT and multimodal submission | Actual configured STT, editable transcript, combined ink/text/voice, explicit provider failure behavior |
| P2.0 | Onboarding, topics, concepts, skills, evidence and graph projection | Inspectable graph with declaration/inference/evidence distinction; two-account isolation |
| P2.1 | Socratic tutor and practice/assessment | Real learning activity, versioned rubric and independently tested mastery gates |
| P2.2 | Home/resume, progress and recommendation | Full learning loop including next-session continuity; MVP acceptance |

**MVP acceptance scenario:** deploy from a clean VM, create two learners with different backgrounds; generate a scientific document for one, read and annotate on the qualified BOOX, ask with ink and voice, reconnect after offline capture, receive a persistent reply; complete a diagnostic and unaided exercise, inspect evidence and mastery changes, resume on desktop/tablet, confirm the second user cannot access any private object or job, restore a backup and repeat the resume flow. Provider outages and failed jobs remain explicit; no arbitrary mastery update is accepted. Scope validation uses synthetic automated tests plus real learner/device sessions where appropriate.

Measure value with qualitative session feedback, time to first useful reading/question, repeated voluntary use, successful resume, evidence-backed skill progression, and proportion of recommendations accepted. Avoid treating time spent or XP as learning effectiveness. Define baselines after initial use rather than inventing product metrics now.

## 8. Feature roadmap beyond MVP

The following are planned possibilities, prioritized by user value and evidence. They are not implementation commitments or requirements for current phase.

### P3 — Retention and daily engagement

- Spaced review using FSRS for appropriate recall items, separate from competency mastery; evaluate retention estimates using observed reviews rather than apply a blanket decay to every skill.
- Review queue, due/weak skills, targeted misconception repair, interleaved practice and transfer tasks.
- Learning goals expanded into quests with explicit outcomes and checkpoints; adapt path to observed prerequisites.
- Daily discovery at the frontier of current knowledge, optional proactive recommendations and user-controlled scheduling.
- XP ledger (optional, auditable, idempotent) for effort/meaningful activity, milestones and progress history, never mastery by consumption. No public leaderboard or compulsory streak.
- TTS and accessible listen/read workflows, richer voice interaction only if needed.
- Optional handwriting OCR indexing if not delivered in MVP.

### P4 — Personal knowledge system

- Rich cross-topic visual exploration, provenance-aware deduplication and learner-approved links; synthesis exercises connecting disciplines.
- Refined adaptive pedagogy, preference hypotheses with explicit controls, retrospective progress timeline, exportable knowledge map.
- Document imports (PDF/EPUB, source citations, secure parsing), richer math and diagram tools, revision/re-anchoring workflows, portable Markdown/JSON/PDF exports.
- Semantic retrieval with pgvector only after demonstrating full-text/structured retrieval is insufficient; enforce ownership before retrieval and measure retrieval quality.
- Multi-device editing/conflicts beyond the initial offline outbox, only if real use requires it.

### P5 — Agent ecosystem and collaboration

- Scoped MCP server and CLI/API for agents to query permitted context, submit document proposals, publish approved material and submit assessment evidence. Never bypass mastery rules. Audit and revoke per-client scoped tokens.
- External-agent ingestion and optional research feeds: papers/RSS/arXiv, source-grounded summaries, daily reading queue and scheduled quests. Explicit quotas, review and opt-out.
- Shared courses/curated topic templates; personal annotations, evidence and mastery remain private. Optional educator workflow only with explicit permissions.
- Per-user provider credentials, supported OAuth/OIDC/SSO, optional external object store, scaling workers and advanced observability after measured demand.
- More ambitious pedagogy/agent experimentation only with evaluation benchmarks and versioned policies.

## 9. Explicit non-goals

No mandatory cloud service, general-purpose autonomous computer control, unrestricted shell-enabled learning agent, automated proof of someone's entire intellectual ability, universal curriculum, global ranking, formal certification, graph database, microservice fleet or social network. No production app dependence on experimental SDK redistribution before licensing is resolved. No artificial claims about true understanding or accurate retention probabilities.

## 10. Decision log and P1.0 spikes

Recommended choices above are a proposal to adopt, not evidence that integrations have been tested. Before locking implementation:

1. Pi SDK/lower-level API compatibility spike: pinned packages on chosen Node LTS; text, vision, custom endpoint, restricted tools, session isolation and streaming/cancellation. Prefer minimal runtime with no coding tools. Verify provider authorization individually.
2. PostgreSQL/Drizzle/pg-boss: migrations from empty DB, transactionally correct learner graph/evidence update, job idempotency, restart/retry, RLS principal isolation with pooling. Pin versions and CI.
3. Better Auth + native client: account bootstrap, invitation or admin provisioning, password reset/revocation and secure BOOX sign-in; use supported auth mechanism, no custom crypto or insecure WebView token injection.
4. Renderer: deterministic layout and semantic IDs on actual BOOX and desktop with pinned assets/fonts, immutable revisions and safe markup. Assess reuse of P0 versus lab-only code.
5. STT/vision/OCR: French/English voice transcription and correction, handwritten equations/diagrams with representative consented fixtures, uncertainty surfaced; document capability limits.
6. Deployment: clean Compose install, proxy/SSE, backup/restore, upgrades and resource baseline on reference VM.

If a spike invalidates a proposed library, keep the contract and choose a simpler maintained alternative. Update architecture/roadmap/AGENTS only through reviewed changes. The first implementation prompt must name one authorized increment and its acceptance tests.

## 11. Technical references (checked 2026-12-07)

- [Pi SDK](https://docs.pi.dev/latest/sdk) and [Pi project](https://pi.dev/) — embedding and provider integration; confirm package versions at implementation.
- [PostgreSQL 18 row security](https://www.postgresql.org/docs/18/ddl-rowsecurity.html), [recursive queries](https://www.postgresql.org/docs/18/queries-with.html), [JSON types](https://www.postgresql.org/docs/18/datatype-json.html), [text search](https://www.postgresql.org/docs/18/textsearch.html).
- [Node.js release schedule](https://nodejs.org/en/about/previous-releases).
- [Drizzle PostgreSQL](https://orm.drizzle.team/docs/get-started-postgresql) and [migrations](https://orm.drizzle.team/docs/migrations).
- [Better Auth Hono integration](https://better-auth.com/docs/integrations/hono).
- [pg-boss](https://github.com/timgit/pg-boss) — PostgreSQL-backed durable job processing.
- [Jane Street Socratic Tutor](https://github.com/janestreet/agent_skills/blob/main/socratic-tutor/SKILL.md) and [Kainote](https://github.com/geeknarrator/kainote) — pedagogical and interaction inspiration, not copied implementation.
