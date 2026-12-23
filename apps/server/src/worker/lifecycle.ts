import { sql } from "drizzle-orm";
import { fromDrizzle } from "pg-boss";
import type { Boss } from "./boss.js";
import { findRunJobQueue } from "./queue.js";
import type { DbExecutor } from "../db/principal.js";
import { usageEvents } from "../db/domain-schema.js";
import { lockRunAdmissionTx } from "../runs/runs-service.js";
import { reserveFailedReflectionBatchTx } from "../reflection/reflection-service.js";

/**
 * Shared durable-lifecycle core for the diagnostic worker and the reconciler
 * (S3/S4). One source of truth for claim/finalize fencing; qualified against
 * pg-boss 12.41 sources.
 *
 * Lock order (agreed with admin disable): the auth owner row public."user" is
 * locked FIRST in every transaction that touches a run (FOR SHARE here, FOR
 * UPDATE in the admin disable transaction), then the pg-boss job row, then
 * the domain run row. The API cancel path uses the same job-before-run order,
 * so no two paths deadlock.
 */

/** Statuses that occupy the per-owner budget and can still be settled.
 * Raw SQL fragments: drizzle would otherwise bind the whole comma list as a
 * single IN value. Constants only, never user input. */
export const ACTIVE_RUN_STATUS_SQL = sql.raw(
  "'queued','running','cancellation_requested'",
);
/** Statuses the worker may claim (a cancellation_requested run waits for its holder). */
export const CLAIMABLE_RUN_STATUS_SQL = sql.raw("'queued','running'");

export interface LifecycleContext {
  boss: Boss | null;
  /** Fallback deadline bound when the run row predates deadline_at. */
  maxRunSeconds: number;
  log(message: string): void;
}

export interface RunSnapshot {
  id: string;
  ownerId: string | null;
  status: string | null;
  jobId: string | null;
  attempt: number;
  deadlineAt: Date | null;
  createdAt: Date | null;
  startedAt: Date | null;
}

function toDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value : new Date(String(value));
}

export async function readRun(
  tx: DbExecutor,
  runId: string,
): Promise<RunSnapshot | null> {
  const result = await tx.execute(sql`
    SELECT id, owner_id, status, job_id, attempt, deadline_at, created_at, started_at
    FROM app.agent_runs
    WHERE id = ${runId}
    LIMIT 1
  `);
  const row = result.rows[0];
  if (!row) return null;
  return {
    id: String(row["id"]),
    ownerId: row["owner_id"] == null ? null : String(row["owner_id"]),
    status: row["status"] == null ? null : String(row["status"]),
    jobId: row["job_id"] == null ? null : String(row["job_id"]),
    attempt: Number(row["attempt"] ?? 0),
    deadlineAt: toDate(row["deadline_at"]),
    createdAt: toDate(row["created_at"]),
    startedAt: toDate(row["started_at"]),
  };
}

/**
 * Locks the auth owner row (FOR SHARE) as the first domain statement of a
 * transaction — the user-before-domain lock order admin disable uses under
 * FOR UPDATE, so a racing disable either commits first (and is observed here)
 * or waits for this transaction to finish. Returns true when the account is
 * banned or gone. Reads public."user" directly: the identity schema is not
 * under RLS and the app role has the reviewed DML grant (migration 0002).
 */
export async function lockUserBanned(
  tx: DbExecutor,
  ownerId: string,
): Promise<boolean> {
  const result = await tx.execute(
    sql`SELECT banned FROM public."user" WHERE id = ${ownerId} FOR SHARE`,
  );
  const row = result.rows[0];
  return row === undefined || row["banned"] === true;
}

export type JobSettleAction = "complete" | "cancel";

/**
 * Settles a pg-boss run job inside the caller's transaction. With a
 * numeric attempt the manager fences the settle to `state='active' AND
 * (id || ':' || retry_count)` (plans.attemptFence), so only the attempt that
 * was fetched can settle; with `null` the settle is by id alone and applies
 * to any state below completed (reconciler / operator paths).
 * Returns false when that exact job attempt was not settled.
 */
export async function settleRunJob(
  ctx: LifecycleContext,
  tx: DbExecutor,
  jobId: string,
  retryCount: number | null,
  action: JobSettleAction,
): Promise<boolean> {
  if (!ctx.boss) return false;
  const queue = await findRunJobQueue(tx, jobId);
  if (!queue) return false;
  const id = retryCount === null ? jobId : { id: jobId, retryCount };
  const options = { db: fromDrizzle(tx, sql) };
  const response =
    action === "cancel"
      ? await ctx.boss.cancel(queue, id, options)
      : await ctx.boss.complete(queue, id, null, options);
  return response.affected > 0;
}

export interface FinalizeOptions {
  failureUsage?: {
    providerConnectionId: string;
    modelId: string;
    providerName: string;
    modelName: string;
    inputTokens: number | null;
    outputTokens: number | null;
    costUsd: number | null;
    durationMs: number;
  };
  /** Exact pg-boss job the run row must be fenced to (never ``null`` in flow). */
  jobId: string | null;
  /** Attempt the settled pg-boss job was fetched at. */
  jobRetryCount: number;
  /**
   * true (post-execution): only settle when the run row still agrees this
   * attempt owns it (attempt fence), so a stale/lapsed attempt cannot settle
   * a newer one. false (claim-time branches): the run has not claimed yet, so
   * the settle is relative to the fetch and the run write fences on the row's
   * recorded attempt.
   */
  requireClaim: boolean;
}

/**
 * Terminal run write, atomic with the job settle. The job is settled first
 * (job-before-run order); the run update is fenced by status (active states),
 * the exact job id and the row's attempt. Returns false when the write was
 * refused (run gone, wrong job, or a newer attempt owns the run).
 */
export async function finalizeRun(
  ctx: LifecycleContext,
  tx: DbExecutor,
  runId: string,
  status: "failed" | "cancelled" | "succeeded",
  errorCode: string | null,
  options: FinalizeOptions,
): Promise<boolean> {
  const run = await readRun(tx, runId);
  if (!run) return false;
  if (run.jobId === null || run.jobId !== options.jobId) return false; // exact-job fence
  if (options.requireClaim && run.attempt !== options.jobRetryCount) {
    return false; // a newer attempt owns the run now
  }
  await settleRunJob(
    ctx,
    tx,
    run.jobId,
    options.jobRetryCount,
    status === "cancelled" ? "cancel" : "complete",
  );
  const updated = await tx.execute(sql`
    UPDATE app.agent_runs
    SET status = ${status},
        error_code = ${errorCode},
        finished_at = now(),
        updated_at = now()
    WHERE id = ${runId}
      AND status IN (${ACTIVE_RUN_STATUS_SQL})
      AND job_id IS NOT DISTINCT FROM ${run.jobId}
      AND attempt = ${run.attempt}
    RETURNING id
  `);
  if (updated.rows.length === 0) return false;
  if (status !== "succeeded" && run.ownerId !== null) {
    await tx.execute(sql`
      UPDATE app.workspace_mutation_proposals
      SET status = 'rejected',
          outcome = ${JSON.stringify({
            published: false,
            reason: "RUN_ABANDONED",
          })}::jsonb,
          updated_at = now()
      WHERE run_id = ${runId}
        AND owner_id = ${run.ownerId}
        AND status = 'staged'
    `);
  }
  await tx.execute(sql`
    UPDATE app.run_ownership
    SET reconciliation_pending = false
    WHERE run_id = ${runId}
  `);
  return true;
}

/**
 * P2.0-D4 review (R12): the ONE shared fenced terminal-FAILURE path. Wraps
 * finalizeRun("failed", …) and, atomically in the same transaction, reserves a
 * reflection run's source batch for explicit bounded retry (R8). Every failure
 * path — worker post-claim, in-transaction deadline/invalid-output, claim-time
 * timeout, claim-time RUN_BUDGET_EXCEEDED, reconciler — goes through here, so no
 * terminal failure can leave a reflection batch unreserved. Cancellation is
 * NOT routed through here (cancelled runs keep their sources eligible).
 */
export async function finalizeFailedRunTx(
  ctx: LifecycleContext,
  tx: DbExecutor,
  ownerId: string,
  runId: string,
  errorCode: string | null,
  options: FinalizeOptions,
): Promise<boolean> {
  const finalized = await finalizeRun(
    ctx,
    tx,
    runId,
    "failed",
    errorCode,
    options,
  );
  if (finalized) {
    await reserveFailedReflectionBatchTx(tx, ownerId, runId);
    if (options.failureUsage) {
      const usage = options.failureUsage;
      await tx.execute(sql`
        UPDATE app.agent_runs
        SET usage = ${JSON.stringify({
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          costUsd: usage.costUsd,
        })}::jsonb,
            provider_name = ${usage.providerName},
            model_name = ${usage.modelName},
            updated_at = now()
        WHERE id = ${runId}
          AND owner_id = ${ownerId}
          AND status = 'failed'
          AND job_id IS NOT DISTINCT FROM ${options.jobId}
          AND attempt = ${options.jobRetryCount}
      `);
      await tx
        .insert(usageEvents)
        .values({
          runId,
          ownerId,
          providerConnectionId: usage.providerConnectionId,
          modelId: usage.modelId,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          costUsd: usage.costUsd === null ? null : String(usage.costUsd),
          durationMs: usage.durationMs,
        })
        .onConflictDoNothing();
    }
  }
  return finalized;
}

/**
 * S4 claim, fenced and bounded. Checks, in order and inside one transaction:
 * the auth owner row (FOR SHARE; a banned/gone owner cancels the run), the
 * run state (terminal/cancellation_requested), the persisted deadline
 * (RUN_TIMEOUT), and the per-owner active budget. Only then does the run row
 * transition to running, recording the exact job id and the fetched attempt.
 */
export async function claimRun(
  ctx: LifecycleContext & { maxActiveRunsPerOwner: number },
  tx: DbExecutor,
  job: { id: string; retryCount: number },
  runId: string,
  ownerId: string,
): Promise<
  "claimed" | "cancelled" | "timeout" | "budget" | "done" | "gone" | "lost"
> {
  const banned = await lockUserBanned(tx, ownerId);
  // P2.0-D4 review (R1): share the admission advisory lock with reflection
  // admission, so a claim-time timeout finalization's batch reservation can
  // never race an admission's source selection.
  await lockRunAdmissionTx(tx, ownerId);
  const run = await readRun(tx, runId);
  if (!run) return "gone";
  if (run.jobId !== job.id || run.attempt > job.retryCount) return "lost";
  if (banned) {
    await finalizeRun(ctx, tx, runId, "cancelled", null, {
      jobId: job.id,
      jobRetryCount: job.retryCount,
      requireClaim: false,
    });
    return "cancelled";
  }
  if (
    run.status === "succeeded" ||
    run.status === "failed" ||
    run.status === "cancelled"
  ) {
    // Terminal run with a live job (legacy/racing): settle the job so it
    // does not linger; the run write below is refused by its own fence.
    await settleRunJob(
      ctx,
      tx,
      job.id,
      job.retryCount,
      run.status === "cancelled" ? "cancel" : "complete",
    );
    return "done";
  }
  if (run.status === "cancellation_requested") {
    await finalizeRun(ctx, tx, runId, "cancelled", null, {
      jobId: job.id,
      jobRetryCount: job.retryCount,
      requireClaim: false,
    });
    return "cancelled";
  }
  const nowMs = Date.now();
  let deadlineMs: number;
  if (run.deadlineAt) {
    deadlineMs = new Date(run.deadlineAt).getTime();
  } else if (run.createdAt) {
    deadlineMs = new Date(run.createdAt).getTime() + ctx.maxRunSeconds * 1000;
  } else {
    throw new Error(`Run ${runId} is missing both deadlineAt and createdAt.`);
  }
  if (nowMs > deadlineMs) {
    // P2.0-D4 review (R12): all terminal failures go through the shared
    // finalizer, which reserves a reflection batch for explicit retry
    // atomically with the failed transition.
    await finalizeFailedRunTx(ctx, tx, ownerId, runId, "RUN_TIMEOUT", {
      jobId: job.id,
      jobRetryCount: job.retryCount,
      requireClaim: false,
    });
    return "timeout";
  }
  const counted = await tx.execute(sql`
    SELECT count(*)::int AS n
    FROM app.agent_runs
    WHERE owner_id = ${ownerId}
      AND id <> ${runId}
      AND status IN (${ACTIVE_RUN_STATUS_SQL})
  `);
  const activeOthers =
    typeof counted.rows[0]?.["n"] === "number"
      ? Number(counted.rows[0]!["n"])
      : 0;
  if (activeOthers >= ctx.maxActiveRunsPerOwner) {
    // R12: RUN_BUDGET_EXCEEDED is a terminal failure like any other — the
    // shared finalizer reserves a reflection batch for explicit retry.
    await finalizeFailedRunTx(ctx, tx, ownerId, runId, "RUN_BUDGET_EXCEEDED", {
      jobId: job.id,
      jobRetryCount: job.retryCount,
      requireClaim: false,
    });
    return "budget";
  }
  const claimed = await tx.execute(sql`
    UPDATE app.agent_runs
    SET status = 'running',
        started_at = COALESCE(started_at, now()),
        attempt = ${job.retryCount},
        updated_at = now()
    WHERE id = ${runId}
      AND status IN (${CLAIMABLE_RUN_STATUS_SQL})
      AND job_id = ${job.id}
      AND attempt <= ${job.retryCount}
    RETURNING id
  `);
  return claimed.rows.length > 0 ? "claimed" : "lost";
}
