import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  agentConversationDescriptorSchema,
  agentListConversationsResultSchema,
  agentReadConversationResultSchema,
  askInteractionSchema,
  contextualAskRequestSchema,
  documentAstSchema,
  MAX_AGENT_CONVERSATION_CURSOR_LENGTH,
  MAX_AGENT_READ_RESULT_BYTES,
  startConversationRequestSchema,
  tutorConversationDetailSchema,
  tutorConversationListSchema,
  tutorConversationSchema,
  type AgentConversationDescriptor,
  type AgentListConversationsInput,
  type AgentListConversationsResult,
  type AgentReadConversationInput,
  type AgentReadConversationResult,
  type AskInteraction,
  type ContextualAskRequest,
  type DocumentAst,
  type StartConversationRequest,
  type TutorConversation,
  type TutorConversationDetail,
} from "@lemma/contracts";

import {
  loadAskAttachment,
  prepareAskAttachments,
  requestAttachmentSummaries,
  storeAskAttachments,
  validateInkSnapshot,
} from "./attachments.js";

import type { AskAttachmentSummary as AskAttachmentSummaryShape } from "@lemma/contracts";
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

const CONTEXT_EXCERPT_MAX = 200;

/**
 * Short single-line excerpt of a block for multimodal context (additional
 * selected blocks). Mirrors the web preview: heading/paragraph text, equation
 * in TeX delimiters, code, example title+text, exercise prompt.
 */
export function blockExcerptText(block: DocumentAst["blocks"][number]): string {
  const raw =
    block.type === "heading"
      ? block.text
      : block.type === "paragraph"
        ? block.text
        : block.type === "equation"
          ? `$${block.latex}$`
          : block.type === "code"
            ? block.code
            : block.type === "example"
              ? `${block.title} — ${block.text}`
              : block.prompt;
  const flat = raw.replace(/\s+/g, " ").trim();
  return flat.length > CONTEXT_EXCERPT_MAX
    ? `${flat.slice(0, CONTEXT_EXCERPT_MAX - 1)}…`
    : flat;
}

export type ResolvedBlock =
  | {
      kind: "ok";
      title: string;
      block: DocumentAst["blocks"][number];
      ast: DocumentAst;
    }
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
  return { kind: "ok", title: ast.title, block, ast };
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
    attachments: requestAttachmentSummaries(stored),
    status: run.status,
    answer,
    errorCode: run.errorCode,
    createdAt: new Date(run.createdAt).toISOString(),
    completedAt: run.finishedAt ? toIso(run.finishedAt) : null,
  });
}

/** Turns of one conversation that are still occupying a worker slot. */
const ACTIVE_TURN_STATUSES = sql.raw(
  "'queued','running','cancellation_requested'",
);

/**
 * Explicit context bound for a tutor conversation (no summarization engine):
 * at most this many committed question turns are admitted per conversation.
 */
export const MAX_CONVERSATION_TURNS = 100;

/**
 * Run error codes that mark a conversation inconsistent: the durable Pi
 * session could not be verified against the committed PostgreSQL turns (or
 * the route/model changed under it), so the conversation stays readable but
 * admits no new turns.
 */
const INCONSISTENT_ERROR_CODES = sql.raw(
  "'SESSION_INCONSISTENT','SESSION_MODEL_MISMATCH'",
);

/**
 * Whether a conversation has a committed turn whose durable session lineage
 * could not be verified. Computed from committed run error codes so the
 * conversations table itself never needs an update beyond updated_at.
 */
const INCONSISTENT_EXISTS = sql`
  EXISTS (
    SELECT 1
    FROM app.tutor_messages q
    JOIN app.agent_runs r ON r.id = q.run_id AND r.owner_id = q.owner_id
    WHERE q.conversation_id = app.tutor_conversations.id
      AND r.error_code IN (${INCONSISTENT_ERROR_CODES})
  )
`;

function toConversation(row: Record<string, unknown>) {
  return tutorConversationSchema.parse({
    id: String(row["id"]),
    documentId: String(row["document_id"]),
    revisionId: String(row["revision_id"]),
    blockId: String(row["block_id"]),
    state: row["inconsistent"] ? "inconsistent" : "active",
    createdAt: toIso(row["created_at"]),
    updatedAt: toIso(row["updated_at"]),
  });
}

/**
 * Explicitly starts a new tutor conversation anchored to a semantic block.
 * The document/revision/block triple is authorized against the immutable
 * revision before the row is created.
 */
export async function startConversation(
  repo: AskRepo,
  principal: Principal,
  rawInput: StartConversationRequest,
): Promise<TutorConversation> {
  const input = startConversationRequestSchema.parse(rawInput);
  return withPrincipal(repo.db, principal, async (tx) => {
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
    const id = randomUUID();
    const inserted = await tx.execute(sql`
      INSERT INTO app.tutor_conversations
        (id, owner_id, document_id, revision_id, block_id)
      VALUES (
        ${id},
        ${principal.id},
        ${input.documentId},
        ${input.revisionId},
        ${input.blockId}
      )
      RETURNING id, document_id, revision_id, block_id,
                false AS inconsistent,
                created_at, updated_at
    `);
    return toConversation(inserted.rows[0]!);
  });
}

/** Lists a block's conversations for the signed-in owner, newest first. */
export async function listConversations(
  repo: AskRepo,
  principal: Principal,
  documentId: string,
  blockId: string,
  revisionId?: string,
  limit = 50,
): Promise<TutorConversation[]> {
  const bounded = Math.min(Math.max(limit, 1), 100);
  return withPrincipal(repo.db, principal, async (tx) => {
    const result = await tx.execute(sql`
      SELECT id, document_id, revision_id, block_id,
             ${INCONSISTENT_EXISTS} AS inconsistent,
             created_at, updated_at
      FROM app.tutor_conversations
      WHERE document_id = ${documentId}
        AND block_id = ${blockId}
        AND (${revisionId ?? null}::uuid IS NULL OR revision_id = ${revisionId ?? null}::uuid)
      ORDER BY created_at DESC
      LIMIT ${bounded}
    `);
    return tutorConversationListSchema.parse(result.rows.map(toConversation));
  });
}

/**
 * Conversation detail with its committed turns in chronological order. The
 * answer is present only for turns whose run succeeded AND whose answer
 * message was committed; failed/cancelled/stale turns never expose one.
 */
export async function getConversationDetail(
  repo: AskRepo,
  principal: Principal,
  conversationId: string,
): Promise<TutorConversationDetail | null> {
  return withPrincipal(repo.db, principal, async (tx) => {
    const conv = await tx.execute(sql`
      SELECT id, document_id, revision_id, block_id,
             ${INCONSISTENT_EXISTS} AS inconsistent,
             created_at, updated_at
      FROM app.tutor_conversations
      WHERE id = ${conversationId}
      LIMIT 1
    `);
    const convRow = conv.rows[0];
    if (!convRow) return null;
    const messages = await tx.execute(sql`
      SELECT q.run_id, q.text AS question, q.created_at AS question_at,
             r.status, r.error_code, r.finished_at, r.request,
             a.text AS answer_text
      FROM app.tutor_messages q
      JOIN app.agent_runs r
        ON r.id = q.run_id AND r.owner_id = q.owner_id
      LEFT JOIN app.tutor_messages a
        ON a.run_id = q.run_id AND a.role = 'answer' AND a.owner_id = q.owner_id
      WHERE q.role = 'question'
        AND q.conversation_id = ${conversationId}
      ORDER BY q.created_at, q.id
    `);
    return tutorConversationDetailSchema.parse({
      conversation: toConversation(convRow),
      turns: messages.rows.map((row) => ({
        runId: String(row["run_id"]),
        question: String(row["question"]),
        attachments: requestAttachmentSummaries(row["request"]),
        answer:
          row["status"] === "succeeded" && row["answer_text"]
            ? { text: String(row["answer_text"]) }
            : null,
        status: String(row["status"]),
        errorCode: row["error_code"] == null ? null : String(row["error_code"]),
        createdAt: toIso(row["question_at"]),
        completedAt:
          row["finished_at"] == null ? null : toIso(row["finished_at"]),
      })),
    });
  });
}

/**
 * Admits a contextual Ask: authorizes the document/revision/block against the
 * immutable revision, inserts the interaction anchor and the run in one
 * transaction, and enqueues the durable job. The unique (owner, idempotency
 * key) run constraint plus the anchor primary key make retries converge on
 * the original interaction without duplicating it.
 *
 * With `conversationId` the ask is one turn of a persistent conversation:
 * the conversation row is locked FOR UPDATE, its anchors must match the
 * request, at most one turn may be active per conversation (409
 * CONVERSATION_BUSY otherwise), and the question message is committed in the
 * same transaction. Without it, the standalone interaction anchor is used
 * exactly as before.
 */
export async function createContextualAsk(
  repo: RunRepo,
  principal: Principal,
  rawInput: ContextualAskRequest,
  maxRunSeconds: number,
  maxActiveRunsPerOwner: number,
  maxGlobalQueuedRuns = 100,
  maxSubmissionsPerMinute = 10,
): Promise<{ run: RunRow; created: boolean }> {
  // Validate the full contract again at the service boundary (the route has
  // already parsed it; this keeps direct service callers honest too).
  const input = contextualAskRequestSchema.parse(rawInput);
  // P1.2-D2: validate and fingerprint the attachments BEFORE admission so the
  // run request carries their content fingerprints — a reused idempotency key
  // with changed attachment bytes is then rejected by the idempotency check.
  const prepared = prepareAskAttachments(input.attachments);
  const attachmentSummaries = prepared.map((entry) => entry.summary);
  const inkAttachment = input.attachments?.find(
    (attachment) => attachment.kind === "ink",
  );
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
      ...(input.conversationId === undefined
        ? {}
        : { conversationId: input.conversationId }),
      ...(attachmentSummaries.length === 0
        ? {}
        : { attachments: attachmentSummaries }),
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
      // The ink snapshot must anchor to this exact immutable revision and its
      // primary anchor block; all referenced blocks must exist in the AST.
      if (inkAttachment?.kind === "ink") {
        validateInkSnapshot(
          inkAttachment.snapshot,
          input.documentId,
          input.revisionId,
          input.blockId,
          resolved.ast,
        );
      }
      // Persist the accepted immutable context durably in the same
      // transaction, before the run is acknowledged.
      await storeAskAttachments(tx, runId, principal.id, prepared);
      if (input.conversationId !== undefined) {
        const conv = await tx.execute(sql`
          SELECT id, document_id, revision_id, block_id,
                 ${INCONSISTENT_EXISTS} AS inconsistent
          FROM app.tutor_conversations
          WHERE id = ${input.conversationId}
          FOR UPDATE
        `);
        const convRow = conv.rows[0];
        if (!convRow) {
          throw new ApiError(
            404,
            "CONVERSATION_NOT_FOUND",
            "Conversation not found.",
          );
        }
        if (
          String(convRow["document_id"]) !== input.documentId ||
          String(convRow["revision_id"]) !== input.revisionId ||
          String(convRow["block_id"]) !== input.blockId
        ) {
          throw new ApiError(
            409,
            "CONVERSATION_ANCHOR_MISMATCH",
            "Conversation anchors do not match the submitted document, revision and block.",
          );
        }
        // Fail closed: a conversation whose durable session could not be
        // verified against committed turns stays readable but admits no new
        // turns; the learner starts a new conversation instead.
        if (convRow["inconsistent"]) {
          throw new ApiError(
            409,
            "CONVERSATION_INCONSISTENT",
            "This conversation can no longer be continued; start a new one.",
          );
        }
        // Explicit context bound: cap the committed turns per conversation.
        const turns = await tx.execute(sql`
          SELECT count(*)::int AS n
          FROM app.tutor_messages
          WHERE conversation_id = ${input.conversationId}
            AND role = 'question'
        `);
        if (Number(turns.rows[0]?.["n"] ?? 0) >= MAX_CONVERSATION_TURNS) {
          throw new ApiError(
            409,
            "CONVERSATION_LIMIT_REACHED",
            "This conversation reached its turn limit; start a new one.",
          );
        }
        // Serialize turns within the conversation: at most one active turn.
        const active = await tx.execute(sql`
          SELECT count(*)::int AS n
          FROM app.agent_runs
          WHERE owner_id = ${principal.id}
            AND id <> ${runId}
            AND status IN (${ACTIVE_TURN_STATUSES})
            AND request->>'conversationId' = ${input.conversationId}
        `);
        if (Number(active.rows[0]?.["n"] ?? 0) > 0) {
          throw new ApiError(
            409,
            "CONVERSATION_BUSY",
            "This conversation already has an active turn; wait for it to finish.",
          );
        }
        await tx.execute(sql`
          INSERT INTO app.tutor_messages
            (conversation_id, owner_id, run_id, role, text)
          VALUES (
            ${input.conversationId},
            ${principal.id},
            ${runId},
            'question',
            ${input.question.trim()}
          )
          ON CONFLICT DO NOTHING
        `);
        await tx.execute(sql`
          UPDATE app.tutor_conversations
          SET updated_at = now()
          WHERE id = ${input.conversationId}
        `);
        return;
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
 * Commits the answer message of a conversation turn. Called only from the
 * worker's fenced success transition; the partial unique index on
 * (run_id, role='answer') makes a replayed or stale attempt a no-op, so a
 * committed answer can never be duplicated.
 */
export async function storeAnswerMessage(
  tx: DbExecutor,
  runId: string,
  ownerId: string,
  conversationId: string,
  text: string,
): Promise<void> {
  await tx.execute(sql`
    INSERT INTO app.tutor_messages
      (conversation_id, owner_id, run_id, role, text)
    VALUES (${conversationId}, ${ownerId}, ${runId}, 'answer', ${text})
    ON CONFLICT DO NOTHING
  `);
}

/**
 * Loads one persisted attachment of a run the principal owns (used to preview
 * the accepted context after reopening history). Returns null when the run or
 * the attachment does not exist for this owner.
 */
export async function getRunAttachment(
  repo: AskRepo,
  principal: Principal,
  runId: string,
  kind: string,
): Promise<{
  summary: AskAttachmentSummaryShape;
  data: Buffer | null;
  payload: unknown;
} | null> {
  return withPrincipal(repo.db, principal, async (tx) => {
    const owned = await tx.execute(sql`
      SELECT 1 FROM app.agent_runs
      WHERE id = ${runId} AND owner_id = ${principal.id}
      LIMIT 1
    `);
    if (owned.rows.length === 0) return null;
    const stored = await loadAskAttachment(tx, runId, principal.id, kind);
    if (!stored) return null;
    const request = await tx.execute(sql`
      SELECT request FROM app.agent_runs WHERE id = ${runId} LIMIT 1
    `);
    const summaries = requestAttachmentSummaries(request.rows[0]?.["request"]);
    const summary = summaries.find((entry) => entry.kind === stored.kind);
    if (!summary) return null;
    return { summary, data: stored.data, payload: stored.payload };
  });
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
             i.created_at, r.status, r.error_code, r.output, r.finished_at,
             r.request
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
        attachments: requestAttachmentSummaries(row["request"]),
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

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `<timestamp>|<id>` where timestamp is exactly the PG-rendered value of the
 * keyset column (to_char ... US, 6 fractional digits); the keyset predicate
 * re-parses it with `::timestamptz`, so the position round-trips without
 * precision loss. The cursor carries only a position; every query independently
 * derives owner scope from the trusted principal and reapplies its current filter.
 */
const CONVERSATION_CURSOR_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{6})Z\|([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const MAX_CONVERSATION_CURSOR_PLACEHOLDER = "x".repeat(
  MAX_AGENT_CONVERSATION_CURSOR_LENGTH,
);

const AT_TEXT = (column: string) =>
  sql.raw(
    `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
  );

function parseConversationCursor(cursor: string): { at: string; id: string } {
  const match = CONVERSATION_CURSOR_RE.exec(cursor);
  if (!match) {
    throw new ApiError(400, "INVALID_CURSOR", "Malformed agent read cursor.");
  }
  const y = Number(match[1]);
  const mo = Number(match[2]);
  const d = Number(match[3]);
  const h = Number(match[4]);
  const mi = Number(match[5]);
  const s = Number(match[6]);
  const id = match[8]!;
  if (!UUID_RE.test(id)) {
    throw new ApiError(400, "INVALID_CURSOR", "Malformed agent read cursor.");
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
    throw new ApiError(400, "INVALID_CURSOR", "Malformed agent read cursor.");
  }
  const at = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}.${match[7]}Z`;
  return { at, id };
}

function toConversationDescriptor(
  row: Record<string, unknown>,
): AgentConversationDescriptor {
  return agentConversationDescriptorSchema.parse({
    id: String(row["id"]),
    documentId: String(row["document_id"]),
    revisionId: String(row["revision_id"]),
    blockId: String(row["block_id"]),
    state: row["inconsistent"] ? "inconsistent" : "active",
    documentTitle:
      row["document_title"] == null ? null : String(row["document_title"]),
    createdAt: toIso(row["created_at"]),
    updatedAt: toIso(row["updated_at"]),
  });
}

/**
 * Owner-wide discovery of the principal's committed tutor conversations,
 * newest first. The owner scope comes from FORCE RLS (principal bound by
 * withPrincipal); an optional documentId narrows the page. The published
 * revision visibility join (document+revision+owner) adds the immutable
 * title, and a conversation whose revision row is absent stays visible with
 * a null title. Keyset continuation on (created_at, id) with the exact PG
 * timestamp never gaps or duplicates on an unchanged dataset; the page's
 * serialized JSON stays within MAX_AGENT_READ_RESULT_BYTES (envelope first,
 * then descriptors), continuing via `next` when the byte budget cuts first.
 */
export async function listOwnedTutorConversations(
  repo: AskRepo,
  principal: Principal,
  parsedInput: AgentListConversationsInput,
): Promise<AgentListConversationsResult> {
  const cursor =
    parsedInput.after === undefined
      ? null
      : parseConversationCursor(parsedInput.after);
  return withPrincipal(
    repo.db,
    principal,
    async (tx) => {
      const result = await tx.execute(sql`
      SELECT app.tutor_conversations.id,
             app.tutor_conversations.document_id,
             app.tutor_conversations.revision_id,
             app.tutor_conversations.block_id,
             ${INCONSISTENT_EXISTS} AS inconsistent,
             app.tutor_conversations.created_at,
             app.tutor_conversations.updated_at,
             r.ast->>'title' AS document_title,
             ${AT_TEXT("app.tutor_conversations.created_at")} AS created_at_text
      FROM app.tutor_conversations
      LEFT JOIN app.document_revisions r
        ON r.document_id = app.tutor_conversations.document_id
        AND r.id = app.tutor_conversations.revision_id
        AND r.owner_id = app.tutor_conversations.owner_id
      WHERE (${parsedInput.documentId === undefined ? sql.raw("true") : sql`app.tutor_conversations.document_id = ${parsedInput.documentId}`})
        AND (${cursor === null ? sql.raw("true") : sql`(app.tutor_conversations.created_at, app.tutor_conversations.id) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`})
      ORDER BY app.tutor_conversations.created_at DESC,
               app.tutor_conversations.id DESC
      LIMIT ${parsedInput.limit + 1}
    `);
      const rows = result.rows;
      const envelopeBytes = Buffer.byteLength(
        JSON.stringify({
          conversations: [],
          next: MAX_CONVERSATION_CURSOR_PLACEHOLDER,
        }),
        "utf8",
      );
      const itemBudget = MAX_AGENT_READ_RESULT_BYTES - envelopeBytes;
      const conversations = [];
      let bytes = 0;
      let hasMore = rows.length > parsedInput.limit;
      let last: Record<string, unknown> | null = null;
      for (let i = 0; i < rows.length; i++) {
        if (conversations.length >= parsedInput.limit) break;
        const row = rows[i]!;
        const descriptor = toConversationDescriptor(row);
        const withComma =
          Buffer.byteLength(JSON.stringify(descriptor), "utf8") +
          (conversations.length > 0 ? 1 : 0);
        if (bytes + withComma > itemBudget) {
          if (i + 1 < rows.length) hasMore = true;
          break;
        }
        bytes += withComma;
        conversations.push(descriptor);
        last = row;
      }
      return agentListConversationsResultSchema.parse({
        conversations,
        next:
          hasMore && last !== null
            ? `${String(last["created_at_text"])}|${String(last["id"])}`
            : null,
      });
    },
    { accessMode: "read only" },
  );
}

/**
 * Chronological read of one conversation's committed messages: the existing
 * turn order (q.created_at, q.id) with each answer directly after its
 * question — serialized admission (at most one active run per conversation)
 * makes answer commits and later question admissions strictly ordered, so
 * the flattened order is exactly chronological. A message's stable id is its
 * tutor_messages row id; each message carries the durable run id and the run
 * status. The answer is exposed only when it is the same owner, conversation
 * and run as its question AND the run succeeded; failed, cancelled, stale or
 * foreign turns never publish one.
 *
 * Bounded read: SQL LIMIT caps the page, oversized text never crosses the
 * wire (octet_length CASE marks it "too_large"), and the page's serialized
 * JSON stays within MAX_AGENT_READ_RESULT_BYTES (envelope reserved first)
 * with the non-fitting tail delivered as explicit "budget" omissions; `next`
 * continues the keyset so no message is ever dropped. Returns null when no
 * conversation is visible to the principal.
 */
export async function readCommittedTutorMessages(
  repo: AskRepo,
  principal: Principal,
  parsedInput: AgentReadConversationInput,
): Promise<AgentReadConversationResult | null> {
  const cursor =
    parsedInput.after === undefined
      ? null
      : parseConversationCursor(parsedInput.after);
  return withPrincipal(
    repo.db,
    principal,
    async (tx) => {
      const conv = await tx.execute(sql`
      SELECT app.tutor_conversations.id,
             app.tutor_conversations.document_id,
             app.tutor_conversations.revision_id,
             app.tutor_conversations.block_id,
             ${INCONSISTENT_EXISTS} AS inconsistent,
             app.tutor_conversations.created_at,
             app.tutor_conversations.updated_at,
             r.ast->>'title' AS document_title
      FROM app.tutor_conversations
      LEFT JOIN app.document_revisions r
        ON r.document_id = app.tutor_conversations.document_id
        AND r.id = app.tutor_conversations.revision_id
        AND r.owner_id = app.tutor_conversations.owner_id
      WHERE app.tutor_conversations.id = ${parsedInput.conversationId}
      LIMIT 1
    `);
      if (conv.rows.length === 0) return null;
      const descriptor = toConversationDescriptor(conv.rows[0]!);
      const envelopeBytes = Buffer.byteLength(
        JSON.stringify({
          conversation: descriptor,
          messages: [],
          next: MAX_CONVERSATION_CURSOR_PLACEHOLDER,
        }),
        "utf8",
      );
      const messageBudget = MAX_AGENT_READ_RESULT_BYTES - envelopeBytes;
      const turns = await tx.execute(sql`
      SELECT q.id AS question_id, q.created_at AS question_at,
             ${AT_TEXT("q.created_at")} AS question_at_text,
             q.run_id, r.status, r.error_code,
             CASE WHEN octet_length(q.text) > ${MAX_AGENT_READ_RESULT_BYTES}
                  THEN NULL ELSE q.text END AS question,
             octet_length(q.text) > ${MAX_AGENT_READ_RESULT_BYTES} AS question_oversized,
             CASE WHEN r.status = 'succeeded' THEN a.id ELSE NULL END AS answer_id,
             CASE WHEN r.status = 'succeeded' THEN a.created_at ELSE NULL END AS answer_at,
             CASE WHEN r.status = 'succeeded' THEN ${AT_TEXT("a.created_at")} ELSE NULL END AS answer_at_text,
             CASE WHEN r.status = 'succeeded'
                        AND octet_length(a.text) > ${MAX_AGENT_READ_RESULT_BYTES}
                  THEN NULL
                  WHEN r.status = 'succeeded' THEN a.text
                  ELSE NULL END AS answer,
             r.status = 'succeeded'
               AND octet_length(a.text) > ${MAX_AGENT_READ_RESULT_BYTES} AS answer_oversized
      FROM app.tutor_messages q
      JOIN app.agent_runs r
        ON r.id = q.run_id AND r.owner_id = q.owner_id
      LEFT JOIN app.tutor_messages a
        ON a.run_id = q.run_id AND a.role = 'answer'
        AND a.owner_id = q.owner_id AND a.conversation_id = q.conversation_id
      WHERE q.role = 'question'
        AND q.conversation_id = ${parsedInput.conversationId}
        AND (${parsedInput.runId === undefined ? sql.raw("true") : sql`q.run_id = ${parsedInput.runId}`})
        AND (${
          cursor === null
            ? sql.raw("true")
            : sql`(
              (q.created_at, q.id) > (${cursor.at}::timestamptz, ${cursor.id}::uuid)
              OR (a.created_at, a.id) > (${cursor.at}::timestamptz, ${cursor.id}::uuid)
            )`
        })
      ORDER BY q.created_at, q.id
      LIMIT ${parsedInput.limit + 1}
    `);
      const rows = turns.rows;
      const delivered: Array<{
        id: string;
        runId: string;
        role: "question" | "answer";
        status: string;
        errorCode: string | null;
        createdAt: string;
        text: string | null;
        omitted: string | null;
      }> = [];
      let bytes = 0;
      let lastKey: { at: string; id: string } | null = null;
      let heldBack = false;
      for (const row of rows) {
        const runId = String(row["run_id"]);
        const status = String(row["status"]);
        const errorCode =
          row["error_code"] == null ? null : String(row["error_code"]);
        const answerShown = row["answer_id"] != null && status === "succeeded";
        const parts: Array<{
          entry: {
            id: string;
            runId: string;
            role: "question" | "answer";
            status: string;
            errorCode: string | null;
            createdAt: string;
            text: string | null;
            omitted: string | null;
          };
          key: string;
        }> = [
          {
            entry: {
              id: String(row["question_id"]),
              runId,
              role: "question",
              status,
              errorCode,
              createdAt: toIso(row["question_at"]),
              text: row["question_oversized"]
                ? null
                : String(row["question"] ?? ""),
              omitted: row["question_oversized"] ? "too_large" : null,
            },
            key: String(row["question_at_text"]),
          },
          ...(answerShown
            ? [
                {
                  entry: {
                    id: String(row["answer_id"]),
                    runId,
                    role: "answer" as const,
                    status: "succeeded",
                    errorCode: null,
                    createdAt: toIso(row["answer_at"]),
                    text: row["answer_oversized"]
                      ? null
                      : String(row["answer"] ?? ""),
                    omitted: row["answer_oversized"] ? "too_large" : null,
                  },
                  key: String(row["answer_at_text"]),
                },
              ]
            : []),
        ];
        for (const { entry, key } of parts) {
          if (delivered.length >= parsedInput.limit) {
            heldBack = true;
            break;
          }
          if (
            cursor !== null &&
            !(key > cursor.at || (key === cursor.at && entry.id > cursor.id))
          ) {
            continue;
          }
          const size = Buffer.byteLength(JSON.stringify(entry), "utf8");
          const withComma = size + (delivered.length > 0 ? 1 : 0);
          if (entry.omitted === null && bytes + withComma > messageBudget) {
            entry.text = null;
            entry.omitted = "budget";
          }
          const boundedSize =
            Buffer.byteLength(JSON.stringify(entry), "utf8") +
            (delivered.length > 0 ? 1 : 0);
          if (bytes + boundedSize > messageBudget) {
            heldBack = true;
            break;
          }
          bytes += boundedSize;
          delivered.push(entry);
          lastKey = { at: key, id: entry.id };
        }
        if (heldBack) break;
      }
      const holdsMoreRows = rows.length > parsedInput.limit;
      const next =
        heldBack || holdsMoreRows
          ? lastKey === null
            ? null
            : `${lastKey.at}|${lastKey.id}`
          : null;
      return agentReadConversationResultSchema.parse({
        conversation: descriptor,
        messages: delivered,
        next,
      });
    },
    { accessMode: "read only" },
  );
}
