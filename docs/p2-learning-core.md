# LEMMA — P2 Learning Core specification

**Version:** 1.0 · 2026-12-10  
**Status:** Design baseline proposed for maintainer review; P2 implementation NOT AUTHORIZED.  
**Scope:** P2.0–P2.2, with explicit post-MVP boundaries.  
**Sources:** Maintainer design discussion (21 decisions, 2026-12-10), [product vision](product.md), [MVP specification](mvp-spec.md), [architecture](architecture.md), [roadmap](roadmap.md), and the independent Gemini e-ink design exploration (illustrative, not production code).

This document is the detailed P2 design reference. Once accepted it supersedes conflicting earlier P2 assumptions, not P1 contracts or phase gates. No production code, migrations, skills or runtime integrations are authorized by this document.

## 1. Mission and product principles

LEMMA is a personal, self-hosted, e-ink-first agentic learning harness. Its durable value is the learner's cumulative intellectual capital, not a particular LLM or transcript. It teaches the difference between what a learner already knows and what they wish to understand, including new combinations of existing knowledge.

- **Curiosity and efficiency:** spend more time learning than proving prior knowledge. No compulsory quizzes, linear curriculum, streaks or gates.
- **Progressive cartography:** map broadly, deepen selectively. Discovery is valuable even without an explicit goal.
- **Evidence, not consumption:** reading, listening and agreement are activities, not demonstrated competence.
- **Trust by default:** use prior background and self-report to tailor teaching without pretending they are observations.
- **Simple, atomic, inspectable:** every persisted entity, field and algorithm needs a concrete pedagogical purpose. Prefer composition and derived views to redundant state.
- **Deterministic selection, semantic interpretation, deterministic validation:** the LLM is not a database, graph algorithm or authority over writes.
- **Native harness first:** reuse Pi/Pi Durable sessions, tool calling, persistence, lifecycle and available extension points before introducing any custom abstraction.
- **One personal graph, one logical agent:** no shared knowledge catalogue, subagent orchestration, graph database or separate learning infrastructure in MVP.

### Success scenario

A learner with an engineering background explores nuclear power. LEMMA infers basic fluid mechanics from their profile, reuses existing demonstrated skills in thermodynamics, and generates a reading focused on reactor-specific mechanisms. The learner says they forgot Bernoulli; LEMMA adjusts that hypothesis and offers a targeted explanation. Later the learner independently explains the primary/secondary circuit and correctly uses a prerequisite. Both skills can receive separate evidence without a formal quiz. Returning on another device restores the reading/conversation and the updated personal atlas. A second learner cannot access any of these objects.

## 2. Functional domain model

### 2.1 Atomic units (D01–D03, D06, D11–D12)

| Object | Purpose | Minimal conceptual data |
| --- | --- | --- |
| Domain (Topic in existing contracts) | Organize and explore disciplines; persistent workspace | ID, owner, name, optional description, optional parent domain, lifecycle |
| Concept | Knowledge object, shared across domains within one learner | ID, owner, name, concise definition |
| Skill | Assessable capability, not a topic or arbitrary fact | ID, owner, capability statement, concise success criterion, depth |
| Goal | Explicit intellectual target | ID, owner, title/intent, target skill IDs, lifecycle |
| Mastery projection | Current learner-skill estimate | skill ID, state, provenance of current estimate, reference to supporting observation(s) |
| Evidence / observation | Inspectable reason for a claim or transition | skill ID, source reference, origin, outcome, autonomy when applicable, justification, recorded time, policy version |

IDs, ownership, lifecycle, timestamps and referential integrity are implementation requirements where necessary, not a frozen DDL. Reuse existing document, revision, conversation, run and account identities. Store only meaningful information; no interest weights, numeric confidence or separate mastery on domains/concepts.

Relations:
- Domain → child domain: same object type, variable depth, acyclic hierarchy. Multiple root domains are allowed.
- Domain ↔ concept: many-to-many; a concept can be found from several domains.
- Concept ↔ skill: one or more concepts can support a skill; every active mapped concept has at least an elementary explain/restate skill. A capability is phrased as a verb + object + context + observable criterion.
- Skill → skill: prerequisite (direction here is prerequisite to dependent); directed, acyclic, advisory only.
- Knowledge association: symmetric, non-blocking link between relevant knowledge objects (MVP minimum: concept↔concept; expand endpoint types only if needed).
- Goal ↔ target skill; document ↔ relevant skills, with revision-aware references where evidence relies on content.

The graph is private per learner, not duplicated per domain. Strictly equivalent capabilities reuse the same stable ID and mastery; a new application or synthesis is a distinct capability. Knowing Fourier transforms does not imply knowing how to derive an optical PSF. A skill may provide evidence for another only when that capability is actually observed. No propagation of mastery along edges.

### 2.2 Cartographic resolution

Initialize a domain with a broad, shallow outline of relevant subdomains and concepts, with a small number of useful skills. Do not generate the whole discipline or thousands of hypothetical background skills. Deepen on learner request, goal-driven need or observed discovery. Newly encountered concepts can be attached to existing domains or new relevant branches, subject to ownership and duplicate checks.

Depth is an indicative property of a skill relative to its stated capability:
- Foundational: essential understanding, explanation and recognition.
- Intermediate: application, analysis and connections.
- Advanced: deeper reasoning, generalization, demonstrations and complex cases.

Depth is not mastery. A fundamental skill can be unacquired; an advanced skill can be acquired. For cross-domain skills the same capability retains its classification; contextual applications can have their own skill/depth. Exact placement is semantically proposed and corrigible.

A goal such as "cover fundamentals of nuclear physics" defines a bounded, inspectable set of foundational targets. It is not a claim that the discipline is exhaustively mapped. Goal expansion or revision should be explicit, not silently move a completed target. The interface may report counts of identified/acquired skills with scope, but MUST NOT show percent mastery of an open-ended concept/domain. Unmapped territory is distinct from an unknown mapped skill.

### 2.3 Graph evolution and deduplication

Search before create: normalize names, query aliases and text matches within the owner, present a bounded candidate list to Pi, then reuse the existing object or propose a distinct one. Semantic similarity is a candidate signal, not proof of equivalence; embeddings are optional later if measured need. Never merge by string or embedding threshold alone. The server verifies IDs, ownership, relations, duplicates and acyclicity (including concurrent writes). Agent can create bounded non-destructive additions automatically. Merge/split/delete require explicit learner approval, preserve or reconcile references and evidence, and are auditable. Ambiguous equivalence remains distinct until resolved. User can correct graph definitions; material capability changes must not silently inherit evidence for a different skill.

## 3. Learner model and evidence policy (D04–D05, D08, D16–D17)

### 3.1 Four states and three origins

| State | Meaning |
| --- | --- |
| Unknown | No adequate information about the capability; not failure |
| Not acquired | Credible indication that learner cannot currently exercise it |
| Partial | Some understanding/application, not independently complete |
| Acquired | Estimated or demonstrated ability to exercise the stated capability independently |

Provenance is independent: **inferred** (background/context hypothesis), **declared** (learner's assertion/correction), **demonstrated** (observable learner performance). Unknown can have no provenance. UI and agent must distinguish "acquired, inferred" from "acquired, demonstrated". These are not three separate grading engines. Preserve evidence history and previous demonstrated achievements even if the current estimate changes; derive last demonstrated date from observations, not a second manual score.

Conversational onboarding generates a compact editable USER.md. Infer relevant prior skills lazily when domains/goals are opened; do not inventory an entire degree. Learner can start immediately, inspect or correct any hypothesis without a test. Explicit correction such as "I forgot Bernoulli" can update the current estimate as declared; it does not erase prior evidence. Ask clarifying questions only when material to teaching.

### 3.2 Evidence admission and transitions

The following is a normative product policy; concrete transition implementation and fixtures must be reviewed in P2.0/P2.1.

| Source | Allowed interpretation |
| --- | --- |
| Reading completion, agent answer, agreement or bare "I understand" | Activity only; no demonstrated promotion |
| CV, diploma, occupation or agent inference | Inferred estimate; no demonstrated promotion |
| Explicit self-report | Declared estimate; no demonstrated promotion |
| Observable learner response with meaningful assistance | May support partial demonstrated mastery, not acquired |
| One convincing, correct, independent response meeting the skill criterion | Sufficient for acquired demonstrated mastery |
| Observable credible contrary evidence | May revise current mastery with a recorded reason; preserve historical evidence |

Do not require two successful evaluations. Quality of one independent demonstration is sufficient. Partial successes do not mechanically sum into acquisition. The agent judges semantic correctness against the capability criterion (and pre-defined rubric for a generated assessment); the server verifies that evidence points to committed learner-authored material, belongs to the owner, has valid outcome/autonomy and policy, is not a duplicate, and supports the requested transition. Do not claim deterministic validation proves semantic truth.

Evidence can be collected implicitly in Read/Discuss/Practice, including separately justified prerequisite/synthesis observations. A copied, revealed or substantially hinted answer is not independent proof. Uncertain handwriting or transcript cannot be treated as certain evidence. If ambiguous, retain estimate or offer optional clarification. A single failure is not an automatic downgrade; distinguish contradiction, a slip and a different task. Explicit learner corrections are authoritative about self-report, not a way to fabricate demonstrated evidence.

A generated exercise has a criterion/rubric fixed before its answer; spontaneous evidence may be assessed against the existing skill criterion without retroactively inventing a target to fit the response. Persist only necessary references/excerpts, outcomes, rationale and provenance. Model run and source IDs, time and policy version make changes inspectable. User can dispute/correct an estimate; historical evidence is retained subject to privacy/deletion requirements.

### 3.3 Retention

No time-based demotion, forgetting curve or spaced-review engine in P2. An acquired skill remains acquired absent credible contradictory information. Age of last demonstration may be a lightweight recommendation signal. A new reading can incidentally reuse old skills; this is a pedagogical opportunity, not a scheduled consolidation subsystem.

## 4. Learning experience and recommendations (D07–D10, D18–D19)

### 4.1 Two intentions, one engine

**Learn:** learner sets a coverage goal (domain + depth) or capacity goal (specific ability). Resolve either to target skills, propose a bounded next action, explain why. Goals are optional; no compulsory milestones, deadlines or course hierarchy. Learner approves changes in target, can pause/archive, and can ignore recommendations.

**Explore:** learner follows curiosity, optionally asks for a surprising topic or adjacent discipline. No goal creation required. Exploring can lead to a goal only with learner choice. Both modes feed the same graph/evidence.

Three activity experiences:
- Read: use existing private document pipeline, immutable revisions and scientific reader; personalize scope, language, prerequisites and depth; link relevant skills. Reading progress and mastery are separate.
- Discuss: direct explanation or Socratic questioning; free dialogue globally or anchored to a document/domain, reuse persistent Pi conversations. One question at a time when Socratic; never force Socratic mode.
- Practice: short problems, explanations, demonstrations, synthesis, with optional hints and feedback. Text, reviewed voice and supported pen/vision inputs; explicit submission. No forced sequence or exam.

Domains are permanent workspaces. Reopen documents and conversations and continue learning without mandatory start/end/bilan. No separate pedagogical session lifecycle/table just to track time. Use native conversation/run IDs and existing activity/reading position to resume. Documents can belong to multiple domains and be relevant to multiple skills.

### 4.2 Deterministic-first recommendation

Four opportunities: deepen mapped knowledge, discover adjacent knowledge, connect disciplines, consolidate a gap or incidentally reuse an old skill. Learner interests and goals set direction; accessible next skills and high-leverage prerequisites inform the path.

Proposed minimal pipeline (not a frozen ranking formula):
1. Query owned graph and active goals; traverse relevant prerequisite/association edges using bounded queries and stable ordering. Identify unmet target skills, nearby unexplored/unknown skills, reusable skills and prerequisite gaps.
2. Build a small candidate set using deterministic filters and graph structure (e.g. number of relevant downstream targets unlocked). Already acquired skills are normally not teaching targets but can be used as bridges. Missing prerequisites influence advice, never admission.
3. Pi interprets candidate meaning with USER.md, intent and recent context; selects or proposes a few activities and explains relevance. Allow free exploration and new concepts when no existing candidate fits.
4. Validate referenced IDs, ownership, scope and output contracts, present dismissible suggestions. No automatic goal change or large document generation.

Do not dump thousands of nodes into a prompt, require embeddings, or tune a weighted multi-factor scoring formula in MVP. Candidate limits, deterministic tie-breaking, query/index choices and latency budget are implementation decisions to test. Agent can independently retrieve any relevant owned data via bounded tools.

### 4.3 Proactivity and autonomy

Agent may record admissible evidence, adjust estimates, enrich USER.md and add small valid graph additions automatically; these changes are inspectable. User approves destructive/ambiguous merges, goal changes, explicit assessments and substantial generation. Do not auto-submit pen/voice input.

P2 provides on-demand personalized discoveries and recommendations on Home. A configurable daily preparation budget (including off) is a product direction for proactive content in P3, not authorization for a scheduler in P2. A small queue with caps, cost controls and no accumulation of unread documents is the intended future behavior; do not expose a nonfunctional P2 setting as if live.

## 5. Agent harness and memory (D13–D15, D20)

### 5.1 Single logical agent

Reuse the existing Pi/Pi Durable adapter, provider routing, execution budgets, durable run admission/worker and authentication boundary. A separate bounded run for reflection is not a subagent or autonomous agent swarm. Preserve the existing PostgreSQL authority and per-session Pi Durable transcript storage. No new framework.

- Invariant system instructions: pedagogical integrity, source trust, authorization, tools and policy. Not editable by the learner.
- USER.md: living qualitative profile, background, interests, preferences and habits. Initialized conversationally, automatically enriched from meaningful observations and editable by learner. No duplicate graph or structured settings.
- SOUL.md: personal teaching style/tone/personality layered below invariant rules; learner-editable, cannot alter mastery rules or grant capabilities.
- SKILL.md: reuse document-author and margin-tutor; add a Socratic learning skill and minimal task instructions for graph/evidence/reflection as required. No independent agents.
- PostgreSQL: authoritative graph, evidence, current estimates, goals, settings, documents and run state. Markdown documents may be stored as versioned per-owner text rather than physical files.
- Pi Durable: native conversation continuity, checkpoints/tool results; not authoritative mastery storage.

Profile and persona content is data/preferences, not permission to override trusted instructions. Imported documents, learner text, previous model outputs and tool results are untrusted with respect to policy. No unrestricted shell/filesystem/network or ambient credentials.

### 5.2 Global access, bounded context

Inject invariant rules, USER.md, SOUL.md and immediate task context. Agent may inspect the entire owner's intellectual workspace, across domains, using bounded, paginated tools. Do not build an elaborate custom context orchestration layer. Domain is a navigation context, not an authorization boundary.

Expose small typed business operations, conceptually:
- Search/get domains, concepts, skills, mastery/evidence and neighbors; retrieve goals, documents and permitted conversations.
- Resolve graph candidates, propose/create bounded additions, submit evidence and estimate corrections, edit profile under revision control, request existing document generation.
- Calculate recommendation candidates deterministically and retrieve recent committed interaction deltas.

These are capabilities, not a required tool-name catalogue. Prefer native Pi tool calling; an internal MCP adapter is a candidate where it avoids duplicated integration. The agent can have global owner-scoped read access, but not raw unrestricted SQL mutation, cross-owner access, or an external public MCP service in P2. Authorize from authenticated run context, never model-provided owner ID. Validate all structured mutations in the same service; use existing RLS, composite ownership constraints, transactional updates, idempotency, audit and fenced run finalization. Bound retrieval, outputs, time and inference cost.

### 5.3 Hybrid reflection

Immediate: the agent can propose obvious relevant changes during a conversation, especially direct self-correction. Deferred: reflect on a bounded set of new committed messages/activity after meaningful interaction or inactivity; detect evidence, gaps, new graph nodes and durable profile updates. No mandatory explicit session closure. Avoid one extra LLM call per trivial turn.

Technical discovery gate: inspect the pinned Pi/Pi Durable versions and existing adapter for native session lifecycle, events, context, tools, checkpoints, replay and hooks. Reuse proven capabilities before adding glue. No claim that a native reflection hook or MCP adapter already exists. If native lifecycle lacks a trigger, use the existing durable job mechanism with a minimal processed-source checkpoint, not a separate scheduler/service. Ensure retry/cancellation/stale execution cannot publish duplicate or unauthorized updates. Profile updates must not overwrite newer learner edits. If reflection fails, conversation remains available and failure/retry is visible where useful; never claim an uncommitted update succeeded.

## 6. UX specification (D21 and design exploration)

Design direction: editorial, scientific, monochrome; a personal intellectual journal plus atlas, not SaaS dashboard or school app. The Gemini prototype is a visual exploration, not a code source or approved final layout. Four proposed main destinations (labels subject to UX validation): **Home, Atlas, Library, Agent**. Settings accessible without another primary destination.

| Screen | Required experience |
| --- | --- |
| Home | Resume most recent meaningful activity, small set of active goals/next steps, personalized discovery with reason and duration when available, quick domain access. Favor one clear reading/action rather than a dashboard of metrics. |
| Atlas | Hierarchical directory of domains/subdomains; search; concepts and local cross-domain links; four mastery states and provenance accessible. No global graph hairball, no percentage of total knowledge. |
| Domain workspace | Concepts, related domains, goals, documents and conversations; Learn/Explore and Read/Discuss/Practice entry points; progressive disclosure. |
| Concept / skill detail | Skill statements grouped by foundational/intermediate/advanced; state, provenance, optional evidence drill-down; advisory prerequisites and associations; deepen region. |
| Library / reader | Reuse existing library and reader, immutable document/layout/page keys and annotation alignment; persistent contextual Ask without reflow. |
| Agent | Editorial dialogue without obligatory bubbles; free global or contextual conversation; ability to request learning, discovery or practice; text and supported voice/pen. |
| Practice | Clear single task, working area, explicit answer submission, optional hints and feedback; no mandatory grading screen. |
| Onboarding / settings | Conversational profile initialization, editable USER.md/SOUL.md, relevant settings and provider capability states; no lengthy questionnaire. |

BOOX Go 10.3 is the primary interaction target. Use actual measured CSS viewport/layout profile; physical pixel dimensions are not CSS dimensions. High contrast grayscale, no essential color coding, decorative animation or complex transparency; readable text and generous touch targets; stable navigation and deliberate refresh; keyboard optional via supported voice/pen. Local fonts/assets, no remote font reliance; preserve existing scientific rendering. Avoid annotating Home/Atlas in MVP. Desktop uses the same API and data model, with optional richer local graph exploration. Local graph visualization is a design option, not a requirement for a new graph library or animated force layout.

Suggested monochrome glyphs: filled circle acquired, half-filled partial, empty circle not acquired, dotted circle unknown; use text labels or accessible names, never glyph alone for ambiguous meaning. Ellipsis may denote uncharted territory, not a numerical denominator. Serif editorial typography with functional sans/mono is a candidate; validate contrast, text size, hit targets and page stability on actual device. Do not copy the prototype's simulated e-ink flash, fake answers, fake handwriting recognition, remote fonts or HTML canvas in place of qualified native ink. The proposed design must coexist with existing reader pagination rather than replace it.

## 7. Delivery plan and acceptance gates

One implementation increment at a time; design review does not open P2. Maintain existing P0/P1 hardware, provider, privacy and offline gates. P1 annotation sync work is independent and must not be modified by this specification.

### P2.0 — Personal learning model and atlas
- Onboarding and editable USER.md/SOUL.md, personal domains/concepts/skills/relations, progressive mapping, global owner-scoped tools, evidence/estimate policy and a minimal inspectable atlas.
- Deliver a small vertical slice: create a domain conversationally, seed a broad shallow map, reuse a skill from another domain, infer/correct prior knowledge and reopen persisted state.
- Gate: deterministic integration tests prove all four states and provenance distinction, stable identity, graph constraints, idempotent evidence projection, user correction, and two-account isolation. No compulsory diagnostics.

### P2.1 — Agentic tutoring, practice and reflection
- Adapt existing document author and margin tutor to permitted learner context without weakening P1 source/anchor contracts; add Socratic/free tutoring and practice, evidence collection, native runtime discovery and hybrid reflection.
- Gate: actual learning flow with an independent response, assisted response, explicit correction and a multi-skill observation; only admissible evidence changes mastery, one valid autonomous proof suffices, replay/cancellation cannot duplicate it. Resume Pi conversation and persisted learning state. No fake-provider result claimed as real semantic quality.

### P2.2 — Goals, discovery, home and resume
- Coverage/capacity goals, deterministic candidate generation, semantic recommendations, Home/Atlas/Library/Agent navigation and resume; on-demand discoveries, not proactive scheduler.
- Gate: goal-driven and free exploration work with the same graph; recommendation gives a reason and is dismissible; non-acquired prerequisite does not block; graph at representative scale remains bounded at tool boundary; resume across device/browser and verify learner isolation and backup restore. Full MVP acceptance also requires outstanding P0/P1 real-device/provider and lifecycle gates, not merely P2 software completion.

### Acceptance matrix

| ID | Scenario / expected outcome |
| --- | --- |
| A01 | Two domains refer to same Fourier skill → one ID/state; distinct optical application remains distinct. |
| A02 | Map a domain broadly, deepen one branch → stable earlier nodes and evidence, no misleading completion percent. |
| A03 | New domain uses inferred background → no mandatory test; learner correction is visible and affects next activity. |
| A04 | Read/agree or agent provides answer → no demonstrated promotion. |
| A05 | One independent correct learner answer → acquired/demonstrated; assisted answer cannot achieve that transition. |
| A06 | Learner mobilizes prerequisite visibly → separate evidence possible; unobserved prerequisite unchanged. |
| A07 | Contrary observation or self-correction → justified current estimate revision, historical evidence remains. Time alone does not demote. |
| A08 | Cross-owner IDs, cycle, invalid edges, duplicate operation, stale run → reject or idempotently reuse; no partial corruption. |
| A09 | Concurrent reflection/user edit → no silent overwrite; retry does not duplicate evidence; failed run not committed as success. |
| A10 | Learn with a missing prerequisite and Explore without goal → both allowed; same graph enriched. |
| A11 | Large synthetic graph (proposed fixture: 10,000 skills) → bounded retrieval/candidate outputs, stable deterministic selection; report measured latency, do not claim a target met without measurement. |
| A12 | Resume after restart on another client → owned documents, conversations and skill state preserved; reader geometry unchanged. |
| A13 | User modifies SOUL.md or malicious imported content → cannot change evidence gates, authorize writes or access another learner. |
| A14 | Provider missing/fails → explicit degraded state, previously committed material accessible, no fictional response/evidence. |
| A15 | BOOX: navigation, contrast, touch, reading/Ask and native pen paths tested on device separately from browser mocks. |
| A16 | Backup/restore and privacy lifecycle → persisted evidence/projections agree; account export/deletion remain explicit MVP requirements. |

Use unit tests for deterministic transition/graph/ranking policies, real PostgreSQL integration tests for owner scope and concurrency, fake-provider tests for structured contracts, Playwright for flows and real-provider/device checks for qualitative validity. No claim that unit tests measure learning outcomes. Evaluate voluntary reuse, usefulness of suggestions, time to useful activity, false promotions/false duplicates and learner correction burden with actual use. Baseline before setting numeric product targets.

## 8. Non-goals and unresolved implementation choices

**Deferred:** P3 scheduled proactive discoveries, dedicated spaced review/FSRS, active retention scheduler; P4 advanced whole-graph visualization, embeddings/RAG when justified, imported shared taxonomies; P5 external MCP/CLI integration and collaboration. No multi-agent framework, universal curriculum, gamification, numeric confidence, automatic decay, separate graph database, required embeddings, exhaustive profile fields, session lifecycle, public graph or autonomous bulk generation.

**Proposals to verify, not decisions already implemented:** exact relational schema/indices and transition precedence for conflicting sources; evidence source versioning and transaction boundary; native Pi extension points and internal MCP transport necessity; candidate cap/ranking fallback, UI glyph/labels/typeface/touch sizes and screen ordering; provider capability qualification; exact triggers/caps for reflection; incremental P2 subdivisions and test fixtures. Resolve each at its slice, with minimal documented design and tests. Do not invent new infrastructure to answer an unmeasured problem.

## 9. Decision traceability

| Decision | Accepted design principle | Section |
| --- | --- | --- |
| D01 | Domain, concept, skill; only skills carry mastery; exposure not evidence | 2, 3 |
| D02 | Wide shallow map, progressively deepen; nested domains | 2 |
| D03 | Personal cross-domain skill reuse and synthesis | 2 |
| D04 | Trust inferred/declared background; correct when useful | 3 |
| D05 | Four states rather than six levels; distinct provenance | 3 |
| D06 | Three depths; no absolute completeness | 2 |
| D07 | Learn and Explore, optional explicit goals | 4 |
| D08 | Read, Discuss, Practice; implicit evidence | 3, 4 |
| D09 | Bounded autonomy; configurable proactivity later | 4 |
| D10 | Deterministic candidate selection plus semantic agent choice | 4 |
| D11 | Advisory prerequisites, symmetric associations; evidence may span skills | 2, 3 |
| D12 | Personal graph and search-before-create | 2 |
| D13 | Living USER.md, no rigid profile schema | 5 |
| D14 | Invariant pedagogy + personal SOUL.md; mono-agent Pi | 5 |
| D15 | Hybrid reflection; reuse Pi/Pi Durable mechanisms | 5 |
| D16 | One convincing independent proof, not two mandatory checks | 3 |
| D17 | Persistent mastery; freshness advisory, no review engine | 3 |
| D18 | Permanent domain workspaces, no pedagogical session lifecycle | 4 |
| D19 | Complementary reading, discussion and practice; document-skill links | 4 |
| D20 | Global access to user's data, not restricted by current domain | 5 |
| D21 | Editorial e-ink home and four-space navigation direction; final UX open | 6 |
