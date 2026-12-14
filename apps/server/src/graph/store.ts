import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  graphCharLength,
  graphConceptSchema,
  graphDomainSchema,
  graphSkillSchema,
  isValidGraphText,
  MAX_GRAPH_CURSOR_LENGTH,
  MAX_GRAPH_NEIGHBORHOOD_SIZE,
  MAX_GRAPH_SCOPED_CURSOR_LENGTH,
  type GraphConcept,
  type GraphDomain,
  type GraphSkill,
} from "@lemma/contracts";
import type { AppDb } from "../db/pool.js";
import type { DbExecutor } from "../db/principal.js";

/**
 * Persistence and queries for the personal knowledge graph. Every function
 * runs inside a caller-provided transaction (`withPrincipal`) and is
 * owner-scoped by construction: each statement filters on the owner and the
 * database's FORCE RLS re-checks it, so a query can never leak or write
 * another learner's rows even if a WHERE clause were wrong.
 *
 * The store is deliberately not an ORM surface: the graph's invariants
 * (composite ownership keys, natural relation keys, acyclicity) live in the
 * reviewed migration 0013, and this module only reads and writes through them.
 */

export interface GraphRepo {
  db: AppDb;
}

export type DomainRow = Record<string, unknown>;

function toIso(value: unknown): string {
  return (
    value instanceof Date ? value : new Date(String(value))
  ).toISOString();
}

export function mapDomain(row: DomainRow): GraphDomain {
  return graphDomainSchema.parse({
    id: String(row["id"]),
    name: String(row["name"]),
    description:
      row["description"] === null ? null : String(row["description"]),
    parentId: row["parent_id"] === null ? null : String(row["parent_id"]),
    lifecycle: String(row["lifecycle"]),
    createdAt: toIso(row["created_at"]),
    updatedAt: toIso(row["updated_at"]),
  });
}

export function mapConcept(row: DomainRow): GraphConcept {
  return graphConceptSchema.parse({
    id: String(row["id"]),
    name: String(row["name"]),
    definition: String(row["definition"]),
    aliases: (row["aliases"] as string[]) ?? [],
    lifecycle: String(row["lifecycle"]),
    createdAt: toIso(row["created_at"]),
    updatedAt: toIso(row["updated_at"]),
  });
}

export function mapSkill(row: DomainRow): GraphSkill {
  return graphSkillSchema.parse({
    id: String(row["id"]),
    capability: String(row["capability"]),
    criterion: String(row["criterion"]),
    depth: String(row["depth"]),
    lifecycle: String(row["lifecycle"]),
    createdAt: toIso(row["created_at"]),
    updatedAt: toIso(row["updated_at"]),
  });
}

const DOMAIN_COLUMNS = sql`id, name, description, parent_id, lifecycle, created_at, updated_at`;
const CONCEPT_COLUMNS = sql`id, name, definition, aliases, lifecycle, created_at, updated_at`;
const SKILL_COLUMNS = sql`id, capability, criterion, depth, lifecycle, created_at, updated_at`;

// ---------------------------------------------------------------------------
// Nodes
// ---------------------------------------------------------------------------

export async function insertDomain(
  tx: DbExecutor,
  input: {
    ownerId: string;
    name: string;
    nameNorm: string;
    description: string | null;
    parentId: string | null;
  },
): Promise<GraphDomain> {
  const result = await tx.execute(sql`
    INSERT INTO app.graph_domains (owner_id, name, name_norm, description, parent_id)
    VALUES (${input.ownerId}, ${input.name}, ${input.nameNorm}, ${input.description}, ${input.parentId})
    RETURNING ${DOMAIN_COLUMNS}
  `);
  return mapDomain(result.rows[0]!);
}

export async function insertConcept(
  tx: DbExecutor,
  input: {
    ownerId: string;
    name: string;
    nameNorm: string;
    definition: string;
    aliases: string[];
    aliasesNorm: string[];
  },
): Promise<GraphConcept> {
  const result = await tx.execute(sql`
    INSERT INTO app.graph_concepts
      (owner_id, name, name_norm, definition, aliases, aliases_norm)
    VALUES (${input.ownerId}, ${input.name}, ${input.nameNorm}, ${input.definition},
            ${sql.param(input.aliases)}, ${sql.param(input.aliasesNorm)})
    RETURNING ${CONCEPT_COLUMNS}
  `);
  return mapConcept(result.rows[0]!);
}

export async function insertSkill(
  tx: DbExecutor,
  input: {
    ownerId: string;
    capability: string;
    capabilityNorm: string;
    criterion: string;
    criterionNorm: string;
    depth: string;
  },
): Promise<GraphSkill> {
  const result = await tx.execute(sql`
    INSERT INTO app.graph_skills
      (owner_id, capability, capability_norm, criterion, criterion_norm, depth)
    VALUES (${input.ownerId}, ${input.capability}, ${input.capabilityNorm},
            ${input.criterion}, ${input.criterionNorm}, ${input.depth})
    RETURNING ${SKILL_COLUMNS}
  `);
  return mapSkill(result.rows[0]!);
}

export async function findDomain(
  tx: DbExecutor,
  ownerId: string,
  id: string,
): Promise<GraphDomain | null> {
  const result = await tx.execute(sql`
    SELECT ${DOMAIN_COLUMNS} FROM app.graph_domains
    WHERE id = ${id} AND owner_id = ${ownerId}
    LIMIT 1
  `);
  const row = result.rows[0];
  return row === undefined ? null : mapDomain(row);
}

export async function findConcept(
  tx: DbExecutor,
  ownerId: string,
  id: string,
): Promise<GraphConcept | null> {
  const result = await tx.execute(sql`
    SELECT ${CONCEPT_COLUMNS} FROM app.graph_concepts
    WHERE id = ${id} AND owner_id = ${ownerId}
    LIMIT 1
  `);
  const row = result.rows[0];
  return row === undefined ? null : mapConcept(row);
}

export async function findSkill(
  tx: DbExecutor,
  ownerId: string,
  id: string,
): Promise<GraphSkill | null> {
  const result = await tx.execute(sql`
    SELECT ${SKILL_COLUMNS} FROM app.graph_skills
    WHERE id = ${id} AND owner_id = ${ownerId}
    LIMIT 1
  `);
  const row = result.rows[0];
  return row === undefined ? null : mapSkill(row);
}

// ---------------------------------------------------------------------------
// Relations. Each insert returns the relation's creation time, or null when
// the relation already exists (ON CONFLICT DO NOTHING).
// ---------------------------------------------------------------------------

export async function insertDomainConcept(
  tx: DbExecutor,
  ownerId: string,
  domainId: string,
  conceptId: string,
): Promise<string | null> {
  const result = await tx.execute(sql`
    INSERT INTO app.graph_domain_concepts (owner_id, domain_id, concept_id)
    VALUES (${ownerId}, ${domainId}, ${conceptId})
    ON CONFLICT (owner_id, domain_id, concept_id) DO NOTHING
    RETURNING created_at
  `);
  const row = result.rows[0];
  return row === undefined ? null : toIso(row["created_at"]);
}

export async function insertConceptSkill(
  tx: DbExecutor,
  ownerId: string,
  conceptId: string,
  skillId: string,
): Promise<string | null> {
  const result = await tx.execute(sql`
    INSERT INTO app.graph_concept_skills (owner_id, concept_id, skill_id)
    VALUES (${ownerId}, ${conceptId}, ${skillId})
    ON CONFLICT (owner_id, concept_id, skill_id) DO NOTHING
    RETURNING created_at
  `);
  const row = result.rows[0];
  return row === undefined ? null : toIso(row["created_at"]);
}

export async function insertPrerequisite(
  tx: DbExecutor,
  ownerId: string,
  prerequisiteSkillId: string,
  dependentSkillId: string,
): Promise<string | null> {
  const result = await tx.execute(sql`
    INSERT INTO app.graph_skill_prerequisites
      (owner_id, prerequisite_skill_id, dependent_skill_id)
    VALUES (${ownerId}, ${prerequisiteSkillId}, ${dependentSkillId})
    ON CONFLICT (owner_id, prerequisite_skill_id, dependent_skill_id) DO NOTHING
    RETURNING created_at
  `);
  const row = result.rows[0];
  return row === undefined ? null : toIso(row["created_at"]);
}

export async function insertAssociation(
  tx: DbExecutor,
  ownerId: string,
  conceptAId: string,
  conceptBId: string,
): Promise<string | null> {
  const result = await tx.execute(sql`
    INSERT INTO app.graph_concept_associations (owner_id, concept_a_id, concept_b_id)
    VALUES (${ownerId}, ${conceptAId}, ${conceptBId})
    ON CONFLICT (owner_id, concept_a_id, concept_b_id) DO NOTHING
    RETURNING created_at
  `);
  const row = result.rows[0];
  return row === undefined ? null : toIso(row["created_at"]);
}

// ---------------------------------------------------------------------------
// Invariant queries
// ---------------------------------------------------------------------------

/**
 * True when `fromId` reaches `toId` by following prerequisite -> dependent
 * edges, i.e. `fromId` is already a transitive prerequisite of `toId`.
 * Adding the edge toId -> fromId would therefore close a cycle. Must run
 * inside the owner's mutation advisory lock, which serializes edge insertions
 * so two concurrent writers can never both pass this check.
 */
export async function existsSkillPath(
  tx: DbExecutor,
  ownerId: string,
  fromId: string,
  toId: string,
): Promise<boolean> {
  const result = await tx.execute(sql`
    WITH RECURSIVE walk(id) AS (
      SELECT ${fromId}::uuid
      UNION
      SELECT e.dependent_skill_id
      FROM app.graph_skill_prerequisites e
      JOIN walk w ON e.prerequisite_skill_id = w.id
      WHERE e.owner_id = ${ownerId}
    )
    SELECT EXISTS (SELECT 1 FROM walk WHERE id = ${toId}::uuid) AS reachable
  `);
  return result.rows[0]?.["reachable"] === true;
}

/**
 * The learning-core mapping rule: a concept linked to a domain must already
 * have at least one active foundational skill (the elementary explain or
 * restate capability). Whether a skill really is an explanation is the
 * author's semantic responsibility; this is the structural floor.
 */
export async function conceptHasFoundationalSkill(
  tx: DbExecutor,
  ownerId: string,
  conceptId: string,
): Promise<boolean> {
  const result = await tx.execute(sql`
    SELECT EXISTS (
      SELECT 1
      FROM app.graph_concept_skills cs
      JOIN app.graph_skills s ON s.id = cs.skill_id AND s.owner_id = cs.owner_id
      WHERE cs.owner_id = ${ownerId}
        AND cs.concept_id = ${conceptId}
        AND s.depth = 'foundational'
        AND s.lifecycle = 'active'
    ) AS ok
  `);
  return result.rows[0]?.["ok"] === true;
}

/**
 * Owner-scoped existence check for a set of node ids, used by the addition.
 * Ids are compared case-insensitively (PostgreSQL uuid semantics): the
 * database returns canonical lowercase strings, and an id that reached this
 * layer in any other casing still names the same node.
 */
async function firstMissingId(
  tx: DbExecutor,
  table: "graph_domains" | "graph_concepts" | "graph_skills",
  ownerId: string,
  ids: readonly string[],
): Promise<string | null> {
  if (ids.length === 0) return null;
  const result = await tx.execute(sql`
    SELECT id FROM app.${sql.raw(table)}
    WHERE owner_id = ${ownerId} AND id = ANY(${sql.param([...ids])}::uuid[])
  `);
  const found = new Set(
    result.rows.map((row) => String(row["id"]).toLowerCase()),
  );
  for (const id of ids) {
    if (!found.has(id.toLowerCase())) return id;
  }
  return null;
}

export async function firstMissingDomain(
  tx: DbExecutor,
  ownerId: string,
  ids: readonly string[],
): Promise<string | null> {
  return firstMissingId(tx, "graph_domains", ownerId, ids);
}

export async function firstMissingConcept(
  tx: DbExecutor,
  ownerId: string,
  ids: readonly string[],
): Promise<string | null> {
  return firstMissingId(tx, "graph_concepts", ownerId, ids);
}

export async function firstMissingSkill(
  tx: DbExecutor,
  ownerId: string,
  ids: readonly string[],
): Promise<string | null> {
  return firstMissingId(tx, "graph_skills", ownerId, ids);
}

// ---------------------------------------------------------------------------
// Idempotency log
// ---------------------------------------------------------------------------

export type OperationClaim =
  | { status: "claimed" }
  | { status: "replay"; result: unknown }
  | { status: "conflict" };

/**
 * Claims one mutation identity. The INSERT's conflict arbitration serializes
 * concurrent operations with the same key: the second writer either sees the
 * first writer's settled row (same content -> replay) or a different
 * fingerprint (-> conflict). A claim that never settles disappears with its
 * rolled-back transaction, so only applied mutations are ever durable.
 */
export async function claimGraphOperation(
  tx: DbExecutor,
  ownerId: string,
  opKey: string,
  kind: string,
  fingerprint: string,
): Promise<OperationClaim> {
  const inserted = await tx.execute(sql`
    INSERT INTO app.graph_operations (owner_id, op_key, kind, fingerprint)
    VALUES (${ownerId}, ${opKey}, ${kind}, ${fingerprint})
    ON CONFLICT (owner_id, op_key) DO NOTHING
    RETURNING op_key
  `);
  if (inserted.rows.length > 0) return { status: "claimed" };
  const existing = await tx.execute(sql`
    SELECT fingerprint, outcome, result
    FROM app.graph_operations
    WHERE owner_id = ${ownerId} AND op_key = ${opKey}
    LIMIT 1
  `);
  const row = existing.rows[0];
  if (row === undefined || String(row["fingerprint"]) !== fingerprint) {
    return { status: "conflict" };
  }
  return { status: "replay", result: row["result"] };
}

export async function settleGraphOperation(
  tx: DbExecutor,
  ownerId: string,
  opKey: string,
  result: unknown,
): Promise<void> {
  await tx.execute(sql`
    UPDATE app.graph_operations
    SET outcome = 'applied', result = ${JSON.stringify(result ?? null)}::jsonb
    WHERE owner_id = ${ownerId} AND op_key = ${opKey}
  `);
}

// ---------------------------------------------------------------------------
// Listing, search and neighborhoods
// ---------------------------------------------------------------------------

/**
 * Opaque keyset cursor: (rank, norm, id) where rank is absent for listing, plus
 * an optional scope digest binding the cursor to the exact relation and source
 * it was issued for (P2.0-F2a). The scope never authorizes anything — the
 * owner still comes from the session principal and RLS — it only makes a
 * cursor replayed against a different collection a controlled rejection
 * instead of a silently wrong page.
 */
export interface GraphCursor {
  rank?: number;
  norm: string;
  id: string;
  scope?: string | undefined;
}

/** What the calling operation expects a cursor to look like. */
export type CursorExpectation =
  | {
      /** Listing cursors carry no rank. */
      mode: "listing";
      /** The largest normalized sort key the kind can store, in code points. */
      maxNorm: number;
      /**
       * P2.0-F2a: when set (learner-facing Atlas HTTP surface only), a cursor
       * carrying a scope must match this digest, and a scope-less cursor is
       * accepted only when `allowLegacyScope` is true (pre-F2a HTTP clients).
       * When unset (the native agent/Pi path), any scope field is ignored,
       * exactly as pre-F2a decodeCursor ignored unknown fields. Setting it
       * also selects the decoding surface's encoded-size bound in
       * decodeCursor: MAX_GRAPH_SCOPED_CURSOR_LENGTH here,
       * MAX_GRAPH_CURSOR_LENGTH when unset.
       */
      scope?: string | undefined;
      allowLegacyScope?: boolean | undefined;
    }
  | {
      /** Search cursors must carry a rank within the kind's range. */
      mode: "search";
      maxRank: number;
      /** The largest normalized sort key the kind can store, in code points. */
      maxNorm: number;
      /** Same surface rule as the listing variant above. */
      scope?: string | undefined;
      allowLegacyScope?: boolean | undefined;
    };

/** Matches the canonical (lowercase) uuid text form; inputs are lowercased first. */
const CANONICAL_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const SCOPE_DIGEST_RE = /^[0-9a-f]{64}$/;

/**
 * Deterministic scope digest for one cursor: sha256 over the canonical scope
 * string, so the encoded scoped cursor stays within
 * MAX_GRAPH_SCOPED_CURSOR_LENGTH no matter how long the scope (search text,
 * source id) is.
 */
export function cursorScopeDigest(scope: string): string {
  return createHash("sha256").update(scope, "utf8").digest("hex");
}

export function encodeCursor(cursor: GraphCursor, scope?: string): string {
  return Buffer.from(
    JSON.stringify(scope === undefined ? cursor : { ...cursor, scope }),
    "utf8",
  ).toString("base64url");
}

/**
 * Decodes and validates one incoming cursor against the calling operation's
 * expectation, before any SQL runs: encoded size within the decoding
 * surface's published contract bound, decodable structure, canonical-able
 * uuid id, norm within the kind's storage bound, and the expected pagination
 * mode (rank present for search and within the kind's rank range, absent for
 * listing). Any deviation returns null so the caller rejects with a
 * controlled 400 — a malformed cursor must never reach the database.
 */
export function decodeCursor(
  after: string,
  expectation: CursorExpectation,
): GraphCursor | null {
  // P2.0-F2a R5: the encoded-size bound follows the decoding surface, so the
  // server accepts every cursor it generates for that surface. The native
  // agent/Pi path (no expected scope) keeps the pre-F2a
  // MAX_GRAPH_CURSOR_LENGTH bound; the scoped Atlas HTTP surface (an expected
  // scope digest is set) accepts scoped cursors up to
  // MAX_GRAPH_SCOPED_CURSOR_LENGTH, which additionally covers the 64-hex
  // scope digest in the envelope. A legacy scope-less HTTP cursor is always
  // shorter and stays valid where legacy cursors are allowed.
  const maxCursorLength =
    expectation.scope === undefined
      ? MAX_GRAPH_CURSOR_LENGTH
      : MAX_GRAPH_SCOPED_CURSOR_LENGTH;
  if (after.length === 0 || after.length > maxCursorLength) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(after, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const value = parsed as Record<string, unknown>;
  if (
    typeof value["norm"] !== "string" ||
    typeof value["id"] !== "string" ||
    value["norm"].length === 0 ||
    value["id"].length === 0
  ) {
    return null;
  }
  if (
    value["rank"] !== undefined &&
    (typeof value["rank"] !== "number" || !Number.isInteger(value["rank"]))
  ) {
    return null;
  }
  if (expectation.mode === "listing" && value["rank"] !== undefined) {
    return null;
  }
  if (expectation.mode === "search") {
    if (value["rank"] === undefined) return null;
    if (value["rank"] < 0 || value["rank"] > expectation.maxRank) {
      return null;
    }
  }
  if (graphCharLength(value["norm"]) > expectation.maxNorm) return null;
  if (!isValidGraphText(value["norm"])) return null;
  if (!CANONICAL_UUID_RE.test(value["id"].toLowerCase())) return null;
  // P2.0-F2a scope check. When the calling operation sets an expected scope
  // (the learner-facing Atlas HTTP surface), a cursor carrying a scope
  // digest must match it (wrong-scope rejection), and a scope-less cursor is
  // a legacy pre-F2a artifact accepted only when `allowLegacyScope` is true.
  // When no scope is expected (the native agent/Pi path), a scope field is
  // ignored exactly as pre-F2a decodeCursor ignored unknown fields, so native
  // cursor encoding, decoding and continuation are unchanged.
  const rawScope = value["scope"];
  let scope: string | undefined;
  if (expectation.scope === undefined) {
    // Native agent/Pi path: the scope field is unknown and ignored, exactly
    // as pre-F2a decodeCursor ignored unknown fields.
  } else if (rawScope === undefined) {
    // Atlas HTTP path: a scope-less cursor is a legacy pre-F2a artifact,
    // accepted only when the mode allows legacy cursors.
    if (expectation.allowLegacyScope !== true) return null;
  } else {
    if (typeof rawScope !== "string" || !SCOPE_DIGEST_RE.test(rawScope)) {
      return null;
    }
    if (rawScope !== expectation.scope) return null;
    scope = rawScope;
  }
  const cursor: GraphCursor = {
    ...(value["rank"] === undefined ? {} : { rank: value["rank"] as number }),
    norm: value["norm"],
    id: value["id"].toLowerCase(),
  };
  if (scope !== undefined) cursor.scope = scope;
  return cursor;
}

/** Escapes LIKE wildcards so query text is matched literally. */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export interface Neighborhood<T> {
  items: T[];
  truncated: boolean;
}

async function capAt<T>(rows: T[], cap: number): Promise<Neighborhood<T>> {
  const truncated = rows.length > cap;
  return { items: truncated ? rows.slice(0, cap) : rows, truncated };
}

/**
 * One page of domains, ordered by (name_norm, id) with a keyset cursor. With
 * no parentId the page lists root domains; otherwise the children of one
 * domain. Both orderings use the same cursor shape.
 */
export async function listDomainPage(
  tx: DbExecutor,
  ownerId: string,
  query: {
    parentId: string | null;
    after: GraphCursor | null;
    limit: number;
    /** P2.0-F2a: optional scope digest bound into every issued cursor.
     * Absent on the native agent/Pi path, which keeps the legacy scope-less
     * cursor encoding exactly as pre-F2a. */
    scope?: string | undefined;
  },
): Promise<{ domains: GraphDomain[]; nextAfter: string | null }> {
  const afterNorm = query.after?.norm ?? null;
  const afterId = query.after?.id ?? null;
  const result = await tx.execute(sql`
    SELECT id, name, description, parent_id, lifecycle, created_at, updated_at,
           name_norm
    FROM app.graph_domains
    WHERE owner_id = ${ownerId}
      AND (
        ${query.parentId}::uuid IS NULL AND parent_id IS NULL
        OR parent_id = ${query.parentId}::uuid
      )
      AND (
        ${afterNorm}::text IS NULL
        OR (name_norm, id) > (${afterNorm}::text, ${afterId}::uuid)
      )
    ORDER BY name_norm, id
    LIMIT ${query.limit + 1}
  `);
  const rows = result.rows;
  const page = rows.slice(0, query.limit);
  const nextAfter =
    rows.length > query.limit && page.length > 0
      ? encodeCursor(
          {
            norm: String(page[page.length - 1]!["name_norm"]),
            id: String(page[page.length - 1]!["id"]),
          },
          query.scope,
        )
      : null;
  return { domains: page.map(mapDomain), nextAfter };
}

async function rankedPage(
  result: { rows: DomainRow[] },
  limit: number,
  scope: string | undefined,
): Promise<{ rows: DomainRow[]; nextAfter: string | null }> {
  const rows = result.rows;
  const page = rows.slice(0, limit);
  const nextAfter =
    rows.length > limit && page.length > 0
      ? encodeCursor(
          {
            rank: Number(page[page.length - 1]!["rank"]),
            norm: String(page[page.length - 1]!["norm_key"]),
            id: String(page[page.length - 1]!["id"]),
          },
          scope,
        )
      : null;
  return { rows: page, nextAfter };
}

/**
 * Search candidates for one node kind, bounded and stably ordered by
 * (match rank, name_norm/capability_norm, id). Domains match on name;
 * concepts on name and aliases; skills on capability, then criterion.
 */
export async function searchDomains(
  tx: DbExecutor,
  ownerId: string,
  query: {
    q: string;
    after: GraphCursor | null;
    limit: number;
    /** P2.0-F2a: optional scope digest bound into every issued cursor.
     * Absent on the native agent/Pi path, which keeps the legacy scope-less
     * cursor encoding exactly as pre-F2a. */
    scope?: string | undefined;
  },
): Promise<{ rows: DomainRow[]; nextAfter: string | null }> {
  const like = escapeLike(query.q);
  const prefix = `${like}%`;
  const contains = `%${like}%`;
  const afterRank = query.after?.rank ?? null;
  const afterNorm = query.after?.norm ?? null;
  const afterId = query.after?.id ?? null;
  const result = await tx.execute(sql`
    SELECT * FROM (
      SELECT ${DOMAIN_COLUMNS}, name_norm AS norm_key,
        CASE WHEN name_norm = ${query.q} THEN 0
             WHEN name_norm LIKE ${prefix} THEN 1
             WHEN name_norm LIKE ${contains} THEN 2
        END AS rank
      FROM app.graph_domains
      WHERE owner_id = ${ownerId}
    ) ranked
    WHERE rank IS NOT NULL
      AND (
        ${afterRank}::int IS NULL
        OR (rank, norm_key, id) > (${afterRank}::int, ${afterNorm}::text, ${afterId}::uuid)
      )
    ORDER BY rank, norm_key, id
    LIMIT ${query.limit + 1}
  `);
  return rankedPage(result, query.limit, query.scope);
}

export async function searchConcepts(
  tx: DbExecutor,
  ownerId: string,
  query: {
    q: string;
    after: GraphCursor | null;
    limit: number;
    /** P2.0-F2a: optional scope digest bound into every issued cursor.
     * Absent on the native agent/Pi path, which keeps the legacy scope-less
     * cursor encoding exactly as pre-F2a. */
    scope?: string | undefined;
  },
): Promise<{ rows: DomainRow[]; nextAfter: string | null }> {
  const like = escapeLike(query.q);
  const prefix = `${like}%`;
  const contains = `%${like}%`;
  const afterRank = query.after?.rank ?? null;
  const afterNorm = query.after?.norm ?? null;
  const afterId = query.after?.id ?? null;
  const result = await tx.execute(sql`
    SELECT * FROM (
      SELECT ${CONCEPT_COLUMNS}, name_norm AS norm_key,
        CASE WHEN name_norm = ${query.q} THEN 0
             WHEN EXISTS (SELECT 1 FROM unnest(aliases_norm) a WHERE a = ${query.q}) THEN 1
             WHEN name_norm LIKE ${prefix}
                  OR EXISTS (SELECT 1 FROM unnest(aliases_norm) a WHERE a LIKE ${prefix}) THEN 2
             WHEN name_norm LIKE ${contains}
                  OR EXISTS (SELECT 1 FROM unnest(aliases_norm) a WHERE a LIKE ${contains}) THEN 3
        END AS rank
      FROM app.graph_concepts
      WHERE owner_id = ${ownerId}
    ) ranked
    WHERE rank IS NOT NULL
      AND (
        ${afterRank}::int IS NULL
        OR (rank, norm_key, id) > (${afterRank}::int, ${afterNorm}::text, ${afterId}::uuid)
      )
    ORDER BY rank, norm_key, id
    LIMIT ${query.limit + 1}
  `);
  return rankedPage(result, query.limit, query.scope);
}

export async function searchSkills(
  tx: DbExecutor,
  ownerId: string,
  query: {
    q: string;
    after: GraphCursor | null;
    limit: number;
    /** P2.0-F2a: optional scope digest bound into every issued cursor.
     * Absent on the native agent/Pi path, which keeps the legacy scope-less
     * cursor encoding exactly as pre-F2a. */
    scope?: string | undefined;
  },
): Promise<{ rows: DomainRow[]; nextAfter: string | null }> {
  const like = escapeLike(query.q);
  const prefix = `${like}%`;
  const contains = `%${like}%`;
  const afterRank = query.after?.rank ?? null;
  const afterNorm = query.after?.norm ?? null;
  const afterId = query.after?.id ?? null;
  const result = await tx.execute(sql`
    SELECT * FROM (
      SELECT ${SKILL_COLUMNS}, capability_norm AS norm_key,
        CASE WHEN capability_norm = ${query.q} THEN 0
             WHEN capability_norm LIKE ${prefix} THEN 1
             WHEN capability_norm LIKE ${contains} THEN 2
             WHEN criterion_norm LIKE ${contains} THEN 3
        END AS rank
      FROM app.graph_skills
      WHERE owner_id = ${ownerId}
    ) ranked
    WHERE rank IS NOT NULL
      AND (
        ${afterRank}::int IS NULL
        OR (rank, norm_key, id) > (${afterRank}::int, ${afterNorm}::text, ${afterId}::uuid)
      )
    ORDER BY rank, norm_key, id
    LIMIT ${query.limit + 1}
  `);
  return rankedPage(result, query.limit, query.scope);
}

// ---------------------------------------------------------------------------
// Local graph neighborhoods (bounded sections of one node's detail view)
// ---------------------------------------------------------------------------

export async function childDomainsOf(
  tx: DbExecutor,
  ownerId: string,
  domainId: string,
): Promise<Neighborhood<GraphDomain>> {
  const result = await tx.execute(sql`
    SELECT ${DOMAIN_COLUMNS} FROM app.graph_domains
    WHERE owner_id = ${ownerId} AND parent_id = ${domainId}
    ORDER BY name_norm, id
    LIMIT ${MAX_GRAPH_NEIGHBORHOOD_SIZE + 1}
  `);
  return capAt(result.rows.map(mapDomain), MAX_GRAPH_NEIGHBORHOOD_SIZE);
}

export async function conceptsOfDomain(
  tx: DbExecutor,
  ownerId: string,
  domainId: string,
): Promise<Neighborhood<GraphConcept>> {
  const result = await tx.execute(sql`
    SELECT c.id, c.name, c.definition, c.aliases, c.lifecycle,
           c.created_at, c.updated_at
    FROM app.graph_domain_concepts m
    JOIN app.graph_concepts c ON (c.id, c.owner_id) = (m.concept_id, m.owner_id)
    WHERE m.owner_id = ${ownerId} AND m.domain_id = ${domainId}
    ORDER BY c.name_norm, c.id
    LIMIT ${MAX_GRAPH_NEIGHBORHOOD_SIZE + 1}
  `);
  return capAt(result.rows.map(mapConcept), MAX_GRAPH_NEIGHBORHOOD_SIZE);
}

export async function domainsOfConcept(
  tx: DbExecutor,
  ownerId: string,
  conceptId: string,
): Promise<Neighborhood<GraphDomain>> {
  const result = await tx.execute(sql`
    SELECT d.id, d.name, d.description, d.parent_id, d.lifecycle,
           d.created_at, d.updated_at
    FROM app.graph_domain_concepts m
    JOIN app.graph_domains d ON (d.id, d.owner_id) = (m.domain_id, m.owner_id)
    WHERE m.owner_id = ${ownerId} AND m.concept_id = ${conceptId}
    ORDER BY d.name_norm, d.id
    LIMIT ${MAX_GRAPH_NEIGHBORHOOD_SIZE + 1}
  `);
  return capAt(result.rows.map(mapDomain), MAX_GRAPH_NEIGHBORHOOD_SIZE);
}

export async function skillsOfConcept(
  tx: DbExecutor,
  ownerId: string,
  conceptId: string,
): Promise<Neighborhood<GraphSkill>> {
  const result = await tx.execute(sql`
    SELECT s.id, s.capability, s.criterion, s.depth, s.lifecycle,
           s.created_at, s.updated_at
    FROM app.graph_concept_skills m
    JOIN app.graph_skills s ON (s.id, s.owner_id) = (m.skill_id, m.owner_id)
    WHERE m.owner_id = ${ownerId} AND m.concept_id = ${conceptId}
    ORDER BY s.capability_norm, s.id
    LIMIT ${MAX_GRAPH_NEIGHBORHOOD_SIZE + 1}
  `);
  return capAt(result.rows.map(mapSkill), MAX_GRAPH_NEIGHBORHOOD_SIZE);
}

export async function conceptsOfSkill(
  tx: DbExecutor,
  ownerId: string,
  skillId: string,
): Promise<Neighborhood<GraphConcept>> {
  const result = await tx.execute(sql`
    SELECT c.id, c.name, c.definition, c.aliases, c.lifecycle,
           c.created_at, c.updated_at
    FROM app.graph_concept_skills m
    JOIN app.graph_concepts c ON (c.id, c.owner_id) = (m.concept_id, m.owner_id)
    WHERE m.owner_id = ${ownerId} AND m.skill_id = ${skillId}
    ORDER BY c.name_norm, c.id
    LIMIT ${MAX_GRAPH_NEIGHBORHOOD_SIZE + 1}
  `);
  return capAt(result.rows.map(mapConcept), MAX_GRAPH_NEIGHBORHOOD_SIZE);
}

/** Skill-shaped neighbor rows for prerequisite sections (id, capability, depth). */
export async function prerequisiteSkillsOf(
  tx: DbExecutor,
  ownerId: string,
  skillId: string,
): Promise<Neighborhood<DomainRow>> {
  const result = await tx.execute(sql`
    SELECT s.id, s.capability, s.depth FROM app.graph_skill_prerequisites e
    JOIN app.graph_skills s
      ON (s.id, s.owner_id) = (e.prerequisite_skill_id, e.owner_id)
    WHERE e.owner_id = ${ownerId} AND e.dependent_skill_id = ${skillId}
    ORDER BY s.capability_norm, s.id
    LIMIT ${MAX_GRAPH_NEIGHBORHOOD_SIZE + 1}
  `);
  return capAt(result.rows, MAX_GRAPH_NEIGHBORHOOD_SIZE);
}

export async function dependentSkillsOf(
  tx: DbExecutor,
  ownerId: string,
  skillId: string,
): Promise<Neighborhood<DomainRow>> {
  const result = await tx.execute(sql`
    SELECT s.id, s.capability, s.depth FROM app.graph_skill_prerequisites e
    JOIN app.graph_skills s
      ON (s.id, s.owner_id) = (e.dependent_skill_id, e.owner_id)
    WHERE e.owner_id = ${ownerId} AND e.prerequisite_skill_id = ${skillId}
    ORDER BY s.capability_norm, s.id
    LIMIT ${MAX_GRAPH_NEIGHBORHOOD_SIZE + 1}
  `);
  return capAt(result.rows, MAX_GRAPH_NEIGHBORHOOD_SIZE);
}

/** The other end of every association touching one concept, with its name. */
export async function associationsOfConcept(
  tx: DbExecutor,
  ownerId: string,
  conceptId: string,
): Promise<Neighborhood<{ conceptId: string; name: string }>> {
  const result = await tx.execute(sql`
    SELECT other.id, other.name FROM app.graph_concept_associations assoc
    JOIN app.graph_concepts other
      ON other.owner_id = assoc.owner_id
     AND other.id = CASE WHEN assoc.concept_a_id = ${conceptId}
                         THEN assoc.concept_b_id ELSE assoc.concept_a_id END
    WHERE assoc.owner_id = ${ownerId}
      AND (assoc.concept_a_id = ${conceptId} OR assoc.concept_b_id = ${conceptId})
    ORDER BY other.name_norm, other.id
    LIMIT ${MAX_GRAPH_NEIGHBORHOOD_SIZE + 1}
  `);
  return capAt(
    result.rows.map((row) => ({
      conceptId: String(row["id"]),
      name: String(row["name"]),
    })),
    MAX_GRAPH_NEIGHBORHOOD_SIZE,
  );
}

export type GraphNeighborRelation =
  | "domain_children"
  | "domain_concepts"
  | "concept_domains"
  | "concept_skills"
  | "concept_associations"
  | "skill_concepts"
  | "skill_prerequisites"
  | "skill_dependents";

/**
 * One deterministic page of one-hop neighbors of one owned node, ordered by
 * the canonical (name_norm | capability_norm, id) key with a keyset cursor.
 * The page is scoped by the source node (`sourceId`): every statement
 * filters on it, so no page ever scans another node's adjacency. The SQL
 * LIMIT bounds the rows the statement RETURNS to limit + 1; the rows the
 * planner examines are bounded by this source's own adjacency fanout (the
 * join starts from the relation rows keyed by sourceId), never by another
 * source's. `sourceId` must be one of this owner's existing nodes (validated
 * by the caller, so a stale or foreign source is rejected before any page
 * SQL runs). Rows carry a `norm_key` alias that encodes the next cursor.
 */
export async function listNeighborPage(
  tx: DbExecutor,
  ownerId: string,
  query: {
    kind: GraphNeighborRelation;
    sourceId: string;
    after: GraphCursor | null;
    limit: number;
    /** P2.0-F2a: optional scope digest bound into every issued cursor.
     * Absent on the native agent/Pi path, which keeps the legacy scope-less
     * cursor encoding exactly as pre-F2a. */
    scope?: string | undefined;
  },
): Promise<{ rows: DomainRow[]; nextAfter: string | null }> {
  const afterNorm = query.after?.norm ?? null;
  const afterId = query.after?.id ?? null;
  switch (query.kind) {
    case "domain_children": {
      const result = await tx.execute(sql`
        SELECT id, name, description, parent_id, lifecycle, created_at, updated_at,
               name_norm AS norm_key
        FROM app.graph_domains
        WHERE owner_id = ${ownerId} AND parent_id = ${query.sourceId}
          AND (${afterNorm}::text IS NULL
               OR (name_norm, id) > (${afterNorm}::text, ${afterId}::uuid))
        ORDER BY name_norm, id
        LIMIT ${query.limit + 1}
      `);
      return keysetPage(result, query.limit, query.scope);
    }
    case "domain_concepts": {
      const result = await tx.execute(sql`
        SELECT c.id, c.name, c.definition, c.aliases, c.lifecycle,
               c.created_at, c.updated_at, c.name_norm AS norm_key
        FROM app.graph_domain_concepts m
        JOIN app.graph_concepts c ON (c.id, c.owner_id) = (m.concept_id, m.owner_id)
        WHERE m.owner_id = ${ownerId} AND m.domain_id = ${query.sourceId}
          AND (${afterNorm}::text IS NULL
               OR (c.name_norm, c.id) > (${afterNorm}::text, ${afterId}::uuid))
        ORDER BY c.name_norm, c.id
        LIMIT ${query.limit + 1}
      `);
      return keysetPage(result, query.limit, query.scope);
    }
    case "concept_domains": {
      const result = await tx.execute(sql`
        SELECT d.id, d.name, d.description, d.parent_id, d.lifecycle,
               d.created_at, d.updated_at, d.name_norm AS norm_key
        FROM app.graph_domain_concepts m
        JOIN app.graph_domains d ON (d.id, d.owner_id) = (m.domain_id, m.owner_id)
        WHERE m.owner_id = ${ownerId} AND m.concept_id = ${query.sourceId}
          AND (${afterNorm}::text IS NULL
               OR (d.name_norm, d.id) > (${afterNorm}::text, ${afterId}::uuid))
        ORDER BY d.name_norm, d.id
        LIMIT ${query.limit + 1}
      `);
      return keysetPage(result, query.limit, query.scope);
    }
    case "concept_skills": {
      const result = await tx.execute(sql`
        SELECT s.id, s.capability, s.criterion, s.depth, s.lifecycle,
               s.created_at, s.updated_at, s.capability_norm AS norm_key
        FROM app.graph_concept_skills m
        JOIN app.graph_skills s ON (s.id, s.owner_id) = (m.skill_id, m.owner_id)
        WHERE m.owner_id = ${ownerId} AND m.concept_id = ${query.sourceId}
          AND (${afterNorm}::text IS NULL
               OR (s.capability_norm, s.id) > (${afterNorm}::text, ${afterId}::uuid))
        ORDER BY s.capability_norm, s.id
        LIMIT ${query.limit + 1}
      `);
      return keysetPage(result, query.limit, query.scope);
    }
    case "skill_concepts": {
      const result = await tx.execute(sql`
        SELECT c.id, c.name, c.definition, c.aliases, c.lifecycle,
               c.created_at, c.updated_at, c.name_norm AS norm_key
        FROM app.graph_concept_skills m
        JOIN app.graph_concepts c ON (c.id, c.owner_id) = (m.concept_id, m.owner_id)
        WHERE m.owner_id = ${ownerId} AND m.skill_id = ${query.sourceId}
          AND (${afterNorm}::text IS NULL
               OR (c.name_norm, c.id) > (${afterNorm}::text, ${afterId}::uuid))
        ORDER BY c.name_norm, c.id
        LIMIT ${query.limit + 1}
      `);
      return keysetPage(result, query.limit, query.scope);
    }
    case "concept_associations": {
      const result = await tx.execute(sql`
        SELECT other.id, other.name, other.name_norm AS norm_key
        FROM app.graph_concept_associations assoc
        JOIN app.graph_concepts other
          ON other.owner_id = assoc.owner_id
         AND other.id = CASE WHEN assoc.concept_a_id = ${query.sourceId}
                             THEN assoc.concept_b_id ELSE assoc.concept_a_id END
        WHERE assoc.owner_id = ${ownerId}
          AND (assoc.concept_a_id = ${query.sourceId}
               OR assoc.concept_b_id = ${query.sourceId})
          AND (${afterNorm}::text IS NULL
               OR (other.name_norm, other.id) > (${afterNorm}::text, ${afterId}::uuid))
        ORDER BY other.name_norm, other.id
        LIMIT ${query.limit + 1}
      `);
      return keysetPage(result, query.limit, query.scope);
    }
    case "skill_prerequisites": {
      const result = await tx.execute(sql`
        SELECT s.id, s.capability, s.depth, s.capability_norm AS norm_key
        FROM app.graph_skill_prerequisites e
        JOIN app.graph_skills s
          ON (s.id, s.owner_id) = (e.prerequisite_skill_id, e.owner_id)
        WHERE e.owner_id = ${ownerId} AND e.dependent_skill_id = ${query.sourceId}
          AND (${afterNorm}::text IS NULL
               OR (s.capability_norm, s.id) > (${afterNorm}::text, ${afterId}::uuid))
        ORDER BY s.capability_norm, s.id
        LIMIT ${query.limit + 1}
      `);
      return keysetPage(result, query.limit, query.scope);
    }
    case "skill_dependents": {
      const result = await tx.execute(sql`
        SELECT s.id, s.capability, s.depth, s.capability_norm AS norm_key
        FROM app.graph_skill_prerequisites e
        JOIN app.graph_skills s
          ON (s.id, s.owner_id) = (e.dependent_skill_id, e.owner_id)
        WHERE e.owner_id = ${ownerId} AND e.prerequisite_skill_id = ${query.sourceId}
          AND (${afterNorm}::text IS NULL
               OR (s.capability_norm, s.id) > (${afterNorm}::text, ${afterId}::uuid))
        ORDER BY s.capability_norm, s.id
        LIMIT ${query.limit + 1}
      `);
      return keysetPage(result, query.limit, query.scope);
    }
  }
}

/**
 * Slices a limit + 1 row result into a page and encodes the next keyset
 * cursor from the last row's normalized key and id, or null when the page
 * is short. Rows must carry the sort columns as (norm_key, id).
 */
async function keysetPage(
  result: { rows: DomainRow[] },
  limit: number,
  scope: string | undefined,
): Promise<{ rows: DomainRow[]; nextAfter: string | null }> {
  const page = result.rows.slice(0, limit);
  const nextAfter =
    result.rows.length > limit && page.length > 0
      ? encodeCursor(
          {
            norm: String(page[page.length - 1]!["norm_key"]),
            id: String(page[page.length - 1]!["id"]),
          },
          scope,
        )
      : null;
  return { rows: page, nextAfter };
}

// ---------------------------------------------------------------------------
// Direct membership verification (P2.0-F2a contextual breadcrumbs)
// ---------------------------------------------------------------------------

/**
 * P2.0-F2a: one indexed EXISTS probe per direct relationship, used to verify a
 * contextual breadcrumb before it is shown. Each probe hits the relation
 * table's primary key (or the node primary key for the parent check), so it
 * is a single-row index lookup — never a page scan — and it runs under the
 * caller's owner filter plus FORCE RLS, so a foreign or nonexistent target id
 * simply yields false without revealing whether that id exists for another
 * learner.
 */
export async function domainHasParent(
  tx: DbExecutor,
  ownerId: string,
  domainId: string,
  parentId: string,
): Promise<boolean> {
  const result = await tx.execute(sql`
    SELECT EXISTS (
      SELECT 1 FROM app.graph_domains
      WHERE owner_id = ${ownerId} AND id = ${domainId} AND parent_id = ${parentId}
    ) AS present
  `);
  return result.rows[0]?.["present"] === true;
}

export async function domainHasConcept(
  tx: DbExecutor,
  ownerId: string,
  domainId: string,
  conceptId: string,
): Promise<boolean> {
  const result = await tx.execute(sql`
    SELECT EXISTS (
      SELECT 1 FROM app.graph_domain_concepts
      WHERE owner_id = ${ownerId} AND domain_id = ${domainId} AND concept_id = ${conceptId}
    ) AS present
  `);
  return result.rows[0]?.["present"] === true;
}

export async function conceptHasSkill(
  tx: DbExecutor,
  ownerId: string,
  conceptId: string,
  skillId: string,
): Promise<boolean> {
  const result = await tx.execute(sql`
    SELECT EXISTS (
      SELECT 1 FROM app.graph_concept_skills
      WHERE owner_id = ${ownerId} AND concept_id = ${conceptId} AND skill_id = ${skillId}
    ) AS present
  `);
  return result.rows[0]?.["present"] === true;
}
