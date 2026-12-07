import { fileURLToPath } from "node:url";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import type { Pool } from "pg";
import type { Boss } from "./worker/boss.js";
import type { Auth } from "./auth/auth.js";
import { adminApi } from "./admin/index.js";
import type { AppConfig } from "./config.js";
import type { Envelope } from "./crypto/envelope.js";
import type { AppDb } from "./db/pool.js";
import type { AppEnv } from "./http/env.js";
import { defaultErrorHandler, httpError } from "./http/errors.js";
import { makeRequireUser } from "./http/middleware.js";
import { toAccountSummary } from "./admin/users.js";
import { runsApi } from "./runs/runs.js";
import type { RunRepo } from "./runs/runs-service.js";

export interface AppContext {
  config: AppConfig;
  db: AppDb;
  pool: Pool;
  auth: Auth;
  boss: Boss | null;
  envelope: Envelope | null;
  repo: RunRepo;
}

export function createApp(ctx: AppContext): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.onError(defaultErrorHandler);

  // Better Auth owns /api/auth/* (sign-in, session, admin plugin routes).
  app.all("/api/auth/*", (c) => ctx.auth.handler(c.req.raw));

  app.get("/api/health/live", (c) => c.json({ status: "ok" }));
  app.get("/api/health/ready", async (c) => {
    try {
      await ctx.pool.query("SELECT 1");
      const queue = await ctx.boss?.getQueue("diagnostic");
      if (!queue) return c.json({ status: "not_ready" }, 503);
      return c.json({ status: "ok" });
    } catch {
      return c.json({ status: "not_ready" }, 503);
    }
  });

  const requireUser = makeRequireUser(ctx.auth, ctx.config);

  app.get("/api/me", requireUser, async (c) => {
    const user = c.get("user");
    return c.json(
      toAccountSummary({
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        banned: user.banned,
        createdAt: user.createdAt ?? new Date(),
      }),
    );
  });

  app.route("/api/runs", runsApi(ctx));
  app.route("/api/admin", adminApi(ctx));
  app.get("/api/*", (c) => httpError(c, 404, "NOT_FOUND", "Not found."));
  const webRoot = fileURLToPath(new URL("../../web/dist/", import.meta.url));
  app.get("*", serveStatic({ root: webRoot }));
  app.get("*", serveStatic({ root: webRoot, path: "index.html" }));

  return app;
}
