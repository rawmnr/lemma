# LEMMA

LEMMA is a personal learning workspace that preserves a learner's private evidence and activity across sessions.

## Language

**Learner**:
A person using LEMMA to pursue learning goals and build a private record of learning activity. _Avoid_: customer.

**Instance administrator**:
A person who configures and operates one self-hosted LEMMA instance and provisions learner accounts. Administrative access to instance infrastructure does not imply routine access to private learner content. _Avoid_: superuser (unless referring to a database role).

**Workspace**:
The private learning scope owned by one learner. In P1.0, each learner has one workspace and there is no sharing model. _Avoid_: tenant (implementation term).

**Provider connection**:
An administrator-configured connection to a model provider, including its endpoint and credential. _Avoid_: global provider (credentials are never global process state).

**Capability route**:
A configured choice of model for a particular kind of learning task. An unavailable or unverified capability is not operational merely because a provider claims support. _Avoid_: silent fallback.

**Agent run**:
A durable record of one bounded, authorized agent task, its lifecycle and its committed result. It is separate from any provider transcript or job-delivery attempt. _Avoid_: chat session.

**Domain**:
A learner's persistent intellectual workspace that organizes disciplines and holds concepts; the graph's domains form an append-only forest with multiple roots. Earlier drafts called it a topic; the contracts and schema use one abstraction. _Avoid_: topic, category.

**Concept**:
A reusable knowledge object in one learner's private graph, identified by a stable id shared across every domain that references it. _Avoid_: keyword, tag.

**Skill**:
An atomic assessable capability with a fixed depth (foundational, intermediate, advanced) and an observable success criterion. Only skills will carry mastery, and depth classifies the capability, never the learner's hold on it. _Avoid_: competency level, lesson.

**Prerequisite**:
A directed, advisory edge from one skill to the skill that depends on it. It never blocks admission, never propagates mastery and can never form a cycle. _Avoid_: dependency gate.

**Association**:
A symmetric, non-blocking link between two concepts, stored once in canonical order so direction cannot matter. _Avoid_: related-topic pointer.

**Mastery**:
The current estimate of one learner's hold on one skill, with exactly four states — unknown (no adequate information, not failure), not_acquired, partial, acquired — and an independent provenance (inferred, declared, demonstrated) naming the basis of the estimate. Mastery belongs exclusively to skills; there are no numeric grades, confidence percentages or intermediate levels. _Avoid_: grade, score, progress percentage.

**Observation**:
One admitted, immutable record of evidence about a skill: its provenance, a typed source reference, the assessment outcome and autonomy when applicable, and the policy's previous and resulting estimate. Invalid or inadmissible proposals never enter the ledger; admitted observations may leave the projection unchanged. Reading, agent answers and bare agreement are activity, never observations. _Avoid_: activity event, log entry.

**Projection (mastery)**:
The materialized current estimate per skill (`unknown` with no provenance and revision 0 until the first observation), derived from the observation ledger and always reproducible from it by deterministic replay. The supporting observation names the admission that set the current estimate; the last successful independent demonstration date is derived from the ledger, never stored. _Avoid_: cached score.

**Provenance**:
The independent basis of a mastery estimate — inferred (agent hypothesis from background/context), declared (the learner's explicit assertion or correction), demonstrated (an observable learner performance). Provenance is assigned by the operation that records it, never taken from client input, and is not a second mastery scale. _Avoid_: confidence, certainty.

**Personal memory**:
The learner's two durable, editable Markdown documents — USER.md (the living qualitative learner profile) and SOUL.md (the personal pedagogical persona) — stored as append-only versioned documents per learner in PostgreSQL. Both are untrusted context with respect to policy: invariant system instructions always outrank them, and neither can alter authorization, evidence admission or mastery transitions. _Avoid_: agent memory, profile database.

**USER.md**:
The living qualitative learner profile (background, interests, preferences, habits) as free-form Markdown, editable by the learner and, in a later increment, enrichable by a trusted agent operation under revision control. Not a structured profile, CV database, conversation archive or skill inventory. _Avoid_: profile schema, onboarding questionnaire.

**SOUL.md**:
The personal pedagogical persona (tone, depth, feedback style) as free-form Markdown, learner-controlled. Never a second system prompt: it cannot alter authentication, tool permissions, evidence admission, mastery rules, ownership or budgets. _Avoid_: persona system prompt, agent character.

**Context binding (admitted context)**:
The immutable, content-free record — stored as `personalContext` in an admitted run's `request` — of the exact USER.md/SOUL.md revisions the run was admitted with: revision identities, SHA-256 hashes for revision-0 defaults, the instruction-contract fingerprint (`instructionsSha256`: invariant instructions + task skill + composition version), and the binding contract version (v2). Server-generated inside the admission transaction and derived from the trusted run type, never client-supplied, replay-stable, presence detected by own property (a present-but-invalid value fails closed, never counts as legacy), and resolved to exact contents at execution and recovery. _Avoid_: prompt snapshot, context cache.

**Instruction-contract fingerprint**:
The SHA-256 over the canonical JSON of {composition version, invariant instruction text, task skill content} stored in an admitted context binding; validated before a run's first native submission (`INSTRUCTION_CONTRACT_MISMATCH` on drift) so a queued run never executes with different application-managed instructions than it was admitted with. Recorded native submissions are exempt and recover unreconfigured. _Avoid_: prompt hash, prompt version.
