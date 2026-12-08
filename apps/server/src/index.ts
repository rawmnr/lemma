import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { createAuth } from "./auth/auth.js";
import { ConfigError, loadConfig } from "./config.js";
import {
  createEnvelope,
  EnvelopeError,
  loadEnvelopeKey,
} from "./crypto/envelope.js";
import { createDb, createPool } from "./db/pool.js";
import { createRuntimeBoss } from "./worker/boss.js";

async function main(): Promise<void> {
  const cfg = loadConfig();
  const pool = createPool(cfg.databaseUrl, "lemma-api");
  const db = createDb(pool);
  const auth = createAuth(db, cfg);

  const keyMaterial = loadEnvelopeKey(cfg); // throws on malformed key configuration
  const envelope = keyMaterial
    ? createEnvelope(keyMaterial.key, keyMaterial.keyId)
    : null;

  let bossRuntime: Awaited<ReturnType<typeof createRuntimeBoss>> | null = null;
  try {
    bossRuntime = await createRuntimeBoss(pool);
  } catch (err) {
    // Job schema/grants not installed yet (the worker installs them), or
    // pg-boss unavailable: the API still serves; POST /api/runs returns 503
    // JOB_BACKEND_UNAVAILABLE until a worker operator installs the queue.
    // Log the error class only — raw driver messages can embed connection URLs.
    console.error(
      `[api] job backend unavailable (${(err as Error).name ?? "Error"})`,
    );
  }
  const boss = bossRuntime?.boss ?? null;

  const app = createApp({
    config: cfg,
    db,
    pool,
    auth,
    boss,
    envelope,
    repo: { db, boss },
  });

  const server = serve({
    fetch: app.fetch,
    port: cfg.port,
    hostname: "0.0.0.0",
  });
  let stopping: Promise<void> | null = null;
  const shutdown = (): Promise<void> => {
    if (!stopping) {
      stopping = new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }).then(async () => {
        try {
          await bossRuntime?.stop();
        } finally {
          await pool.end();
        }
      });
    }
    return stopping;
  };
  const onSignal = () => {
    void shutdown().catch(() => {
      console.error("[api] graceful shutdown failed");
      process.exitCode = 1;
    });
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  console.log(`[api] lemma server listening on :${cfg.port} (env=${cfg.env})`);
}

main().catch((err) => {
  // Config/encryption key errors describe the desired environment shape and
  // are safe to print; anything else (driver/network) logs a class only.
  const safeToPrint =
    err instanceof ConfigError || err instanceof EnvelopeError;
  console.error(
    safeToPrint
      ? (err as Error).message
      : `[api] startup failed (${(err as Error).name ?? "Error"})`,
  );
  process.exit(1);
});
