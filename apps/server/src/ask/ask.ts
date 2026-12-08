import { Hono } from "hono";
import {
  askInteractionListSchema,
  askInteractionSchema,
  contextualAskRequestSchema,
  startConversationRequestSchema,
  tutorConversationDetailSchema,
  tutorConversationListSchema,
  tutorConversationSchema,
} from "@lemma/contracts";
import type { AppContext } from "../app.js";
import type { AppEnv, SessionUser } from "../http/env.js";
import { httpError, parseBody } from "../http/errors.js";
import { makeRequireUser } from "../http/middleware.js";
import {
  createContextualAsk,
  getConversationDetail,
  listBlockInteractions,
  listConversations,
  startConversation,
  toAskInteraction,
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

  // Submit a contextual Ask: document ID, revision ID, block ID, question and
  // idempotency key. The server resolves and authorizes the source content
  // from the immutable revision before admitting the durable run.
  app.post("/", async (c) => {
    const body = await parseBody(c, contextualAskRequestSchema);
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

  // List a block's conversations (reopen/resume entry points).
  app.get("/conversations", async (c) => {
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
