import { fileURLToPath } from "node:url";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import type { Pool } from "pg";
import { getRunQueues, type Boss } from "./worker/boss.js";
import type { Auth } from "./auth/auth.js";
import { adminApi } from "./admin/index.js";
import type { AppConfig } from "./config.js";
import type { Envelope } from "./crypto/envelope.js";
import type { AppDb } from "./db/pool.js";
import type { AppEnv } from "./http/env.js";
import { defaultErrorHandler, httpError } from "./http/errors.js";
import { makeRequireUser, originGuard } from "./http/middleware.js";
import { toAccountSummary } from "./admin/users.js";
import { runsApi } from "./runs/runs.js";
import type { RunRepo } from "./runs/runs-service.js";
import { documentsApi } from "./documents/documents.js";
import { askApi } from "./ask/ask.js";
import { sttApi } from "./stt/stt.js";
import { inkApi } from "./ink/ink.js";
import { graphApi } from "./graph/graph.js";
import { masteryApi } from "./mastery/mastery.js";
import { memoryApi } from "./memory/memory.js";
import { onboardingApi } from "./onboarding/onboarding.js";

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

  // Keep the HTTP surface to ordinary sign-in/session operations. Privileged
  // account changes go through LEMMA's audited administration API.
  app.all("/api/auth/*", (c) => {
    const path = c.req.path.slice("/api/auth".length);
    const allowed =
      (c.req.method === "GET" && path === "/get-session") ||
      (c.req.method === "POST" &&
        ["/sign-in/email", "/sign-out", "/change-password"].includes(path));
    if (!allowed) return httpError(c, 404, "NOT_FOUND", "Not found.");
    if (c.req.method === "POST") {
      const originFailure = originGuard(c, ctx.config);
      if (originFailure) return originFailure;
    }
    return ctx.auth.handler(c.req.raw);
  });

  app.get("/api/health/live", (c) => c.json({ status: "ok" }));
  app.get("/api/health/ready", async (c) => {
    try {
      await ctx.pool.query("SELECT 1");
      if (!ctx.boss) return c.json({ status: "not_ready" }, 503);
      await getRunQueues(ctx.boss, ctx.db);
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
        createdAt: user.createdAt,
      }),
    );
  });

  app.route("/api/runs", runsApi(ctx));
  app.route("/api/documents", documentsApi(ctx));
  app.route("/api/ask", askApi(ctx));
  app.route("/api/stt", sttApi(ctx));
  app.route("/api/ink", inkApi(ctx));
  app.route("/api/graph", graphApi(ctx));
  app.route("/api/mastery", masteryApi(ctx));
  app.route("/api/memory", memoryApi(ctx));
  app.route("/api/onboarding", onboardingApi(ctx));
  app.route("/api/admin", adminApi(ctx));
  app.get("/api/*", (c) => httpError(c, 404, "NOT_FOUND", "Not found."));
  const webRoot = fileURLToPath(new URL("../../web/dist/", import.meta.url));
  app.get("*", serveStatic({ root: webRoot }));
  app.get("*", serveStatic({ root: webRoot, path: "index.html" }));

  return app;
}
