import { sql } from "drizzle-orm";
import type { AppDb } from "../db/pool.js";
import { withPrincipal } from "../db/principal.js";
import {
  admitAutomaticReflection,
  listReflectionCandidateOwners,
  markReflectionOwnersScanned,
  type ReflectionRunBudgets,
} from "../reflection/reflection-service.js";
import { lockRunAdmissionTx } from "../runs/runs-service.js";
import type { ReflectionPolicyConfig } from "../reflection/reflection-policy.js";
import {
  finalizeFailedRunTx,
  finalizeRun,
  lockUserBanned,
  readRun,
  settleDiagnosticJob,
  type LifecycleContext,
} from "./lifecycle.js";
import { DIAGNOSTIC_QUEUE } from "./queue.js";

/**
 * Periodic, bounded run reconciliation (S3/S4). Each pass scans only
 * non-RLS sources — the ownership directory (run_ownership), the pg-boss job
 * table, and the identity schema (public."user") — and every run write runs
 * under the owner's transaction-local principal, so no pass crosses tenant
 * boundaries. All writes are fenced (status/job/attempt) and therefore
 * idempotent across overlapping reconciler runs.
 *
 * Three bounded sweeps per pass (RECONCILE_BATCH each):
 *   A. disabled owners (banned or deleted accounts) with active runs — an
 *      admin disable cannot leave legacy queued/running work behind;
 *   B. active pg-boss jobs past their persisted expiry — the maintenance
 *      clock's bound applied to the run row (deadline is persisted);
 *   C. terminal jobs (completed/cancelled/failed) whose run never settled —
 *      the crash window between job settlement and run finalization.
 */
const RECONCILE_BATCH = 25;

export interface ReconcileContext extends LifecycleContext {
  db: AppDb;
  /**
   * P2.0-D4: reflection admission policy + run budgets. When present, each
   * pass runs one extra bounded sweep (D) that admits deferred reflection
   * runs for eligible learners.
   */
  reflection?: {
    policy: ReflectionPolicyConfig;
    budgets: ReflectionRunBudgets;
  };
}

export interface ReconcileResult {
  disabled: number;
  expired: number;
  terminal: number;
  reflection: number;
}

function learner(ownerId: string) {
  return { id: ownerId, role: "learner" as const };
}

async function finalizeUnderOwner(
  ctx: ReconcileContext,
  ownerId: string,
  runId: string,
  settleJobId: string | null,
  status: "failed" | "cancelled",
  errorCode: string | null,
): Promise<void> {
  await withPrincipal(ctx.db, learner(ownerId), async (tx) => {
    // Lock the auth owner row first when it still exists: consistent
    // user-before-domain lock order with the admin disable transaction.
    await lockUserBanned(tx, ownerId);
    // P2.0-D4 review (R1): share the admission advisory lock with reflection
    // admission, so a terminal finalization here can never race an admission's
    // source selection.
    await lockRunAdmissionTx(tx, ownerId);
    const run = await readRun(tx, runId);
    if (!run) return;
    if (settleJobId) {
      // Unfenced by-id settle first for operators/reconcilers: the fenced
      // settle inside finalizeRun cannot settle jobs still in 'created'
      // state, which a disabled owner's queued job usually is. Cancelled
      // runs cancel the job; failed runs complete it (both no-op when the
      // job is already in that state).
      await settleDiagnosticJob(
        ctx,
        tx,
        settleJobId,
        null,
        status === "cancelled" ? "cancel" : "complete",
      );
    }
    if (
      !["queued", "running", "cancellation_requested"].includes(
        run.status ?? "",
      )
    ) {
      // Migration 0006 starts legacy ownership rows as pending. Retire a
      // settled row so it cannot consume every bounded sweep forever.
      await tx.execute(sql`
        UPDATE app.run_ownership
        SET reconciliation_pending = false
        WHERE run_id = ${runId} AND owner_id = ${ownerId}
      `);
      return;
    }
    if (status === "failed") {
      // R12: the shared fenced failure finalizer reserves a reflection batch
      // for explicit retry atomically with the failed transition.
      await finalizeFailedRunTx(ctx, tx, ownerId, runId, errorCode, {
        // Exact-job fence against the run's own recorded job id.
        jobId: run.jobId ?? settleJobId,
        jobRetryCount: run.attempt,
        requireClaim: false,
      });
    } else {
      // Cancellation keeps its existing semantics: sources stay eligible.
      await finalizeRun(ctx, tx, runId, status, errorCode, {
        jobId: run.jobId ?? settleJobId,
        jobRetryCount: run.attempt,
        requireClaim: false,
      });
    }
  });
}

/** A. Disabled owners (banned or deleted) with still-active runs. */
async function reconcileDisabled(ctx: ReconcileContext): Promise<number> {
  const result = await ctx.db.execute(sql`
    SELECT o.run_id::text AS run_id, o.owner_id,
           j.id::text AS job_id
    FROM app.run_ownership o
    LEFT JOIN public."user" u ON u.id = o.owner_id
    LEFT JOIN pgboss.job j
      ON j.name = ${DIAGNOSTIC_QUEUE}
     AND j.data->>'runId' = o.run_id::text
    WHERE o.reconciliation_pending
      AND (u.banned = true OR u.id IS NULL)
    ORDER BY j.created_on ASC NULLS LAST, o.run_id
    LIMIT ${RECONCILE_BATCH}
  `);
  for (const row of result.rows) {
    await finalizeUnderOwner(
      ctx,
      String(row["owner_id"]),
      String(row["run_id"]),
      row["job_id"] == null ? null : String(row["job_id"]),
      "cancelled",
      null,
    );
  }
  return result.rows.length;
}

/** B. Active jobs whose persisted expiry (started_on + expire_seconds) passed. */
async function reconcileExpired(ctx: ReconcileContext): Promise<number> {
  const result = await ctx.db.execute(sql`
    SELECT j.id::text AS job_id, j.data->>'runId' AS run_id,
           o.owner_id, j.retry_count
    FROM pgboss.job j
    JOIN app.run_ownership o ON j.data->>'runId' = o.run_id::text
    WHERE j.name = ${DIAGNOSTIC_QUEUE}
      AND j.state = 'active'
      AND j.started_on + j.expire_seconds * interval '1 second' < now()
    LIMIT ${RECONCILE_BATCH}
  `);
  for (const row of result.rows) {
    await finalizeUnderOwner(
      ctx,
      String(row["owner_id"]),
      String(row["run_id"]),
      String(row["job_id"]),
      "failed",
      "RUN_TIMEOUT",
    );
  }
  return result.rows.length;
}

/**
 * C. Terminal jobs whose run never settled. The run write fence makes this
 * idempotent; the mappings stay machine-readable and never leak raw text:
 * cancelled jobs -> cancelled run, clock/timeout output -> RUN_TIMEOUT,
 * anything else terminal -> RUN_UNSETTLED (the run's own code was lost with
 * the crashing process; the run must not be reported as a success).
 */
async function reconcileTerminal(ctx: ReconcileContext): Promise<number> {
  const result = await ctx.db.execute(sql`
    SELECT j.id::text AS job_id, j.state, j.output, j.retry_count,
           j.data->>'runId' AS run_id, o.owner_id
    FROM pgboss.job j
    JOIN app.run_ownership o ON j.data->>'runId' = o.run_id::text
    WHERE j.name = ${DIAGNOSTIC_QUEUE}
      AND j.state IN ('completed','cancelled','failed')
      AND o.reconciliation_pending
    ORDER BY j.completed_on ASC NULLS LAST, j.id
    LIMIT ${RECONCILE_BATCH}
  `);
  let count = 0;
  for (const row of result.rows) {
    const state = String(row["state"]);
    let timedOut = false;
    if (row["output"] != null && typeof row["output"] === "object") {
      const output = row["output"] as Record<string, unknown>;
      if (typeof output["value"] === "object" && output["value"] !== null) {
        const value = output["value"] as Record<string, unknown>;
        timedOut = value["message"] === "job timed out";
      }
    }
    if (state === "cancelled") {
      await finalizeUnderOwner(
        ctx,
        String(row["owner_id"]),
        String(row["run_id"]),
        String(row["job_id"]),
        "cancelled",
        null,
      );
    } else {
      await finalizeUnderOwner(
        ctx,
        String(row["owner_id"]),
        String(row["run_id"]),
        String(row["job_id"]),
        "failed",
        timedOut ? "RUN_TIMEOUT" : "RUN_UNSETTLED",
      );
    }
    count++;
  }
  return count;
}

/**
 * D. Deferred reflection admission (P2.0-D4). Candidate owners come from the
 * non-RLS ownership directory bounded per pass, ordered least-recently-SCANNED
 * first (R4: fair, restart-safe discovery — the scan marker is persisted in
 * `app.run_ownership.last_reflection_scan`, so older owners cannot starve and
 * the cursor survives restarts); each admission is one atomic per-owner
 * transaction (source reservation + run + job enqueue) that re-checks trigger,
 * cooldown, daily cap and the max-one-active rule under the owner's admission
 * lock, so overlapping passes dedupe. Reflection never touches tutoring runs;
 * a skipped owner is an ordinary no-op.
 */
async function reconcileReflection(ctx: ReconcileContext): Promise<number> {
  if (!ctx.reflection) return 0;
  const owners = await listReflectionCandidateOwners(ctx.db, RECONCILE_BATCH);
  let admitted = 0;
  const scanned: string[] = [];
  try {
    for (const ownerId of owners) {
      const result = await admitAutomaticReflection(
        { db: ctx.db, boss: ctx.boss },
        learner(ownerId),
        ctx.reflection.policy,
        ctx.reflection.budgets,
      );
      if (result.status === "admitted" && result.created) {
        admitted++;
      }
      scanned.push(ownerId);
    }
  } catch (err) {
    if (scanned.length > 0) {
      await markReflectionOwnersScanned(ctx.db, scanned).catch(
        (markErr: unknown) => {
          ctx.log(
            `reconcile reflection cursor update failed (${(markErr as Error)?.name ?? "Error"})`,
          );
        },
      );
    }
    throw err;
  }
  // Persist the discovery cursor for every scanned owner (admitted or not).
  await markReflectionOwnersScanned(ctx.db, scanned);
  return admitted;
}

/**
 * One bounded reconciliation pass. Safe to run from more than one process;
 * every write is fenced and idempotent.
 */
export async function reconcileRuns(
  ctx: ReconcileContext,
): Promise<ReconcileResult> {
  const disabled = await reconcileDisabled(ctx);
  const expired = await reconcileExpired(ctx);
  const terminal = await reconcileTerminal(ctx);
  const reflection = await reconcileReflection(ctx);
  return { disabled, expired, terminal, reflection };
}

/**
 * Periodic reconciler driver (bounded per pass, overlapping passes skipped,
 * failures logged with a stable class name only). Returns a stop handle.
 */
export function startRunReconciler(
  ctx: ReconcileContext,
  intervalSeconds: number,
): { stop(): void } {
  let inFlight = false;
  const timer = setInterval(
    () => {
      if (inFlight) return;
      inFlight = true;
      reconcileRuns(ctx)
        .catch((err) => {
          ctx.log(`reconcile failed (${(err as Error).name ?? "Error"})`);
        })
        .finally(() => {
          inFlight = false;
        });
    },
    Math.max(5, intervalSeconds) * 1000,
  );
  return { stop: () => clearInterval(timer) };
}
