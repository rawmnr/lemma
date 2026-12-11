import { Hono, type Context } from "hono";
import {
  MAX_MEMORY_PAGE_SIZE,
  memoryDocumentKindSchema,
  memoryLearnerUpdateInputSchema,
} from "@lemma/contracts";
import type { AppContext } from "../app.js";
import type { AppEnv, SessionUser } from "../http/env.js";
import { httpError, parseBody } from "../http/errors.js";
import { makeRequireUser } from "../http/middleware.js";
import type { MemoryRepo } from "./store.js";
import {
  getPersonalMemoryDocument,
  getPersonalMemoryRevision,
  getPersonalMemorySnapshot,
  listPersonalMemoryRevisions,
  updatePersonalMemoryDocument,
} from "./memory-service.js";

function principalOf(user: SessionUser) {
  return { id: user.id, role: user.role };
}

function parseKindParam(c: Context<AppEnv>, param: string): string | Response {
  if (!memoryDocumentKindSchema.safeParse(param).success) {
    return httpError(
      c,
      400,
      "INVALID_REQUEST",
      "Document kind must be 'user' (USER.md) or 'soul' (SOUL.md).",
    );
  }
  return param;
}

/**
 * P2.0-C personal memory HTTP surface: the minimal authenticated routes to
 * read the current USER.md/SOUL.md, inspect bounded revision history and
 * apply explicit learner edits. The owner always comes from the session;
 * learner updates get `learner` origin server-side. There is deliberately no
 * route that accepts an agent origin, a source-run attribution or any
 * other internal field — the agent update boundary is the transport-free
 * `updateLearnerProfileFromAgent` only, so an authenticated learner cannot
 * fabricate an agent-originated revision through public HTTP.
 */
export function memoryApi(ctx: AppContext): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  // Personal memory is sensitive learner content: no response of this API
  // is ever cacheable, by any intermediary — including auth-rejected ones,
  // so this runs before requireUser. (No global cache policy exists elsewhere
  // in the server, so this stays local to the memory surface.)
  app.use("*", async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store");
  });
  const requireUser = makeRequireUser(ctx.auth, ctx.config);
  app.use("*", requireUser);
  const repo: MemoryRepo = { db: ctx.db };

  // The bounded personal-context snapshot (both documents, one snapshot).
  app.get("/", async (c) => {
    return c.json(
      await getPersonalMemorySnapshot(repo, principalOf(c.get("user"))),
    );
  });

  app.get("/:kind", async (c) => {
    const kind = parseKindParam(c, c.req.param("kind"));
    if (typeof kind !== "string") return kind;
    return c.json(
      await getPersonalMemoryDocument(repo, principalOf(c.get("user")), kind),
    );
  });

  app.put("/:kind", async (c) => {
    const kind = parseKindParam(c, c.req.param("kind"));
    if (typeof kind !== "string") return kind;
    const parsed = await parseBody(
      c,
      memoryLearnerUpdateInputSchema(kind as "user" | "soul"),
    );
    if (!parsed.ok) return parsed.response;
    return c.json(
      await updatePersonalMemoryDocument(
        repo,
        principalOf(c.get("user")),
        kind,
        parsed.value,
      ),
    );
  });

  app.get("/:kind/revisions", async (c) => {
    const kind = parseKindParam(c, c.req.param("kind"));
    if (typeof kind !== "string") return kind;
    const after = c.req.query("after");
    const limitRaw = c.req.query("limit");
    const limit = limitRaw === undefined ? undefined : Number(limitRaw);
    if (limit !== undefined && !Number.isInteger(limit)) {
      return httpError(
        c,
        400,
        "INVALID_REQUEST",
        `Limit must be an integer between 1 and ${MAX_MEMORY_PAGE_SIZE}.`,
      );
    }
    return c.json(
      await listPersonalMemoryRevisions(
        repo,
        principalOf(c.get("user")),
        kind,
        {
          ...(after === undefined ? {} : { after }),
          ...(limit === undefined ? {} : { limit }),
        },
      ),
    );
  });

  app.get("/:kind/revisions/:revision", async (c) => {
    const kind = parseKindParam(c, c.req.param("kind"));
    if (typeof kind !== "string") return kind;
    return c.json(
      await getPersonalMemoryRevision(
        repo,
        principalOf(c.get("user")),
        kind,
        c.req.param("revision"),
      ),
    );
  });

  return app;
}
