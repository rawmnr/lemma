# P2.0-A — Knowledge graph foundation

**Status:** merged through PR #26 (accepted qualification: 480/480 tests, both CI jobs green). Report status: `P2_0_A_SOFTWARE_READY`. Primary requirement: MVP-021 (graph foundation slice). P2.0-B is implemented separately; P2.0-C and later are **not** implemented or authorized.

This is the first bounded increment of P2.0 ([learning core specification](p2-learning-core.md)): the authoritative personal knowledge graph itself. Domains, concepts and skills with stable per-learner identities, the five known relations of the learning core, owner isolation, concurrent-safe acyclicity, search-before-create primitives, and the transport-free business operations that the future owner-scoped agent tools and the Atlas will call. No evidence, mastery, USER.md/SOUL.md, goals, recommendations or UI exist yet.

## 1. Relational model

PostgreSQL stays the single authority (ADR 0002). Migration `0013_learning_graph.sql` (idempotent, run as `lemma_migrator`) adds eight owner-scoped tables to schema `app`; there is no graph database, graph service, generic edge store or vector index.

| Table | Purpose and key constraints |
|---|---|
| `graph_domains` | One domain (the product concept earlier drafts called *topic*; there is one abstraction, not two). `id uuid PK`, `owner_id`, `name`/`name_norm` (≤200), `description` (≤2000, null), `parent_id` (forest; multiple roots), `lifecycle` (`active`/`archived`), `UNIQUE (id, owner_id)`, `CHECK parent_id <> id`, composite self-FK `(parent_id, owner_id) → (id, owner_id)` |
| `graph_concepts` | Reusable knowledge object. `name`/`name_norm`, `definition` (1..2000), `aliases text[]` (≤8) + `aliases_norm`, `UNIQUE (id, owner_id)` |
| `graph_skills` | Atomic assessable capability. `capability` (≤500) + `capability_norm`, `criterion` (≤1000) + `criterion_norm`, `depth` exactly `foundational`/`intermediate`/`advanced`, `UNIQUE (id, owner_id)` |
| `graph_domain_concepts` | Domain ↔ concept membership. `PK (owner_id, domain_id, concept_id)`, composite owner FKs to both endpoints |
| `graph_concept_skills` | Concept ↔ skill membership. `PK (owner_id, concept_id, skill_id)`, composite owner FKs |
| `graph_skill_prerequisites` | Directed prerequisite → dependent edge. `PK (owner_id, prerequisite_skill_id, dependent_skill_id)`, `CHECK prerequisite <> dependent`, composite owner FKs |
| `graph_concept_associations` | Symmetric concept association stored once in canonical order (lexicographically smaller id first). `PK (owner_id, concept_a_id, concept_b_id)`, `CHECK a <> b`, `CHECK a < b` (canonical order enforced by the database), composite owner FKs |
| `graph_operations` | Idempotency log. `PK (owner_id, op_key)`, `kind`, SHA-256 `fingerprint`, `outcome` (`pending`/`applied`), `result jsonb` |

Indexes: `(owner_id, name_norm, id)` and `(owner_id, parent_id, name_norm, id)` on domains; `(owner_id, name_norm, id)` on concepts; `(owner_id, capability_norm, id)` and `(owner_id, depth, id)` on skills; reverse-lookup indexes `(owner_id, concept_id)`, `(owner_id, skill_id)`, `(owner_id, dependent_skill_id)`, `(owner_id, concept_b_id)`. The prerequisite walk uses the `graph_skill_prerequisites` PK's leading columns.

No node column is updatable by the runtime role and no graph table grants `DELETE`: P2.0-A exposes no operation that redefines an existing node, and destructive merge/split/delete remain future, learner-approved work. A skill's depth and capability are therefore fixed at creation; a materially different capability is a new skill, never a redefinition of an existing identity.

## 2. Ownership and authorization

- Every table carries `owner_id`, and every relation row's `owner_id` participates in composite foreign keys to **both** endpoints (`(node_id, owner_id)`), so a relation referencing another learner's node is rejected by the database even if application validation were bypassed. Root nodes FK `owner_id → public."user"(id) ON DELETE RESTRICT`.
- All eight tables have `ENABLE` + `FORCE ROW LEVEL SECURITY` with one policy `graph_owner_isolation: owner_id = app.principal()` (USING and WITH CHECK). Deny-by-default with no principal; FORCE applies to the table owner, so an ordinary administrator reading the database directly sees zero learner rows and an administrator principal attempting to write a learner's `owner_id` is refused by the policy. The runtime role `lemma_app` gets `SELECT`/`INSERT` plus `UPDATE (outcome, result)` on `graph_operations` only.
- All mutations derive the owner from the authenticated principal (`withPrincipal`, Better Auth session) — never from request data — and a disabled owner (`lockUserBanned`) cannot mutate the graph (`403 OWNER_DISABLED`).
- The graph routes require an authenticated session plus the same-origin guard as every other LEMMA mutation.

## 3. Cycle prevention under concurrency

- **Prerequisites:** every mutation takes the owner's transaction-local advisory lock `pg_advisory_xact_lock(hashtextextended('lemma:graph-mutation:' || owner, 0))` (the same convention as run admission) **before** touching rows, then inserts the edge and runs the reachability check `WITH RECURSIVE` (walk dependent → … via the PK's leading columns; if the candidate prerequisite is reachable, the edge would close a loop → `409 GRAPH_CYCLE`, transaction rolls back). Because all edge-writing transactions serialize on this lock, two concurrent writers can never both pass the check: the integration test races opposite edges A→B and B→A and observes exactly one `200` and one `409` with one edge persisted.
- **Actual lock acquisition order** (identical for every graph mutation, mediated by `runMutation`): 1. the `withPrincipal` transaction opens and sets the principal GUCs; 2. `lockUserBanned` takes the account row with `SELECT … FOR SHARE` and refuses a missing or banned owner (`403 OWNER_DISABLED`) — the only row lock taken before the advisory lock, acquired identically by every writer; 3. the owner-wide transaction-local advisory lock is taken; 4. the idempotency claim `INSERT` on `graph_operations` (the first graph-table row lock) and the node/relation `INSERT`s run in submission order; 5. the settle `UPDATE` back on the same `graph_operations` row, then commit. The advisory lock therefore precedes every graph-table row lock, and because all writers take these locks in the same order, graph mutations cannot deadlock with each other.
- **Domain hierarchy:** append-only. A new domain's parent must already exist or be created earlier in the same batch, a fresh node cannot be an ancestor of anything, and `CHECK parent_id <> id` plus the composite parent FK make every other hierarchy cycle unreachable. There is no reparent operation in P2.0-A (a future one must reuse the same advisory lock and a reachability check over `parent_id`).
- **Associations:** canonicalized once by `canonicalConceptPair` (lexicographic uuid comparison), so A→B and B→A are one row and duplicates are rejected by the natural key.

## 4. Transaction boundaries and idempotency

One `withPrincipal` transaction per business operation. Bounded atomic addition (`POST /api/graph/additions`): all nodes, relations, validations and the mapped-concept rule commit together or not at all; a failing addition (stale id, duplicate relation, cycle, missing skill) persists nothing, verified by count assertions.

Mutations may carry an idempotency key (required for additions, optional elsewhere). The service claims `(owner_id, op_key)` in `graph_operations` with `INSERT … ON CONFLICT DO NOTHING` before doing any work: a retry with the same key and the same content fingerprint (SHA-256 of canonical JSON of `{kind, input}`) replays the recorded result with `replayed: true` and no duplicate rows; a reused key with different content is rejected `409 OPERATION_CONFLICT`; PostgreSQL's speculative-insertion wait arbitrates concurrent same-key submissions. Only settled (`applied`) operations are durable — a rejected operation's claim disappears with its rolled-back transaction, so a later retry is re-evaluated against the current graph instead of replaying a stale refusal.

**Mapped-concept rule** (learning core §2.1): mapping a concept to a domain — single relation or inside a batch, checked after all batch inserts — requires the concept to already have at least one *active foundational* skill (else `422 CONCEPT_NEEDS_SKILL`). Whether a skill is genuinely an explain/restate capability is the author's semantic responsibility; this is the structural floor.

## 5. Identity and search-before-create

`normalizeGraphName` (shared contract, browser-safe): Unicode NFKC, then JavaScript `toLowerCase` (a simple case mapping, not full Unicode case folding), then whitespace (`\s+`) collapsed to single spaces, then trimmed. The service stores `*_norm` columns and normalized aliases; it never stores a merge decision.

Storage-aligned validation (maintainer-review remediation): because NFKC compatibility decomposition can expand text (U+FB03 "ﬃ" → "ffi", U+2167 "Ⅷ" → "viii") beyond the raw input bound, the shared input contracts also validate the **normalized** value: non-empty, and at most the migration's `char_length` limit counted in Unicode code points (what PostgreSQL's `char_length` counts, not UTF-16 units). Concept alias arrays are measured with `pgTextArrayBytes`, a byte-exact mirror of PostgreSQL's `array_out` (quoting of empty elements, the word NULL in any case, and `{`, `}`, `"`, comma, backslash or ASCII whitespace; backslash-escaping inside quotes), validated against the migration's 4000-octet ceilings for both the raw and normalized arrays — a differential test asserts byte equality against a real PostgreSQL. Oversized or all-whitespace values are rejected with controlled `400`s before any SQL runs; nothing is truncated or silently mutated. The same primitives serve single-node creation and atomic additions, so an invalid batch member fails the whole addition before a transaction opens.

Canonical UUID identities: every UUID input (node parents, batch parents, relation endpoints, idempotency keys) is lowercased to PostgreSQL's canonical uuid text form at the shared contract boundary, and `requireUuid` canonicalizes path and query ids likewise. Ownership checks, batch reference validation (`firstMissingId` compares case-insensitively), self-edge detection, association ordering and idempotency fingerprints therefore see one identity whatever casing the client sent: an uppercase id resolves the same node, a mixed-case self-edge pair is rejected `400 SELF_EDGE` (not a constraint-violation `500`), and a retried mutation whose ids differ only in case replays instead of conflicting. Cross-owner protection is unchanged for any casing.

Search (`GET /api/graph/search?kind=domain|concept|skill&q=`) runs owner-scoped, bounded (default 25, max 100) with a stable order `(match rank, name_norm/capability_norm, id)` and an opaque keyset cursor. Cursors are bounded by `MAX_GRAPH_CURSOR_LENGTH` (4088 characters), derived worst-case end to end: a 500-code-point capability_norm costs at most 6 JSON bytes per code point (an escaped control character; a raw astral code point costs 4, a quote or backslash 2), plus a 64-byte JSON envelope, at base64url's 4 characters per 3 bytes — so every server-generated cursor (752 characters for a 500-character ASCII capability, 888 for a 200-character CJK domain name, 4088 for a norm of control characters, the reachable worst case) is accepted by both the response and the request contracts. Incoming cursors are fully validated before any SQL runs — encoded size, decoded structure, canonical-able uuid id, rank bounds and the expected pagination mode (listing cursors carry no rank; search cursors must carry one within the kind's rank range) — and every deviation is `400 INVALID_REQUEST`, never `500`. Ranks: exact name, exact alias, name/alias prefix, name/alias contains; skills rank capability exact/prefix/contains, then criterion contains. Similar text is a **candidate**, never proof of equivalence: nothing merges or deduplicates automatically, two same-name nodes remain distinct until a future learner-approved merge operation exists. Reuse is explicit by id (the Fourier test maps one concept and its explain skill into Mathematics and later Optics with one stable identity, while the PSF-derivation skill keeps its own).

Batch refs (`graphAdditionInputSchema`) are local keys for nodes created in the same addition; every existing node referenced by id — a relation endpoint or a domain parent — is validated in one pass per node type before anything is inserted, so a stale or cross-owner id is a 404 with nothing applied.

## 6. Business-service contracts

`apps/server/src/graph/graph-service.ts` — transport-free functions over `(repo, principal, input)`, reusable by future owner-scoped Pi tools without duplicating domain logic; `store.ts` holds all SQL; `graph.ts` is the Hono transport; Zod contracts live in `packages/contracts/src/graph.ts`.

| Operation | Contract |
|---|---|
| `createDomain` / `addConcept` / `addSkill` | Node creation, optional `idempotencyKey`, returns the node + `replayed` |
| `addRelation` | `domain_concept` (mapped-concept rule), `concept_skill`, `prerequisite` (cycle-safe), `association` (canonical) |
| `applyGraphAddition` | Bounded atomic addition: ≤12 domains, ≤50 concepts, ≤50 skills, ≤150 relations per batch; required `idempotencyKey` |
| `listDomains` | Roots by default, children via `parentId`; keyset `(name_norm, id)`, limit ≤100 |
| `searchGraph` | See §5 |
| `getDomain` / `getConcept` / `getSkill` | Local neighborhood sections, each capped at 200 with a `truncated` flag |

HTTP surface (authenticated, same-origin on mutations): `POST/GET /api/graph/domains`, `GET /api/graph/domains/:id`, `POST /api/graph/concepts`, `GET /api/graph/concepts/:id`, `POST /api/graph/skills`, `GET /api/graph/skills/:id`, `POST /api/graph/relations`, `POST /api/graph/additions`, `GET /api/graph/search`. Error codes: `VALIDATION_ERROR` (400), `INVALID_REQUEST` (400), `SELF_EDGE` (400), `NOT_FOUND` (404), `OWNER_DISABLED` (403), `DUPLICATE_RELATION` (409), `GRAPH_CYCLE` (409), `OPERATION_CONFLICT` (409), `CONCEPT_NEEDS_SKILL` (422).

## 7. Migration strategy

`0013_learning_graph.sql` is additive, idempotent and self-contained; it applies on top of the exact schema of current main. The integration harness applies the full reviewed chain `0001…0013` in the migrator's order with substituted role names, proving the new migration on a main-shaped database. No existing table, grant or P1 path is touched; `pnpm db:migrate` picks the file up by filename order.

## 8. Test evidence

All evidence below ran on a real PostgreSQL 18.6 instance with the mandatory DB skip guard (a run that silently skipped integration suites exits 1). Labeled **automated checks**; no claim of on-device or real-provider qualification is made here.

- **Contract unit tests** (`packages/contracts/src/graph.contract.test.ts`, 33 tests): NFKC/whitespace/case-fold normalization and idempotence, canonical pair symmetry and stability, depth enum rejection, name/alias/definition bounds, unknown relation kinds and keys, addition size bounds, duplicate batch refs, missing idempotency key; remediation coverage: NFKC-expansion rejection at the exact storage boundary (67/66-ligature names, 167/166-ligature capabilities), whitespace-only criterion rejection, alias byte-ceiling rejection and boundary acceptance, the same rejections inside atomic additions, legitimate maximum-length international text acceptance, canonical uuid lowercasing at the boundary, the cursor bound (752-character server-sized cursor accepted, `MAX_GRAPH_CURSOR_LENGTH` accepted, +1 rejected), `pgTextArrayBytes` byte counts verified against real PostgreSQL array output, and PostgreSQL-compatible text well-formedness (NUL and unpaired surrogates rejected in every persisted field — name, description, definition, aliases, capability, criterion — and inside atomic additions; valid international Unicode and scientific notation preserved).
- **Server unit tests:** 159 existing tests pass unchanged (`test:unit`).
- **Graph integration tests** (`apps/server/src/graph/graph.integration.test.ts`, 24 tests, real PostgreSQL): hierarchy with multiple roots and nesting; cross-domain concept and skill reuse with stable identity and a distinct sibling capability; duplicate relation rejection in every direction (including reversed association); self-edge rejection; 2-node and 3-node prerequisite cycle rejection; **concurrent opposite edges** (exactly one commits); append-only proof (self-parent `CHECK` fires, runtime `UPDATE` refused by grants); atomic addition with idempotent replay, key-content conflict, full rollback on stale id and on batch-internal cycles, forward-parent-ref rejection; single-mutation idempotent replay and key-content conflict, stale batch `parentId` rejected as 404 with nothing applied; mapped-concept rule (bare concept refused, batch rollback); deterministic search ranking with aliases, normalization, stable pagination and invalid-cursor rejection; two-account isolation at HTTP, service and composite-FK level; administrator lockout at database and HTTP level; disabled-owner refusal; bounded retrieval (200-cap neighborhood with `truncated`, full 205-row keyset walk with no duplicates); restart persistence via a fresh pool/app instance; backup/restore round-trip of all eight tables into a fresh database with owner isolation re-verified; HTTP-boundary contract validation; remediation coverage: maximum-length ASCII and CJK cursors with complete multi-page traversal (no duplicates, no omissions), twelve invalid-cursor shapes all rejected `400` before SQL (oversized, oversized norm, non-base64, non-JSON, wrong shape, malformed uuid, rank out of range, mode mismatch), storage-limit rejections as controlled `400`s at the exact boundaries (NFKC expansion, whitespace criterion, 8×200-CJK aliases) with the 8×166 boundary accepted and its stored array bytes proven equal to the shared validator, invalid-addition atomicity (nothing applied), mixed-case uuid identity (uppercase references apply, mixed-case self-edges are `400 SELF_EDGE`, reversed associations deduplicate, case-varied retries replay, cross-owner protection unchanged); and second-round well-formedness coverage: NUL and unpaired surrogates rejected as controlled `400`s across every persisted field (the NUL previously reached PostgreSQL as byte 0x00 → `500`; the unpaired surrogate was silently stored as U+FFFD), invalid search text rejected at HTTP and service level, malformed cursor sort keys rejected, one invalid batch member rejected with nothing applied, and valid international Unicode round-tripped byte-identically.
- **Scale qualification** (`graph.scale.integration.test.ts`, 4 tests): see §9.
- **Regression:** `pnpm check:eol`, `pnpm format:check`, `pnpm lint`, `pnpm typecheck` and the full server suite (unit + integration) pass locally; CI runs the same matrix plus the deployment/browser workflow.

### 8.1 Maintainer-review remediation (PR #26)

The first review round requested four corrections; each was reproduced with a failing regression test before the fix (observed: `500` on valid maximum-length searches, `500` on storage-limit violations, `200`/`404` on invalid cursors and mixed-case ids, `409` on a case-varied retry):

1. **Pagination cursor contract** — root cause: the response schema capped cursors at 512 characters while the keyset cursor over a maximum-length normalized sort key needs up to 4088. Correction: a derived `MAX_GRAPH_CURSOR_LENGTH` used by both response and request contracts, plus full pre-SQL cursor validation (size, structure, uuid, rank bounds, pagination mode); every server-generated cursor now round-trips, and malformed cursors are `400`.
2. **Input/storage validation consistency** — root cause: Zod validated raw UTF-16 length only, while PostgreSQL CHECKs bound normalized code-point lengths and alias-array bytes. Correction: shared field primitives validate normalized length in code points against the `char_length` CHECKs, `pgTextArrayBytes` mirrors `array_out` byte-exactly (differentially tested), and the criterion requires a non-empty normalized form; single-node creation and atomic additions share the primitives, invalid additions fail before a transaction opens.
3. **Canonical UUID identities** — root cause: case-sensitive comparisons of PostgreSQL's canonical lowercase uuid strings against possibly-uppercase inputs (`firstMissingId` membership, self-edge equality, idempotency fingerprints). Correction: UUIDs are lowercased at the shared contract boundary, `requireUuid` canonicalizes, `firstMissingId` compares case-insensitively; ownership, batch references, self-edges, association ordering and replays behave identically for any casing.
4. **Documentation accuracy** — lock acquisition order, the exact normalization function, the cursor bound derivation, canonical identities, this evidence section and the §11 idempotency-identity requirement were updated to match the implementation.

### 8.2 Second review round (residual findings)

1. **PostgreSQL-compatible text validation** — root cause: the storage-aligned validators still accepted U+0000 (which PostgreSQL `text` cannot store: the NUL reached the server as byte 0x00 and failed with `invalid byte sequence for encoding "UTF8": 0x00`, an internal `500`) and unpaired UTF-16 surrogates (which UTF-8 cannot encode: the driver silently stored them as U+FFFD, mutating learner text). Correction: one shared `isValidGraphText` primitive in the contracts rejects both verbatim — never replacing, stripping or truncating — applied to every persisted graph text input (name, description, definition, aliases, capability, criterion) in both single-node creation and atomic additions, to search query text at the transport-free service boundary, and to decoded cursor sort keys before SQL. All failures are controlled `400`s. Valid international Unicode and scientific notation are preserved.
2. **Lock-order documentation** — root cause: the report described `lockUserBanned` as a plain `SELECT` with no row lock; it actually takes the account row with `SELECT … FOR SHARE`. The report (§3), the `runMutation` service comment and the P2.0-B integration contract (§11.3) now record the actual uniform order: transaction and principal GUCs → account row FOR SHARE / disabled-owner check → per-owner graph advisory lock → idempotency claim and graph mutations → settlement and commit. Locking behavior is unchanged. The normalization description is simplified to NFKC + JavaScript toLowerCase + whitespace collapse + trim.

## 9. Scale measurements (A11)

Synthetic fixture seeded in 2.6 s: **10,000 skills**, 800 concepts, 12 domains, 10,000 concept-skill links, 9,099 prerequisite edges (900 chains of 10 plus one 1,000-skill chain), 800 associations. All numbers below are **measured locally** (PostgreSQL 18.6, Docker, this workstation), through the production service path (pool round trip and Zod parse included):

| Query | Measured |
|---|---|
| Skill search `q='principle 42'` (contains + criterion ranks over 10k rows, 25 results) | 38 ms |
| Concept alias search `q='cluster 77'` | 14 ms |
| Concept exact search | 10 ms |
| No-match search (empty, `nextAfter` null) | 9 ms |
| `getConcept` detail (12 skills) | 16 ms |
| `getSkill` detail (chain middle) | 14 ms |
| Cycle-closing edge rejected over the 1,000-skill chain (nothing persisted) | 18 ms |

`EXPLAIN (ANALYZE, BUFFERS)`: skill search runs a bitmap index scan on `graph_skills_owner_depth_idx` (owner filter), rank `CASE` filter, top-N heapsort — **5.0 ms** execution, 459 buffers. The recursive reachability walk is an index-only scan on `graph_skill_prerequisites_pkey` per step — 1,000 steps in **~3.4 ms**, 2,997 buffers. **Index decision:** no additional index added; the observed workload is served by the existing b-trees and PKs, and a `text_pattern_ops` index cannot serve `%contains%` matching anyway. No search engine, trigram extension or embedding was introduced to optimize the benchmark. The suite asserts bounded outputs, rank-stable ordering and generous latency ceilings; CI re-runs it on the same PostgreSQL 18.6 image.

## 10. Remaining limitations

- No reparent, rename, update, merge, split, archive or delete operations (deliberate; destructive changes need learner approval per the learning core). `lifecycle` exists as data but no operation sets `archived`.
- The mapped-concept rule is structural (≥1 active foundational skill); it cannot judge whether a capability is semantically an explain/restate skill.
- Names are not unique per owner; two nodes with the same normalized name stay distinct until an approved merge exists. Search-before-create is a caller workflow over deterministic search.
- The owner-wide advisory lock serializes all graph mutations of one learner. For a personal learning graph this is the intended minimal serialization; it has not been measured under multi-tenant write bursts (none exist in P2).
- Neighborhood sections cap at 200 rows with a `truncated` flag instead of per-section cursors; the Atlas may add filtered listing when a section overflows.
- No evidence, mastery, goals, documents-skills links, USER.md/SOUL.md, agent tools, MCP adapter or UI exist; qualification is software-level only.

## 11. Integration contract for P2.0-B (evidence and mastery)

P2.0-B builds on the following frozen surfaces; anything not listed here is not a contract yet.

1. **Identity:** `graph_skills.id` (and `(id, owner_id)`) is the only mastery key. Evidence and mastery projections reference skills by id; they must not copy capability text.
2. **Reuse the service, not SQL:** evidence submission, estimate transitions and P2.0-B tools call the business operations in `graph-service.ts` (or new siblings in the same module) under `withPrincipal`; they must not open direct SQL paths around ownership, cycle and idempotency rules.
3. **Mutation protocol:** any new mutation follows `runMutation`'s uniform lock order — the account row taken with `SELECT … FOR SHARE` (`lockUserBanned`, the disabled-owner refusal), then the owner-wide advisory lock, then claim-or-replay idempotency, apply, and settle-in-transaction — so concurrent evidence writes and retried submissions stay exactly-once.
4. **Depth is fixed:** the three-depth vocabulary and its per-row CHECK are the classification P2.0-B reads; no mastery semantics may be attached to `depth`.
5. **Search:** `searchGraph` and the `graphMatchSchema` ranks are the candidate-discovery primitive for tool proposals; P2.0-B must present candidates, not auto-merge.
6. **Schema extension:** new tables (evidence, projections) FK `(skill_id, owner_id)` into `graph_skills(id, owner_id)` with `ON DELETE RESTRICT`, follow the same FORCE RLS + explicit-grants pattern in a new numbered migration, and add no UPDATE/DELETE grants on the P2.0-A tables.
7. **No propagation:** mastery is per skill; edges are advisory and must not carry or trigger propagated estimates.
8. **Stable idempotency identities:** future agent-originated mutations must carry a stable idempotency identity — an `idempotencyKey` minted once per logical operation and reused verbatim across retries, with mutation content otherwise byte-identical (UUID case is canonicalized by the contracts, but any other variation changes the fingerprint). Replay, conflict detection and exactly-once settlement are keyed on it: an agent tool that mints a fresh key per attempt can duplicate graph content, and one that varies content under a settled key gets `409 OPERATION_CONFLICT` instead of a replay.
