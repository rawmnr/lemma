import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { RunDetail, RunSummary, RunStatus } from "@lemma/contracts";
import { fromDrizzle } from "pg-boss";
import type { Boss } from "../worker/boss.js";
import { agentRuns, runOwnership } from "../db/domain-schema.js";
import type { AppDb } from "../db/pool.js";
import { withPrincipal, type Principal } from "../db/principal.js";
import { ApiError } from "../http/errors.js";
import { DIAGNOSTIC_QUEUE, DIAGNOSTIC_QUEUE_POLICY } from "../worker/queue.js";

export interface RunRepo {
  db: AppDb;
  boss: Boss | null;
}

export interface RunRow {
  id: string;
  ownerId: string;
  status: RunStatus;
  jobId: string | null;
  request: { idempotencyKey: string };
  output: { text: string } | null;
  usage: {
    inputTokens: number | null;
    outputTokens: number | null;
    costUsd: number | null;
  } | null;
  errorCode: string | null;
  providerName: string | null;
  modelName: string | null;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
}

const ACTIVE_STATUSES: RunStatus[] = ["queued", "running"];

function iso(d: Date | null): string | null {
  return d ? new Date(d).toISOString() : null;
}

export function toRunSummary(run: RunRow): RunSummary {
  return {
    id: run.id,
    status: run.status,
    createdAt: new Date(run.createdAt).toISOString(),
    providerName: run.providerName,
    modelName: run.modelName,
  };
}

export function toRunDetail(run: RunRow): RunDetail {
  return {
    id: run.id,
    status: run.status,
    createdAt: new Date(run.createdAt).toISOString(),
    providerName: run.providerName,
    modelName: run.modelName,
    startedAt: iso(run.startedAt),
    completedAt: iso(run.finishedAt),
    result: run.output,
    errorCode: run.errorCode,
    usage: run.usage,
  };
}

/**
 * Creates a run and durably publishes the diagnostic job in the same
 * transaction (pg-boss `fromDrizzle` adapter, qualified in docs/p1-0-postgres.md).
 * Replays return the existing run (idempotency scoped per owner).
 */
export async function createDiagnosticRun(
  repo: RunRepo,
  principal: Principal,
  idempotencyKey: string,
): Promise<{ run: RunRow; created: boolean }> {
  const boss = repo.boss;
  if (!boss) {
    throw new ApiError(
      503,
      "JOB_BACKEND_UNAVAILABLE",
      "Job backend is not available; try again later.",
    );
  }
  return withPrincipal(repo.db, principal, async (tx) => {
    const existing = await tx
      .select()
      .from(agentRuns)
      .where(
        and(
          eq(agentRuns.idempotencyKey, idempotencyKey),
          eq(agentRuns.ownerId, principal.id),
        ),
      )
      .limit(1);
    if (existing[0]) return { run: existing[0] as RunRow, created: false };

    const id = randomUUID();
    const inserted = await tx
      .insert(agentRuns)
      .values({
        id,
        ownerId: principal.id,
        runType: "diagnostic",
        status: "queued",
        idempotencyKey,
        request: { idempotencyKey },
      })
      .onConflictDoNothing({
        target: [agentRuns.ownerId, agentRuns.idempotencyKey],
      })
      .returning();
    if (inserted[0]) {
      const jobId = await boss.send(
        DIAGNOSTIC_QUEUE,
        { runId: id },
        { db: fromDrizzle(tx, sql), ...DIAGNOSTIC_QUEUE_POLICY },
      );
      await tx
        .update(agentRuns)
        .set({ jobId: String(jobId), updatedAt: new Date() })
        .where(eq(agentRuns.id, id));
      // Ownership directory for the worker's reauthorization (same tx).
      await tx
        .insert(runOwnership)
        .values({ runId: id, ownerId: principal.id })
        .onConflictDoNothing();
      return { run: inserted[0] as RunRow, created: true };
    }
    const raced = await tx
      .select()
      .from(agentRuns)
      .where(
        and(
          eq(agentRuns.idempotencyKey, idempotencyKey),
          eq(agentRuns.ownerId, principal.id),
        ),
      )
      .limit(1);
    return { run: raced[0] as RunRow, created: false };
  });
}

export async function listRuns(
  repo: RunRepo,
  principal: Principal,
  status: RunStatus | undefined,
  limit = 50,
): Promise<RunRow[]> {
  const bounded = Math.min(Math.max(limit, 1), 100);
  return withPrincipal(repo.db, principal, async (tx) => {
    const where = status
      ? and(eq(agentRuns.ownerId, principal.id), eq(agentRuns.status, status))
      : eq(agentRuns.ownerId, principal.id);
    return tx
      .select()
      .from(agentRuns)
      .where(where)
      .orderBy(desc(agentRuns.createdAt))
      .limit(bounded) as Promise<RunRow[]>;
  });
}

export async function getRun(
  repo: RunRepo,
  principal: Principal,
  runId: string,
): Promise<RunRow | null> {
  return withPrincipal(repo.db, principal, async (tx) => {
    const rows = await tx
      .select()
      .from(agentRuns)
      .where(and(eq(agentRuns.id, runId), eq(agentRuns.ownerId, principal.id)))
      .limit(1);
    return (rows[0] as RunRow | undefined) ?? null;
  });
}

/**
 * Requests cancellation: marks the run cancellation_requested and, when the
 * pg-boss job is still queued, cancels it immediately (run becomes
 * `cancelled`). In-flight jobs are stopped cooperatively by the worker, which
 * polls this flag and aborts the provider stream.
 */
export async function requestCancelRun(
  repo: RunRepo,
  principal: Principal,
  runId: string,
): Promise<RunRow> {
  const run = await withPrincipal(repo.db, principal, async (tx) => {
    const updated = await tx
      .update(agentRuns)
      .set({
        status: "cancellation_requested",
        cancelRequestedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(agentRuns.id, runId),
          eq(agentRuns.ownerId, principal.id),
          inArray(agentRuns.status, ACTIVE_STATUSES),
        ),
      )
      .returning();
    if (updated[0]) return updated[0] as RunRow;
    const rows = await tx
      .select()
      .from(agentRuns)
      .where(and(eq(agentRuns.id, runId), eq(agentRuns.ownerId, principal.id)))
      .limit(1);
    return rows[0] as RunRow | undefined;
  });
  if (!run) throw new ApiError(404, "RUN_NOT_FOUND", "Run not found.");
  if (run.status !== "cancellation_requested") {
    throw new ApiError(
      409,
      "RUN_NOT_CANCELLABLE",
      `Run cannot be cancelled in state ${run.status}.`,
    );
  }
  // Best-effort immediate cancellation of a still-queued job (v12 API:
  // cancel(queue, id) -> CommandResponse{affected}).
  if (repo.boss && run.jobId) {
    try {
      const response = await repo.boss.cancel(DIAGNOSTIC_QUEUE, run.jobId);
      if (response.affected > 0) {
        return withPrincipal(repo.db, principal, async (tx) => {
          const finalized = await tx
            .update(agentRuns)
            .set({
              status: "cancelled",
              finishedAt: new Date(),
              updatedAt: new Date(),
            })
            .where(eq(agentRuns.id, run.id))
            .returning();
          return finalized[0] as RunRow;
        });
      }
    } catch {
      // Job already claimed or gone: the worker finalizes on its next poll.
    }
  }
  return run;
}
