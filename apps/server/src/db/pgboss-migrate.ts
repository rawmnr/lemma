import { readConfigValue } from "../config.js";
import { createPool } from "./pool.js";
import {
  createRuntimeBoss,
  ensureDiagnosticQueue,
  ensurePgbossInstall,
} from "../worker/boss.js";
import { DIAGNOSTIC_QUEUE_POLICY } from "../worker/queue.js";

export async function initializeJobBackend(
  appUrl: string,
  ownerUrl: string,
): Promise<void> {
  const appPool = createPool(appUrl, "lemma-jobs-migration-runtime");
  const ownerPool = createPool(ownerUrl, "lemma-pgboss-owner");
  try {
    await ensurePgbossInstall(ownerPool);
    const runtime = await createRuntimeBoss(appPool);
    try {
      await ensureDiagnosticQueue(runtime.boss, DIAGNOSTIC_QUEUE_POLICY);
    } finally {
      await runtime.stop();
    }
  } finally {
    await Promise.all([appPool.end(), ownerPool.end()]);
  }
}

async function main(): Promise<void> {
  const appUrl = readConfigValue(process.env, "DATABASE_URL");
  const ownerUrl = readConfigValue(process.env, "DATABASE_PGBOSS_URL");
  if (!appUrl || !ownerUrl) {
    throw new Error("DATABASE_URL and DATABASE_PGBOSS_URL are required.");
  }
  await initializeJobBackend(appUrl, ownerUrl);
  console.log("Durable job schema and diagnostic queues are ready.");
}

if (
  process.argv[1] &&
  import.meta.url ===
    new URL(`file://${process.argv[1].replace(/\\/g, "/")}`).href
) {
  main().catch((err) => {
    console.error(`[jobs-migrate] failed (${(err as Error).name ?? "Error"})`);
    process.exit(1);
  });
}
