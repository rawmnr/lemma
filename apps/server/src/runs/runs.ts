import { Hono } from "hono";
import {
  diagnosticRequestSchema,
  documentGenerationRequestSchema,
  runDetailSchema,
  runStatusSchema,
  runSummarySchema,
  runTypeSchema,
} from "@lemma/contracts";
import type { AppContext } from "../app.js";
import type { AppEnv, SessionUser } from "../http/env.js";
import { ApiError, httpError, parseBody } from "../http/errors.js";
import { makeRequireUser } from "../http/middleware.js";
import { retryReflectionRun } from "../reflection/reflection-service.js";
import {
  createDiagnosticRun,
  createDocumentGenerationRun,
  getRunDetail,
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
    const typeParam = c.req.query("type");
    const parsedType = typeParam ? runTypeSchema.safeParse(typeParam) : null;
    if (parsedType && !parsedType.success)
      return httpError(c, 400, "VALIDATION_ERROR", "Unknown run type filter.");
    const type = parsedType?.success ? parsedType.data : undefined;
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
    const rows = await listRuns(ctx.repo, principalOf(user), status, type);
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

  app.post("/document-generation", async (c) => {
    const body = await parseBody(c, documentGenerationRequestSchema);
    if (!body.ok) return body.response;
    const user = c.get("user");
    const { run, created } = await createDocumentGenerationRun(
      ctx.repo,
      principalOf(user),
      body.value.idempotencyKey,
      body.value.prompt,
      ctx.config.maxRunSeconds,
      ctx.config.maxActiveRunsPerOwner,
      ctx.config.maxGlobalQueuedRuns,
      ctx.config.maxRunSubmissionsPerMinute,
    );
    return c.json(runDetailSchema.parse(toRunDetail(run)), created ? 201 : 200);
  });
  app.get("/:id", async (c) => {
    const user = c.get("user");
    const detail = await getRunDetail(
      ctx.repo,
      principalOf(user),
      c.req.param("id"),
    );
    if (!detail) return httpError(c, 404, "RUN_NOT_FOUND", "Run not found.");
    return c.json(
      runDetailSchema.parse(
        toRunDetail(detail.run, detail.reflection ?? undefined),
      ),
    );
  });

  // P2.0-D4: explicit, bounded, idempotent retry of a failed reflection batch
  // with the same sources and a fresh admission. The idempotency key makes a
  // replayed request return the original retry run.
  app.post("/:id/retry", async (c) => {
    const body = await parseBody(c, diagnosticRequestSchema);
    if (!body.ok) return body.response;
    const user = c.get("user");
    const principal = principalOf(user);
    const { run, created } = await retryReflectionRun(
      ctx.repo,
      principal,
      c.req.param("id"),
      body.value.idempotencyKey,
      ctx.config.reflection,
      {
        maxRunSeconds: ctx.config.maxRunSeconds,
        maxActiveRunsPerOwner: ctx.config.maxActiveRunsPerOwner,
        maxGlobalQueuedRuns: ctx.config.maxGlobalQueuedRuns,
        maxSubmissionsPerMinute: ctx.config.maxRunSubmissionsPerMinute,
      },
    );
    const detail = await getRunDetail(ctx.repo, principal, run.id);
    if (!detail) {
      throw new ApiError(
        500,
        "INTERNAL_ERROR",
        "Admitted retry run detail could not be loaded.",
      );
    }
    return c.json(
      runDetailSchema.parse(
        toRunDetail(detail.run, detail.reflection ?? undefined),
      ),
      created ? 201 : 200,
    );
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
