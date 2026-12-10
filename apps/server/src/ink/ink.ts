import { Hono } from "hono";
import {
  inkAnnotationAckResponseSchema,
  inkAnnotationListSchema,
  inkAnnotationOpRequestSchema,
} from "@lemma/contracts";
import type { AppContext } from "../app.js";
import type { AppEnv, SessionUser } from "../http/env.js";
import { httpError, parseBody } from "../http/errors.js";
import { makeRequireUser } from "../http/middleware.js";
import {
  applyAnnotationOps,
  listAnnotations,
  type InkRepo,
} from "./annotations.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function principalOf(user: SessionUser) {
  return { id: user.id, role: user.role };
}

/**
 * P1.2-D1 annotation synchronization surface. Two routes only: submit an
 * idempotent operation batch, and read this owner's annotations for one
 * immutable document revision (used to restore a fresh authorized client).
 */
export function inkApi(ctx: AppContext): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const requireUser = makeRequireUser(ctx.auth, ctx.config);
  app.use("*", requireUser);
  const repo: InkRepo = { db: ctx.db };

  app.post("/operations", async (c) => {
    const parsed = await parseBody(c, inkAnnotationOpRequestSchema);
    if (!parsed.ok) return parsed.response;
    const user = c.get("user");
    const acks = await applyAnnotationOps(
      repo,
      principalOf(user),
      parsed.value.ops,
    );
    return c.json(inkAnnotationAckResponseSchema.parse({ acks }));
  });

  app.get("/annotations", async (c) => {
    const documentId = c.req.query("documentId") ?? "";
    const revisionId = c.req.query("revisionId") ?? "";
    if (!UUID_RE.test(documentId) || !UUID_RE.test(revisionId)) {
      return httpError(
        c,
        400,
        "INVALID_REQUEST",
        "documentId and revisionId must be document revision ids.",
      );
    }
    const user = c.get("user");
    const annotations = await listAnnotations(
      repo,
      principalOf(user),
      documentId,
      revisionId,
    );
    return c.json(inkAnnotationListSchema.parse({ annotations }));
  });

  return app;
}
