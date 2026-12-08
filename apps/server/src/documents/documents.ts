import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { Hono } from "hono";
import type { Context } from "hono";
import {
  documentAstSchema,
  documentDraftSchema,
  documentSummarySchema,
  publishedDocumentSchema,
  type DocumentAst,
  type DocumentDraft,
  type DocumentSummary,
  type PublishedDocument,
} from "@lemma/contracts";
import type { AppContext } from "../app.js";
import type { AppDb } from "../db/pool.js";
import {
  withPrincipal,
  type DbExecutor,
  type Principal,
} from "../db/principal.js";
import type { AppEnv, SessionUser } from "../http/env.js";
import { ApiError, httpError } from "../http/errors.js";
import { makeRequireUser } from "../http/middleware.js";
import { lockUserBanned } from "../worker/lifecycle.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_SUMMARIES = 100;

export interface DocumentRepo {
  db: AppDb;
}

function toDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value : new Date(String(value));
}

function toIso(value: unknown): string {
  return toDate(value)!.toISOString();
}

function principalOf(user: SessionUser): Principal {
  return { id: user.id, role: user.role };
}

export async function storeDocumentDraft(
  tx: DbExecutor,
  runId: string,
  ownerId: string,
  ast: DocumentAst,
): Promise<void> {
  const validated = documentAstSchema.parse(ast);
  await tx.execute(sql`
    INSERT INTO app.documents (id, owner_id, draft_ast)
    VALUES (${runId}, ${ownerId}, ${JSON.stringify(validated)}::jsonb)
    ON CONFLICT (id) DO NOTHING
  `);
}

/** Published documents only (a summary needs a revision); newest first. */
export async function listDocumentSummaries(
  repo: DocumentRepo,
  principal: Principal,
  limit = MAX_SUMMARIES,
): Promise<DocumentSummary[]> {
  const bounded = Math.min(Math.max(limit, 1), 200);
  return withPrincipal(repo.db, principal, async (tx) => {
    const result = await tx.execute(sql`
      SELECT d.id, r.id AS revision_id, r.published_at, r.ast
      FROM app.documents d
      JOIN app.document_revisions r
        ON r.document_id = d.id AND r.owner_id = d.owner_id
      WHERE d.owner_id = ${principal.id}
      ORDER BY r.published_at DESC
      LIMIT ${bounded}
    `);
    return result.rows.map((row) =>
      documentSummarySchema.parse({
        id: String(row["id"]),
        revisionId: String(row["revision_id"]),
        publishedAt: toIso(row["published_at"]),
        title: documentAstSchema.parse(row["ast"]).title,
      }),
    );
  });
}

export async function getPublishedDocument(
  repo: DocumentRepo,
  principal: Principal,
  documentId: string,
): Promise<PublishedDocument | null> {
  return withPrincipal(repo.db, principal, async (tx) => {
    const result = await tx.execute(sql`
      SELECT d.id, r.id AS revision_id, r.published_at, r.ast
      FROM app.documents d
      JOIN app.document_revisions r
        ON r.document_id = d.id AND r.owner_id = d.owner_id
      WHERE d.id = ${documentId} AND d.owner_id = ${principal.id}
      LIMIT 1
    `);
    const row = result.rows[0];
    if (!row) return null;
    return publishedDocumentSchema.parse({
      id: String(row["id"]),
      revisionId: String(row["revision_id"]),
      publishedAt: toIso(row["published_at"]),
      ast: documentAstSchema.parse(row["ast"]),
    });
  });
}

/**
 * Draft disposition for a run: 'draft' (draft_ast present), 'published'
 * (cleared + revision), or 'discarded' (cleared, no revision). Null when the
 * run id is unknown to this owner.
 */
export async function getDraftDisposition(
  repo: DocumentRepo,
  principal: Principal,
  runId: string,
): Promise<DocumentDraft | null> {
  return withPrincipal(repo.db, principal, async (tx) => {
    const docs = await tx.execute(sql`
      SELECT draft_ast
      FROM app.documents
      WHERE id = ${runId} AND owner_id = ${principal.id}
      LIMIT 1
    `);
    const doc = docs.rows[0];
    if (!doc) return null;
    if (doc["draft_ast"] != null) {
      return documentDraftSchema.parse({
        status: "draft",
        ast: documentAstSchema.parse(doc["draft_ast"]),
      });
    }
    const revisions = await tx.execute(sql`
      SELECT id
      FROM app.document_revisions
      WHERE document_id = ${runId} AND owner_id = ${principal.id}
      LIMIT 1
    `);
    if (revisions.rows[0]) {
      return documentDraftSchema.parse({ status: "published", id: runId });
    }
    return documentDraftSchema.parse({ status: "discarded" });
  });
}

export type PublishOutcome =
  | { kind: "published"; document: PublishedDocument }
  | { kind: "missing" }
  | { kind: "conflict" };

/**
 * Publishes the draft: inserts the immutable revision (unique per document)
 * and clears draft_ast in the same transaction. Lock order matches the
 * lifecycle: the auth owner row first (lockUserBanned, user-before-domain),
 * then the document row FOR UPDATE to serialize publish/discard. A retry
 * after success converges on the existing revision (200); publishing a
 * discarded document is the opposite terminal action (conflict, 409).
 */
export async function publishDocument(
  repo: DocumentRepo,
  principal: Principal,
  runId: string,
): Promise<PublishOutcome> {
  return withPrincipal(repo.db, principal, async (tx) => {
    if (await lockUserBanned(tx, principal.id)) {
      throw new ApiError(
        403,
        "OWNER_DISABLED",
        "Account is disabled; documents cannot be published.",
      );
    }
    const rows = await tx.execute(sql`
      SELECT id, draft_ast
      FROM app.documents
      WHERE id = ${runId} AND owner_id = ${principal.id}
      FOR UPDATE
    `);
    const row = rows.rows[0];
    if (!row) return { kind: "missing" };
    if (row["draft_ast"] == null) {
      const revision = await tx.execute(sql`
        SELECT id, published_at, ast
        FROM app.document_revisions
        WHERE document_id = ${runId} AND owner_id = ${principal.id}
        LIMIT 1
      `);
      if (!revision.rows[0]) return { kind: "conflict" };
      return {
        kind: "published",
        document: publishedDocumentSchema.parse({
          id: runId,
          revisionId: String(revision.rows[0]["id"]),
          publishedAt: toIso(revision.rows[0]["published_at"]),
          ast: documentAstSchema.parse(revision.rows[0]["ast"]),
        }),
      };
    }
    const ast = documentAstSchema.parse(row["draft_ast"]);
    const revisionId = randomUUID();
    const inserted = await tx.execute(sql`
      INSERT INTO app.document_revisions (id, document_id, owner_id, ast)
      VALUES (${revisionId}, ${runId}, ${principal.id}, ${JSON.stringify(ast)}::jsonb)
      RETURNING published_at
    `);
    await tx.execute(sql`
      UPDATE app.documents
      SET draft_ast = NULL
      WHERE id = ${runId} AND owner_id = ${principal.id}
    `);
    return {
      kind: "published",
      document: publishedDocumentSchema.parse({
        id: runId,
        revisionId,
        publishedAt: toIso(inserted.rows[0]!["published_at"]),
        ast,
      }),
    };
  });
}

export type DiscardOutcome =
  { kind: "discarded" } | { kind: "missing" } | { kind: "conflict" };

/**
 * Discards the draft by clearing draft_ast (no revision is created). Same
 * lock order as publish. A retry after discard is idempotent (204);
 * discarding a published document is the opposite terminal action (409).
 */
export async function discardDocument(
  repo: DocumentRepo,
  principal: Principal,
  runId: string,
): Promise<DiscardOutcome> {
  return withPrincipal(repo.db, principal, async (tx) => {
    if (await lockUserBanned(tx, principal.id)) {
      throw new ApiError(
        403,
        "OWNER_DISABLED",
        "Account is disabled; documents cannot be discarded.",
      );
    }
    const rows = await tx.execute(sql`
      SELECT id, draft_ast
      FROM app.documents
      WHERE id = ${runId} AND owner_id = ${principal.id}
      FOR UPDATE
    `);
    const row = rows.rows[0];
    if (!row) return { kind: "missing" };
    if (row["draft_ast"] == null) {
      const revision = await tx.execute(sql`
        SELECT id
        FROM app.document_revisions
        WHERE document_id = ${runId} AND owner_id = ${principal.id}
        LIMIT 1
      `);
      if (revision.rows[0]) return { kind: "conflict" };
      return { kind: "discarded" };
    }
    await tx.execute(sql`
      UPDATE app.documents
      SET draft_ast = NULL
      WHERE id = ${runId} AND owner_id = ${principal.id}
    `);
    return { kind: "discarded" };
  });
}

function notFound(c: Context): Response {
  return httpError(c, 404, "DOCUMENT_NOT_FOUND", "Document not found.");
}

export function documentsApi(ctx: AppContext): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const requireUser = makeRequireUser(ctx.auth, ctx.config);
  app.use("*", requireUser);
  const repo: DocumentRepo = { db: ctx.db };

  app.get("/", async (c) => {
    const user = c.get("user");
    return c.json(await listDocumentSummaries(repo, principalOf(user)));
  });

  // Draft routes before /:id so "drafts" is never read as a document id.
  app.get("/drafts/:runId", async (c) => {
    const user = c.get("user");
    const runId = c.req.param("runId");
    if (!UUID_RE.test(runId)) return notFound(c);
    const disposition = await getDraftDisposition(
      repo,
      principalOf(user),
      runId,
    );
    if (!disposition) return notFound(c);
    return c.json(disposition);
  });

  app.post("/drafts/:runId/publish", async (c) => {
    const user = c.get("user");
    const runId = c.req.param("runId");
    if (!UUID_RE.test(runId)) return notFound(c);
    const outcome = await publishDocument(repo, principalOf(user), runId);
    if (outcome.kind === "missing") return notFound(c);
    if (outcome.kind === "conflict") {
      return httpError(
        c,
        409,
        "DOCUMENT_DISCARDED",
        "Document was discarded and cannot be published.",
      );
    }
    return c.json(outcome.document);
  });

  app.post("/drafts/:runId/discard", async (c) => {
    const user = c.get("user");
    const runId = c.req.param("runId");
    if (!UUID_RE.test(runId)) return notFound(c);
    const outcome = await discardDocument(repo, principalOf(user), runId);
    if (outcome.kind === "missing") return notFound(c);
    if (outcome.kind === "conflict") {
      return httpError(
        c,
        409,
        "DOCUMENT_PUBLISHED",
        "Document is already published and cannot be discarded.",
      );
    }
    return c.body(null, 204);
  });

  app.get("/:id", async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    if (!UUID_RE.test(id)) return notFound(c);
    const document = await getPublishedDocument(repo, principalOf(user), id);
    if (!document) return notFound(c);
    return c.json(document);
  });

  return app;
}
