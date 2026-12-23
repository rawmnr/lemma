import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  agentConversationDescriptorSchema,
  agentListConversationsResultSchema,
  agentReadConversationResultSchema,
  askInteractionSchema,
  askMarkedBlockIdsSchema,
  contextualAskRequestSchema,
  documentAstSchema,
  globalConversationTurnSchema,
  MAX_AGENT_READ_RESULT_BYTES,
  MAX_CONVERSATION_TITLE_LENGTH,
  MAX_SUBJECT_CONVERSATION_PAGE_SIZE,
  startConversationRequestSchema,
  subjectConversationPageSchema,
  tutorConversationDetailSchema,
  tutorConversationListSchema,
  tutorConversationSchema,
  type AgentConversationDescriptor,
  type AgentListConversationsInput,
  type AgentListConversationsResult,
  type AgentReadConversationInput,
  type AgentReadConversationResult,
  type AgentTutorMessage,
  type AskInteraction,
  type ContextualAskRequest,
  type GlobalConversationTurn,
  type DocumentAst,
  type StartConversationRequest,
  type SubjectConversationPage,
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
import { serializedAgentReadResultBytes } from "../agent-read/serialized-result.js";
import { createRun, type RunRepo, type RunRow } from "../runs/runs-service.js";

export interface AskRepo {
  db: AppDb;
}

const CONTEXT_EXCERPT_MAX = 200;
/**
 * Extracts the PostgreSQL SQLSTATE (e.g. '23503') from a driver error,
 * walking the wrapped-cause chain exactly like the HTTP layer's unique-
 * violation detection.
 */
export function pgErrorCode(err: unknown): string | undefined {
  let current: unknown = err;
  for (
    let depth = 0;
    depth < 4 && current !== null && typeof current === "object";
    depth += 1
  ) {
    if ("code" in current && typeof current.code === "string")
      return current.code;
    if (!("cause" in current)) return undefined;
    current = current.cause;
  }
  return undefined;
}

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

/**
 * P2.0-E: turn view of a global conversation run (onboarding/learning turn
 * without a document anchor). The answer is present only on a succeeded run.
 */
export function toGlobalTurn(run: RunRow): GlobalConversationTurn {
  const stored = run.request;
  if (
    "documentId" in stored ||
    !("conversationId" in stored) ||
    !("intent" in stored)
  ) {
    throw new ApiError(
      500,
      "INTERNAL_ERROR",
      "Run is not a global conversation turn.",
    );
  }
  return globalConversationTurnSchema.parse({
    id: run.id,
    conversationId: stored.conversationId,
    intent: stored.intent,
    question: stored.question,
    attachments: requestAttachmentSummaries(stored),
    status: run.status,
    answer:
      run.status === "succeeded" && run.output
        ? { text: run.output.text }
        : null,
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
 * Exported so the onboarding resume path reports the REAL state instead of
 * fabricating an active one.
 */
export const INCONSISTENT_EXISTS = sql`
  EXISTS (
    SELECT 1
    FROM app.tutor_messages q
    JOIN app.agent_runs r ON r.id = q.run_id AND r.owner_id = q.owner_id
    WHERE q.conversation_id = app.tutor_conversations.id
      AND r.error_code IN (${INCONSISTENT_ERROR_CODES})
  )
`;

/**
 * P2.0-F: maps the typed subject columns of a conversation row to the
 * contract's discriminated `{ kind, id }` shape. The row's kind decides the
 * id column; the DB CHECK guarantees at most one is set.
 */
export function subjectOfRow(row: Record<string, unknown>) {
  const kind = row["subject_kind"];
  if (kind === "domain" && row["subject_domain_id"] != null)
    return { kind: "domain" as const, id: String(row["subject_domain_id"]) };
  if (kind === "concept" && row["subject_concept_id"] != null)
    return { kind: "concept" as const, id: String(row["subject_concept_id"]) };
  if (kind === "skill" && row["subject_skill_id"] != null)
    return { kind: "skill" as const, id: String(row["subject_skill_id"]) };
  return undefined;
}

/** Maps one conversation row to its contract shape (exported for onboarding). */
export function toConversation(row: Record<string, unknown>) {
  return tutorConversationSchema.parse({
    id: String(row["id"]),
    kind: String(row["kind"] ?? "block"),
    documentId: row["document_id"] == null ? null : String(row["document_id"]),
    revisionId: row["revision_id"] == null ? null : String(row["revision_id"]),
    blockId: row["block_id"] == null ? null : String(row["block_id"]),
    intent: row["intent"] == null ? null : String(row["intent"]),
    title: row["title"] == null ? null : String(row["title"]),
    subject: subjectOfRow(row),
    state: row["inconsistent"] ? "inconsistent" : "active",
    createdAt: toIso(row["created_at"]),
    updatedAt: toIso(row["updated_at"]),
  });
}

/**
 * Explicitly starts a new conversation: block-anchored (the
 * document/revision/block triple is authorized against the immutable revision
 * before the row is created) or global with an intent (P2.0-E: conversational
 * onboarding or free learning, no document anchor).
 */
export async function startConversation(
  repo: AskRepo,
  principal: Principal,
  rawInput: StartConversationRequest,
): Promise<TutorConversation> {
  const input = startConversationRequestSchema.parse(rawInput);
  return withPrincipal(repo.db, principal, async (tx) => {
    // P2.0-E: a global conversation carries an intent and no anchors.
    // P2.0-F: an optional typed subject is written as kind + one id column;
    // the composite (id, owner_id) FKs make an unknown or foreign entity a
    // database-level rejection — never a client-side label decision.
    if ("intent" in input) {
      const id = randomUUID();
      const subject = input.subject ?? null;
      const subjectKind = subject?.kind ?? null;
      const subjectId = subject?.id ?? null;
      try {
        const inserted = await tx.execute(sql`
          INSERT INTO app.tutor_conversations
            (id, owner_id, kind, intent,
             subject_kind, subject_domain_id, subject_concept_id, subject_skill_id)
          VALUES (
            ${id},
            ${principal.id},
            'global',
            ${input.intent},
            ${subjectKind},
            ${subjectKind === "domain" ? subjectId : null},
            ${subjectKind === "concept" ? subjectId : null},
            ${subjectKind === "skill" ? subjectId : null}
          )
          RETURNING id, kind, intent, document_id, revision_id, block_id,
                    title, subject_kind, subject_domain_id,
                    subject_concept_id, subject_skill_id,
                    false AS inconsistent,
                    created_at, updated_at
        `);
        return toConversation(inserted.rows[0]!);
      } catch (err) {
        if (pgErrorCode(err) === "23503") {
          throw new ApiError(
            404,
            "ENTITY_NOT_FOUND",
            "The subject entity does not exist for this owner.",
          );
        }
        if (pgErrorCode(err) === "23514") {
          throw new ApiError(
            400,
            "INVALID_SUBJECT",
            "The subject does not match the conversation kind.",
          );
        }
        throw err;
      }
    }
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
      RETURNING id, kind, intent, document_id, revision_id, block_id,
                title, subject_kind, subject_domain_id,
                subject_concept_id, subject_skill_id,
                false AS inconsistent,
                created_at, updated_at
    `);
    return toConversation(inserted.rows[0]!);
  });
}

/**
 * P2.0-E: lists the owner's global conversations (onboarding and learning),
 * newest first.
 */
export async function listGlobalConversations(
  repo: AskRepo,
  principal: Principal,
  limit = 50,
): Promise<TutorConversation[]> {
  const bounded = Math.min(Math.max(limit, 1), 100);
  return withPrincipal(repo.db, principal, async (tx) => {
    const result = await tx.execute(sql`
      SELECT id, kind, intent, document_id, revision_id, block_id,
             title, subject_kind, subject_domain_id,
             subject_concept_id, subject_skill_id,
             ${INCONSISTENT_EXISTS} AS inconsistent,
             created_at, updated_at
      FROM app.tutor_conversations
      WHERE kind = 'global'
      ORDER BY created_at DESC, id DESC
      LIMIT ${bounded}
    `);
    return tutorConversationListSchema.parse(result.rows.map(toConversation));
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
      SELECT id, kind, intent, document_id, revision_id, block_id,
             title, subject_kind, subject_domain_id,
             subject_concept_id, subject_skill_id,
             ${INCONSISTENT_EXISTS} AS inconsistent,
             created_at, updated_at
      FROM app.tutor_conversations
      WHERE kind = 'block'
        AND document_id = ${documentId}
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
      SELECT id, kind, intent, document_id, revision_id, block_id,
             title, subject_kind, subject_domain_id,
             subject_concept_id, subject_skill_id,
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
             r.status, r.error_code, r.finished_at, r.started_at, r.usage, r.request,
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
      turns: messages.rows.map((row) => {
        const rawUsage = row["usage"] as {
          inputTokens?: number | null;
          outputTokens?: number | null;
        } | null;
        return {
          runId: String(row["run_id"]),
          question: String(row["question"]),
          attachments: requestAttachmentSummaries(row["request"]),
          answer:
            row["status"] === "succeeded" && row["answer_text"]
              ? { text: String(row["answer_text"]) }
              : null,
          status: String(row["status"]),
          errorCode:
            row["error_code"] == null ? null : String(row["error_code"]),
          createdAt: toIso(row["question_at"]),
          completedAt:
            row["finished_at"] == null ? null : toIso(row["finished_at"]),
          startedAt:
            row["started_at"] == null ? null : toIso(row["started_at"]),
          usage:
            rawUsage == null
              ? null
              : {
                  inputTokens: rawUsage.inputTokens ?? null,
                  outputTokens: rawUsage.outputTokens ?? null,
                },
        };
      }),
    });
  });
}

/**
 * P2.0-F: owner-scoped, keyset-paginated read of the global conversations
 * attached to one Atlas entity via their typed subject. The subject's kind
 * picks the id column; the composite owner FKs plus FORCE RLS mean only the
 * owner's own conversations can ever match, and a foreign or unknown entity
 * id simply yields an empty page — never an error. Bounded like the other
 * listings, ordered by the stable (updated_at, id) keyset; `before` is the
 * previous page's `nextBefore` cursor.
 */
export async function listSubjectConversations(
  repo: AskRepo,
  principal: Principal,
  subject: { kind: "domain" | "concept" | "skill"; id: string },
  options: { limit?: number; before?: string | null } = {},
): Promise<SubjectConversationPage> {
  const limit = Math.min(
    Math.max(options.limit ?? MAX_SUBJECT_CONVERSATION_PAGE_SIZE, 1),
    MAX_SUBJECT_CONVERSATION_PAGE_SIZE,
  );
  const cursor =
    options.before == null ? null : parseConversationCursor(options.before);
  return withPrincipal(repo.db, principal, async (tx) => {
    const idColumn =
      subject.kind === "domain"
        ? sql`subject_domain_id`
        : subject.kind === "concept"
          ? sql`subject_concept_id`
          : sql`subject_skill_id`;
    const result = await tx.execute(sql`
      SELECT id, kind, intent, document_id, revision_id, block_id,
             title, subject_kind, subject_domain_id,
             subject_concept_id, subject_skill_id,
             ${INCONSISTENT_EXISTS} AS inconsistent,
             created_at, updated_at,
             ${AT_TEXT("updated_at")} AS updated_at_text
      FROM app.tutor_conversations
      WHERE kind = 'global'
        AND subject_kind = ${subject.kind}
        AND ${idColumn} = ${subject.id}
        AND (${cursor === null ? sql.raw("true") : sql`(updated_at, id) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`})
      ORDER BY updated_at DESC, id DESC
      LIMIT ${limit + 1}
    `);
    const rows = result.rows;
    const conversations = rows.slice(0, limit).map(toConversation);
    const last = rows[limit - 1];
    const nextBefore =
      rows.length > limit && last
        ? `${String(last["updated_at_text"])}|${String(last["id"])}`
        : null;
    return subjectConversationPageSchema.parse({ conversations, nextBefore });
  });
}

/** P2.0-F (#58): markdown/symbol characters a generated title may not carry. */
const GENERATED_TITLE_FORBIDDEN: Record<string, true> = {
  "#": true,
  "*": true,
  _: true,
  "`": true,
  "[": true,
  "]": true,
  "<": true,
  ">": true,
  "~": true,
  "\\": true,
};

/** P2.0-F (#58): an accepted auto-generated title is a single trimmed line
 * of at most 80 characters with no Markdown, symbols (emojis) or combining
 * marks. */
export function isValidGeneratedTitle(title: string): boolean {
  if (
    title.length < 1 ||
    title.length > MAX_CONVERSATION_TITLE_LENGTH ||
    title !== title.trim()
  )
    return false;
  for (const character of title) {
    if (character < " " || GENERATED_TITLE_FORBIDDEN[character] === true)
      return false;
  }
  if (/[\p{M}\p{S}]/u.test(title)) return false;
  return true;
}

/**
 * P2.0-F (#58): generates the short title of a global conversation after its
 * FIRST committed answer and ATTEMPTS it exactly once per conversation. The
 * attempt is claimed atomically BEFORE the provider call by setting
 * `title_attempted_at` in a single qualifying UPDATE — qualification keys on
 * the run attached to the EARLIEST committed question that already has a
 * committed answer, not on a total answer count: the first turn's title
 * generation runs after its success transaction, when the next turn may
 * already be admitted and committed, and a failed or cancelled earlier turn
 * has no answer and must not suppress title generation. Racing deliveries,
 * job redelivery, a concurrent worker or a later turn can never call the
 * generator again — even when the attempt fails, times out or the process
 * dies, leaving `title` NULL (fail-soft: the turn was already committed as
 * succeeded and no new durable run exists). A successful title persists only
 * while it is still NULL and is never overwritten. Setting the title or the
 * attempt marker never bumps `updated_at` (it is metadata, not activity).
 */
export async function generateConversationTitleIfFirstAnswer(
  repo: AskRepo,
  principal: Principal,
  runId: string,
  conversationId: string,
  generate: (prompt: string, signal: AbortSignal) => Promise<string>,
  opts: { signal: AbortSignal; log?: (message: string) => void } = {
    signal: new AbortController().signal,
  },
): Promise<void> {
  const log = opts.log ?? (() => undefined);
  try {
    // Exactly-once claim (#58): one atomic UPDATE both qualifies the
    // conversation (global, no title yet, no prior attempt) and records the
    // attempt. Qualification identifies the EARLIEST committed question that
    // already has a committed answer and requires that question to be THIS
    // run's — never a total answer count: the first turn's finalization may
    // legitimately lag a later committed answer (title generation runs after
    // its success transaction, admitting the next turn), and a failed or
    // cancelled earlier turn has no answer and must not suppress title
    // generation. Only the winning worker observes a returned row and
    // proceeds to the provider; every other delivery — a racing worker, a
    // later turn, a replay — is a no-op from now on.
    let claimed = false;
    await withPrincipal(repo.db, principal, async (tx) => {
      const result = await tx.execute(sql`
        UPDATE app.tutor_conversations
        SET title_attempted_at = now()
        WHERE id = ${conversationId}
          AND kind = 'global'
          AND title IS NULL
          AND title_attempted_at IS NULL
          AND ${runId} = (
            SELECT q.run_id
            FROM app.tutor_messages q
            JOIN app.tutor_messages a
              ON a.run_id = q.run_id
             AND a.conversation_id = q.conversation_id
             AND a.role = 'answer'
             AND a.owner_id = q.owner_id
            WHERE q.conversation_id = ${conversationId}
              AND q.role = 'question'
            ORDER BY q.created_at, q.id
            LIMIT 1
          )
        RETURNING id
      `);
      claimed = result.rows.length === 1;
    });
    if (!claimed) return;
    let question = "";
    await withPrincipal(repo.db, principal, async (tx) => {
      const rows = await tx.execute(sql`
        SELECT q.text AS text
        FROM app.tutor_messages q
        WHERE q.conversation_id = ${conversationId}
          AND q.role = 'question'
          AND q.run_id = ${runId}
        LIMIT 1
      `);
      question = String(rows.rows[0]?.["text"] ?? "");
    });
    const title = (await generate(question, opts.signal))
      .replace(/\s+/g, " ")
      .trim();
    if (!isValidGeneratedTitle(title)) {
      log(
        `Conversation title rejected for ${conversationId}: ${JSON.stringify(title)}`,
      );
      return;
    }
    await withPrincipal(repo.db, principal, async (tx) => {
      await tx.execute(sql`
        UPDATE app.tutor_conversations
        SET title = ${title}
        WHERE id = ${conversationId}
          AND kind = 'global'
          AND title IS NULL
      `);
    });
  } catch (err) {
    // Fail-soft: any failure leaves the title NULL; the committed turn and
    // its run outcome are never affected. The claim stays recorded, so the
    // provider is never called again for this conversation.
    log(
      `Conversation title generation failed for ${conversationId}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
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
  if (input.conversationId !== undefined) {
    input.conversationId = input.conversationId.toLowerCase();
  }
  // P2.0-E: the anchor triple is all-or-nothing (contract-enforced); a request
  // without anchors is a turn of a global conversation.
  const anchored = input.documentId !== undefined;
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
      // P2.0-E: a global conversation turn carries no document anchors.
      ...(anchored
        ? {
            documentId: input.documentId!,
            revisionId: input.revisionId!,
            blockId: input.blockId!,
          }
        : {}),
      question: input.question,
      ...(input.conversationId === undefined
        ? {}
        : { conversationId: input.conversationId }),
      ...(input.intent === undefined ? {} : { intent: input.intent }),
      ...(attachmentSummaries.length === 0
        ? {}
        : { attachments: attachmentSummaries }),
    },
    async (tx, runId) => {
      // P2.0-E: an anchored request against a GLOBAL conversation is a
      // mismatch regardless of the anchors' validity — fail before any block
      // resolution. (Block conversations keep the original precedence below.)
      if (input.conversationId !== undefined && anchored) {
        const kind = await tx.execute(sql`
          SELECT kind FROM app.tutor_conversations
          WHERE id = ${input.conversationId}
          LIMIT 1
        `);
        const kindRow = kind.rows[0];
        if (kindRow && String(kindRow["kind"]) === "global") {
          throw new ApiError(
            409,
            "CONVERSATION_ANCHOR_MISMATCH",
            "A global conversation has no document anchors.",
          );
        }
      }
      // Anchored requests (standalone asks and block conversation turns)
      // resolve and authorize the document block FIRST, preserving the
      // original error precedence (DOCUMENT_NOT_FOUND / BLOCK_NOT_FOUND
      // before any conversation check). P2.0-E: global conversation turns carry
      // no anchors and skip this entirely.
      if (anchored) {
        const resolved = await resolveAuthorizedBlockTx(
          tx,
          principal.id,
          input.documentId!,
          input.revisionId!,
          input.blockId!,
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
            input.documentId!,
            input.revisionId!,
            input.blockId!,
            resolved.ast,
          );
        }
        // Persist the accepted immutable context durably in the same
        // transaction, before the run is acknowledged.
        await storeAskAttachments(tx, runId, principal.id, prepared);
      }
      // P2.0-E: when this is a turn, resolve the conversation row (FOR UPDATE)
      // and check kind/intent/anchors. A global conversation carries no anchors
      // and takes text-only turns; a block conversation requires the full
      // matching anchor triple and no intent.
      let convRow: Record<string, unknown> | undefined;
      if (input.conversationId !== undefined) {
        const conv = await tx.execute(sql`
          SELECT id, kind, intent, document_id, revision_id, block_id, archived_at,
                 ${INCONSISTENT_EXISTS} AS inconsistent
          FROM app.tutor_conversations
          WHERE id = ${input.conversationId}
          FOR UPDATE
        `);
        convRow = conv.rows[0];
        if (!convRow) {
          throw new ApiError(
            404,
            "CONVERSATION_NOT_FOUND",
            "Conversation not found.",
          );
        }
        if (convRow["archived_at"] !== null) {
          throw new ApiError(
            409,
            "CONVERSATION_ARCHIVED",
            "This conversation is archived.",
          );
        }
        const convKind = String(convRow["kind"] ?? "block");
        if (convKind === "global") {
          if (anchored) {
            throw new ApiError(
              409,
              "CONVERSATION_ANCHOR_MISMATCH",
              "A global conversation has no document anchors.",
            );
          }
          if ((convRow["intent"] ?? null) !== (input.intent ?? null)) {
            throw new ApiError(
              409,
              "CONVERSATION_INTENT_MISMATCH",
              "The turn intent does not match this conversation's intent.",
            );
          }
          // Global turns are text-only in this increment: no ink/image/
          // transcription attachments without a document anchor.
          if (attachmentSummaries.length > 0) {
            throw new ApiError(
              400,
              "INVALID_REQUEST",
              "Attachments are not supported on global conversation turns.",
            );
          }
          if (input.question.length === 0) {
            throw new ApiError(
              400,
              "INVALID_REQUEST",
              "A global conversation turn needs a non-empty question.",
            );
          }
        } else {
          if (!anchored) {
            throw new ApiError(
              409,
              "CONVERSATION_ANCHOR_MISMATCH",
              "This conversation is anchored to a document block; submit documentId, revisionId and blockId.",
            );
          }
          if (input.intent !== undefined) {
            throw new ApiError(
              409,
              "CONVERSATION_INTENT_MISMATCH",
              "A block-anchored conversation turn carries no intent.",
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
        }
      }
      if (input.conversationId !== undefined && convRow !== undefined) {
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
            AND lower(request->>'conversationId') = ${input.conversationId}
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
      // Standalone ask: the contract requires the full anchor triple here.
      await tx.execute(sql`
        INSERT INTO app.ask_interactions
          (run_id, owner_id, document_id, revision_id, block_id, question)
        VALUES (
          ${runId},
          ${principal.id},
          ${input.documentId!},
          ${input.revisionId!},
          ${input.blockId!},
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

/** Returns block ids with standalone or persistent Ask question turns. */
export async function listMarkedAskBlockIds(
  repo: AskRepo,
  principal: Principal,
  documentId: string,
  revisionId: string,
): Promise<string[]> {
  return withPrincipal(repo.db, principal, async (tx) => {
    const result = await tx.execute(sql`
      SELECT block_id
      FROM app.ask_interactions
      WHERE owner_id = ${principal.id}
        AND document_id = ${documentId}
        AND revision_id = ${revisionId}
      UNION
      SELECT c.block_id
      FROM app.tutor_conversations c
      WHERE c.owner_id = ${principal.id}
        AND c.kind = 'block'
        AND c.document_id = ${documentId}
        AND c.revision_id = ${revisionId}
        AND EXISTS (
          SELECT 1
          FROM app.tutor_messages q
          WHERE q.conversation_id = c.id
            AND q.owner_id = c.owner_id
            AND q.role = 'question'
        )
      ORDER BY block_id
    `);
    return askMarkedBlockIdsSchema.parse(
      result.rows.map((row) => String(row["block_id"])),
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
  // P2.0-E R1: descriptors cover both kinds — a block conversation carries its
  // anchor triple and no intent, a global one the reverse (CHECK-mirrored).
  return agentConversationDescriptorSchema.parse({
    id: String(row["id"]),
    kind: String(row["kind"]),
    documentId: row["document_id"] == null ? null : String(row["document_id"]),
    revisionId: row["revision_id"] == null ? null : String(row["revision_id"]),
    blockId: row["block_id"] == null ? null : String(row["block_id"]),
    intent: row["intent"] == null ? null : String(row["intent"]),
    state: row["inconsistent"] ? "inconsistent" : "active",
    documentTitle:
      row["document_title"] == null ? null : String(row["document_title"]),
    createdAt: toIso(row["created_at"]),
    updatedAt: toIso(row["updated_at"]),
  });
}

/**
 * Owner-wide discovery of the principal's committed tutor conversations —
 * block AND global — newest first. The owner scope comes from FORCE RLS
 * (principal bound by withPrincipal); an optional documentId narrows the
 * page (global conversations have no document, so they only match an absent
 * documentId), and an optional kind narrows to one conversation kind. The
 * published revision visibility join (document+revision+owner) adds the
 * immutable title, and a conversation whose revision row is absent stays
 * visible with a null title. Keyset continuation on (created_at, id) with
 * the exact PG timestamp never gaps or duplicates on an unchanged dataset.
 * Page sizing measures the complete success envelope and returned
 * continuation.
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
             app.tutor_conversations.kind,
             app.tutor_conversations.intent,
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
      WHERE (${parsedInput.kind === undefined ? sql.raw("true") : sql`app.tutor_conversations.kind = ${parsedInput.kind}`})
        AND (${parsedInput.documentId === undefined ? sql.raw("true") : sql`app.tutor_conversations.document_id = ${parsedInput.documentId}`})
        AND (${cursor === null ? sql.raw("true") : sql`(app.tutor_conversations.created_at, app.tutor_conversations.id) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`})
      ORDER BY app.tutor_conversations.created_at DESC,
               app.tutor_conversations.id DESC
      LIMIT ${parsedInput.limit + 1}
    `);
      const rows = result.rows;
      const conversations: AgentConversationDescriptor[] = [];
      let next: string | null = null;
      for (let index = 0; index < rows.length; index++) {
        if (conversations.length >= parsedInput.limit) break;
        const row = rows[index]!;
        const descriptor = toConversationDescriptor(row);
        const itemCursor =
          index < rows.length - 1
            ? `${String(row["created_at_text"])}|${String(row["id"])}`
            : null;
        const candidate = {
          conversations: [...conversations, descriptor],
          next: itemCursor,
        };
        if (
          serializedAgentReadResultBytes(candidate) >
          MAX_AGENT_READ_RESULT_BYTES
        ) {
          if (conversations.length === 0) {
            throw new ApiError(
              413,
              "RESULT_TOO_LARGE",
              "Conversation descriptor exceeds the serialized output limit.",
            );
          }
          break;
        }
        conversations.push(descriptor);
        next = itemCursor;
      }
      return agentListConversationsResultSchema.parse({ conversations, next });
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
 * Bounded read: SQL LIMIT caps the page and oversized text never crosses the
 * wire. A message that fits alone moves to the next page when the current
 * page is full. A message that cannot fit in an otherwise empty response is
 * represented by an explicit "too_large" descriptor. Returns null when no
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
             app.tutor_conversations.kind,
             app.tutor_conversations.intent,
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
      type Entry = AgentTutorMessage;
      const entries: Array<{ entry: Entry; key: string }> = [];
      for (const row of turns.rows) {
        const runId = String(row["run_id"]);
        const status = String(row["status"]) as AgentTutorMessage["status"];
        const errorCode =
          row["error_code"] == null ? null : String(row["error_code"]);
        const answerShown = row["answer_id"] != null && status === "succeeded";
        const parts: Array<{ entry: Entry; key: string }> = [
          {
            entry: {
              id: String(row["question_id"]),
              runId,
              role: "question" as const,
              status,
              errorCode,
              createdAt: toIso(row["question_at"]),
              text: row["question_oversized"]
                ? null
                : String(row["question"] ?? ""),
              omitted: row["question_oversized"]
                ? ("too_large" as const)
                : null,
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
                    status: "succeeded" as const,
                    errorCode: null,
                    createdAt: toIso(row["answer_at"]),
                    text: row["answer_oversized"]
                      ? null
                      : String(row["answer"] ?? ""),
                    omitted: row["answer_oversized"]
                      ? ("too_large" as const)
                      : null,
                  },
                  key: String(row["answer_at_text"]),
                },
              ]
            : []),
        ];
        for (const part of parts) {
          if (
            cursor === null ||
            part.key > cursor.at ||
            (part.key === cursor.at && part.entry.id > cursor.id)
          ) {
            entries.push(part);
          }
        }
      }

      const delivered: Entry[] = [];
      let next: string | null = null;
      let lastKey: string | null = null;
      for (let index = 0; index < entries.length; index++) {
        if (delivered.length >= parsedInput.limit) break;
        const { entry, key } = entries[index]!;
        const itemCursor =
          index < entries.length - 1 ? `${key}|${entry.id}` : null;
        const candidate = {
          conversation: descriptor,
          messages: [...delivered, entry],
          next: itemCursor,
        };
        if (
          serializedAgentReadResultBytes(candidate) >
          MAX_AGENT_READ_RESULT_BYTES
        ) {
          const fitsEmptyPage =
            serializedAgentReadResultBytes({
              conversation: descriptor,
              messages: [entry],
              next: itemCursor,
            }) <= MAX_AGENT_READ_RESULT_BYTES;
          if (delivered.length > 0 && fitsEmptyPage) {
            next = lastKey;
            break;
          }

          const omitted =
            entry.omitted === "too_large"
              ? entry
              : { ...entry, text: null, omitted: "too_large" as const };
          const omittedPage = {
            conversation: descriptor,
            messages: [...delivered, omitted],
            next: itemCursor,
          };
          if (
            serializedAgentReadResultBytes(omittedPage) >
            MAX_AGENT_READ_RESULT_BYTES
          ) {
            if (delivered.length === 0) {
              throw new ApiError(
                413,
                "RESULT_TOO_LARGE",
                "Conversation message descriptor exceeds the serialized output limit.",
              );
            }
            next = lastKey;
            break;
          }
          delivered.push(omitted);
        } else {
          delivered.push(entry);
        }
        lastKey = `${key}|${entry.id}`;
        next = itemCursor;
      }
      return agentReadConversationResultSchema.parse({
        conversation: descriptor,
        messages: delivered,
        next,
      });
    },
    { accessMode: "read only" },
  );
}
