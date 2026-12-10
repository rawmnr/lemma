import { sql } from "drizzle-orm";
import {
  inkAnnotationAckSchema,
  inkAnnotationSchema,
  inkAnnotationOpRequestSchema,
  MAX_LISTED_ANNOTATIONS,
  type InkAnnotation,
  type InkAnnotationAck,
  type InkAnnotationOp,
} from "@lemma/contracts";
import type { AppDb } from "../db/pool.js";
import {
  withPrincipal,
  type DbExecutor,
  type Principal,
} from "../db/principal.js";
import { ApiError } from "../http/errors.js";
import { lockUserBanned } from "../worker/lifecycle.js";

export interface InkRepo {
  db: AppDb;
}

function toIso(value: unknown): string {
  return (
    value instanceof Date ? value : new Date(String(value))
  ).toISOString();
}

function ack(
  op: InkAnnotationOp,
  outcome: InkAnnotationAck["outcome"],
  seq: number,
  reason: string | null,
): InkAnnotationAck {
  return inkAnnotationAckSchema.parse({
    opId: op.opId,
    annotationId: op.annotationId,
    outcome,
    seq,
    reason,
  });
}

async function recordOperation(
  tx: DbExecutor,
  ownerId: string,
  op: InkAnnotationOp,
  outcome: InkAnnotationAck["outcome"],
  seq: number,
  reason: string | null,
): Promise<void> {
  await tx.execute(sql`
    UPDATE app.ink_operations
    SET outcome = ${outcome}, result_seq = ${seq}, reason = ${reason}
    WHERE owner_id = ${ownerId} AND op_id = ${op.opId}
  `);
}

/**
 * Applies one client batch of annotation operations and returns one
 * acknowledgement per operation, in request order.
 *
 * Guarantees:
 *  - idempotent: the (owner, opId) row is claimed before anything is applied, so
 *    a repeated or retried submission returns the recorded outcome and never
 *    applies the ink twice;
 *  - pinned: an operation whose document/revision is not this owner's immutable
 *    published revision is rejected and stores nothing;
 *  - stale-safe: an update or tombstone is applied only when the client's
 *    baseSeq matches the row's current sequence, so a stale write or a
 *    conflicting destructive operation is refused instead of overwriting newer
 *    state (row locks serialize concurrent clients of the same annotation).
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
    const acks: InkAnnotationAck[] = [];
    for (const op of request.ops) {
      acks.push(await applyOne(tx, principal.id, op));
    }
    return acks;
  });
}

async function applyOne(
  tx: DbExecutor,
  ownerId: string,
  op: InkAnnotationOp,
): Promise<InkAnnotationAck> {
  const claimed = await tx.execute(sql`
    INSERT INTO app.ink_operations
      (owner_id, op_id, annotation_id, kind, outcome, result_seq)
    VALUES (${ownerId}, ${op.opId}, ${op.annotationId}, ${op.kind}, 'rejected', 0)
    ON CONFLICT (owner_id, op_id) DO NOTHING
    RETURNING op_id
  `);
  if (claimed.rows.length === 0) {
    const previous = await tx.execute(sql`
      SELECT annotation_id, outcome, result_seq
      FROM app.ink_operations
      WHERE owner_id = ${ownerId} AND op_id = ${op.opId}
      LIMIT 1
    `);
    const row = previous.rows[0];
    return ack(
      op,
      "duplicate",
      Number(row?.["result_seq"] ?? 0),
      "Operation was already acknowledged.",
    );
  }

  const revision = await tx.execute(sql`
    SELECT 1
    FROM app.document_revisions
    WHERE id = ${op.revisionId}
      AND document_id = ${op.documentId}
      AND owner_id = ${ownerId}
    LIMIT 1
  `);
  if (revision.rows.length === 0) {
    await recordOperation(
      tx,
      ownerId,
      op,
      "rejected",
      0,
      "Unknown document revision for this account.",
    );
    return ack(
      op,
      "rejected",
      0,
      "Unknown document revision for this account.",
    );
  }

  const existing = await tx.execute(sql`
    SELECT seq, deleted, payload
    FROM app.ink_annotations
    WHERE id = ${op.annotationId} AND owner_id = ${ownerId}
    FOR UPDATE
  `);
  const row = existing.rows[0] as
    { seq: number; deleted: boolean; payload: unknown } | undefined;

  // An annotation id is bound to one page identity; ink never moves between
  // layout identities, so an id reused for another page is refused.
  if (row) {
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
      await recordOperation(
        tx,
        ownerId,
        op,
        "rejected",
        0,
        "Annotation id belongs to another page identity.",
      );
      return ack(
        op,
        "rejected",
        0,
        "Annotation id belongs to another page identity.",
      );
    }
  }

  const currentSeq = row ? Number(row.seq) : 0;

  if (op.kind === "put") {
    if (!row) {
      if (op.baseSeq !== 0) {
        await recordOperation(
          tx,
          ownerId,
          op,
          "stale",
          0,
          "No such annotation.",
        );
        return ack(op, "stale", 0, "No such annotation.");
      }
      const inserted = await tx.execute(sql`
        INSERT INTO app.ink_annotations
          (id, owner_id, document_id, revision_id, layout_id, page_id,
           seq, version, payload, deleted)
        VALUES (${op.annotationId}, ${ownerId}, ${op.documentId}, ${op.revisionId},
                ${op.layoutId}, ${op.pageId}, 1, ${op.payload.version},
                ${JSON.stringify(op.payload)}::jsonb, false)
        RETURNING seq
      `);
      const seq = Number(inserted.rows[0]!["seq"]);
      await recordOperation(tx, ownerId, op, "applied", seq, null);
      return ack(op, "applied", seq, null);
    }
    if (currentSeq !== op.baseSeq) {
      await recordOperation(
        tx,
        ownerId,
        op,
        "stale",
        currentSeq,
        "Newer annotation version on the server.",
      );
      return ack(
        op,
        "stale",
        currentSeq,
        "Newer annotation version on the server.",
      );
    }
    const updated = await tx.execute(sql`
      UPDATE app.ink_annotations
      SET seq = seq + 1,
          version = ${op.payload.version},
          payload = ${JSON.stringify(op.payload)}::jsonb,
          deleted = false,
          deleted_at_ms = NULL,
          updated_at = now()
      WHERE id = ${op.annotationId}
        AND owner_id = ${ownerId}
        AND seq = ${op.baseSeq}
      RETURNING seq
    `);
    const updatedRow = updated.rows[0];
    if (!updatedRow) {
      await recordOperation(
        tx,
        ownerId,
        op,
        "stale",
        currentSeq,
        "Newer annotation version on the server.",
      );
      return ack(
        op,
        "stale",
        currentSeq,
        "Newer annotation version on the server.",
      );
    }
    const seq = Number(updatedRow["seq"]);
    await recordOperation(tx, ownerId, op, "applied", seq, null);
    return ack(op, "applied", seq, null);
  }

  // Explicit deletion (tombstone). Destructive operations are only applied to
  // the exact version the client acknowledged; a newer row is never destroyed.
  if (!row) {
    if (op.baseSeq !== 0) {
      await recordOperation(tx, ownerId, op, "stale", 0, "No such annotation.");
      return ack(op, "stale", 0, "No such annotation.");
    }
    await recordOperation(tx, ownerId, op, "applied", 0, null);
    return ack(op, "applied", 0, null);
  }
  if (currentSeq !== op.baseSeq) {
    await recordOperation(
      tx,
      ownerId,
      op,
      "stale",
      currentSeq,
      "Newer annotation version on the server.",
    );
    return ack(
      op,
      "stale",
      currentSeq,
      "Newer annotation version on the server.",
    );
  }
  if (row.deleted) {
    // Already tombstoned at the acknowledged version: a converged no-op.
    await recordOperation(tx, ownerId, op, "applied", currentSeq, null);
    return ack(op, "applied", currentSeq, null);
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
    await recordOperation(
      tx,
      ownerId,
      op,
      "stale",
      currentSeq,
      "Newer annotation version on the server.",
    );
    return ack(
      op,
      "stale",
      currentSeq,
      "Newer annotation version on the server.",
    );
  }
  const seq = Number(deletedRow["seq"]);
  await recordOperation(tx, ownerId, op, "applied", seq, null);
  return ack(op, "applied", seq, null);
}

/**
 * Every annotation this owner has for one immutable document revision
 * (tombstones included, so a fresh client cannot resurrect deleted ink and
 * every layout/page stays distinguishable). Never crosses owners.
 */
export async function listAnnotations(
  repo: InkRepo,
  principal: Principal,
  documentId: string,
  revisionId: string,
  limit = MAX_LISTED_ANNOTATIONS,
): Promise<InkAnnotation[]> {
  const bounded = Math.min(Math.max(limit, 1), MAX_LISTED_ANNOTATIONS);
  return withPrincipal(repo.db, principal, async (tx) => {
    const result = await tx.execute(sql`
      SELECT id, document_id, revision_id, layout_id, page_id, seq, deleted,
             payload, updated_at
      FROM app.ink_annotations
      WHERE owner_id = ${principal.id}
        AND document_id = ${documentId}
        AND revision_id = ${revisionId}
      ORDER BY updated_at, id
      LIMIT ${bounded}
    `);
    return result.rows.map((row) =>
      inkAnnotationSchema.parse({
        id: String(row["id"]),
        documentId: String(row["document_id"]),
        revisionId: String(row["revision_id"]),
        layoutId: String(row["layout_id"]),
        pageId: String(row["page_id"]),
        seq: Number(row["seq"]),
        deleted: Boolean(row["deleted"]),
        payload: row["deleted"] ? null : row["payload"],
        updatedAt: toIso(row["updated_at"]),
      }),
    );
  });
}
