import { Hono } from "hono";
import type { Pool } from "pg";
import { getRunQueues, type Boss } from "../worker/boss.js";
import type { Envelope } from "../crypto/envelope.js";
import type { AppEnv } from "../http/env.js";
import type { AppDb } from "../db/pool.js";
import { getRunJobBacklog } from "../worker/queue.js";

export function adminHealthApi(deps: {
  pool: Pool;
  db: Pick<AppDb, "execute">;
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
        queueBacklog = await getRunJobBacklog(deps.db);
        await getRunQueues(deps.boss, deps.db);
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
