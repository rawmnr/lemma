import type { RunType } from "@lemma/contracts";
import { sql } from "drizzle-orm";
import type { AppDb } from "../db/pool.js";
import type { DbExecutor } from "../db/principal.js";

export const INTERACTIVE_QUEUE = "interactive";
export const BACKGROUND_QUEUE = "background";
export const RUN_QUEUES = [INTERACTIVE_QUEUE, BACKGROUND_QUEUE] as const;
type RunQueue = (typeof RUN_QUEUES)[number];

export const RUN_QUEUE_POLICIES = {
  [INTERACTIVE_QUEUE]: {
    retryLimit: 2,
    retryBackoff: true,
    retryDelay: 5,
    deadLetter: "interactive-dlq",
  },
  [BACKGROUND_QUEUE]: {
    retryLimit: 2,
    retryBackoff: true,
    retryDelay: 15,
    deadLetter: "background-dlq",
  },
} as const;

// Existing jobs drain in place so their IDs, attempts and deadlines survive upgrades.
export const LEGACY_RUN_QUEUE = "diagnostic";
export const LEGACY_RUN_QUEUE_DLQ = "diagnostic-dlq";
type LiveRunQueue = RunQueue | typeof LEGACY_RUN_QUEUE;
export const RUN_JOB_QUEUE_NAMES = [...RUN_QUEUES, LEGACY_RUN_QUEUE] as const;
export const RUN_JOB_QUEUES_SQL = sql.join(
  RUN_JOB_QUEUE_NAMES.map((queue) => sql`${queue}`),
  sql`, `,
);

export async function discoverLiveRunQueues(
  db: Pick<AppDb, "execute">,
): Promise<LiveRunQueue[]> {
  const legacyJobs = await db.execute(sql`
    SELECT 1 FROM pgboss.job
    WHERE name = ${LEGACY_RUN_QUEUE}
      AND state IN ('created', 'retry', 'active')
    LIMIT 1
  `);
  return legacyJobs.rows.length > 0
    ? [...RUN_QUEUES, LEGACY_RUN_QUEUE]
    : [...RUN_QUEUES];
}

export async function getRunJobBacklog(
  db: Pick<AppDb, "execute">,
): Promise<number> {
  const result = await db.execute<{ count: number | string }>(sql`
    SELECT count(*)::int AS count
    FROM pgboss.job
    WHERE name IN (${RUN_JOB_QUEUES_SQL})
      AND state IN ('created', 'retry', 'active')
  `);
  return Number(result.rows[0]?.count ?? 0);
}

const queueByRunType: Record<RunType, RunQueue> = {
  diagnostic: INTERACTIVE_QUEUE,
  contextual_ask: INTERACTIVE_QUEUE,
  document_generation: BACKGROUND_QUEUE,
  reflection: BACKGROUND_QUEUE,
};

export function queueForRunType(runType: RunType): RunQueue {
  return queueByRunType[runType];
}

export async function findRunJobQueue(tx: DbExecutor, jobId: string) {
  const result = await tx.execute<{ name: RunQueue | typeof LEGACY_RUN_QUEUE }>(
    sql`SELECT name FROM pgboss.job WHERE name IN (${RUN_JOB_QUEUES_SQL}) AND id = ${jobId}`,
  );
  return result.rows[0]?.name;
}

export function runSendOptions(queue: RunQueue, maxRunSeconds: number) {
  return {
    ...RUN_QUEUE_POLICIES[queue],
    // pg-boss persists active-job expiry; the run row also has an end-to-end deadline.
    expireInSeconds: Math.min(
      Math.max(Math.trunc(maxRunSeconds), 1),
      1_209_600,
    ),
    // Redelivery after a lost heartbeat, not after a handled provider failure.
    heartbeatSeconds: 30,
  };
}
