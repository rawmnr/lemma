import { sql } from "drizzle-orm";
import {
  inkAnnotationAckSchema,
  inkAnnotationOpRequestSchema,
  inkAnnotationPageSchema,
  inkAnnotationSchema,
  MAX_LISTED_ANNOTATIONS,
  type InkAnnotation,
  type InkAnnotationAck,
  type InkAnnotationOp,
  type InkAnnotationPage,
  type InkAnnotationPayload,
} from "@lemma/contracts";
import type { AppDb } from "../db/pool.js";
import {
  withPrincipal,
  type DbExecutor,
  type Principal,
} from "../db/principal.js";
import { ApiError } from "../http/errors.js";
import { lockUserBanned } from "../worker/lifecycle.js";
import { operationFingerprint } from "./fingerprint.js";

export interface InkRepo {
  db: AppDb;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface InkPageQuery {
  documentId: string;
  revisionId: string;
  layoutId: string;
  pageId: string;
  after?: string | null;
  limit?: number | undefined;
}

function toIso(value: unknown): string {
  return (
    value instanceof Date ? value : new Date(String(value))
  ).toISOString();
}

/** One acknowledged operation, as recorded the first time it was seen. */
interface RecordedOperation {
  annotationId: string;
  fingerprint: string;
  outcome: "applied" | "stale" | "rejected";
  seq: number;
  reason: string | null;
}

function ack(
  opId: string,
  annotationId: string,
  outcome: InkAnnotationAck["outcome"],
  seq: number,
  reason: string | null,
  replayed: boolean,
): InkAnnotationAck {
  return inkAnnotationAckSchema.parse({
    opId,
    annotationId,
    outcome,
    seq,
    reason,
    replayed,
  });
}

async function readOperation(
  tx: DbExecutor,
  ownerId: string,
  opId: string,
): Promise<RecordedOperation | null> {
  const result = await tx.execute(sql`
    SELECT annotation_id, fingerprint, outcome, result_seq, reason
    FROM app.ink_operations
    WHERE owner_id = ${ownerId} AND op_id = ${opId}
    LIMIT 1
  `);
  const row = result.rows[0];
  if (!row) return null;
  return {
    annotationId: String(row["annotation_id"]),
    fingerprint: String(row["fingerprint"]),
    outcome: row["outcome"] as RecordedOperation["outcome"],
    seq: Number(row["result_seq"]),
    reason: row["reason"] === null ? null : String(row["reason"]),
  };
}

async function recordOperation(
  tx: DbExecutor,
  ownerId: string,
  opId: string,
  outcome: RecordedOperation["outcome"],
  seq: number,
  reason: string | null,
): Promise<void> {
  await tx.execute(sql`
    UPDATE app.ink_operations
    SET outcome = ${outcome}, result_seq = ${seq}, reason = ${reason}
    WHERE owner_id = ${ownerId} AND op_id = ${opId}
  `);
}

/** Immutable revision lookup: its AST block ids, owner-scoped, per batch. */
async function revisionBlocks(
  tx: DbExecutor,
  ownerId: string,
  documentId: string,
  revisionId: string,
  cache: Map<string, Set<string> | null>,
): Promise<Set<string> | null> {
  const key = `${documentId}/${revisionId}`;
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  const result = await tx.execute(sql`
    SELECT ast
    FROM app.document_revisions
    WHERE id = ${revisionId}
      AND document_id = ${documentId}
      AND owner_id = ${ownerId}
    LIMIT 1
  `);
  const row = result.rows[0];
  if (!row) {
    cache.set(key, null);
    return null;
  }
  const ast = row["ast"] as { blocks?: { id?: unknown }[] } | null;
  const ids = new Set<string>();
  for (const block of ast?.blocks ?? []) {
    if (typeof block.id === "string") ids.add(block.id);
  }
  cache.set(key, ids);
  return ids;
}

/**
 * Applies one client batch of annotation operations and returns one
 * acknowledgement per operation, in request order.
 *
 * Guarantees:
 *  - immutable and idempotent: the complete request is fingerprinted and claimed
 *    in `app.ink_operations` before anything is applied; a repeated operation
 *    returns its *recorded* outcome (including a recorded refusal) and a reused
 *    operation id carrying different content is rejected instead of applied;
 *  - pinned: an operation whose document/revision is not this owner's immutable
 *    revision, or whose block anchor is not a block of that revision, is
 *    rejected and stores nothing;
 *  - stale-safe: an update or tombstone is applied only when the client's
 *    baseSeq matches the row's current sequence, so a stale write or a
 *    conflicting destructive operation is refused instead of overwriting newer
 *    state (row locks serialize concurrent clients of the same annotation);
 *  - no resurrection: a deleted annotation stays deleted; new ink after an
 *    explicit Clear uses a new annotation identity.
 */
export async function applyAnnotationOps(
  repo: InkRepo,
  principal: Principal,
  ops: readonly unknown[],
): Promise<InkAnnotationAck[]> {
  const request = inkAnnotationOpRequestSchema.parse({ ops });
  return withPrincipal(repo.db, principal, async (tx) => {
    if (await lockUserBanned(tx, principal.id)) {
      throw new ApiError(
        403,
        "OWNER_DISABLED",
        "Account is disabled; annotations cannot be synchronized.",
      );
    }
    const blocks = new Map<string, Set<string> | null>();
    const acks: InkAnnotationAck[] = [];
    for (const op of request.ops) {
      acks.push(await applyOne(tx, principal.id, op, blocks));
    }
    return acks;
  });
}

async function applyOne(
  tx: DbExecutor,
  ownerId: string,
  op: InkAnnotationOp,
  blocks: Map<string, Set<string> | null>,
): Promise<InkAnnotationAck> {
  const fingerprint = operationFingerprint(op);
  const previous = await readOperation(tx, ownerId, op.opId);
  if (previous) {
    if (previous.fingerprint !== fingerprint) {
      return ack(
        op.opId,
        op.annotationId,
        "rejected",
        0,
        "Operation id reused with different content.",
        true,
      );
    }
    return ack(
      op.opId,
      previous.annotationId,
      previous.outcome,
      previous.seq,
      previous.reason,
      true,
    );
  }

  // Claim the operation id first: this is what makes a repeated or concurrent
  // submission return the original verdict instead of applying twice.
  const claimed = await tx.execute(sql`
    INSERT INTO app.ink_operations
      (owner_id, op_id, annotation_id, kind, fingerprint, outcome, result_seq, reason)
    VALUES (${ownerId}, ${op.opId}, ${op.annotationId}, ${op.kind}, ${fingerprint},
            'rejected', 0, 'Operation incomplete.')
    ON CONFLICT (owner_id, op_id) DO NOTHING
    RETURNING op_id
  `);
  if (claimed.rows.length === 0) {
    const raced = await readOperation(tx, ownerId, op.opId);
    if (raced && raced.fingerprint === fingerprint) {
      return ack(
        op.opId,
        raced.annotationId,
        raced.outcome,
        raced.seq,
        raced.reason,
        true,
      );
    }
    return ack(
      op.opId,
      op.annotationId,
      "rejected",
      0,
      "Operation id reused with different content.",
      true,
    );
  }

  const settle = async (
    outcome: RecordedOperation["outcome"],
    seq: number,
    reason: string | null,
    annotationId = op.annotationId,
  ): Promise<InkAnnotationAck> => {
    await recordOperation(tx, ownerId, op.opId, outcome, seq, reason);
    return ack(op.opId, annotationId, outcome, seq, reason, false);
  };

  const revision = await revisionBlocks(
    tx,
    ownerId,
    op.documentId,
    op.revisionId,
    blocks,
  );
  if (!revision) {
    return settle("rejected", 0, "Unknown document revision for this account.");
  }
  if (op.kind === "put" && op.payload.anchor.kind === "block") {
    if (!revision.has(op.payload.anchor.blockId)) {
      return settle(
        "rejected",
        0,
        "Block anchor is not part of this revision.",
      );
    }
  }

  const existing = await tx.execute(sql`
    SELECT seq, deleted, payload->>'createdAtMs' AS created_at_ms
    FROM app.ink_annotations
    WHERE id = ${op.annotationId} AND owner_id = ${ownerId}
    FOR UPDATE
  `);
  const row = existing.rows[0] as
    { seq: number; deleted: boolean; created_at_ms: string | null } | undefined;

  if (row) {
    // An annotation id is bound to one page identity; ink never moves between
    // layout identities, so an id reused for another page is refused.
    const identity = await tx.execute(sql`
      SELECT 1
      FROM app.ink_annotations
      WHERE id = ${op.annotationId}
        AND owner_id = ${ownerId}
        AND document_id = ${op.documentId}
        AND revision_id = ${op.revisionId}
        AND layout_id = ${op.layoutId}
        AND page_id = ${op.pageId}
      LIMIT 1
    `);
    if (identity.rows.length === 0) {
      return settle(
        "rejected",
        0,
        "Annotation id belongs to another page identity.",
      );
    }
  }

  const currentSeq = row ? Number(row.seq) : 0;

  if (op.kind === "put") {
    if (!row) {
      if (op.baseSeq !== 0) return settle("stale", 0, "No such annotation.");
      const inserted = await tx.execute(sql`
        INSERT INTO app.ink_annotations
          (id, owner_id, document_id, revision_id, layout_id, page_id,
           seq, version, payload, deleted)
        VALUES (${op.annotationId}, ${ownerId}, ${op.documentId}, ${op.revisionId},
                ${op.layoutId}, ${op.pageId}, 1, ${op.payload.version},
                ${JSON.stringify(op.payload)}::jsonb, false)
        RETURNING seq
      `);
      return settle("applied", Number(inserted.rows[0]!["seq"]), null);
    }
    if (row.deleted) {
      // A tombstone is final for this identity: the client must mint a new
      // annotation id (the native shell bumps its page epoch on Clear).
      return settle(
        "rejected",
        0,
        "Annotation is deleted; new ink needs a new annotation identity.",
      );
    }
    if (currentSeq !== op.baseSeq) {
      return settle(
        "stale",
        currentSeq,
        "Newer annotation version on the server.",
      );
    }
    const updated = await tx.execute(sql`
      UPDATE app.ink_annotations
      SET seq = seq + 1,
          version = ${op.payload.version},
          -- Capture time belongs to the annotation identity, not to the writer:
          -- a replaying or late-joining client can never move it forward.
          payload = jsonb_set(
            ${JSON.stringify(op.payload)}::jsonb,
            '{createdAtMs}',
            to_jsonb(LEAST(
              ${op.payload.createdAtMs},
              COALESCE(${row.created_at_ms}::bigint, ${op.payload.createdAtMs})
            ))
          ),
          updated_at = now()
      WHERE id = ${op.annotationId}
        AND owner_id = ${ownerId}
        AND seq = ${op.baseSeq}
        AND deleted = false
      RETURNING seq
    `);
    const updatedRow = updated.rows[0];
    if (!updatedRow) {
      return settle(
        "stale",
        currentSeq,
        "Newer annotation version on the server.",
      );
    }
    return settle("applied", Number(updatedRow["seq"]), null);
  }

  // Explicit deletion (tombstone). Destructive operations are only applied to
  // the exact version the client acknowledged; a newer row is never destroyed.
  if (!row) {
    if (op.baseSeq !== 0) return settle("stale", 0, "No such annotation.");
    return settle("applied", 0, null);
  }
  if (currentSeq !== op.baseSeq) {
    return settle(
      "stale",
      currentSeq,
      "Newer annotation version on the server.",
    );
  }
  if (row.deleted) {
    // Already tombstoned at the acknowledged version: a converged no-op.
    return settle("applied", currentSeq, null);
  }
  const deleted = await tx.execute(sql`
    UPDATE app.ink_annotations
    SET seq = seq + 1,
        payload = NULL,
        deleted = true,
        deleted_at_ms = ${op.deletedAtMs},
        updated_at = now()
    WHERE id = ${op.annotationId}
      AND owner_id = ${ownerId}
      AND seq = ${op.baseSeq}
      AND deleted = false
    RETURNING seq
  `);
  const deletedRow = deleted.rows[0];
  if (!deletedRow) {
    return settle(
      "stale",
      currentSeq,
      "Newer annotation version on the server.",
    );
  }
  return settle("applied", Number(deletedRow["seq"]), null);
}

/**
 * One page of one immutable revision (tombstones included, so a fresh client
 * cannot resurrect deleted ink and every layout/page stays distinguishable),
 * ordered by annotation id with a keyset cursor. Callers page until `nextAfter`
 * is null; nothing is silently truncated.
 */
export async function listAnnotationPage(
  repo: InkRepo,
  principal: Principal,
  query: InkPageQuery,
): Promise<InkAnnotationPage> {
  const limit = Math.min(
    Math.max(query.limit ?? MAX_LISTED_ANNOTATIONS, 1),
    100,
  );

  if (
    !UUID_RE.test(query.documentId) ||
    !UUID_RE.test(query.revisionId) ||
    !query.layoutId ||
    !query.pageId ||
    (query.after != null && !UUID_RE.test(query.after))
  ) {
    throw new ApiError(
      400,
      "INVALID_REQUEST",
      "A document, revision, layout and page identity are required.",
    );
  }
  return withPrincipal(repo.db, principal, async (tx) => {
    const rows = await tx.execute(sql`
      SELECT id, document_id, revision_id, layout_id, page_id, seq, deleted,
             payload, updated_at
      FROM app.ink_annotations
      WHERE owner_id = ${principal.id}
        AND document_id = ${query.documentId}
        AND revision_id = ${query.revisionId}
        AND layout_id = ${query.layoutId}
        AND page_id = ${query.pageId}
        AND (${query.after ?? null}::uuid IS NULL OR id > ${query.after ?? null}::uuid)
      ORDER BY id
      LIMIT ${limit + 1}
    `);
    const page = rows.rows.slice(0, limit);
    const annotations: InkAnnotation[] = page.map((row) =>
      inkAnnotationSchema.parse({
        id: String(row["id"]),
        documentId: String(row["document_id"]),
        revisionId: String(row["revision_id"]),
        layoutId: String(row["layout_id"]),
        pageId: String(row["page_id"]),
        seq: Number(row["seq"]),
        deleted: Boolean(row["deleted"]),
        payload: row["deleted"]
          ? null
          : (row["payload"] as InkAnnotationPayload),
        updatedAt: toIso(row["updated_at"]),
      }),
    );
    const nextAfter =
      rows.rows.length > limit ? String(page[page.length - 1]!["id"]) : null;
    return inkAnnotationPageSchema.parse({ annotations, nextAfter });
  });
}
