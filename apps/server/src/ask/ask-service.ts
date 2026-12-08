import { sql } from "drizzle-orm";
import {
  askInteractionSchema,
  documentAstSchema,
  type AskInteraction,
  type ContextualAskRequest,
  type DocumentAst,
} from "@lemma/contracts";
import type { AppDb } from "../db/pool.js";
import {
  withPrincipal,
  type DbExecutor,
  type Principal,
} from "../db/principal.js";
import { ApiError } from "../http/errors.js";
import { createRun, type RunRepo, type RunRow } from "../runs/runs-service.js";

export interface AskRepo {
  db: AppDb;
}

export type ResolvedBlock =
  | { kind: "ok"; title: string; block: DocumentAst["blocks"][number] }
  | { kind: "missing" }
  | { kind: "block_missing" };

/**
 * Resolves and authorizes the selected semantic block server-side from the
 * immutable revision row. Runs on the caller's transaction (RLS principal
 * already bound) so admission and worker re-resolution share one code path;
 * revisions are immutable, so the block content cannot change underneath.
 */
export async function resolveAuthorizedBlockTx(
  tx: DbExecutor,
  ownerId: string,
  documentId: string,
  revisionId: string,
  blockId: string,
): Promise<ResolvedBlock> {
  const result = await tx.execute(sql`
    SELECT r.id AS revision_id, r.ast
    FROM app.document_revisions r
    JOIN app.documents d
      ON d.id = r.document_id AND d.owner_id = r.owner_id
    WHERE r.document_id = ${documentId}
      AND r.owner_id = ${ownerId}
      AND r.id = ${revisionId}
    LIMIT 1
  `);
  const row = result.rows[0];
  if (!row) return { kind: "missing" };
  const ast = documentAstSchema.parse(row["ast"]);
  const block = ast.blocks.find((candidate) => candidate.id === blockId);
  if (!block) return { kind: "block_missing" };
  return { kind: "ok", title: ast.title, block };
}

export async function resolveAuthorizedBlock(
  repo: AskRepo,
  principal: Principal,
  documentId: string,
  revisionId: string,
  blockId: string,
): Promise<ResolvedBlock> {
  return withPrincipal(repo.db, principal, async (tx) =>
    resolveAuthorizedBlockTx(tx, principal.id, documentId, revisionId, blockId),
  );
}

function toDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value : new Date(String(value));
}

function toIso(value: unknown): string {
  return toDate(value)!.toISOString();
}

/** Interaction view of a run row; the answer only exists on a succeeded run. */
export function toAskInteraction(run: RunRow): AskInteraction {
  const stored = run.request;
  if (!("documentId" in stored)) {
    throw new ApiError(500, "INTERNAL_ERROR", "Run is not a contextual ask.");
  }
  const answer =
    run.status === "succeeded" && run.output ? { text: run.output.text } : null;
  return askInteractionSchema.parse({
    id: run.id,
    documentId: stored.documentId,
    revisionId: stored.revisionId,
    blockId: stored.blockId,
    question: stored.question,
    status: run.status,
    answer,
    errorCode: run.errorCode,
    createdAt: new Date(run.createdAt).toISOString(),
    completedAt: run.finishedAt ? toIso(run.finishedAt) : null,
  });
}

/**
 * Admits a contextual Ask: authorizes the document/revision/block against the
 * immutable revision, inserts the interaction anchor and the run in one
 * transaction, and enqueues the durable job. The unique (owner, idempotency
 * key) run constraint plus the anchor primary key make retries converge on
 * the original interaction without duplicating it.
 */
export async function createContextualAsk(
  repo: RunRepo,
  principal: Principal,
  input: ContextualAskRequest,
  maxRunSeconds: number,
  maxActiveRunsPerOwner: number,
  maxGlobalQueuedRuns = 100,
  maxSubmissionsPerMinute = 10,
): Promise<{ run: RunRow; created: boolean }> {
  return createRun(
    repo,
    principal,
    input.idempotencyKey,
    maxRunSeconds,
    maxActiveRunsPerOwner,
    maxGlobalQueuedRuns,
    maxSubmissionsPerMinute,
    {
      runType: "contextual_ask",
      documentId: input.documentId,
      revisionId: input.revisionId,
      blockId: input.blockId,
      question: input.question,
    },
    async (tx, runId) => {
      const resolved = await resolveAuthorizedBlockTx(
        tx,
        principal.id,
        input.documentId,
        input.revisionId,
        input.blockId,
      );
      if (resolved.kind === "missing") {
        throw new ApiError(
          404,
          "DOCUMENT_NOT_FOUND",
          "Document or revision not found.",
        );
      }
      if (resolved.kind === "block_missing") {
        throw new ApiError(
          404,
          "BLOCK_NOT_FOUND",
          "Block not found in this document revision.",
        );
      }
      await tx.execute(sql`
        INSERT INTO app.ask_interactions
          (run_id, owner_id, document_id, revision_id, block_id, question)
        VALUES (
          ${runId},
          ${principal.id},
          ${input.documentId},
          ${input.revisionId},
          ${input.blockId},
          ${input.question.trim()}
        )
        ON CONFLICT (run_id) DO NOTHING
      `);
    },
  );
}

/**
 * Lists a block's previous interactions for the signed-in owner, newest
 * first. Answers are included only for succeeded runs; failed, cancelled or
 * stale runs expose their status and error code but never an answer.
 */
export async function listBlockInteractions(
  repo: AskRepo,
  principal: Principal,
  documentId: string,
  blockId: string,
  revisionId?: string,
  limit = 100,
): Promise<AskInteraction[]> {
  const bounded = Math.min(Math.max(limit, 1), 200);
  return withPrincipal(repo.db, principal, async (tx) => {
    const result = await tx.execute(sql`
      SELECT i.run_id, i.document_id, i.revision_id, i.block_id, i.question,
             i.created_at, r.status, r.error_code, r.output, r.finished_at
      FROM app.ask_interactions i
      JOIN app.agent_runs r
        ON r.id = i.run_id AND r.owner_id = i.owner_id
      WHERE i.document_id = ${documentId}
        AND i.block_id = ${blockId}
        AND (${revisionId ?? null}::uuid IS NULL OR i.revision_id = ${revisionId ?? null}::uuid)
      ORDER BY i.created_at DESC
      LIMIT ${bounded}
    `);
    return result.rows.map((row) =>
      askInteractionSchema.parse({
        id: String(row["run_id"]),
        documentId: String(row["document_id"]),
        revisionId: String(row["revision_id"]),
        blockId: String(row["block_id"]),
        question: String(row["question"]),
        status: String(row["status"]),
        answer:
          row["status"] === "succeeded" && row["output"]
            ? { text: (row["output"] as { text: string }).text }
            : null,
        errorCode: row["error_code"] == null ? null : String(row["error_code"]),
        createdAt: toIso(row["created_at"]),
        completedAt:
          row["finished_at"] == null ? null : toIso(row["finished_at"]),
      }),
    );
  });
}
