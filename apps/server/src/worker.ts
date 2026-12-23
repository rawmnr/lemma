import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadConfig } from "./config.js";
import { createEnvelope, loadEnvelopeKey } from "./crypto/envelope.js";
import { createDb, createPool } from "./db/pool.js";
import {
  handleDiagnosticJob,
  type WorkerContext,
} from "./worker/diagnostic-worker.js";
import {
  BACKGROUND_QUEUE,
  discoverLiveRunQueues,
  INTERACTIVE_QUEUE,
  LEGACY_RUN_QUEUE,
} from "./worker/queue.js";
import { startRunReconciler } from "./worker/reconcile.js";
import {
  createRuntimeBoss,
  ensureRunQueues,
  ensurePgbossInstall,
} from "./worker/boss.js";

export async function startRunWorkers(
  ctx: WorkerContext & { boss: NonNullable<WorkerContext["boss"]> },
  concurrency: { interactive: number; background: number },
  signal: AbortSignal,
): Promise<void> {
  await ensureRunQueues(ctx.boss);
  const queues = [
    [INTERACTIVE_QUEUE, concurrency.interactive],
    [BACKGROUND_QUEUE, concurrency.background],
  ] as const;
  const work = (name: string, localConcurrency: number) =>
    ctx.boss.work<{ runId: string }>(
      name,
      { includeMetadata: true, batchSize: 1, localConcurrency },
      async ([job]) => {
        if (job) await handleDiagnosticJob(ctx, job, signal);
      },
    );
  for (const [name, count] of queues) {
    await work(name, count);
    ctx.log(`worker listening (queue=${name}, concurrency=${count})`);
  }
  // Drain pre-upgrade jobs without moving or resetting any of their attempts.
  const liveQueues = await discoverLiveRunQueues(ctx.db);
  if (liveQueues.includes(LEGACY_RUN_QUEUE)) {
    await work(LEGACY_RUN_QUEUE, 1);
  }
}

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
    sqliteRetention: {
      directory: piDurableDir,
      hours: cfg.piSqliteRetentionHours,
    },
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
  const shutdownController = new AbortController();
  const shutdown = () => shutdownController.abort();
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await startRunWorkers(
    ctx,
    {
      interactive: cfg.workerInteractiveConcurrency,
      background: cfg.workerBackgroundConcurrency,
    },
    shutdownController.signal,
  );
  const reconcileStop = startRunReconciler(
    ctx,
    cfg.runReconcileIntervalSeconds,
  );
  await writeFile(readyFile, "ready\n", { mode: 0o600 });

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
  try {
    await Promise.all([
      reconcileStop.stop(),
      bossRuntime.boss.stop({ graceful: true, timeout: 20_000 }),
    ]);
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
