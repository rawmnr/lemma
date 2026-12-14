# P2.0-F2a — Atlas read foundation: bounded pagination, scoped cursors, membership probes

**Status:** implemented on branch `p2/f2a-atlas-read-foundation` for issue [#43](https://github.com/rawmnr/lemma/issues/43) (parent epic #40, F0 design `docs/p2-0-f-atlas-ux.md`). Gate `P2_0_F2A_SOFTWARE_READY` is claimed only with the exact-head CI evidence recorded in §9. Backend/read contracts only — no Atlas visual redesign, no F2b/F3 work, no mastery-policy, mutation, Pi Durable or conversation change.

## 1. Audit of the existing read contracts (reused, not extended blindly)

| Collection                      | Pre-existing read                                                                | F2a decision                                                                                                                                                                                                           |
| ------------------------------- | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Root domains                    | `GET /api/graph/domains` (no `parentId`) — keyset `(name_norm, id)`, limit ≤ 100 | Reused unchanged as the explicit root index (roots only, never all domains; no child previews/counts/aggregates — the response is the legacy `GraphDomainPage` shape, whose Atlas display fields are name/description) |
| Child domains                   | `GET /api/graph/domains?parentId=…`                                              | Reused unchanged; cursor now scope-bound (§3)                                                                                                                                                                          |
| Search (domain/concept/skill)   | `GET /api/graph/search?kind&q=` keyset `(rank, norm, id)`                        | Reused unchanged; cursor now scope-bound to (kind, q)                                                                                                                                                                  |
| 8 one-hop relation collections  | `getGraphNeighborPage` / `listNeighborPage` (D2-A agent surface, caps 8–50)      | **Exposed to learners** as one new collection-scoped typed route with the graph contract's bounds (default 25, max 100) — the single page extension for all relation gaps                                              |
| Detail truncation flags         | `GET /api/graph/{domains,concepts,skills}/:id` with 200-cap `*Truncated` flags   | Preserved byte-for-byte; the flags now point at the neighbor continuation                                                                                                                                              |
| Batch mastery                   | `GET /api/mastery/skills?ids=…` (≤ 100, one statement)                           | Reused unchanged; measured, no N+1                                                                                                                                                                                     |
| Evidence history                | `GET /api/mastery/skills/:id/observations` (seq cursor, max 100)                 | Reused unchanged; the skillId path scopes it                                                                                                                                                                           |
| Direct membership (breadcrumbs) | did not exist                                                                    | **New** `GET /api/graph/membership` — one indexed EXISTS probe per kind                                                                                                                                                |

No migration was added: every new query shape runs on the migration-0013 indexes (§8 plans prove index-only access). No graph aggregate, descendant count, sibling preview, transitive edge, source-resolution service, mastery read path, per-skill request or cache was added.

## 2. New HTTP surface (authenticated, session principal + FORCE RLS, read-only transactions)

- `GET /api/graph/neighbors/:kind/:id?after=&limit=` — one bounded page of one relation collection of one owned source node. `kind` ∈ `domain_children | domain_concepts | concept_domains | concept_skills | concept_associations | skill_concepts | skill_prerequisites | skill_dependents`. Response: `graphNeighborPageSchema` (discriminated by `kind`, `items` ≤ `MAX_GRAPH_PAGE_SIZE` = 100, `nextAfter` cursor or null). `limit` default 25, 1..100; malformed kind/id/limit → 400; unknown or foreign source → 404 (same safe not-found as the detail reads).
- `GET /api/graph/membership?kind=…` — `kind=domain_parent&domainId&parentId`, `kind=domain_concept&domainId&conceptId`, `kind=concept_skill&conceptId&skillId`. Response `{ kind, exists }`. Malformed params → 400; source node not owned/nonexistent → 404; the target id only needs UUID shape — a foreign or nonexistent target answers `exists: false` and never reveals whether the id exists for another learner (RLS makes foreign rows invisible). One indexed EXISTS probe + one source lookup: no page scan, no foreign-ID existence leak.

Service layer: `getGraphNeighborPage` (extended with an optional `limits` override and a mandatory scope) and new `checkGraphMembership`; store: `listNeighborPage` (now scope-encoding) plus `domainHasParent`, `domainHasConcept`, `conceptHasSkill`. All run inside `withPrincipal(…, { accessMode: "read only" })` with the owner from the session principal.

## 3. Cursor semantics: deterministic keysets, scope-bound, backward compatible

- Ordering is the existing stable keyset `(name_norm | capability_norm, id)` (search: `(rank, norm, id)`) with the uuid as unique tie-breaker. Each page's SQL `LIMIT` bounds the rows the statement **returns** to `limit + 1`; the rows the planner **examines** are bounded by that one source's own adjacency fanout (the join starts from the relation rows keyed by the source id) — never by another source's adjacency and never by the whole graph. Measured plans (§7) confirm index-driven access: first pages and high-fanout continuation pages alike.
- **Scope binding (new):** every server-issued graph cursor now carries `scope` = sha256 of a canonical scope string — `lemma:graph:domains:v1:<parentId|roots>`, `lemma:graph:search:v1:<kind>:<q>`, `lemma:graph:neighbors:v1:<kind>:<sourceId>`. A cursor carrying a scope that does not match the request's scope is rejected `400 INVALID_REQUEST` before any SQL (wrong-scope rejection). The neighbor read has no legacy cursors, so scope-less cursors are rejected there too. The legacy `/domains` and `/search` endpoints still accept scope-less cursors (`allowLegacyScope`) so pre-F2a clients keep working; every newly issued cursor on them is scope-checked. **Encoded-size bound is per surface (R5):** the scoped Atlas HTTP cursors above are bounded by `MAX_GRAPH_SCOPED_CURSOR_LENGTH` (4188 — the same worst-case derivation as the native bound, but with the 140-byte scoped envelope that additionally carries the 64-hex digest), while the native agent/Pi surface keeps the pre-F2a `MAX_GRAPH_CURSOR_LENGTH` (4088). `decodeCursor` selects the bound by the decoding surface (expected scope set = scoped HTTP, unset = native), so the server accepts every cursor it generates for the corresponding surface; old scope-less cursors are always ≤ 4088 and remain valid wherever legacy cursors are allowed.
- A cursor is never authorization: ownership comes from the session principal and RLS only. A cursor issued to account A replays fine against account B's _same_ scope (e.g. root listing) and returns only B's rows — covered by a two-account test.
- **No snapshot isolation across pages is claimed.** Under concurrent modification each page is still a correct keyset slice (rows sort strictly after the cursor), so clients deduplicate by canonical id while appending and restart from the first page on explicit refresh; the concurrency test documents this exact behavior.

## 4. What was deliberately not built

No new mastery read paths or source resolution; no per-skill requests (batch of ≤100 reused); no recursive/transitive traversal (the only recursive CTE remains the mutation-side cycle check); no speculative aggregates or counts; no migrations (plans in §8 show the 0013 indexes suffice — no new index is justified); no change to mastery policy, mutation pipeline, idempotency, Pi Durable bindings, run lifecycle or conversation infrastructure; no frontend redesign (only typed client helpers added to `apps/web/src/api.ts`).

## 5. Tests (all against real PostgreSQL 18.6)

- **Contracts** (`packages/contracts/src/graph.contract.test.ts`): neighbor-page union schema (all 8 kinds, bounds, strictness), membership result schema, cursor bound 4188. 175/175 contracts tests pass.
- **Integration** (`apps/server/src/graph/graph-f2a.integration.test.ts`, 12 tests): full traversal to completion of every collection with fanout > 200 (260 roots, 255 children, 251 domain-concepts, 250/250/250 concept-domain/skill/association/prereq/dependent edges) — exact counts, no duplicates, exact page counts; `(norm, id)` ordering incl. identical-name uuid tie-break; legacy detail truncation flags still 200/true while continuation passes 200; malformed/legacy/cross-scope cursor rejection on neighbors, `/domains`, `/search` (wrong kind, wrong source, wrong parent, wrong query, wrong digest, scope-less on the new read) plus legacy acceptance on legacy endpoints; limit bounds 0/101/2.5 → 400, 1/100 → 200, bad kind/id → 400/404; membership true/false/foreign-target-`false`/foreign-source-404/malformed-400; two-account isolation on every new read (404/empty/`exists:false`, B's roots only, A's cursor replays only B's rows in the same scope); concurrent-modification semantics (insert between pages: per-page keyset holds, no duplicates across pages, fresh traversal sees all rows); per-request statement counts via a counting pool (below); mutation/search regression spot-check; R5: real-HTTP round trips of scoped cursors longer than the native 4088 bound on `concept_skills` pagination and skill search.
- **Scale** (`apps/server/src/graph/graph-f2a.scale.integration.test.ts`, 4 tests): 10,000-skill fixture with high-fanout collections (1,000 child domains, 1,201 domain-concepts, 2,000 concept-skills, 1,000 prerequisites, 1,000 dependents, 800 associations, 301 roots, 5,000 mastery rows, 150 observations) — full traversals, p50/p95 latency (n=30), response sizes, statement counts, EXPLAIN ANALYZE.

## 6. Measured evidence (local PostgreSQL 18.6 — the CI image's exact version — Node 24.13.0; authoritative exact-head run in CI, §9)

Fixture: `{"skills":10000,"domains":1301,"concepts":1201,"domain_concepts":1501,"concept_skills":2800,"prerequisites":2000,"associations":800,"mastery":5000,"observations":150}`, seeded in ~1.6 s.

Complete pagination (limit 100 pages), wall time for the whole traversal:

| Collection           | Items | Pages | Total bytes | Wall   |
| -------------------- | ----- | ----- | ----------- | ------ |
| domain_children      | 1,000 | 10    | 236,195     | 124 ms |
| domain_concepts      | 1,201 | 13    | 289,087     | 365 ms |
| concept_domains      | 301   | 4     | 60,657      | 57 ms  |
| concept_skills       | 2,000 | 20    | 548,195     | 354 ms |
| concept_associations | 800   | 8     | 69,201      | 181 ms |
| skill_concepts       | 801   | 9     | 192,950     | 158 ms |
| skill_prerequisites  | 1,000 | 10    | 130,130     | 125 ms |
| skill_dependents     | 1,000 | 10    | 131,233     | 134 ms |
| roots (`/domains`)   | 301   | 4     | —           | —      |

p50/p95 latency (ms, n=30, service path through the production pool):

| Read                                               | p50         | p95         | Page size (limit 100) |
| -------------------------------------------------- | ----------- | ----------- | --------------------- |
| domain_concepts first/middle page                  | 15.0 / 25.4 | 36.7 / 30.1 | 24,196 B              |
| concept_skills first/middle page                   | 15.6 / 18.4 | 22.8 / 23.6 | 27,428 B              |
| skill_prerequisites first/middle page              | 12.7 / 13.0 | 17.0 / 17.3 | 13,039 B              |
| domain_children first/middle page                  | 8.9 / 8.9   | 15.3 / 15.9 | 23,638 B              |
| roots first page                                   | 8.3         | 11.6        | —                     |
| skill search (prefix, 10k skills)                  | 12.7        | 16.5        | —                     |
| concept search (contains)                          | 8.9         | 11.1        | —                     |
| membership probes (domain_concept / concept_skill) | 6.3 / 5.8   | 10.6 / 8.9  | —                     |
| batch mastery 100 ids (reused)                     | 8.8         | 14.7        | 20,813 B              |
| observation history page 100 (reused)              | 13.0        | 63.1        | —                     |

Statement counts per request (counting pool around the production `createDb`; constant regardless of page size — no N+1):

| Request                                      | Statements total | on `app.*` tables                                     |
| -------------------------------------------- | ---------------- | ----------------------------------------------------- |
| neighbor page limit=1 / limit=100 / 2nd page | 7 / 7 / 7        | 4 (source check + one page SELECT + txn/GUC overhead) |
| membership probe                             | 7                | 4                                                     |
| roots page                                   | 6                | 3                                                     |
| search page                                  | 6                | 3                                                     |
| batch mastery 100 ids (1 id identical)       | 6                | 3                                                     |
| observations page 100                        | 7                | 4                                                     |

(HTTP layer adds only the auth/session lookup; the graph reads themselves are the 4 app-table statements above.)

## 7. EXPLAIN ANALYZE (10k-skill fixture, app role + RLS principal) — index justification: none added

Plans are produced by the **application database role** (`lemma_app`) with `app.principal_id`/`app.principal_role` bound transaction-locally, so FORCE RLS is active and the plans are exactly what production executes (the scale suite also runs each plan with `enable_seqscan=off` to prove an indexed path exists for every F2a query under RLS):

- neighbor first page `domain_concepts` (1,201 fanout, limit 100): index-driven join (relation index + `graph_concepts_owner_name_idx`), 0.52 ms.
- neighbor **continuation page** `concept_skills` (2,000 fanout, real cursor predicate): index scans, 0.78 ms.
- neighbor page `skill_prerequisites` (1,000 fanout): relation PK index-only scan + `graph_skills_owner_capability_idx`, 1.9 ms.
- membership probes (`domain_concept`, `concept_skill`, `domain_parent`): single-row existence checks, 0.03–0.17 ms. Under RLS the policy qual is a one-time filter, so on this fixture's small relation tables (1.5–2.8k rows) the planner legitimately prefers a sub-millisecond seq scan; with `enable_seqscan=off` every probe uses its PK/secondary index (`Index Searches: 1`) — the indexed path exists and is chosen as tables grow. **No new index is needed: the PKs and 0013 reverse-lookup indexes already cover every probe.**
- roots first page (`parent_id IS NULL`): 0.54 ms; forced-index run uses `graph_domains_parent_name_idx`.
- skill search continuation page (keyset rank/norm/id over 10,000 skills): the pre-existing P2.0-A contains-LIKE shape — scans the skill table by design, 4.5–4.8 ms, unchanged by F2a; forced-index run uses the owner index.
- batch mastery 100 ids (reused read): bitmap index scan on `graph_skills_pkey` + `skill_mastery`, 2.1 ms.

Conclusion: the migration-0013/0014 indexes already cover every F2a query plan under the production role and RLS; **no new index and no migration is justified**.

## 8. Acceptance ledger (issue #43)

- [x] Contract and real-PostgreSQL tests: every required collection traversed to completion on static fixtures, including fanout > 200 (integration test §5; scale §6).
- [x] Stable ordering, cursor validation/scoping, root filter, direct membership checks, foreign and nonexistent IDs safe, two accounts (integration tests).
- [x] Existing APIs and truncation metadata remain compatible (detail flags test; legacy cursor acceptance; full pre-existing suites stay green); no unbounded retrieval, no N+1 (statement counts), no speculative aggregation.
- [x] 10,000-skill representative fixture with high fanout; actual query counts, response sizes, p50/p95 and EXPLAIN plans recorded (§6–§7); new indexes justified: none needed.
- [x] Concurrent page-modification test documents limits (dedup by canonical id + restart on refresh; no snapshot claim).

## 8a. Maintainer review remediation (PR #48, first review HEAD 155c6c1, second review HEAD afe7005)

- **R1 — native Pi capability preserved.** `MAX_GRAPH_CURSOR_LENGTH` is back to the exact pre-F2a value 4088 and is used only by the native agent schemas; the Atlas HTTP surface uses the new `MAX_GRAPH_SCOPED_CURSOR_LENGTH` (4188) via HTTP-only schemas (`atlasDomainPageSchema`, `atlasSearchPageSchema`, `graphNeighborPageSchema`). `workspaceReadCapabilitySha256` on this branch equals the fingerprint computed from merged main (`origin/main` @ a444f72): `6f52cdb2e40f800dadff393e431d8585f836553001afe2e19e822765f919c63b`, pinned as `PRE_F2A_FINGERPRINT` in `workspace-read.test.ts` (fails closed on any drift, like the existing pre-P2.0-E pin). No capability validation weakened, no ADR 0007 change, no v5 binding, no historical fingerprints accepted.
- **R2 — native cursor compatibility preserved.** The service cursor mode is now caller-selected: the agent/Pi path (`list_domains`, `search_graph`, `get_graph_neighbors` via `agent-read.ts`, unchanged call sites) issues and accepts exactly the pre-F2a scope-less cursors (unknown `scope` field ignored, as pre-F2a); the Atlas HTTP routes pass `scopeMode` and get scope-bound cursors. One shared SQL path — no duplicated services. Regression test covers: server-issued native cursors decode scope-less; full native traversals; hand-crafted pre-F2a cursors; maximum-length valid cursors (4086 chars after base64url padding strip, within the 4088 bound) round-tripping on `search_graph` and `get_graph_neighbors`, and over-bound cursors rejected with 400 before SQL; a scoped Atlas cursor replayed on the native path is ignored (pre-F2a tolerance); native page caps (8/50) and the 32 KiB result budget unchanged (limit 51 rejected natively, limit 100 accepted on HTTP only).
- **R3 — production-representative plans.** The scale suite now runs EXPLAIN ANALYZE through the `lemma_app` role with the owner principal bound transaction-locally (FORCE RLS active), on the exact production SQL including a high-fanout continuation page, and additionally with `enable_seqscan=off` to prove an indexed path for every query. Returned-rows vs examined-rows wording corrected in this report (§3, §7) and in `store.ts`. No-new-index decision retained, supported by the actual plans (§7).
- **R4 — PR metadata.** PR #48 body replaced with the actual F2a scope, compatibility decisions, qualification results, readiness and merge risks (the earlier body mistakenly carried a P2.0-D1 description).
- **R5 — surface-selected cursor bound (second review, HEAD `afe7005`).** `decodeCursor` in `apps/server/src/graph/store.ts` no longer applies `MAX_GRAPH_CURSOR_LENGTH` (4088) regardless of scope: it selects the encoded-size bound by the decoding surface — `MAX_GRAPH_CURSOR_LENGTH` when no scope is expected (native agent/Pi path, unchanged) and `MAX_GRAPH_SCOPED_CURSOR_LENGTH` (4188) when the Atlas HTTP surface expects a scope digest — so the server accepts every valid cursor it generates for the corresponding surface. New real-PostgreSQL HTTP round-trip regression test in `graph-f2a.integration.test.ts` ("R5: scoped HTTP cursors longer than the native 4088 bound round-trip on their own surface only"): `concept_skills` pagination and skill search seeded with 500-code-point control-character `capability_norm`s issue scoped cursors longer than 4088 (and ≤ 4188) that continue pagination to completion over HTTP with exact, duplicate-free item sets; over-bound (> 4188), long wrong-scope and scope-less cursors on the new neighbor read are still rejected 400 before any SQL; a maximum-length legacy scope-less cursor stays valid on the legacy-tolerant `/search`; the same long scoped cursors are rejected on the native path (4088 bound), and `decodeCursor` unit checks pin the per-surface bound selection. The test was verified to fail on the pre-fix code (400 on the long-cursor replay) and to pass after the fix. Native cursor contracts and the admitted `workspaceReadCapabilitySha256` fingerprint are unchanged (the pinned pre-F2a fingerprint test stays green). Stale cursor-bound wording in §3 corrected. No architectural change, no new endpoint, no migration, no F2b work.

## 9. CI evidence

- **Exact-head Platform CI run `49261554811` on code HEAD `5da64840f03bdc6c08acf26334459b0bd4800613` (PR #48): both jobs green** — `checks` (EOL, prettier, eslint, typecheck, full `pnpm test` with real PostgreSQL 18.6 service) success in 2m51s (job 151556547922); `deployment-and-browser` (Compose stack, Playwright e2e, backup/restore) success in 4m1s (job 151556547461).
- Docs HEAD `155c6c1`: run `49262566999`, both jobs green (checks 3m29s, deployment-and-browser 3m36s).
- **R1–R4 remediation HEAD `3c12555`: run `49284526225`, both jobs green** — `checks` 2m50s (job 151635607961), `deployment-and-browser` 8m12s (job 151635607391). This run includes the pinned pre-F2a capability fingerprint test, the native cursor compatibility suite and the app-role RLS plan suite.
- **R5 remediation HEAD `d3f9e58f7febbdb4df27d9858e0dbf6d6c26d9f6` (PR #48 exact head): run `49292913058`, both jobs green** — `checks` 2m56s (job 151664713379), `deployment-and-browser` 3m53s (job 151664712897). This run includes the R5 real-PostgreSQL HTTP round-trip regression suite for scoped cursors longer than 4088 (`concept_skills` pagination and skill search) plus the pinned pre-F2a capability fingerprint test and the native cursor compatibility suite.
- Local full-suite run: `pnpm -r build && pnpm -r test` with `TEST_DATABASE_URL` against `postgres:18.6-bookworm@sha256:f1ea2a1a…` (the CI image digest): exit 0 — contracts 175/175, web 173/173, server 651 tests / 41 files (650 passed, 1 skipped), including the new F2a suites.

## 10. Out of scope (unchanged)

Mastery policy and mutation semantics, the D3 mutation pipeline, Pi Durable and all conversation/run infrastructure, reader/offline/ink, the F1 shell, and any Atlas visual redesign (F2b) or conversation-creation integration (F3).
