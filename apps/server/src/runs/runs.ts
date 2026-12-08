import { Hono } from "hono";
import {
  diagnosticRequestSchema,
  runDetailSchema,
  runStatusSchema,
  runSummarySchema,
} from "@lemma/contracts";
import type { AppContext } from "../app.js";
import type { AppEnv, SessionUser } from "../http/env.js";
import { httpError, parseBody } from "../http/errors.js";
import { makeRequireUser } from "../http/middleware.js";
import {
  createDiagnosticRun,
  getRun,
  listRuns,
  requestCancelRun,
  toRunDetail,
  toRunSummary,
} from "./runs-service.js";

export function runsApi(ctx: AppContext): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const requireUser = makeRequireUser(ctx.auth, ctx.config);
  app.use("*", requireUser);

  app.get("/", async (c) => {
    const user = c.get("user");
    const statusParam = c.req.query("status");
    let status: (typeof runStatusSchema.options)[number] | undefined;
    if (statusParam) {
      const parsed = runStatusSchema.safeParse(statusParam);
      if (!parsed.success)
        return httpError(
          c,
          400,
          "VALIDATION_ERROR",
          "Unknown run status filter.",
        );
      status = parsed.data;
    }
    const rows = await listRuns(ctx.repo, principalOf(user), status);
    return c.json(rows.map((r) => runSummarySchema.parse(toRunSummary(r))));
  });

  app.post("/", async (c) => {
    const body = await parseBody(c, diagnosticRequestSchema);
    if (!body.ok) return body.response;
    const user = c.get("user");
    const { run, created } = await createDiagnosticRun(
      ctx.repo,
      principalOf(user),
      body.value.idempotencyKey,
      ctx.config.maxRunSeconds,
      ctx.config.maxActiveRunsPerOwner,
      ctx.config.maxGlobalQueuedRuns,
      ctx.config.maxRunSubmissionsPerMinute,
    );
    return c.json(runDetailSchema.parse(toRunDetail(run)), created ? 201 : 200);
  });

  app.get("/:id", async (c) => {
    const user = c.get("user");
    const run = await getRun(ctx.repo, principalOf(user), c.req.param("id"));
    if (!run) return httpError(c, 404, "RUN_NOT_FOUND", "Run not found.");
    return c.json(runDetailSchema.parse(toRunDetail(run)));
  });

  app.post("/:id/cancel", async (c) => {
    const user = c.get("user");
    const run = await requestCancelRun(
      ctx.repo,
      principalOf(user),
      c.req.param("id"),
    );
    return c.json(runDetailSchema.parse(toRunDetail(run)));
  });

  return app;
}

function principalOf(user: SessionUser) {
  return { id: user.id, role: user.role };
}
