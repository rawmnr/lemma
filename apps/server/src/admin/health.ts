import { Hono } from "hono";
import type { Pool } from "pg";
import type { Boss } from "../worker/boss.js";
import type { Envelope } from "../crypto/envelope.js";
import type { AppEnv } from "../http/env.js";

export function adminHealthApi(deps: {
  pool: Pool;
  boss: Boss | null;
  envelope: Envelope | null;
}): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get("/", async (c) => {
    let database: "ok" | "degraded";
    try {
      await deps.pool.query("SELECT 1");
      database = "ok";
    } catch {
      database = "degraded";
    }
    let jobs: "ok" | "degraded" = "degraded";
    let queueBacklog: number | null = null;
    if (deps.boss) {
      try {
        const queue = await deps.boss.getQueue("diagnostic");
        queueBacklog = queue ? queue.queuedCount + queue.activeCount : 0;
        jobs = "ok";
      } catch {
        jobs = "degraded";
      }
    }
    return c.json({
      database,
      jobs,
      queueBacklog,
      encryption: deps.envelope ? "ok" : "missing",
      time: new Date().toISOString(),
      version: "0.1.0",
    });
  });

  return app;
}
