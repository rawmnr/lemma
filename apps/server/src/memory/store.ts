import { sql } from "drizzle-orm";
import {
  MAX_MEMORY_CURSOR_LENGTH,
  memoryRevisionMetaSchema,
  memoryRevisionSchema,
  type MemoryDocumentKind,
  type MemoryRevision,
  type MemoryRevisionMeta,
  type MemoryRevisionOrigin,
} from "@lemma/contracts";
import type { AppDb } from "../db/pool.js";
import type { DbExecutor } from "../db/principal.js";

/**
 * Persistence and queries for the personal memory foundation. Every
 * function runs inside a caller-provided transaction (`withPrincipal`) and
 * is owner-scoped by construction; the migration's FORCE RLS re-checks
 * ownership at the row level.
 *
 * Invariants live in the reviewed migration 0015: one append-only table
 * `app.personal_memory_revisions` keyed by (owner_id, kind, revision), the
 * two document kinds, the two origins, the agent→USER.md-only plus
 * source-run coupling CHECKs, the composite run foreign key and the
 * per-kind content bounds. This module only reads and appends through
 * them; all admission rules live in memory-service.ts.
 */

export interface MemoryRepo {
  db: AppDb;
}

export type RevisionRow = Record<string, unknown>;

function toIso(value: unknown): string {
  return (
    value instanceof Date ? value : new Date(String(value))
  ).toISOString();
}

const REVISION_COLUMNS = sql`
  owner_id, kind, revision, content, origin, rationale, source_run_id, created_at
`;

/**
 * Metadata columns only — the history listing never selects the Markdown
 * body, so its page query stays metadata-only at the database.
 */
const REVISION_META_COLUMNS = sql`
  owner_id, kind, revision, origin, rationale, source_run_id, created_at
`;

export function mapRevision(row: RevisionRow): MemoryRevision {
  return memoryRevisionSchema.parse({
    kind: String(row["kind"]),
    revision: Number(row["revision"]),
    content: String(row["content"]),
    origin: String(row["origin"]),
    rationale: row["rationale"] === null ? null : String(row["rationale"]),
    sourceRunId:
      row["source_run_id"] === null ? null : String(row["source_run_id"]),
    createdAt: toIso(row["created_at"]),
  });
}

/** One revision's history metadata: everything except the Markdown body. */
export function mapRevisionMeta(row: RevisionRow): MemoryRevisionMeta {
  return memoryRevisionMetaSchema.parse({
    kind: String(row["kind"]),
    revision: Number(row["revision"]),
    origin: String(row["origin"]) as MemoryRevisionOrigin,
    rationale: row["rationale"] === null ? null : String(row["rationale"]),
    sourceRunId:
      row["source_run_id"] === null ? null : String(row["source_run_id"]),
    createdAt: toIso(row["created_at"]),
  });
}

/** The latest committed revision of one document, or null at revision 0. */
export async function findLatestRevision(
  tx: DbExecutor,
  ownerId: string,
  kind: MemoryDocumentKind,
): Promise<MemoryRevision | null> {
  const result = await tx.execute(sql`
    SELECT ${REVISION_COLUMNS} FROM app.personal_memory_revisions
    WHERE owner_id = ${ownerId} AND kind = ${kind}
    ORDER BY revision DESC
    LIMIT 1
  `);
  return result.rows[0] === undefined ? null : mapRevision(result.rows[0]!);
}

/** One explicit revision identity, or null when it was never committed. */
export async function findRevision(
  tx: DbExecutor,
  ownerId: string,
  kind: MemoryDocumentKind,
  revision: number,
): Promise<MemoryRevision | null> {
  const result = await tx.execute(sql`
    SELECT ${REVISION_COLUMNS} FROM app.personal_memory_revisions
    WHERE owner_id = ${ownerId} AND kind = ${kind} AND revision = ${revision}
    LIMIT 1
  `);
  return result.rows[0] === undefined ? null : mapRevision(result.rows[0]!);
}

/**
 * Both current documents in one statement, from one consistent snapshot:
 * DISTINCT ON keeps the latest revision per kind.
 */
export async function findLatestRevisions(
  tx: DbExecutor,
  ownerId: string,
): Promise<{ user: MemoryRevision | null; soul: MemoryRevision | null }> {
  const result = await tx.execute(sql`
    SELECT DISTINCT ON (kind) ${REVISION_COLUMNS}
    FROM app.personal_memory_revisions
    WHERE owner_id = ${ownerId}
    ORDER BY kind, revision DESC
  `);
  const found = new Map<string, MemoryRevision>();
  for (const row of result.rows) {
    found.set(String(row["kind"]), mapRevision(row));
  }
  return {
    user: found.get("user") ?? null,
    soul: found.get("soul") ?? null,
  };
}

export interface InsertRevisionInput {
  ownerId: string;
  kind: MemoryDocumentKind;
  revision: number;
  content: string;
  origin: MemoryRevisionOrigin;
  rationale: string | null;
  sourceRunId: string | null;
}

/** Appends one committed revision; the table is never updated or deleted. */
export async function insertRevision(
  tx: DbExecutor,
  input: InsertRevisionInput,
): Promise<MemoryRevision> {
  const result = await tx.execute(sql`
    INSERT INTO app.personal_memory_revisions
      (owner_id, kind, revision, content, origin, rationale, source_run_id)
    VALUES (${input.ownerId}, ${input.kind}, ${input.revision}, ${input.content},
            ${input.origin}, ${input.rationale}, ${input.sourceRunId})
    RETURNING ${REVISION_COLUMNS}
  `);
  return mapRevision(result.rows[0]!);
}

// ---------------------------------------------------------------------------
// Revision history (newest first, keyset pagination over the revision number)
// ---------------------------------------------------------------------------

export interface HistoryCursor {
  revision: number;
}

export function encodeHistoryCursor(cursor: HistoryCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

/**
 * Decodes one incoming history cursor before any SQL runs: bounded size,
 * decodable shape, positive revision within int4 range. Any deviation
 * returns null so the caller rejects with a controlled 400.
 */
export function decodeHistoryCursor(after: string): HistoryCursor | null {
  if (after.length === 0 || after.length > MAX_MEMORY_CURSOR_LENGTH) {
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
    typeof value["revision"] !== "number" ||
    !Number.isInteger(value["revision"])
  ) {
    return null;
  }
  if (value["revision"] < 1 || value["revision"] > 2_147_483_647) return null;
  return { revision: value["revision"] };
}

/**
 * One metadata-only page of a document's revision history, newest first.
 * The listing never returns historical Markdown bodies; full content is
 * retrieved by its explicit revision identity.
 */
export async function listRevisionPage(
  tx: DbExecutor,
  ownerId: string,
  kind: MemoryDocumentKind,
  query: { before: HistoryCursor | null; limit: number },
): Promise<{ revisions: MemoryRevisionMeta[]; nextAfter: string | null }> {
  const beforeRevision = query.before === null ? null : query.before.revision;
  const result = await tx.execute(sql`
    SELECT ${REVISION_META_COLUMNS} FROM app.personal_memory_revisions
    WHERE owner_id = ${ownerId} AND kind = ${kind}
      AND (${beforeRevision}::int IS NULL OR revision < ${beforeRevision}::int)
    ORDER BY revision DESC
    LIMIT ${query.limit + 1}
  `);
  const rows = result.rows;
  const page = rows.slice(0, query.limit);
  const nextAfter =
    rows.length > query.limit && page.length > 0
      ? encodeHistoryCursor({
          revision: Number(page[page.length - 1]!["revision"]),
        })
      : null;
  return { revisions: page.map(mapRevisionMeta), nextAfter };
}
