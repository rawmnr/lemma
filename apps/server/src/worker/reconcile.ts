import { opendir, unlink } from "node:fs/promises";
import type { Dir } from "node:fs";
import { join } from "node:path";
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
  settleRunJob,
  type LifecycleContext,
} from "./lifecycle.js";
import { RUN_JOB_QUEUES_SQL } from "./queue.js";
import { isRunSqliteInUse } from "./diagnostic-worker.js";

/**
 * Periodic, bounded run reconciliation (S3/S4). Cross-owner discovery uses
 * non-RLS sources; access to run details uses the owner's transaction-local
 * principal. Run writes are fenced (status/job/attempt).
 *
 * Bounded sweeps (RECONCILE_BATCH each):
 *   A. disabled owners (banned or deleted accounts) with active runs — an
 *      admin disable cannot leave legacy queued/running work behind;
 *   B. active pg-boss jobs past their persisted expiry — the maintenance
 *      clock's bound applied to the run row (deadline is persisted);
 *   C. terminal jobs (completed/cancelled/failed) whose run never settled —
 *      the crash window between job settlement and run finalization.
 *   D. deferred reflection admission;
 *   E. abandoned staged receipts from failed/cancelled runs; and
 *   F. expired one-shot or already-archived conversation SQLite state.
 */
const RECONCILE_BATCH = 25;

export interface ReconcileContext extends LifecycleContext {
  db: AppDb;
  sqliteRetention?: { directory: string; hours: number };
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
  abandonedProposalsSettled: number;
  sqlitePurged: number;
  sqliteFailed: number;
}

function learner(ownerId: string) {
  return { id: ownerId, role: "learner" as const };
}

async function finalizeUnderOwner(
  ctx: ReconcileContext,
  ownerId: string,
  runId: string,
  observedJobId: string | null,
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
    // A legacy delivery can carry the same runId without owning the run.
    if (!run || (observedJobId !== null && observedJobId !== run.jobId)) return;
    if (run.jobId) {
      // Unfenced by-id settle first for operators/reconcilers: the fenced
      // settle inside finalizeRun cannot settle jobs still in 'created'
      // state, which a disabled owner's queued job usually is. Cancelled
      // runs cancel the job; failed runs complete it (both no-op when the
      // job is already in that state).
      await settleRunJob(
        ctx,
        tx,
        run.jobId,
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
        jobId: run.jobId,
        jobRetryCount: run.attempt,
        requireClaim: false,
      });
    } else {
      // Cancellation keeps its existing semantics: sources stay eligible.
      await finalizeRun(ctx, tx, runId, status, errorCode, {
        jobId: run.jobId,
        jobRetryCount: run.attempt,
        requireClaim: false,
      });
    }
  });
}

/** A. Disabled owners (banned or deleted) with still-active runs. */
async function reconcileDisabled(ctx: ReconcileContext): Promise<number> {
  // Preserve oldest-first ordering without letting duplicate jobs consume
  // multiple batch slots. Job identity still comes from the locked run.
  const result = await ctx.db.execute(sql`
    SELECT o.run_id::text AS run_id, o.owner_id
    FROM app.run_ownership o
    LEFT JOIN public."user" u ON u.id = o.owner_id
    LEFT JOIN pgboss.job j
      ON j.name IN (${RUN_JOB_QUEUES_SQL})
     AND j.data->>'runId' = o.run_id::text
    WHERE o.reconciliation_pending
      AND (u.banned = true OR u.id IS NULL)
    GROUP BY o.run_id, o.owner_id
    ORDER BY min(j.created_on) ASC NULLS LAST, o.run_id
    LIMIT ${RECONCILE_BATCH}
  `);
  for (const row of result.rows) {
    await finalizeUnderOwner(
      ctx,
      String(row["owner_id"]),
      String(row["run_id"]),
      null,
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
    WHERE j.name IN (${RUN_JOB_QUEUES_SQL})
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
    WHERE j.name IN (${RUN_JOB_QUEUES_SQL})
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
      scanned.push(ownerId);
      const result = await admitAutomaticReflection(
        { db: ctx.db, boss: ctx.boss },
        learner(ownerId),
        ctx.reflection.policy,
        ctx.reflection.budgets,
      );
      if (result.status === "admitted" && result.created) {
        admitted++;
      }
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

/** Repairs legacy staged receipts only for failed/cancelled terminal runs. */
async function reconcileAbandonedProposals(
  ctx: ReconcileContext,
): Promise<number> {
  const runs = await ctx.db.execute(sql`
    SELECT run_id::text AS run_id, owner_id
    FROM app.run_ownership
    ORDER BY last_proposal_cleanup_scan ASC NULLS FIRST, owner_id, run_id
    LIMIT ${RECONCILE_BATCH}
  `);
  let settled = 0;
  for (const row of runs.rows) {
    const ownerId = String(row["owner_id"]);
    const runId = String(row["run_id"]);
    settled += await withPrincipal(ctx.db, learner(ownerId), async (tx) => {
      const result = await tx.execute(sql`
        UPDATE app.workspace_mutation_proposals p
        SET status = 'rejected',
            outcome = ${JSON.stringify({
              published: false,
              reason: "RUN_ABANDONED",
            })}::jsonb,
            updated_at = now()
        WHERE p.run_id = ${runId}
          AND p.owner_id = ${ownerId}
          AND p.status = 'staged'
          AND EXISTS (
            SELECT 1 FROM app.agent_runs r
            WHERE r.id = p.run_id AND r.owner_id = p.owner_id
              AND r.status IN ('failed', 'cancelled')
          )
        RETURNING p.run_id
      `);
      await tx.execute(sql`
        UPDATE app.run_ownership
        SET last_proposal_cleanup_scan = now()
        WHERE run_id = ${runId} AND owner_id = ${ownerId}
      `);
      return result.rows.length;
    });
  }
  return settled;
}

const SQLITE_FILE =
  /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.sqlite(?:-(?:wal|shm))?$/i;
type SqliteScan = { dir?: Dir };

async function reconcileSqlite(
  ctx: ReconcileContext,
  scan: SqliteScan,
): Promise<{ purged: number; failed: number }> {
  if (!ctx.sqliteRetention) return { purged: 0, failed: 0 };
  const { directory, hours } = ctx.sqliteRetention;
  scan.dir ??= await opendir(directory);
  const checked = new Set<string>();
  let purged = 0;
  let failed = 0;
  for (let index = 0; index < RECONCILE_BATCH; index++) {
    const entry = await scan.dir.read();
    if (!entry) {
      await scan.dir.close();
      delete scan.dir;
      break;
    }
    const physicalId = SQLITE_FILE.exec(entry.name)?.[1];
    const physicalBase = entry.name.replace(/-(?:wal|shm)$/i, "");
    const runId = physicalId?.toLowerCase();
    if (!physicalId || !runId || checked.has(physicalId)) continue;
    checked.add(physicalId);

    const conversation = await ctx.db.execute<{
      owner_id: string;
      archived_at: Date | string | null;
      aged: boolean;
    }>(sql`
      SELECT owner_id, archived_at,
             archived_at < now() - ${hours} * interval '1 hour' AS aged
      FROM app.tutor_conversation_files
      WHERE conversation_id = ${runId}
    `);
    if (!conversation.rows[0] && physicalId !== runId) continue;
    let eligible = false;
    if (conversation.rows[0]) {
      if (
        conversation.rows[0].archived_at === null ||
        !conversation.rows[0].aged
      ) {
        continue;
      }
      const ownerId = conversation.rows[0].owner_id;
      // A run UUID colliding with a conversation UUID makes the file
      // ambiguous regardless of owner or terminal state; preserve it.
      const runCollision = await ctx.db.execute(sql`
        SELECT 1 FROM app.run_ownership WHERE run_id = ${runId} LIMIT 1
      `);
      if (ownerId && runCollision.rows.length === 0) {
        const blockers = await withPrincipal(
          ctx.db,
          learner(ownerId),
          async (tx) =>
            tx.execute(sql`
              SELECT 1
              WHERE NOT EXISTS (
                SELECT 1 FROM app.tutor_conversations c
                WHERE c.id = ${runId} AND c.owner_id = ${ownerId}
                  AND c.archived_at IS NOT NULL
              )
              OR EXISTS (
                SELECT 1
                FROM app.agent_runs r
                WHERE r.owner_id = ${ownerId}
                  AND (lower(r.request->>'conversationId') = ${runId} OR r.id = ${runId})
                  AND (
                    r.status IN ('queued','running','cancellation_requested')
                    OR EXISTS (
                      SELECT 1 FROM pgboss.job j
                      WHERE j.name IN (${RUN_JOB_QUEUES_SQL})
                        AND (
                          j.data->>'runId' = r.id::text
                          OR j.id::text = r.job_id
                        )
                        AND j.state IN ('created','retry','active')
                    )
                  )
              )
              OR EXISTS (
                SELECT 1
                FROM app.tutor_messages m
                JOIN app.workspace_mutation_proposals p
                  ON p.run_id = m.run_id AND p.owner_id = m.owner_id
                WHERE m.conversation_id = ${runId}
                  AND m.owner_id = ${ownerId}
                  AND p.status = 'staged'
              )
              OR EXISTS (
                SELECT 1 FROM pgboss.job j
                WHERE j.name IN (${RUN_JOB_QUEUES_SQL})
                  AND (
                    j.data->>'runId' = ${runId}
                    OR j.data->>'conversationId' = ${runId}
                  )
                  AND j.state IN ('created','retry','active')
              )
            `),
        );
        eligible = blockers.rows.length === 0;
      }
    } else {
      // The global registry excludes conversation files across every owner,
      // even though the conversation and message tables use FORCE RLS.
      const ownership = await ctx.db.execute<{ owner_id: string }>(sql`
        SELECT owner_id FROM app.run_ownership WHERE run_id = ${runId}
      `);
      const ownerId = ownership.rows[0]?.owner_id;
      if (ownerId) {
        const result = await withPrincipal(
          ctx.db,
          learner(ownerId),
          async (tx) =>
            tx.execute(sql`
            SELECT 1 FROM app.agent_runs r
            WHERE r.id = ${runId} AND r.owner_id = ${ownerId}
              AND r.status IN ('succeeded', 'failed', 'cancelled')
              AND r.finished_at < now() - ${hours} * interval '1 hour'
              AND NOT (r.request ? 'conversationId')
              AND NOT EXISTS (
                SELECT 1 FROM app.workspace_mutation_proposals p
                WHERE p.run_id = r.id AND p.owner_id = r.owner_id AND p.status = 'staged'
              )
              AND NOT EXISTS (
                SELECT 1 FROM app.reflection_sources s
                WHERE r.status = 'succeeded' AND s.reflection_run_id = r.id
                  AND s.owner_id = r.owner_id AND s.state = 'admitted'
              )
              AND NOT EXISTS (
                SELECT 1 FROM pgboss.job j
                WHERE j.name IN (${RUN_JOB_QUEUES_SQL})
                  AND (
                    j.data->>'runId' = r.id::text
                    OR j.id::text = r.job_id
                  )
                  AND j.state IN ('created','retry','active')
              )
          `),
        );
        eligible = result.rows.length > 0;
      }
    }
    if (!eligible || isRunSqliteInUse(directory, runId)) continue;

    let removed = false;
    let candidateFailed = false;
    const files = new Set([
      physicalBase,
      `${physicalBase}-wal`,
      `${physicalBase}-shm`,
      entry.name,
    ]);
    for (const file of files) {
      try {
        await unlink(join(directory, file));
        removed = true;
      } catch (err) {
        const error = err as NodeJS.ErrnoException;
        if (error.code === "ENOENT") continue;
        candidateFailed = true;
        ctx.log(
          `reconcile sqlite cleanup failed (${error.code ?? error.name ?? "Error"})`,
        );
      }
    }
    if (removed) purged++;
    if (candidateFailed) failed++;
  }
  return { purged, failed };
}

/**
 * One bounded reconciliation pass. Safe to run from more than one process;
 * every write is fenced and idempotent.
 */
export async function reconcileRuns(
  ctx: ReconcileContext,
  scan?: SqliteScan,
): Promise<ReconcileResult> {
  const disabled = await reconcileDisabled(ctx);
  const expired = await reconcileExpired(ctx);
  const terminal = await reconcileTerminal(ctx);
  const abandonedProposalsSettled = await reconcileAbandonedProposals(ctx);
  const sqliteScan = scan ?? {};
  try {
    const sqlite = await reconcileSqlite(ctx, sqliteScan);
    // Reflection admission may be refused under global queue pressure, but
    // that must not starve cleanup or prevent its directory cursor advancing.
    const reflection = await reconcileReflection(ctx);
    return {
      disabled,
      expired,
      terminal,
      reflection,
      abandonedProposalsSettled,
      sqlitePurged: sqlite.purged,
      sqliteFailed: sqlite.failed,
    };
  } finally {
    if (!scan) await sqliteScan.dir?.close();
  }
}

/**
 * Periodic reconciler driver (bounded per pass, overlapping passes skipped,
 * failures logged with a stable class name only). Returns a stop handle.
 */
export function startRunReconciler(
  ctx: ReconcileContext,
  intervalSeconds: number,
): { stop(): Promise<void> } {
  const scan: SqliteScan = {};
  let inFlight: Promise<void> | undefined;
  const timer = setInterval(
    () => {
      if (inFlight) return;
      inFlight = reconcileRuns(ctx, scan)
        .then(() => undefined)
        .catch((err) => {
          ctx.log(`reconcile failed (${(err as Error).name ?? "Error"})`);
        })
        .finally(() => {
          inFlight = undefined;
        });
    },
    Math.max(5, intervalSeconds) * 1000,
  );
  return {
    async stop() {
      clearInterval(timer);
      await inFlight;
      await scan.dir?.close();
    },
  };
}
