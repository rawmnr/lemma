import { Hono } from "hono";
import {
  inkAnnotationAckResponseSchema,
  inkAnnotationOpRequestSchema,
  MAX_OPERATION_BATCH_BYTES,
} from "@lemma/contracts";
import type { AppContext } from "../app.js";
import type { AppEnv, SessionUser } from "../http/env.js";
import { httpError } from "../http/errors.js";
import { BodyReadError, readBoundedBody } from "../http/body.js";
import { makeRequireUser } from "../http/middleware.js";
import {
  applyAnnotationOps,
  listAnnotationPage,
  type InkRepo,
} from "./annotations.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Fixed deadline for reading one operation batch; not configurable. */
const BATCH_READ_DEADLINE_MS = 15_000;

function principalOf(user: SessionUser) {
  return { id: user.id, role: user.role };
}

/**
 * P1.2-D1 annotation synchronization surface. Two routes only: submit an
 * idempotent, fingerprinted operation batch, and page through this owner's
 * annotations for one page of one immutable document revision.
 *
 * The batch body is bounded before it is parsed, so an oversized request cannot
 * make the server buffer or parse unbounded JSON. Every operation in it is at
 * most MAX_ANNOTATION_BYTES and a batch is at most MAX_ANNOTATION_OPS, which the
 * body cap covers with headroom for envelope overhead.
 */
export function inkApi(ctx: AppContext): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const requireUser = makeRequireUser(ctx.auth, ctx.config);
  app.use("*", requireUser);
  const repo: InkRepo = { db: ctx.db };

  app.post("/operations", async (c) => {
    let bytes: Uint8Array;
    try {
      bytes = await readBoundedBody(
        c.req.raw.body ?? new ReadableStream({ start: (s) => s.close() }),
        MAX_OPERATION_BATCH_BYTES,
        BATCH_READ_DEADLINE_MS,
        c.req.raw.signal,
      );
    } catch (err) {
      if (err instanceof BodyReadError) {
        if (err.reason === "too_large") {
          return httpError(
            c,
            413,
            "REQUEST_TOO_LARGE",
            `The operation batch exceeds ${MAX_OPERATION_BATCH_BYTES} bytes.`,
          );
        }
        return httpError(
          c,
          408,
          "REQUEST_TIMEOUT",
          "The request was not read in time.",
        );
      }
      throw err;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(Buffer.from(bytes).toString("utf8"));
    } catch {
      return httpError(
        c,
        400,
        "INVALID_JSON",
        "Request body must be valid JSON.",
      );
    }
    const parsed = inkAnnotationOpRequestSchema.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue
        ? `${issue.path.join(".") || "body"}: ${issue.message}`
        : "invalid request body";
      return httpError(c, 400, "VALIDATION_ERROR", where);
    }
    const user = c.get("user");
    const acks = await applyAnnotationOps(
      repo,
      principalOf(user),
      parsed.data.ops,
    );
    return c.json(inkAnnotationAckResponseSchema.parse({ acks }));
  });

  app.get("/annotations", async (c) => {
    const documentId = c.req.query("documentId") ?? "";
    const revisionId = c.req.query("revisionId") ?? "";
    const layoutId = c.req.query("layoutId") ?? "";
    const pageId = c.req.query("pageId") ?? "";
    const after = c.req.query("after") ?? null;
    const limitRaw = c.req.query("limit");
    const limit = limitRaw === undefined ? undefined : Number(limitRaw);
    if (
      !UUID_RE.test(documentId) ||
      !UUID_RE.test(revisionId) ||
      !layoutId ||
      !pageId ||
      (after !== null && !UUID_RE.test(after)) ||
      (limit !== undefined &&
        (!Number.isInteger(limit) || limit < 1 || limit > 100))
    ) {
      return httpError(
        c,
        400,
        "INVALID_REQUEST",
        "A document, revision, layout and page identity are required (with an optional uuid cursor and a limit of 1..100).",
      );
    }
    const user = c.get("user");
    const page = await listAnnotationPage(repo, principalOf(user), {
      documentId,
      revisionId,
      layoutId,
      pageId,
      after,
      ...(limit === undefined ? {} : { limit }),
    });
    return c.json(page);
  });

  return app;
}
