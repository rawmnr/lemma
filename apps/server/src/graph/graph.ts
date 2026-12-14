import { Hono } from "hono";
import {
  DEFAULT_GRAPH_NEIGHBOR_PAGE_SIZE,
  graphAdditionInputSchema,
  graphConceptCreateInputSchema,
  graphDomainCreateInputSchema,
  graphMembershipKindSchema,
  graphNeighborKindSchema,
  graphNeighborPageSchema,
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
  checkGraphMembership,
  createDomain,
  getConcept,
  getDomain,
  getGraphNeighborPage,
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
      // P2.0-F2a: the learner-facing Atlas surface issues scope-bound cursors;
      // pre-F2a scope-less HTTP cursors remain valid (allowLegacy).
      scopeMode: { allowLegacy: true },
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

  /**
   * P2.0-F2a: one bounded page of one relation collection of one owned source
   * node (e.g. `/neighbors/domain_concepts/<domainId>`). The kind selects the
   * relation and direction; the cursor is scoped to (kind, sourceId) and
   * rejected when replayed against any other collection. Detail endpoints
   * keep their legacy 200-cap truncation flags; this is the continuation
   * those flags point to.
   */
  app.get("/neighbors/:kind/:id", async (c) => {
    const kind = graphNeighborKindSchema.safeParse(c.req.param("kind"));
    const id = c.req.param("id");
    const after = c.req.query("after");
    const limitRaw = c.req.query("limit");
    const limit = limitRaw === undefined ? undefined : Number(limitRaw);
    if (!kind.success || !UUID_RE.test(id)) {
      return httpError(
        c,
        400,
        "INVALID_REQUEST",
        "A neighbor page needs a known kind and a uuid source id.",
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
        `limit must be an integer of 1..${MAX_GRAPH_PAGE_SIZE}.`,
      );
    }
    const page = await getGraphNeighborPage(repo, principalOf(c.get("user")), {
      kind: kind.data,
      id,
      ...(after === undefined ? {} : { after }),
      ...(limit === undefined ? {} : { limit }),
      limits: {
        default: DEFAULT_GRAPH_NEIGHBOR_PAGE_SIZE,
        max: MAX_GRAPH_PAGE_SIZE,
      },
      // P2.0-F2a: HTTP neighbor cursors are scope-bound; this endpoint is new
      // in F2a, so there are no legacy HTTP cursors to accept.
      scopeMode: { allowLegacy: false },
    });
    return c.json(graphNeighborPageSchema.parse(page));
  });

  /**
   * P2.0-F2a: direct membership verification for contextual breadcrumbs.
   * `kind=domain_parent&domainId=..&parentId=..`,
   * `kind=domain_concept&domainId=..&conceptId=..`, or
   * `kind=concept_skill&conceptId=..&skillId=..`. One indexed existence
   * probe under the session principal; a foreign or nonexistent target id
   * answers `exists: false` and never reveals its existence elsewhere.
   */
  app.get("/membership", async (c) => {
    const kind = graphMembershipKindSchema.safeParse(c.req.query("kind"));
    if (!kind.success) {
      return httpError(
        c,
        400,
        "INVALID_REQUEST",
        "Membership kind must be domain_parent, domain_concept or concept_skill.",
      );
    }
    const query = c.req.query();
    const pick = (...names: string[]) => names.map((n) => query[n]);
    const params =
      kind.data === "domain_parent"
        ? pick("domainId", "parentId")
        : kind.data === "domain_concept"
          ? pick("domainId", "conceptId")
          : pick("conceptId", "skillId");
    if (params.some((value) => value === undefined || !UUID_RE.test(value))) {
      return httpError(
        c,
        400,
        "INVALID_REQUEST",
        `Membership of kind ${kind.data} needs well-formed uuid parameters.`,
      );
    }
    const result = await checkGraphMembership(
      repo,
      principalOf(c.get("user")),
      kind.data === "domain_parent"
        ? {
            kind: kind.data,
            domainId: params[0]!,
            parentId: params[1]!,
          }
        : kind.data === "domain_concept"
          ? { kind: kind.data, domainId: params[0]!, conceptId: params[1]! }
          : { kind: kind.data, conceptId: params[0]!, skillId: params[1]! },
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
      // P2.0-F2a: scoped cursors on the Atlas surface; pre-F2a scope-less
      // HTTP cursors remain valid (allowLegacy).
      scopeMode: { allowLegacy: true },
    });
    return c.json(page);
  });

  return app;
}
