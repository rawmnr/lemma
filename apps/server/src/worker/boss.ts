import { Pool } from "pg";
import { PgBoss } from "pg-boss";
import { bossDbFromPool, type AppDb } from "../db/pool.js";
import {
  discoverLiveRunQueues,
  LEGACY_RUN_QUEUE,
  LEGACY_RUN_QUEUE_DLQ,
  RUN_QUEUES,
  RUN_QUEUE_POLICIES,
} from "./queue.js";

/** pg-boss 12.41 does not export a `Boss` type; name the instance here. */
export type Boss = InstanceType<typeof PgBoss>;

export interface BossRuntime {
  boss: Boss;
  stop(): Promise<void>;
}

export const PGBOSS_SCHEMA = "pgboss";

/**
 * Owner-side pg-boss install (docs/p1-0-postgres.md A4): connects as the
 * pgboss owner role with migrate:true to create the pgboss schema, then
 * grants the runtime role (lemma_app) the documented access. Must run before
 * any runtime boss instance with migrate:false.
 */
export async function ensurePgbossInstall(ownerPool: Pool): Promise<void> {
  const ownerBoss = new PgBoss({
    db: bossDbFromPool(ownerPool),
    schema: PGBOSS_SCHEMA,
    migrate: true,
  });
  await ownerBoss.start();
  await ownerBoss.stop();
  const grants = [
    "GRANT USAGE ON SCHEMA pgboss TO lemma_app",
    "GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA pgboss TO lemma_app",
    "GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA pgboss TO lemma_app",
    "GRANT UPDATE (cron_on, flow_on, reindex_on, monitor_backoff_on) ON pgboss.version TO lemma_app",
  ];
  for (const statement of grants) {
    await ownerPool.query(statement);
  }
}

/**
 * Runtime pg-boss over the application pool (lemma_app, migrate:false):
 * publishes jobs transactionally via fromDrizzle(tx, sql) and (in the worker
 * process) consumes the queue. Safe to start in the API process too.
 */
export async function createRuntimeBoss(appPool: Pool): Promise<BossRuntime> {
  const boss = new PgBoss({
    db: bossDbFromPool(appPool),
    schema: PGBOSS_SCHEMA,
    migrate: false,
  });
  // Unhandled 'error' events crash Node: log a stable class name only.
  boss.on("error", (err) => {
    console.error(`[job-backend] error (${(err as Error)?.name ?? "Error"})`);
  });
  await boss.start();
  return {
    boss,
    stop: async () => {
      await boss.stop();
    },
  };
}

/** Declare each DLQ before its source queue (required by pg-boss v12). */
export async function ensureRunQueues(boss: Boss): Promise<void> {
  for (const name of RUN_QUEUES) {
    const policy = RUN_QUEUE_POLICIES[name];
    await boss.createQueue(policy.deadLetter);
    await boss.createQueue(name, policy);
  }
}

/** Verify the current queues and any legacy queue that still has live jobs. */
export async function getRunQueues(boss: Boss, db: Pick<AppDb, "execute">) {
  const liveQueues = await discoverLiveRunQueues(db);
  return Promise.all(
    liveQueues.map(async (name) => {
      const deadLetter =
        name === LEGACY_RUN_QUEUE
          ? LEGACY_RUN_QUEUE_DLQ
          : RUN_QUEUE_POLICIES[name].deadLetter;
      const [queue, dlq] = await Promise.all([
        boss.getQueue(name),
        boss.getQueue(deadLetter),
      ]);
      if (queue?.deadLetter !== deadLetter || !dlq) {
        throw new Error("Run queue or dead-letter queue not configured");
      }
      return queue;
    }),
  );
}
