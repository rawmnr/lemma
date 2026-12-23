import { Hono } from "hono";
import {
  MAX_ASK_BODY_BYTES,
  MAX_CONVERSATION_CURSOR_LENGTH,
  MAX_SUBJECT_CONVERSATION_PAGE_SIZE,
  askInteractionListSchema,
  askMarkedBlockIdsSchema,
  askInteractionSchema,
  contextualAskRequestSchema,
  globalConversationTurnSchema,
  startConversationRequestSchema,
  subjectConversationPageSchema,
  tutorConversationDetailSchema,
  tutorConversationListSchema,
  tutorConversationSchema,
} from "@lemma/contracts";
import type { AppContext } from "../app.js";
import type { AppEnv, SessionUser } from "../http/env.js";
import { DEFAULT_BODY_DEADLINE_MS } from "../http/body.js";
import { httpError, parseBody, parseBoundedBody } from "../http/errors.js";
import { makeRequireUser } from "../http/middleware.js";
import {
  createContextualAsk,
  getConversationDetail,
  getRunAttachment,
  listBlockInteractions,
  listMarkedAskBlockIds,
  listConversations,
  listGlobalConversations,
  listSubjectConversations,
  startConversation,
  toAskInteraction,
  toGlobalTurn,
  type AskRepo,
} from "./ask-service.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function principalOf(user: SessionUser) {
  return { id: user.id, role: user.role };
}

export function askApi(ctx: AppContext): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const requireUser = makeRequireUser(ctx.auth, ctx.config);
  app.use("*", requireUser);
  const repo: AskRepo = { db: ctx.db };

  // Submit a contextual Ask: document ID, revision ID, block ID, question,
  // optional multimodal attachments and an idempotency key. The body is read
  // with a hard byte cap (P1.2-D2 attachments can carry a bounded base64
  // crop); the server resolves and authorizes the source content from the
  // immutable revision before admitting the durable run.
  app.post("/", async (c) => {
    const body = await parseBoundedBody(
      c,
      contextualAskRequestSchema,
      MAX_ASK_BODY_BYTES,
      DEFAULT_BODY_DEADLINE_MS,
    );
    if (!body.ok) return body.response;
    const user = c.get("user");
    const { run, created } = await createContextualAsk(
      ctx.repo,
      principalOf(user),
      body.value,
      ctx.config.maxRunSeconds,
      ctx.config.maxActiveRunsPerOwner,
      ctx.config.maxGlobalQueuedRuns,
      ctx.config.maxRunSubmissionsPerMinute,
    );
    // P2.0-E: a global conversation turn has no document anchor and returns
    // the global turn shape; block/standalone asks keep the interaction shape.
    if (!("documentId" in run.request)) {
      return c.json(
        globalConversationTurnSchema.parse(toGlobalTurn(run)),
        created ? 201 : 200,
      );
    }
    return c.json(
      askInteractionSchema.parse(toAskInteraction(run)),
      created ? 201 : 200,
    );
  });

  // Explicitly start a new persistent tutor conversation on a block.
  app.post("/conversations", async (c) => {
    const body = await parseBody(c, startConversationRequestSchema);
    if (!body.ok) return body.response;
    const user = c.get("user");
    const conversation = await startConversation(
      repo,
      principalOf(user),
      body.value,
    );
    return c.json(tutorConversationSchema.parse(conversation), 201);
  });

  // List conversations: a block's conversations (documentId + blockId
  // required), or — with kind=global (P2.0-E) — the owner's global onboarding
  // and learning conversations (reopen/resume entry points).
  app.get("/conversations", async (c) => {
    const user = c.get("user");
    if (c.req.query("kind") === "global") {
      const conversations = await listGlobalConversations(
        repo,
        principalOf(user),
      );
      return c.json(tutorConversationListSchema.parse(conversations));
    }
    // P2.0-F: the global conversations attached to one Atlas entity
    // (subjectKind + subjectId), owner-scoped and keyset-paginated.
    if (c.req.query("kind") === "subject") {
      const subjectKind = c.req.query("subjectKind");
      const subjectId = c.req.query("subjectId");
      const before = c.req.query("before");
      const limitRaw = c.req.query("limit");
      if (
        (subjectKind !== "domain" &&
          subjectKind !== "concept" &&
          subjectKind !== "skill") ||
        !subjectId ||
        !UUID_RE.test(subjectId)
      ) {
        return httpError(
          c,
          400,
          "VALIDATION_ERROR",
          "subjectKind must be domain, concept or skill and subjectId must be a UUID.",
        );
      }
      if (
        before !== undefined &&
        before.length > MAX_CONVERSATION_CURSOR_LENGTH
      ) {
        return httpError(
          c,
          400,
          "VALIDATION_ERROR",
          "before exceeds the conversation cursor bound.",
        );
      }
      let limit: number | undefined;
      if (limitRaw !== undefined) {
        limit = Number(limitRaw);
        if (
          !Number.isInteger(limit) ||
          limit < 1 ||
          limit > MAX_SUBJECT_CONVERSATION_PAGE_SIZE
        ) {
          return httpError(
            c,
            400,
            "VALIDATION_ERROR",
            "limit must be an integer between 1 and 50.",
          );
        }
      }
      const page = await listSubjectConversations(
        repo,
        principalOf(user),
        { kind: subjectKind, id: subjectId },
        {
          ...(limit === undefined ? {} : { limit }),
          ...(before === undefined ? {} : { before }),
        },
      );
      return c.json(subjectConversationPageSchema.parse(page));
    }
    const documentId = c.req.query("documentId");
    const blockId = c.req.query("blockId");
    const revisionId = c.req.query("revisionId");
    if (
      !documentId ||
      !UUID_RE.test(documentId) ||
      !blockId ||
      !UUID_RE.test(blockId) ||
      (revisionId !== undefined && !UUID_RE.test(revisionId))
    ) {
      return httpError(
        c,
        400,
        "VALIDATION_ERROR",
        "Query parameters documentId and blockId must be UUIDs; revisionId, when present, must be a UUID.",
      );
    }
    const conversations = await listConversations(
      repo,
      principalOf(user),
      documentId,
      blockId,
      revisionId,
    );
    return c.json(tutorConversationListSchema.parse(conversations));
  });

  // Resume one conversation with its committed turns, chronologically.
  app.get("/conversations/:id", async (c) => {
    const id = c.req.param("id");
    if (!UUID_RE.test(id)) {
      return httpError(
        c,
        400,
        "VALIDATION_ERROR",
        "Conversation id must be a UUID.",
      );
    }
    const user = c.get("user");
    const detail = await getConversationDetail(repo, principalOf(user), id);
    if (!detail) {
      return httpError(
        c,
        404,
        "CONVERSATION_NOT_FOUND",
        "Conversation not found.",
      );
    }
    return c.json(tutorConversationDetailSchema.parse(detail));
  });

  // Fetch one persisted attachment of an owner-authorized run (preview of the
  // accepted immutable context after reopening history). Binary crops are
  // returned as base64 JSON; ink snapshots and transcriptions as their payload.
  app.get("/turns/:runId/attachments/:kind", async (c) => {
    const runId = c.req.param("runId");
    const kind = c.req.param("kind");
    if (!UUID_RE.test(runId)) {
      return httpError(c, 400, "VALIDATION_ERROR", "Run id must be a UUID.");
    }
    if (kind !== "ink" && kind !== "image" && kind !== "transcription") {
      return httpError(
        c,
        400,
        "VALIDATION_ERROR",
        "Attachment kind must be ink, image or transcription.",
      );
    }
    const user = c.get("user");
    const attachment = await getRunAttachment(
      repo,
      principalOf(user),
      runId,
      kind,
    );
    if (!attachment) {
      return httpError(c, 404, "ATTACHMENT_NOT_FOUND", "Attachment not found.");
    }
    return c.json({
      ...attachment.summary,
      ...(attachment.data
        ? { dataBase64: attachment.data.toString("base64") }
        : {}),
      ...(attachment.payload !== null && attachment.payload !== undefined
        ? { payload: attachment.payload }
        : {}),
    });
  });

  // One owner-scoped query returns only blocks with standalone or persistent
  // Ask question turns for this exact immutable document revision.
  app.get("/marked-blocks", async (c) => {
    const documentId = c.req.query("documentId");
    const revisionId = c.req.query("revisionId");
    if (
      !documentId ||
      !UUID_RE.test(documentId) ||
      !revisionId ||
      !UUID_RE.test(revisionId)
    ) {
      return httpError(
        c,
        400,
        "VALIDATION_ERROR",
        "Query parameters documentId and revisionId must be UUIDs.",
      );
    }
    const ids = await listMarkedAskBlockIds(
      repo,
      principalOf(c.get("user")),
      documentId,
      revisionId,
    );
    return c.json(askMarkedBlockIdsSchema.parse(ids));
  });

  // Reopen previous interactions anchored to a semantic block. The revision
  // is part of the anchor identity: pass revisionId to scope the history to
  // one immutable revision.
  app.get("/interactions", async (c) => {
    const documentId = c.req.query("documentId");
    const blockId = c.req.query("blockId");
    const revisionId = c.req.query("revisionId");
    if (
      !documentId ||
      !UUID_RE.test(documentId) ||
      !blockId ||
      !UUID_RE.test(blockId) ||
      (revisionId !== undefined && !UUID_RE.test(revisionId))
    ) {
      return httpError(
        c,
        400,
        "VALIDATION_ERROR",
        "Query parameters documentId and blockId must be UUIDs; revisionId, when present, must be a UUID.",
      );
    }
    const user = c.get("user");
    const interactions = await listBlockInteractions(
      repo,
      principalOf(user),
      documentId,
      blockId,
      revisionId,
    );
    return c.json(askInteractionListSchema.parse(interactions));
  });

  return app;
}
