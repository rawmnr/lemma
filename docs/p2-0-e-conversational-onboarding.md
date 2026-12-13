# P2.0-E — Conversational onboarding & progressive mapping

**Status:** implemented on `p2/conversational-onboarding` (PR open, not merged; maintainer review gate). Readiness target: `P2_0_E_SOFTWARE_READY` once all software acceptance gates below are satisfied. Primary requirement: MVP-020 (conversational onboarding) plus the P2.0 slice of MVP-021/022/025 (progressive personal graph, four states + three provenances, minimal inspectable views). P2.0-F (Atlas UX) and P2.0-Q are **not** started.

This increment delivers the first complete personalized learning experience on top of the merged P2.0-A/B/C/D1–D4 stack, reusing every qualified mechanism unchanged: the Pi/Pi Durable conversation lifecycle, provider routing, v4 context binding, native read tools, the validated `propose_workspace_update` staging/lineage/fenced-publication pipeline, the reflection reconciler, and the PostgreSQL-authoritative graph/mastery/memory services.

## 1. Architecture decision: no new durable run type

Onboarding and free learning are **global conversations** — `app.tutor_conversations` rows with `kind = 'global'`, no document anchors, and an `intent` (`onboarding` | `learning`) — driven through the **existing `contextual_ask` run type**. Their turns are ordinary conversation turns: the same admission transaction (anchor/intent validation, FOR UPDATE conversation lock, CONVERSATION_BUSY serialization, turn cap, idempotent question commit), the same worker claim/fence, the same `<conversationId>.sqlite` Pi Durable session with request-id recovery, the same v4 binding (which now pins the intent-specific task skill into `instructionsSha256`), the same read + mutation tools, and the same fenced publication. Global turns are automatically eligible reflection sources (they commit `tutor_messages` rows like block turns).

- **Migration 0020** (`0020_onboarding.sql`): `kind`/`intent` columns + nullable anchors + CHECK constraints on `tutor_conversations` (a block conversation always carries its full anchor triple and no intent; a global one the reverse), a partial index for global listing, and one new table `app.onboarding_state` (`owner_id` PK, `status` in `not_started|active|completed|skipped`, `conversation_id` resume pointer, FORCE RLS, SELECT/INSERT/UPDATE to `lemma_app`).
- **Onboarding state is explicit, never inferred.** `GET/POST /api/onboarding` (`start` resumes the active onboarding conversation under the admission advisory lock — a repeated start can never duplicate it; `skip`; `complete`), plus `POST /api/onboarding/learning-conversation`. Completion is a learner action, not a property of USER.md content; returning learners with `completed`/`skipped` are never re-prompted.
- **Task skills** (`readTaskSkill(runType, intent)`): `skills/conversational-onboarding/SKILL.md` for onboarding, `skills/learning-companion/SKILL.md` for global learning, `margin-tutor` unchanged for block turns. The admission binding fingerprints the exact skill, so a queued run can never be silently re-skilled (INSTRUCTION_CONTRACT_MISMATCH fail-closed, D1).
- **First message of a global conversation** carries `{ question, conversation: { kind: "global", intent } }`; follow-up turns keep the bare-question shape, so native lineage verification is unchanged.

Mutation boundaries are exactly the D3 boundaries: one staged plan per turn (bounded graph addition + inferred/demonstrated observations + USER.md update), search-before-create as a model workflow over the read tools with server-side revalidation, staged-plan lineage verification, savepoint all-or-nothing publication inside the fenced success transaction, STALE_REVISION fencing against concurrent learner edits, and deterministic server-derived operation identities. **No new mutation path, no declarations by the model, no deletions, no SOUL.md mutations.**

## 2. Functional scope delivered

### A. Conversational onboarding

Optional, interruptible, resumable conversation (no questionnaire, no diagnostic): progressively initializes USER.md through `propose_workspace_update` (published atomically with the turn), start/skip/complete over HTTP, resume after restart with no duplicate conversation or publication, USER.md/SOUL.md inspectable and editable (`/api/memory`, Memory page), returning learners never re-prompted, completion never inferred from USER.md being non-empty.

### B. Progressive knowledge mapping

In a global conversation the agent seeds a broad, shallow map (one root domain, a handful of subdomains/concepts, at least an elementary foundational skill per mapped concept — the existing `CONCEPT_NEEDS_SKILL` rule — and depth-distinguished skills) through one bounded plan per turn; search-before-create reuses equivalent cross-domain skills by id (one stable identity, one mastery); branches deepen progressively. No exhaustive taxonomy, no bulk generation; all D2-A/D3 bounds apply.

### C. Lazy prior-knowledge inference

Relevant prior competencies are inferred lazily (only for skills relevant to the current topic) as `inferred` observations from USER.md background, graph state and committed learner statements — never demonstrated. The four states and three provenances are preserved end-to-end. Explicit learner corrections go through the existing learner-only HTTP correction route (`POST /api/mastery/skills/:id/corrections`, declared provenance, expected-revision fenced) surfaced in the Atlas skill view; they update the current estimate without deleting historical evidence, and later inferences never overwrite them (`inference_preserves_estimate`). No mastery propagation, no mandatory tests, no time-based demotion. Reading/agreement/agent answers never promote (policy unchanged).

### D. Minimal functional UX

Grayscale, high-contrast, touch-friendly pages reusing existing components: Home onboarding card (only while unfinished), **Agent** (`/agent`, `/agent/:id`: onboarding card + global conversations + chat with bounded polling), **Atlas** (`/atlas`, `/atlas/domains|concepts|skills/:id`: domain tree, search, skill detail with mastery state+provenance, evidence history and the correction control), **Memory** (`/memory`: USER.md/SOUL.md view/edit under optimistic concurrency + revision history). No Atlas redesign, no graph library — P2.0-F.

## 3. HTTP/contract surface added

- `POST /api/ask/conversations` now accepts `{ intent }` (global) in addition to the block form; `GET /api/ask/conversations?kind=global` lists global conversations; `POST /api/ask` with a global `conversationId` + `intent` (no anchors) returns the `globalConversationTurn` shape; anchors/intent are validated against the conversation row at admission (409 `CONVERSATION_ANCHOR_MISMATCH` / `CONVERSATION_INTENT_MISMATCH`; attachments on global turns 400 in this increment). Block/standalone behavior and error precedence are unchanged.
- `GET /api/onboarding`, `POST /api/onboarding/start|skip|complete`, `POST /api/onboarding/learning-conversation`.
- Contracts: `conversationIntentSchema`, `conversationKindSchema`, optional anchors + `intent` on `contextualAskRequestSchema`, union `startConversationRequestSchema`, `tutorConversationSchema` with kind/intent/nullable anchors and a consistency refinement, `globalConversationTurnSchema`, `onboarding*.contract.test.ts`.

## 4. Acceptance evidence (software qualification)

Real PostgreSQL 18 (migrations 0001–0020), real Pi Durable SQLite, the production `handleDiagnosticJob`, and a deterministic wire-capturing scripted fake provider — `apps/server/src/onboarding/onboarding.integration.test.ts` (10 tests):

1. **Lifecycle + resume + isolation**: sparse `not_started`; start → `active` + one global onboarding conversation; repeated start resumes the same conversation (row count stays 1); complete idempotent and sticky against skip; skip from `not_started`; cross-owner state/conversation invisibility (404/RLS).
2. **Turn admission**: global learning conversation over HTTP; 201 global turn; idempotent replay (200, same run); same key + different question → 409; intent mismatch → 409; anchors on global → 409; anchor-less standalone → 400; unknown conversation → 404; `?kind=global` listing; CONVERSATION_BUSY on a second active turn.
3. **Onboarding turn end-to-end**: scripted provider reads memory/graph then stages one plan (domain + 2 concepts + 3 skills incl. foundational-per-concept + relations + inferred observation + USER.md) → run succeeded, `published` receipt with identities, USER.md revision 1 (origin `agent`, source run id), graph/mastery rows, wire carried the onboarding skill and the global first message; idempotent re-submission replays without duplicating publication.
4. **Declared correction ("I forgot Bernoulli")**: inferred `acquired` → learner says it in a learning turn → HTTP correction → `not_acquired`/`declared`, ledger keeps both rows, stale correction 409, later inference preserves the declared estimate, and the next teaching turn calls `get_mastery` on the wire before answering with an adapted answer.
5. **Cross-domain skill reuse**: two domains share one skill id (single `graph_skills` row, two `concept_skill` links, shared mastery projection).
6. **Skip → immediate learning** without touching onboarding state.
7. **Missing provider**: routed dead model → run `failed` with an explicit error code, no answer committed, while `/api/memory` and `/api/graph` still return the learner's capital (degraded state is explicit, not silent).
8. **Restart/reload**: conversation detail, onboarding state and turns reopen after fresh reads; a second turn continues the same native session; complete → completed; a new learning conversation opens without restarting onboarding.
9. **Concurrent learner edit vs staged USER.md**: learner edit at the wire boundary → controlled `STALE_REVISION` on the wire, proposal `rejected`, learner's revision intact, run answer still commits.
10. **Two-account isolation** across conversations, memory, graph and onboarding state (service + RLS + cross-owner 404).

Plus: contracts 165 tests (incl. new onboarding contract tests), web vitest 123 (incl. `AgentPage.test.tsx`), Playwright `e2e/onboarding.spec.ts` (onboarding start/chat/reload/complete/no-reprompt, skip→learn, Atlas mastery+correction, Memory edit) — see §8 for the exact CI run.

Regressions: full contracts/server/web suites on the final HEAD (see §8); D1–D4 suites unchanged and green; lint, typecheck, prettier, EOL green.

## 5. Deliberate boundaries and limitations

- Global conversation turns are **text-only** in this increment (attachments need a document anchor; rejected with 400).
- Learner corrections said in chat are recorded through the learner-only correction route (Atlas skill view); the model still cannot mint declarations — the D3-qualified invariant is preserved deliberately.
- Reflection treats global turns as ordinary sources; no reflection-specific change was needed.
- The Agent/Atlas/Memory pages are the minimal functional UX; the final Atlas and navigation redesign remain P2.0-F.
- Real-provider semantic quality and physical BOOX qualification remain out of scope (separate gates), as in every prior increment.

## 6. Test counts (local, pre-push)

- contracts: 165 tests / 11 files (incl. new `onboarding.contract.test.ts`).
- server unit (non-integration): 218 tests / 21 files.
- server full suite (real PostgreSQL 18, migrations 0001–0020): 610 tests / 39 files — 604 passed, 1 skipped, 5 failed under full parallel load; **all 8 affected files pass when rerun in isolation** (workspace-mutation 34/34, memory 40/40, reflection 46 passed + 1 skipped, agent-conversation-read 15/15, ask 13/13, graph.scale 4/4, onboarding 10/10, stt 14/14, lifecycle 25/25). These are the pre-existing load-sensitive flakes documented in `docs/p2-0-d4-hybrid-reflection.md` §8 (pg_terminate_backend 57P01 race, backup/restore, 5 s timeouts under parallel load), not regressions; Platform CI runs the same suites with dedicated resources and is authoritative.
- web vitest: 123 tests / 14 files (incl. new `AgentPage.test.tsx`).
- Playwright: `e2e/onboarding.spec.ts` 4/4 passed against the built web app; pre-existing e2e suites (ask/reader/offline/multimodal/stt) 28/28 passed.
- `eslint`, `prettier --check`, `check:eol` (405 LF-only files), `pnpm -r typecheck`: all green.

## 7. Roadmap / MVP updates

`docs/roadmap.md` marks P2.0-E as implemented on this branch with the acceptance mapping above; `docs/mvp-spec.md` annotates MVP-020 (conversational onboarding) as delivered by this increment and MVP-021/022/025's P2.0 slice (progressive graph, four states + three provenances, minimal inspectable views) as software-qualified, with Atlas UX still deferred to P2.0-F.

## 8. Final HEAD and Platform CI

- Branch: `p2/conversational-onboarding`; PR [#38](https://github.com/rawmnr/lemma/pull/38) against `main`, left open for maintainer review (not merged; P2.0-F not started).
- Code HEAD: `65dbda2e1a7cbea560c366fac5670353aea977f0`. Platform CI run [49128202666](https://github.com/rawmnr/lemma/actions/runs/49128202666) on that exact HEAD: **success** — `checks` success, `deployment-and-browser` success (includes the Playwright `e2e/onboarding.spec.ts` suite).
- This section is recorded by a docs-only follow-up commit on the same branch; the PR description lists the Platform CI run for that final pushed HEAD as well.
