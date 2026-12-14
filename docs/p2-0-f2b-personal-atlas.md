# P2.0-F2b — Personal Atlas

[#44](https://github.com/rawmnr/lemma/issues/44), against merged F2a [`cf84459`](https://github.com/rawmnr/lemma/commit/cf8445940d83ebceec4c11b11b17358b1a8a6238). Authority: [F0](p2-0-f-atlas-ux.md), [F1](p2-0-f1-editorial-shell.md), [F2a](p2-0-f2a-atlas-read-foundation.md), [P2-A](p2-0-a-knowledge-graph.md) and [P2-B](p2-0-b-evidence-mastery.md). Exact-head qualification and the readiness decision belong in the PR evidence.

For the current PR head, see the [R1–R9 remediation ledger and matched captures](p2-0-f2b-remediation.md). The decisions and screenshots below describe the reviewed `da8ff0fe` baseline.

## Implementation decisions

- The F1 hash paths and editorial shell remain. Directory, relationship and search rows use canonical IDs. Optional breadcrumbs use actual F2a direct-edge probes; detail arrays and paginated membership rows cannot validate a breadcrumb. Invalid or foreign context is removed by history replacement without remounting the canonical request scope. A failed probe is retryable, not proof of an invalid edge.
- Read each direct collection independently. Continuations deduplicate canonical IDs, preserve loaded rows and retry the failed cursor. A manual refresh restarts only that collection. Legacy detail is used for the heading/criterion and known parent label; its bounded relationship previews are not used to render collections or continue them.
- Skills group by fixed depth. Batch projections report explicit `unknown/null` for owned unobserved skills; a failed batch or omitted ID is unavailable, not unknown. Retry requests only missing estimates. Evidence history starts with five observations, then loads up to 20 at a time. Supporting rationale comes from the observation named by the projection, when loaded; opening evidence does not resolve source runs.
- The correction surface submits a learner choice, optional note and expected revision. A session-local journal retains only unresolved writes and prevents duplicate dispatch across visits. An ambiguous retry reuses the exact payload/key. A revision conflict requires a new decision against a refreshed projection. Success re-reads current projection and history; the replay receipt is not a current estimate. No optimistic mastery, policy change, graph cache, backend or native change.

## Acceptance ledger

| Gate | Deterministic evidence |
| --- | --- |
| F2B.1 — Directory, navigation and identity | `f2b-atlas.spec.ts`: `editorial Atlas`, `all direct relation controls and search use scoped continuations`, `canonical skill survives shared contexts…`. Covers all eight relation cursors plus each typed search cursor; shared skill across concepts and domains; direct, reload, Back/Forward, invalid/foreign context and valid membership beyond legacy 200-record previews. `router.test.tsx` verifies that context replacement keeps one history entry and does not invalidate the canonical visit. |
| F2B.2 — Mastery and evidence | `fixed depths and all mastery/provenance combinations…`, `criteria and paginated evidence…`, `correction and withdrawal…`, `stale revision asks again…`. The complete ten legal projection presentations are exercised; the criterion, provenance, supporting observation and history are distinct. A demonstrated estimate can be withdrawn without removing evidence. `AtlasPage.test.tsx`: same-key recovery, duplicate submission, revision fencing, A→B→A, logout, older supporting rationale and provenance-only rebase. Existing P2-B policy and PostgreSQL HTTP tests remain unchanged. |
| F2B.3 — Failure, authorization and scale | `root continuation deduplicates…` injects overlap and a failed cursor; identical cursor retry keeps the first page. `search retry…` retries only the failed kind. `failed and partial mastery reads…`, `loading, stale, unauthorized and offline…`, `rapid route and search changes…`, and `account switch and revocation…` exercise partial data and deferred responses. `high fanout…` and `initial request budgets…` count requests (below). |
| F2B.4 — One multidisciplinary surface | `editorial Atlas · boox/desktop` drives the same production app through mixed-script literature and language, history, visual arts and a physics skill. Browser fixture has no provider, and the scenarios assert no provider or cross-origin requests. No synthetic data ships in the application. |
| Regressions | Production browser: `f1-editorial`, `onboarding`, `offline`, `reader`, `ask`, `stt`, `multimodal`. The F1 direct-route case now serves and asserts a validated breadcrumb; the onboarding Atlas case now serves the paginated relation. Agent, memory, offline, route and correction unit tests pass. No changes to reader, Android, offline or Agent implementation. |

### Bounded request evidence

Counts are Playwright-intercepted requests from production React, excluding `/api/me`. The fixture applies the requested limit and records complete URLs, including cursors. F2a covers SQL/query plans and actual scope- and owner-validation; this increment covers browser dispatch.

| Scenario | Observed requests and result |
| --- | --- |
| Concept initial, 5 versus 205 related skills | **5 in both cases**: one canonical detail, three relation reads at limit 20, and one mastery batch with 5 or 20 IDs. No per-skill projections or observation reads. |
| Full 205-skill traversal | **11** skill pages and **11** mastery batches (ten batches of 20, one of 5); 205 unique links; zero point-mastery or history reads. |
| Root continuation with overlap and failure | **3** root requests (initial, failed continuation, same-cursor retry); 20 retained during failure and 23 unique rows after retry. |
| Search | **3** independently scoped initial reads; one request per continued kind. An isolated failed skill search yields exactly one additional skill request without reloading successful domain/concept results. |
| Concept with failed, then partial mastery batch | Batch sizes **5 → 5 → 1**; an omitted projection is never shown as unknown. |
| Skill evidence across two pages | **1** projection and **2** history requests for 22 observations; no per-observation source lookup. |

## Production visual evidence

These are actual Chromium screenshots from the production Vite build, with synthetic HTTP fixtures. DPR 1; BOOX means its measured **992 × 1225 CSS viewport**, not a device emulation. Desktop is **1440 × 1000**. Reproduce using `LEMMA_F2B_CAPTURE_DIR` with `f2b-atlas.spec.ts` against production preview or deployment.

| Screen | BOOX target | Desktop |
| --- | --- | --- |
| Empty Atlas | [Empty](screenshots/p2-0-f2b/empty-boox.png) | [Empty](screenshots/p2-0-f2b/empty-desktop.png) |
| Populated index | [Index](screenshots/p2-0-f2b/index-boox.png) | [Index](screenshots/p2-0-f2b/index-desktop.png) |
| Nested domain | [Domain](screenshots/p2-0-f2b/domain-boox.png) | [Domain](screenshots/p2-0-f2b/domain-desktop.png) |
| Concept, three depth groups | [Concept](screenshots/p2-0-f2b/concept-boox.png) | [Concept](screenshots/p2-0-f2b/concept-desktop.png) |
| Skill, criterion and evidence | [Skill](screenshots/p2-0-f2b/skill-boox.png) | [Skill](screenshots/p2-0-f2b/skill-desktop.png) |
| Physics skill, same components | [Refraction](screenshots/p2-0-f2b/skill-stem-boox.png) | [Refraction](screenshots/p2-0-f2b/skill-stem-desktop.png) |
| Search | [Search](screenshots/p2-0-f2b/search-boox.png) | [Search](screenshots/p2-0-f2b/search-desktop.png) |
| High-fanout domain | — | [Continuation viewed after scrolling](screenshots/p2-0-f2b/high-fanout-domain-desktop.png) |
| Same skill, visual-arts context | [Alternate breadcrumbs](screenshots/p2-0-f2b/shared-skill-context-boox.png) | — |
| Correction and withdrawal | [Declared correction](screenshots/p2-0-f2b/correction-boox.png), [withdrawn estimate](screenshots/p2-0-f2b/withdrawal-boox.png) | — |
| Partial mastery | [Missing estimate vs. unknown](screenshots/p2-0-f2b/partial-mastery-boox.png) | — |
| Loading and recovery | [Initial load](screenshots/p2-0-f2b/loading-boox.png), [loading more](screenshots/p2-0-f2b/continuation-loading-boox.png), [failed continuation](screenshots/p2-0-f2b/continuation-retry-boox.png), [stale revalidation](screenshots/p2-0-f2b/stale-boox.png) | — |
| Access and connectivity | [Collection unauthorized](screenshots/p2-0-f2b/unauthorized-boox.png), [offline](screenshots/p2-0-f2b/offline-boox.png) | — |

Narrow (**320 × 510**): [mixed-script title and breadcrumbs](screenshots/p2-0-f2b/skill-narrow.png), [focused withdrawal](screenshots/p2-0-f2b/correction-narrow.png). Reduced height (**992 × 510**): [focused history continuation](screenshots/p2-0-f2b/history-short.png). Playwright checks no horizontal overflow and scroll reachability of both actions.

**Compared with the [approved F0 specimens](screenshots/p2-0-f-mockups/README.md):** the production pages retain the broader root directory, narrower reading column, serif titles, restrained row rules, contextual breadcrumbs and monochrome mastery. F1 account controls remain in the mast; F3 conversation specimens are intentionally absent. The first render showed unnecessary rules under breadcrumbs, undersized glyphs, and full-width breaks for refresh actions. The final captures show borderless breadcrumbs, enlarged glyphs, refresh in each heading, and shorter first-page evidence. The narrow skill crumb uses the entity type rather than repeat a long capability before its title.

## Local verification and limits

- Production build: contracts build and `@lemma/web build` (typecheck and Vite) passed. One entry JS and CSS; no new font or lazy asset. Vite emitted its entry-size warning. Local Node 24.13.0 / pnpm 12.26.0; CI pins Node 24.23.0.
- Scoped web unit tests: **77 passed**, including **14** correction/evidence tests. Scoped ESLint, Prettier, LF check and standalone F2b Playwright TypeScript check passed.
- Production-preview Playwright **1.65.2**: **78 passed** across the eight specs above, including **17 F2b** cases. The Playwright runner imports contracts as types only: the production image contains the compiled app, but the runner checkout does not need a host build of the contracts package. Fixture-driven browser tests are not physical BOOX or real-provider qualification.
- Continuation is not a snapshot of a changing graph; explicit refresh restarts the scope. There is no persistent offline Atlas cache. An unconfirmed correction is recoverable in the same authenticated page session, not across a full reload or logout. A supporting observation beyond the loaded history requires continuation. No F3, reflection tracking, or P2.0-Q work is included.
