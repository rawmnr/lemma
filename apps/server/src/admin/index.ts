import { Hono } from "hono";
import type { AppContext } from "../app.js";
import type { AppEnv } from "../http/env.js";
import { httpError } from "../http/errors.js";
import { makeRequireUser } from "../http/middleware.js";
import { adminCatalogApi } from "./catalog.js";
import { adminHealthApi } from "./health.js";
import { adminUsersApi } from "./users.js";

export function adminApi(ctx: AppContext): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const requireUser = makeRequireUser(ctx.auth, ctx.config);
  app.use("*", requireUser);
  app.use("*", async (c, next) => {
    if (c.get("user").role !== "admin") {
      return httpError(c, 403, "FORBIDDEN", "Admin role required.");
    }
    await next();
  });

  app.route(
    "/users",
    adminUsersApi({
      auth: ctx.auth,
      db: ctx.db,
      baseUrl: ctx.config.baseUrl,
    }),
  );
  app.route(
    "/health",
    adminHealthApi({
      pool: ctx.pool,
      db: ctx.db,
      boss: ctx.boss,
      envelope: ctx.envelope,
    }),
  );
  app.route(
    "/",
    adminCatalogApi({
      db: ctx.db,
      envelope: ctx.envelope,
      defaultMaxOutputTokens: ctx.config.diagnosticMaxOutputTokens,
    }),
  );

  return app;
}
