import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { z } from "zod";
import {
  agentDocumentBlockResultSchema,
  MAX_AGENT_READ_RESULT_BYTES,
  agentReadDocumentInputSchema,
  agentReadDocumentResultSchema,
  agentSearchLibraryInputSchema,
  agentSearchLibraryItemSchema,
  agentSearchLibraryResultSchema,
  type AgentReadDocumentResult,
  type AgentSearchLibraryResult,
} from "@lemma/contracts";
import {
  withPrincipal,
  type DbExecutor,
  type Principal,
} from "../db/principal.js";
import { ApiError } from "../http/errors.js";
import { serializedAgentReadResultBytes } from "../agent-read/serialized-result.js";
import type { DocumentRepo } from "./documents.js";

/**
 * D2-A agent reads over immutable publications: library discovery and
 * canonical block reads. Transport-free: the parent owns HTTP, validation
 * and authorization; these functions own the domain read with
 * owner-scoped SQL plus FORCE RLS. Reads run on the connection default
 * (READ COMMITTED) in an explicit read-only transaction.
 *
 * Result budget: every serialized result is at most
 * MAX_AGENT_READ_RESULT_BYTES bytes including the continuation. Pages include only
 * complete blocks; an individual block that alone would overflow the budget
 * is returned as an explicit oversized descriptor (content omitted whole,
 * never split). Sizes are measured on the exact serialized JSON, not
 * estimated.
 */

const PUBLISHED_AT_SQL = `to_char(r.published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * `<publishedAt>|<documentId>` where publishedAt is exactly the value
 * rendered by PUBLISHED_AT_SQL (6 fractional digits). Re-parsed with
 * `::timestamptz` in the keyset predicate, so the position round-trips
 * without precision loss.
 */
const CURSOR_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{6})Z\|([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\|([0-9a-f]{64})$/i;

function searchScopeHash(ownerId: string, query: string): string {
  return createHash("sha256")
    .update(ownerId)
    .update("\0")
    .update(query)
    .digest("hex");
}

function parseSearchCursor(
  cursor: string,
  ownerId: string,
  query: string,
): { at: string; documentId: string } {
  const match = CURSOR_RE.exec(cursor);
  if (!match) {
    throw new ApiError(400, "INVALID_CURSOR", "Malformed library cursor.");
  }
  const y = Number(match[1]);
  const mo = Number(match[2]);
  const d = Number(match[3]);
  const h = Number(match[4]);
  const mi = Number(match[5]);
  const s = Number(match[6]);
  const documentId = match[8]!;
  const scopeHash = match[9]!;
  if (
    !UUID_RE.test(documentId) ||
    scopeHash !== searchScopeHash(ownerId, query)
  ) {
    throw new ApiError(400, "INVALID_CURSOR", "Malformed library cursor.");
  }
  const date = new Date(
    Date.UTC(y, mo - 1, d, h, mi, s, Math.floor(Number(match[7]) / 1000)),
  );
  const valid =
    date.getUTCFullYear() === y &&
    date.getUTCMonth() === mo - 1 &&
    date.getUTCDate() === d &&
    date.getUTCHours() === h &&
    date.getUTCMinutes() === mi &&
    date.getUTCSeconds() === s;
  if (!valid) {
    throw new ApiError(400, "INVALID_CURSOR", "Malformed library cursor.");
  }
  const at = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}.${match[7]}Z`;
  return { at, documentId };
}

type SearchLibraryInput = z.infer<typeof agentSearchLibraryInputSchema>;
type ReadDocumentInput = z.infer<typeof agentReadDocumentInputSchema>;

/**
 * Metadata search over the published library: literal case-insensitive
 * match on title or summary (ILIKE with wildcards escaped), newest first.
 * Keyset continuation on (published_at, id) with the exact PG timestamp; the
 * cursor carries a hash of the owner and literal query scope plus the
 * position; the position is validated against the owner's matching rows.
 */
export async function searchPublishedLibrary(
  repo: DocumentRepo,
  principal: Principal,
  input: SearchLibraryInput,
): Promise<AgentSearchLibraryResult> {
  const cursor =
    input.cursor === undefined
      ? null
      : parseSearchCursor(input.cursor, principal.id, input.q);
  const pattern =
    input.q === ""
      ? null
      : `%${input.q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
  return withPrincipal(
    repo.db,
    principal,
    async (tx) => {
      if (cursor !== null) {
        const position = await tx.execute(sql`
          SELECT 1
          FROM app.documents d
          JOIN app.document_revisions r
            ON r.document_id = d.id AND r.owner_id = d.owner_id
          WHERE d.owner_id = ${principal.id}
            AND d.id = ${cursor.documentId}
            AND r.published_at = ${cursor.at}::timestamptz
            ${pattern === null ? sql`` : sql`AND (r.ast->>'title' ILIKE ${pattern} ESCAPE '\\' OR r.ast->>'summary' ILIKE ${pattern} ESCAPE '\\')`}
          LIMIT 1
        `);
        if (position.rows.length === 0) {
          throw new ApiError(
            400,
            "INVALID_CURSOR",
            "Library cursor is out of scope.",
          );
        }
      }
      const result = await tx.execute(sql`
        SELECT d.id,
               r.id AS revision_id,
               ${sql.raw(PUBLISHED_AT_SQL)} AS published_at,
               r.ast->>'title' AS title,
               r.ast->>'summary' AS summary
        FROM app.documents d
        JOIN app.document_revisions r
          ON r.document_id = d.id AND r.owner_id = d.owner_id
        WHERE d.owner_id = ${principal.id}
          ${pattern === null ? sql`` : sql`AND (r.ast->>'title' ILIKE ${pattern} ESCAPE '\\' OR r.ast->>'summary' ILIKE ${pattern} ESCAPE '\\')`}
          ${cursor === null ? sql`` : sql`AND (r.published_at, d.id) < (${cursor.at}::timestamptz, ${cursor.documentId}::uuid)`}
        ORDER BY r.published_at DESC, d.id DESC
        LIMIT ${input.limit + 1}
      `);
      const items = [];
      let next: string | null = null;
      for (let index = 0; index < result.rows.length; index++) {
        if (items.length >= input.limit) break;
        const row = result.rows[index]!;
        const item = agentSearchLibraryItemSchema.parse({
          id: String(row["id"]),
          revisionId: String(row["revision_id"]),
          publishedAt: String(row["published_at"]),
          title: String(row["title"]),
          summary: String(row["summary"]),
        });
        const continues = index < result.rows.length - 1;
        const itemCursor = continues
          ? `${item.publishedAt}|${item.id}|${searchScopeHash(principal.id, input.q)}`
          : null;
        const candidate = { items: [...items, item], next: itemCursor };
        if (
          serializedAgentReadResultBytes(candidate) >
          MAX_AGENT_READ_RESULT_BYTES
        ) {
          if (items.length === 0) {
            throw new ApiError(
              413,
              "RESULT_TOO_LARGE",
              "Library item exceeds the serialized output limit.",
            );
          }
          break;
        }
        items.push(item);
        next = itemCursor;
      }
      return agentSearchLibraryResultSchema.parse({ items, next });
    },
    { accessMode: "read only" },
  );
}

interface RevisionMeta {
  id: string;
  revisionId: string;
  publishedAt: string;
  title: string;
  summary: string;
  blockCount: number;
}

async function fetchRevisionMeta(
  tx: DbExecutor,
  principalId: string,
  documentId: string,
  revisionId: string | undefined,
): Promise<RevisionMeta | null> {
  const result = await tx.execute(sql`
    SELECT d.id,
           r.id AS revision_id,
           ${sql.raw(PUBLISHED_AT_SQL)} AS published_at,
           r.ast->>'title' AS title,
           r.ast->>'summary' AS summary,
           jsonb_array_length(r.ast->'blocks') AS block_count
    FROM app.documents d
    JOIN app.document_revisions r
      ON r.document_id = d.id AND r.owner_id = d.owner_id
    WHERE d.id = ${documentId} AND d.owner_id = ${principalId}
      AND (${revisionId ?? null}::uuid IS NULL OR r.id = ${revisionId ?? null}::uuid)
    LIMIT 1
  `);
  const row = result.rows[0];
  if (!row) return null;
  return {
    id: String(row["id"]),
    revisionId: String(row["revision_id"]),
    publishedAt: String(row["published_at"]),
    title: String(row["title"]),
    summary: String(row["summary"]),
    blockCount: Number(row["block_count"]),
  };
}

const revisionRow = sql`FROM app.document_revisions r
      CROSS JOIN LATERAL jsonb_array_elements(r.ast->'blocks') WITH ORDINALITY AS b(value, ordinality)`;

/**
 * Reads one published revision: metadata plus structure (block descriptors),
 * one canonical block by id or ordinal, or a bounded byte-budgeted page of
 * blocks. Null when the document has no published revision visible to the
 * principal, or when the requested block does not exist in the immutable
 * revision.
 */
export async function readPublishedRevision(
  repo: DocumentRepo,
  principal: Principal,
  input: ReadDocumentInput,
): Promise<AgentReadDocumentResult | null> {
  return withPrincipal(
    repo.db,
    principal,
    async (tx) => {
      const meta = await fetchRevisionMeta(
        tx,
        principal.id,
        input.documentId,
        input.revisionId,
      );
      if (meta === null) return null;

      if (input.mode === "metadata") {
        const structure = await tx.execute(sql`
          SELECT b.value->>'id' AS id,
                 b.value->>'type' AS type,
                 (b.ordinality - 1)::int AS ordinal
          ${revisionRow}
          WHERE r.document_id = ${input.documentId} AND r.owner_id = ${principal.id}
          ORDER BY b.ordinality
        `);
        return agentReadDocumentResultSchema.parse({
          kind: "metadata",
          ...meta,
          blocks: structure.rows.map((row) => ({
            id: String(row["id"]),
            type: String(row["type"]),
            ordinal: Number(row["ordinal"]),
          })),
        });
      }

      if (input.mode === "block") {
        const rows = await tx.execute(sql`
          SELECT b.value AS block, (b.ordinality - 1)::int AS ordinal
          ${revisionRow}
          WHERE r.document_id = ${input.documentId} AND r.owner_id = ${principal.id}
            AND ${input.blockId !== undefined ? sql`b.value->>'id' = ${input.blockId}` : sql`(b.ordinality - 1)::int = ${input.ordinal ?? -1}`}
          LIMIT 1
        `);
        const row = rows.rows[0];
        if (!row) return null;
        const block = agentDocumentBlockResultSchema.parse({
          ...(row["block"] as object),
          ordinal: Number(row["ordinal"]),
          oversized: false,
        });
        const full = agentReadDocumentResultSchema.parse({
          kind: "block",
          ...meta,
          block,
        });
        if (
          serializedAgentReadResultBytes(full) > MAX_AGENT_READ_RESULT_BYTES
        ) {
          const value = row["block"] as { type: string; id: string };
          const omitted = agentReadDocumentResultSchema.parse({
            kind: "block",
            ...meta,
            block: agentDocumentBlockResultSchema.parse({
              oversized: true,
              type: value.type,
              id: value.id,
              ordinal: Number(row["ordinal"]),
            }),
          });
          if (
            serializedAgentReadResultBytes(omitted) >
            MAX_AGENT_READ_RESULT_BYTES
          ) {
            throw new ApiError(
              413,
              "RESULT_TOO_LARGE",
              "Document metadata exceeds the serialized output limit.",
            );
          }
          return omitted;
        }
        return full;
      }

      const after = input.after ?? -1;
      const rows = await tx.execute(sql`
        SELECT b.value AS block, (b.ordinality - 1)::int AS ordinal
        ${revisionRow}
        WHERE r.document_id = ${input.documentId} AND r.owner_id = ${principal.id}
          AND b.ordinality > ${after + 1}
        ORDER BY b.ordinality
        LIMIT ${input.limit + 1}
      `);
      const blocks: z.infer<typeof agentDocumentBlockResultSchema>[] = [];
      let next: number | null = null;
      for (let index = 0; index < rows.rows.length; index++) {
        if (blocks.length >= input.limit) break;
        const row = rows.rows[index]!;
        const ordinal = Number(row["ordinal"]);
        const complete = agentDocumentBlockResultSchema.parse({
          ...(row["block"] as object),
          ordinal,
          oversized: false,
        });
        const itemCursor = index < rows.rows.length - 1 ? ordinal : null;
        const candidate = {
          kind: "blocks" as const,
          ...meta,
          blocks: [...blocks, complete],
          next: itemCursor,
        };
        if (
          serializedAgentReadResultBytes(candidate) >
          MAX_AGENT_READ_RESULT_BYTES
        ) {
          if (blocks.length > 0) {
            next = blocks[blocks.length - 1]!.ordinal;
            break;
          }
          const value = row["block"] as { type: string; id: string };
          const omitted = agentDocumentBlockResultSchema.parse({
            oversized: true,
            type: value.type,
            id: value.id,
            ordinal,
          });
          const omittedPage = {
            kind: "blocks" as const,
            ...meta,
            blocks: [omitted],
            next: itemCursor,
          };
          if (
            serializedAgentReadResultBytes(omittedPage) >
            MAX_AGENT_READ_RESULT_BYTES
          ) {
            throw new ApiError(
              413,
              "RESULT_TOO_LARGE",
              "Document block exceeds the serialized output limit.",
            );
          }
          blocks.push(omitted);
          next = itemCursor;
          continue;
        }
        blocks.push(complete);
        next = itemCursor;
      }
      return agentReadDocumentResultSchema.parse({
        kind: "blocks",
        ...meta,
        blocks,
        next,
      });
    },
    { accessMode: "read only" },
  );
}
