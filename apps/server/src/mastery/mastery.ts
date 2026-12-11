import { Hono } from "hono";
import {
  masteryCorrectionInputSchema,
  MAX_MASTERY_BATCH_SIZE,
  MAX_MASTERY_PAGE_SIZE,
} from "@lemma/contracts";
import type { AppContext } from "../app.js";
import type { AppEnv, SessionUser } from "../http/env.js";
import { httpError, parseBody } from "../http/errors.js";
import { makeRequireUser } from "../http/middleware.js";
import type { MasteryRepo } from "./store.js";
import {
  correctSkillMastery,
  getSkillMastery,
  getSkillMasteryBatch,
  listSkillObservations,
} from "./mastery-service.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function principalOf(user: SessionUser) {
  return { id: user.id, role: user.role };
}

/**
 * P2.0-B mastery HTTP surface: the minimal authenticated routes needed to
 * inspect mastery and exercise explicit learner corrections. Inferred and
 * demonstrated observations are internal trusted service operations with
 * no route here — an authenticated learner cannot fabricate either through
 * public HTTP. The correction route assigns declared provenance
 * server-side and requires the caller's expected revision.
 */
export function masteryApi(ctx: AppContext): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const requireUser = makeRequireUser(ctx.auth, ctx.config);
  app.use("*", requireUser);
  const repo: MasteryRepo = { db: ctx.db };

  app.get("/skills/:skillId", async (c) => {
    const skillId = c.req.param("skillId");
    if (!UUID_RE.test(skillId)) {
      return httpError(c, 400, "INVALID_REQUEST", "Skill id must be a uuid.");
    }
    return c.json(
      await getSkillMastery(repo, principalOf(c.get("user")), skillId),
    );
  });

  app.get("/skills/:skillId/observations", async (c) => {
    const skillId = c.req.param("skillId");
    if (!UUID_RE.test(skillId)) {
      return httpError(c, 400, "INVALID_REQUEST", "Skill id must be a uuid.");
    }
    const after = c.req.query("after");
    const limitRaw = c.req.query("limit");
    const limit = limitRaw === undefined ? undefined : Number(limitRaw);
    if (limit !== undefined && !Number.isInteger(limit)) {
      return httpError(
        c,
        400,
        "INVALID_REQUEST",
        `Limit must be an integer between 1 and ${MAX_MASTERY_PAGE_SIZE}.`,
      );
    }
    const page = await listSkillObservations(
      repo,
      principalOf(c.get("user")),
      skillId,
      {
        ...(after === undefined ? {} : { after }),
        ...(limit === undefined ? {} : { limit }),
      },
    );
    return c.json(page);
  });

  app.post("/skills/:skillId/corrections", async (c) => {
    const skillId = c.req.param("skillId");
    if (!UUID_RE.test(skillId)) {
      return httpError(c, 400, "INVALID_REQUEST", "Skill id must be a uuid.");
    }
    const parsed = await parseBody(c, masteryCorrectionInputSchema);
    if (!parsed.ok) return parsed.response;
    const result = await correctSkillMastery(
      repo,
      principalOf(c.get("user")),
      skillId,
      parsed.value,
    );
    return c.json(result);
  });

  // One bounded batch read for the future Atlas: ids in the query string,
  // one statement per request, owner-scoped by the session.
  app.get("/skills", async (c) => {
    const idsParam = c.req.query("ids");
    if (idsParam === undefined || idsParam.length === 0) {
      return httpError(
        c,
        400,
        "INVALID_REQUEST",
        "A batch mastery lookup needs ids=<uuid>[,<uuid>...].",
      );
    }
    const ids = idsParam.split(",").map((id) => id.trim());
    if (
      ids.length > MAX_MASTERY_BATCH_SIZE ||
      ids.some((id) => !UUID_RE.test(id))
    ) {
      return httpError(
        c,
        400,
        "INVALID_REQUEST",
        `A batch mastery lookup names at most ${MAX_MASTERY_BATCH_SIZE} well-formed uuids.`,
      );
    }
    const result = await getSkillMasteryBatch(
      repo,
      principalOf(c.get("user")),
      ids,
    );
    return c.json(result);
  });

  return app;
}
