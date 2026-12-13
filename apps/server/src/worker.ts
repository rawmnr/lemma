import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadConfig } from "./config.js";
import { createEnvelope, loadEnvelopeKey } from "./crypto/envelope.js";
import { createDb, createPool } from "./db/pool.js";
import { handleDiagnosticJob } from "./worker/diagnostic-worker.js";
import { DIAGNOSTIC_QUEUE, DIAGNOSTIC_QUEUE_POLICY } from "./worker/queue.js";
import { startRunReconciler } from "./worker/reconcile.js";
import {
  createRuntimeBoss,
  ensureDiagnosticQueue,
  ensurePgbossInstall,
} from "./worker/boss.js";

export async function main(): Promise<void> {
  const cfg = loadConfig();
  const piDurableDir = resolve(cfg.piDurableDir);
  await mkdir(piDurableDir, { recursive: true, mode: 0o700 });
  const readyFile =
    process.env["LEMMA_WORKER_READY_FILE"] ??
    join(tmpdir(), "lemma-worker-ready");
  await rm(readyFile, { force: true });
  const appPool = createPool(cfg.databaseUrl, "lemma-worker");

  // Owner-side pg-boss schema install + runtime grants (idempotent). Runs
  // from DATABASE_PGBOSS_URL when provided; otherwise the queue schema must
  // already exist (managed installation).
  if (cfg.databasePgbossUrl) {
    const ownerPool = createPool(cfg.databasePgbossUrl, "lemma-pgboss-owner");
    try {
      await ensurePgbossInstall(ownerPool);
      console.log(
        "[worker] pgboss schema installed and runtime grants applied",
      );
    } finally {
      await ownerPool.end();
    }
  }

  const bossRuntime = await createRuntimeBoss(appPool);
  const db = createDb(appPool);
  const keyMaterial = loadEnvelopeKey(cfg);
  const envelope = keyMaterial
    ? createEnvelope(keyMaterial.key, keyMaterial.keyId)
    : null;

  const ctx = {
    db,
    boss: bossRuntime.boss,
    envelope,
    maxRunSeconds: cfg.maxRunSeconds,
    maxActiveRunsPerOwner: cfg.maxActiveRunsPerOwner,
    diagnosticMaxOutputTokens: cfg.diagnosticMaxOutputTokens,
    log: (message: string) => console.log(`[worker] ${message}`),
    piDurableDir,
    // P2.0-D4: the bounded reconciler also admits deferred reflection runs.
    // The injected source-context budget is PINNED into each reflection run
    // request at admission (R10); the worker never reads it from live config.
    reflection: {
      policy: cfg.reflection,
      budgets: {
        maxRunSeconds: cfg.maxRunSeconds,
        maxActiveRunsPerOwner: cfg.maxActiveRunsPerOwner,
        maxGlobalQueuedRuns: cfg.maxGlobalQueuedRuns,
        maxSubmissionsPerMinute: cfg.maxRunSubmissionsPerMinute,
      },
    },
  };
  const reconcileStop = startRunReconciler(
    ctx,
    cfg.runReconcileIntervalSeconds,
  );

  const shutdownController = new AbortController();
  const shutdown = () => shutdownController.abort();
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  // Declare the queue before any worker poll (v12 requires the queue row to
  // exist; the publish side also applies DIAGNOSTIC_QUEUE_POLICY per job).
  await ensureDiagnosticQueue(bossRuntime.boss, DIAGNOSTIC_QUEUE_POLICY);
  ctx.log(`queue ${DIAGNOSTIC_QUEUE} declared`);
  await bossRuntime.boss.work<{ runId: string }>(
    DIAGNOSTIC_QUEUE,
    { includeMetadata: true, batchSize: 1 },
    async (jobs) => {
      const list = Array.isArray(jobs) ? jobs : [jobs];
      for (const job of list) {
        await handleDiagnosticJob(ctx, job, shutdownController.signal);
      }
    },
  );
  await writeFile(readyFile, "ready\n", { mode: 0o600 });
  ctx.log(`diagnostic worker listening (queue=${DIAGNOSTIC_QUEUE})`);

  let resolveShutdown = () => {};
  const shutdownComplete = new Promise<void>((resolve) => {
    resolveShutdown = resolve;
  });
  shutdownController.signal.addEventListener("abort", resolveShutdown, {
    once: true,
  });
  if (shutdownController.signal.aborted) resolveShutdown();
  await shutdownComplete;
  ctx.log("shutting down");
  reconcileStop.stop();
  try {
    await bossRuntime.boss.stop({ graceful: true, timeout: 20_000 });
  } finally {
    await Promise.all([rm(readyFile, { force: true }), appPool.end()]);
  }
}

if (
  process.argv[1] &&
  import.meta.url ===
    new URL(`file://${process.argv[1].replace(/\\/g, "/")}`).href
) {
  main().catch((err) => {
    // Log a stable code only: raw driver errors can embed connection URLs.
    console.error(
      `[worker] startup failed (${(err as Error).name ?? "Error"})`,
    );
    process.exit(1);
  });
}
