import { Hono } from "hono";
import {
  graphAdditionInputSchema,
  graphConceptCreateInputSchema,
  graphDomainCreateInputSchema,
  graphRelationInputSchema,
  graphSearchKindSchema,
  graphSkillCreateInputSchema,
  MAX_GRAPH_PAGE_SIZE,
} from "@lemma/contracts";
import type { AppContext } from "../app.js";
import type { AppEnv, SessionUser } from "../http/env.js";
import { httpError } from "../http/errors.js";
import { parseBody } from "../http/errors.js";
import { makeRequireUser } from "../http/middleware.js";
import type { GraphRepo } from "./store.js";
import {
  addConcept,
  addRelation,
  addSkill,
  applyGraphAddition,
  createDomain,
  getConcept,
  getDomain,
  getSkill,
  listDomains,
  searchGraph,
} from "./graph-service.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function principalOf(user: SessionUser) {
  return { id: user.id, role: user.role };
}

/**
 * P2.0-A knowledge graph HTTP surface: the minimal authenticated routes
 * needed to exercise the graph business operations and to support the
 * future Atlas. Nothing here owns domain logic; every request is validated
 * at the boundary, the owner is derived from the session, and the typed
 * service does the work. Mutating routes are additionally protected by the
 * same-origin guard that `makeRequireUser` applies to all requests.
 */
export function graphApi(ctx: AppContext): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const requireUser = makeRequireUser(ctx.auth, ctx.config);
  app.use("*", requireUser);
  const repo: GraphRepo = { db: ctx.db };

  app.post("/domains", async (c) => {
    const parsed = await parseBody(c, graphDomainCreateInputSchema);
    if (!parsed.ok) return parsed.response;
    const result = await createDomain(
      repo,
      principalOf(c.get("user")),
      parsed.value,
    );
    return c.json(result);
  });

  app.get("/domains", async (c) => {
    const parentId = c.req.query("parentId");
    const after = c.req.query("after");
    const limitRaw = c.req.query("limit");
    const limit = limitRaw === undefined ? undefined : Number(limitRaw);
    if (
      (parentId !== undefined && !UUID_RE.test(parentId)) ||
      (limit !== undefined &&
        (!Number.isInteger(limit) || limit < 1 || limit > MAX_GRAPH_PAGE_SIZE))
    ) {
      return httpError(
        c,
        400,
        "INVALID_REQUEST",
        `parentId must be a uuid and limit an integer of 1..${MAX_GRAPH_PAGE_SIZE}.`,
      );
    }
    const page = await listDomains(repo, principalOf(c.get("user")), {
      ...(parentId === undefined ? {} : { parentId }),
      ...(after === undefined ? {} : { after }),
      ...(limit === undefined ? {} : { limit }),
    });
    return c.json(page);
  });

  app.get("/domains/:id", async (c) => {
    const id = c.req.param("id");
    if (!UUID_RE.test(id)) {
      return httpError(c, 400, "INVALID_REQUEST", "Domain id must be a uuid.");
    }
    return c.json(await getDomain(repo, principalOf(c.get("user")), id));
  });

  app.post("/concepts", async (c) => {
    const parsed = await parseBody(c, graphConceptCreateInputSchema);
    if (!parsed.ok) return parsed.response;
    const result = await addConcept(
      repo,
      principalOf(c.get("user")),
      parsed.value,
    );
    return c.json(result);
  });

  app.get("/concepts/:id", async (c) => {
    const id = c.req.param("id");
    if (!UUID_RE.test(id)) {
      return httpError(c, 400, "INVALID_REQUEST", "Concept id must be a uuid.");
    }
    return c.json(await getConcept(repo, principalOf(c.get("user")), id));
  });

  app.post("/skills", async (c) => {
    const parsed = await parseBody(c, graphSkillCreateInputSchema);
    if (!parsed.ok) return parsed.response;
    const result = await addSkill(
      repo,
      principalOf(c.get("user")),
      parsed.value,
    );
    return c.json(result);
  });

  app.get("/skills/:id", async (c) => {
    const id = c.req.param("id");
    if (!UUID_RE.test(id)) {
      return httpError(c, 400, "INVALID_REQUEST", "Skill id must be a uuid.");
    }
    return c.json(await getSkill(repo, principalOf(c.get("user")), id));
  });

  app.post("/relations", async (c) => {
    const parsed = await parseBody(c, graphRelationInputSchema);
    if (!parsed.ok) return parsed.response;
    const result = await addRelation(
      repo,
      principalOf(c.get("user")),
      parsed.value,
    );
    return c.json(result);
  });

  app.post("/additions", async (c) => {
    const parsed = await parseBody(c, graphAdditionInputSchema);
    if (!parsed.ok) return parsed.response;
    const result = await applyGraphAddition(
      repo,
      principalOf(c.get("user")),
      parsed.value,
    );
    return c.json(result);
  });

  app.get("/search", async (c) => {
    const kindRaw = c.req.query("kind") ?? "";
    const kind = graphSearchKindSchema.safeParse(kindRaw);
    const q = c.req.query("q");
    const after = c.req.query("after");
    const limitRaw = c.req.query("limit");
    const limit = limitRaw === undefined ? undefined : Number(limitRaw);
    if (!kind.success || q === undefined || q.length === 0) {
      return httpError(
        c,
        400,
        "INVALID_REQUEST",
        "A search needs kind=domain|concept|skill and a non-empty q.",
      );
    }
    if (
      limit !== undefined &&
      (!Number.isInteger(limit) || limit < 1 || limit > MAX_GRAPH_PAGE_SIZE)
    ) {
      return httpError(
        c,
        400,
        "INVALID_REQUEST",
        `Limit must be an integer of 1..${MAX_GRAPH_PAGE_SIZE}.`,
      );
    }
    const page = await searchGraph(repo, principalOf(c.get("user")), {
      kind: kind.data,
      q,
      ...(after === undefined ? {} : { after }),
      ...(limit === undefined ? {} : { limit }),
    });
    return c.json(page);
  });

  return app;
}
