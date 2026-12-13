import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import {
  REFLECTION_MAX_ACTIVE_PER_OWNER,
  reflectionRequestSchema,
  type ReflectionRequest,
  type ReflectionSourceContext,
  type ReflectionSourceEntry,
} from "@lemma/contracts";
import { canonicalJson } from "../ink/fingerprint.js";
import { agentRuns } from "../db/domain-schema.js";
import type { AppDb } from "../db/pool.js";
import {
  withPrincipal,
  type DbExecutor,
  type Principal,
} from "../db/principal.js";
import { ApiError } from "../http/errors.js";
import {
  createRunTx,
  lockAccountForAdmission,
  type RunRepo,
  type RunRow,
} from "../runs/runs-service.js";
import {
  evaluateReflectionTrigger,
  type ReflectionPolicyConfig,
} from "./reflection-policy.js";

/**
 * P2.0-D4 hybrid reflection — deferred, bounded reflection over newly
 * committed learner interactions.
 *
 * The trigger is evaluated by the existing bounded reconciler (one extra
 * sweep); admission is one atomic PostgreSQL transaction per learner:
 * reflection limits → eligible source selection → source reservation
 * (`app.reflection_sources`, state 'admitted') → run row + admitted
 * USER.md/SOUL.md/capability binding → pg-boss enqueue. Concurrent triggers
 * dedupe through the per-owner admission advisory lock and the max-one-active
 * reflection rule, so two passes can never reserve overlapping batches.
 *
 * Processed-source checkpointing is per source run id (never a timestamp
 * watermark, which could skip late commits) and commits atomically with
 * successful reflection finalization, the mutation outcome and usage — see
 * `markReflectionSourcesProcessedTx`, called from the worker's fenced
 * successful-run transaction.
 */

export interface ReflectionRunBudgets {
  maxRunSeconds: number;
  maxActiveRunsPerOwner: number;
  maxGlobalQueuedRuns: number;
  maxSubmissionsPerMinute: number;
}

/** Test-only deterministic recovery seams (never set by production entry points). */
export interface ReflectionAdmissionHooks {
  /**
   * Fires inside the admission transaction after the source reservations are
   * inserted but before the run/job commit — used to terminate a real worker
   * process mid-admission (HR2: the whole admission rolls back).
   */
  onAdmissionStaged?: () => void;
}

/** Extracts the server-bound reflection payload of a persisted run request. */
export function reflectionRequestOf(raw: unknown): ReflectionRequest | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = (raw as Record<string, unknown>)["reflection"];
  if (value === undefined) return null;
  const parsed = reflectionRequestSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

interface EligibleSourceRow {
  id: string;
  createdAt: Date;
  finishedAt: Date | null;
}

/**
 * Eligible sources: successfully committed contextual Ask/tutor runs of the
 * owner with no processed checkpoint. Per-run-id checkpointing (not a
 * timestamp watermark) means a late-committing run is never skipped. Ordered
 * oldest-first for a deterministic, FIFO batch.
 */
async function selectEligibleSourcesTx(
  tx: DbExecutor,
  ownerId: string,
): Promise<EligibleSourceRow[]> {
  const result = await tx.execute(sql`
    SELECT r.id, r.created_at, r.finished_at
    FROM app.agent_runs r
    WHERE r.owner_id = ${ownerId}
      AND r.run_type = 'contextual_ask'
      AND r.status = 'succeeded'
      AND NOT EXISTS (
        SELECT 1 FROM app.reflection_sources s
        WHERE s.owner_id = r.owner_id
          AND s.source_run_id = r.id
          AND s.state = 'processed'
      )
    ORDER BY r.created_at ASC, r.id ASC
  `);
  return result.rows.map((row) => ({
    id: String(row["id"]),
    createdAt: new Date(String(row["created_at"])),
    finishedAt:
      row["finished_at"] == null ? null : new Date(String(row["finished_at"])),
  }));
}

/** Reflection limit checks inside the admission transaction. */
async function checkReflectionLimitsTx(
  tx: DbExecutor,
  ownerId: string,
  policy: ReflectionPolicyConfig,
  kind: "automatic" | "retry",
): Promise<null | "reflection_active" | "cooldown" | "daily_cap"> {
  const active = await tx.execute(sql`
    SELECT count(*)::int AS n
    FROM app.agent_runs
    WHERE owner_id = ${ownerId}
      AND run_type = 'reflection'
      AND status IN ('queued', 'running', 'cancellation_requested')
  `);
  if (Number(active.rows[0]?.["n"] ?? 0) >= REFLECTION_MAX_ACTIVE_PER_OWNER) {
    return "reflection_active";
  }
  if (kind === "automatic") {
    const cooldown = await tx.execute(sql`
      SELECT count(*)::int AS n
      FROM app.agent_runs
      WHERE owner_id = ${ownerId}
        AND run_type = 'reflection'
        AND created_at > now() - ${policy.cooldownSeconds} * interval '1 second'
    `);
    if (Number(cooldown.rows[0]?.["n"] ?? 0) > 0) {
      return "cooldown";
    }
    const daily = await tx.execute(sql`
      SELECT count(*)::int AS n
      FROM app.agent_runs
      WHERE owner_id = ${ownerId}
        AND run_type = 'reflection'
        AND request->'reflection'->>'kind' = 'automatic'
        AND created_at > now() - interval '24 hours'
    `);
    if (Number(daily.rows[0]?.["n"] ?? 0) >= policy.dailyCap) {
      return "daily_cap";
    }
  }
  return null;
}

/** Source reservation rows for one reflection run (the admission hook body). */
export async function insertReflectionReservationsTx(
  tx: DbExecutor,
  ownerId: string,
  reflectionRunId: string,
  sourceRunIds: readonly string[],
): Promise<void> {
  for (const sourceRunId of sourceRunIds) {
    await tx.execute(sql`
      INSERT INTO app.reflection_sources
        (owner_id, reflection_run_id, source_run_id, state)
      VALUES (${ownerId}, ${reflectionRunId}, ${sourceRunId}, 'admitted')
      ON CONFLICT (owner_id, reflection_run_id, source_run_id) DO NOTHING
    `);
  }
}

export type ReflectionAdmissionResult =
  | { status: "admitted"; run: RunRow; created: boolean }
  | {
      status: "skipped";
      reason: "not_triggered" | "reflection_active" | "cooldown" | "daily_cap";
    };

/**
 * Atomic automatic reflection admission for one learner. Returns a skip
 * result when the trigger does not fire or the limits refuse admission (the
 * reconciler treats both as an ordinary skip); throws only on invariant
 * failures.
 */
export async function admitAutomaticReflection(
  repo: RunRepo,
  principal: Principal,
  policy: ReflectionPolicyConfig,
  budgets: ReflectionRunBudgets,
  hooks?: ReflectionAdmissionHooks,
): Promise<ReflectionAdmissionResult> {
  const boss = repo.boss;
  if (!boss) {
    throw new ApiError(
      503,
      "JOB_BACKEND_UNAVAILABLE",
      "Job backend is not available; try again later.",
    );
  }
  return withPrincipal(repo.db, principal, async (tx) => {
    // Take the per-owner admission lock BEFORE reading limits, so concurrent
    // triggers serialize and the second one observes the first's committed
    // active reflection (concurrent-trigger deduplication).
    await lockAccountForAdmission(tx, principal);
    const sources = await selectEligibleSourcesTx(tx, principal.id);
    const lastActivityAt = sources.reduce<Date | null>((latest, source) => {
      const at = source.finishedAt ?? source.createdAt;
      return latest === null || at > latest ? at : latest;
    }, null);
    const triggered = evaluateReflectionTrigger({
      pendingCount: sources.length,
      lastActivityAt,
      now: new Date(),
      policy,
    });
    if (!triggered) return { status: "skipped", reason: "not_triggered" };
    const limit = await checkReflectionLimitsTx(
      tx,
      principal.id,
      policy,
      "automatic",
    );
    if (limit !== null) return { status: "skipped", reason: limit };
    const batch = sources.slice(0, policy.maxBatchSources);
    const sourceRunIds = batch.map((source) => source.id);
    const runId = randomUUID();
    const reflection: ReflectionRequest = {
      sourceRunIds,
      kind: "automatic",
      rootRunId: runId,
    };
    const admitted = await createRunTx(
      tx,
      boss,
      principal,
      randomUUID(),
      budgets.maxRunSeconds,
      budgets.maxActiveRunsPerOwner,
      budgets.maxGlobalQueuedRuns,
      budgets.maxSubmissionsPerMinute,
      { runType: "reflection", reflection },
      async (admitTx, admittedRunId) => {
        await insertReflectionReservationsTx(
          admitTx,
          principal.id,
          admittedRunId,
          sourceRunIds,
        );
        // Test-only seam: terminate mid-admission (HR2) — the child aborts,
        // the whole transaction (reservations, run row, job) rolls back.
        hooks?.onAdmissionStaged?.();
      },
      runId,
    );
    return { status: "admitted", run: admitted.run, created: admitted.created };
  });
}

/**
 * Explicit, bounded, idempotent retry of a failed reflection batch with the
 * SAME sources and a fresh admission. The idempotency key makes a replayed
 * request return the original retry run; the batch-root counter bounds the
 * total number of retries; sources that were already processed (batch
 * consumed by a successful finalization) refuse the retry.
 */
export async function retryReflectionRun(
  repo: RunRepo,
  principal: Principal,
  runId: string,
  idempotencyKey: string,
  policy: ReflectionPolicyConfig,
  budgets: ReflectionRunBudgets,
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
    await lockAccountForAdmission(tx, principal);
    // Idempotent replay first: a reused idempotency key returns the original
    // retry run BEFORE any limit check (the retry run is itself active).
    const replayed = await tx
      .select()
      .from(agentRuns)
      .where(
        and(
          eq(agentRuns.idempotencyKey, idempotencyKey),
          eq(agentRuns.ownerId, principal.id),
        ),
      )
      .limit(1);
    if (replayed[0]) {
      const run = replayed[0] as RunRow;
      const runRequest = reflectionRequestOf(run.request);
      const targetRows = await tx
        .select({ request: agentRuns.request })
        .from(agentRuns)
        .where(
          and(eq(agentRuns.id, runId), eq(agentRuns.ownerId, principal.id)),
        )
        .limit(1);
      const targetRequest = reflectionRequestOf(targetRows[0]?.request);
      // The replay must target the same failed batch: same sources, kind
      // "retry", same batch root.
      const expected: ReflectionRequest | null = targetRequest
        ? {
            sourceRunIds: targetRequest.sourceRunIds,
            kind: "retry",
            rootRunId: targetRequest.rootRunId,
          }
        : null;
      if (
        run.runType !== "reflection" ||
        !runRequest ||
        !expected ||
        canonicalJson(expected) !== canonicalJson(runRequest)
      ) {
        throw new ApiError(
          409,
          "IDEMPOTENCY_KEY_REUSED",
          "Idempotency key was already used with a different run request.",
        );
      }
      return { run, created: false };
    }
    const rows = await tx.execute(sql`
      SELECT id, run_type, status, request FROM app.agent_runs
      WHERE id = ${runId} AND owner_id = ${principal.id}
      LIMIT 1
    `);
    const row = rows.rows[0] as
      | { id: string; run_type: string; status: string; request: unknown }
      | undefined;
    if (!row) throw new ApiError(404, "RUN_NOT_FOUND", "Run not found.");
    const request = reflectionRequestOf(row["request"]);
    if (row["run_type"] !== "reflection" || !request) {
      throw new ApiError(
        409,
        "RUN_NOT_RETRYABLE",
        "Only reflection runs can be retried.",
      );
    }
    if (
      (row["status"] as string) !== "failed" &&
      (row["status"] as string) !== "cancelled"
    ) {
      throw new ApiError(
        409,
        "RUN_NOT_RETRYABLE",
        "Only failed or cancelled reflection runs can be retried.",
      );
    }
    // The batch root bounds the total retry count of this batch.
    const group = await tx.execute(sql`
      SELECT count(*)::int AS n
      FROM app.agent_runs
      WHERE owner_id = ${principal.id}
        AND run_type = 'reflection'
        AND request->'reflection'->>'rootRunId' = ${request.rootRunId}
    `);
    if (Number(group.rows[0]?.["n"] ?? 0) > policy.maxRetriesPerBatch) {
      throw new ApiError(
        409,
        "REFLECTION_RETRY_LIMIT",
        "The retry limit for this reflection batch is reached.",
      );
    }
    // Every source must still be an unprocessed, succeeded contextual ask of
    // this owner; a consumed batch cannot be retried.
    for (const sourceRunId of request.sourceRunIds) {
      const source = await tx.execute(sql`
        SELECT r.run_type, r.status,
               EXISTS (
                 SELECT 1 FROM app.reflection_sources s
                 WHERE s.owner_id = r.owner_id
                   AND s.source_run_id = r.id
                   AND s.state = 'processed'
               ) AS processed
        FROM app.agent_runs r
        WHERE r.id = ${sourceRunId} AND r.owner_id = ${principal.id}
        LIMIT 1
      `);
      const src = source.rows[0] as
        { run_type: string; status: string; processed: boolean } | undefined;
      if (
        !src ||
        src.run_type !== "contextual_ask" ||
        src.status !== "succeeded"
      ) {
        throw new ApiError(
          409,
          "REFLECTION_BATCH_CONSUMED",
          "A source of this batch is no longer an eligible committed interaction.",
        );
      }
      if (src.processed) {
        throw new ApiError(
          409,
          "REFLECTION_BATCH_CONSUMED",
          "This batch was already successfully processed; it cannot be retried.",
        );
      }
    }
    const limit = await checkReflectionLimitsTx(
      tx,
      principal.id,
      policy,
      "retry",
    );
    if (limit === "reflection_active") {
      throw new ApiError(
        409,
        "REFLECTION_ACTIVE",
        "A reflection run is already active for this learner.",
      );
    }
    const reflection: ReflectionRequest = {
      sourceRunIds: request.sourceRunIds,
      kind: "retry",
      rootRunId: request.rootRunId,
    };
    return createRunTx(
      tx,
      boss,
      principal,
      idempotencyKey,
      budgets.maxRunSeconds,
      budgets.maxActiveRunsPerOwner,
      budgets.maxGlobalQueuedRuns,
      budgets.maxSubmissionsPerMinute,
      { runType: "reflection", reflection },
      async (admitTx, admittedRunId) => {
        await insertReflectionReservationsTx(
          admitTx,
          principal.id,
          admittedRunId,
          reflection.sourceRunIds,
        );
      },
    );
  });
}

/**
 * Reconciler candidate discovery: owners with recent run activity, read from
 * the non-RLS ownership directory (app.agent_runs itself is FORCE RLS). Bounded
 * per pass; the per-owner admission re-checks everything under the owner
 * principal.
 */
export async function listReflectionCandidateOwners(
  db: AppDb,
  limit: number,
): Promise<string[]> {
  const result = await db.execute(sql`
    SELECT o.owner_id, max(o.created_at) AS last_activity
    FROM app.run_ownership o
    JOIN public."user" u ON u.id = o.owner_id
    WHERE u.banned = false
    GROUP BY o.owner_id
    ORDER BY last_activity DESC NULLS LAST
    LIMIT ${limit}
  `);
  return result.rows.map((row) => String(row["owner_id"]));
}

/**
 * Processed-source checkpoint, called from the worker's fenced
 * successful-run transaction so the checkpoint commits atomically with the
 * run success, the mutation outcome and usage. Per source run id.
 */
export async function markReflectionSourcesProcessedTx(
  tx: DbExecutor,
  ownerId: string,
  reflectionRunId: string,
): Promise<number> {
  const result = await tx.execute(sql`
    UPDATE app.reflection_sources
    SET state = 'processed', processed_at = now()
    WHERE owner_id = ${ownerId}
      AND reflection_run_id = ${reflectionRunId}
      AND state = 'admitted'
  `);
  return Number(result.rowCount ?? 0);
}

/**
 * Builds the bounded source-context envelope injected into the reflection
 * run's native submission: for each admitted source run, the committed
 * learner question, the committed answer and the immediate D3 mutation
 * outcome of that run. The serialized envelope never exceeds maxBytes; when
 * it would, the longest text field is halved deterministically (ties broken
 * by batch order) until it fits.
 */
export function fitReflectionSourceContext(
  context: ReflectionSourceContext,
  maxBytes: number,
): string {
  const entries = context.sources.map((entry) => ({ ...entry }));
  const truncate = (value: string): string =>
    value.length > 1
      ? `${value.slice(0, Math.max(1, Math.floor(value.length / 2)))}…[truncated]`
      : "";
  let text = JSON.stringify({ sources: entries });
  while (Buffer.byteLength(text, "utf8") > maxBytes) {
    // Deterministically halve the currently longest field.
    let target: { entry: number; field: "question" | "answer" } | null = null;
    let longest = 0;
    entries.forEach((entry, index) => {
      for (const field of ["question", "answer"] as const) {
        const value = entry[field];
        if (value !== null && value.length > longest) {
          longest = value.length;
          target = { entry: index, field };
        }
      }
    });
    if (target === null || longest === 0) break;
    const t: { entry: number; field: "question" | "answer" } = target;
    const current = entries[t.entry]![t.field];
    entries[t.entry]![t.field] = truncate(current ?? "");
    text = JSON.stringify({ sources: entries });
  }
  return text;
}

/** Loads the source-context entries for one admitted batch (owner-scoped). */
export async function buildReflectionSourceContext(
  db: AppDb,
  principal: Principal,
  sourceRunIds: readonly string[],
  maxBytes: number,
): Promise<string> {
  return withPrincipal(db, principal, async (tx) => {
    const entries: ReflectionSourceEntry[] = [];
    for (const sourceRunId of sourceRunIds) {
      const rows = await tx.execute(sql`
        SELECT r.id, r.status,
               COALESCE(q.text, i.question) AS question,
               CASE WHEN r.status = 'succeeded'
                    THEN COALESCE(a.text, r.output->>'text') END AS answer
        FROM app.agent_runs r
        LEFT JOIN app.tutor_messages q
          ON q.run_id = r.id AND q.role = 'question' AND q.owner_id = r.owner_id
        LEFT JOIN app.ask_interactions i
          ON i.run_id = r.id AND i.owner_id = r.owner_id
        LEFT JOIN app.tutor_messages a
          ON a.run_id = r.id AND a.role = 'answer' AND a.owner_id = r.owner_id
        WHERE r.id = ${sourceRunId} AND r.owner_id = ${principal.id}
          AND r.run_type = 'contextual_ask'
        LIMIT 1
      `);
      const row = rows.rows[0] as
        | {
            id: string;
            status: string;
            question: string | null;
            answer: string | null;
          }
        | undefined;
      if (!row) continue;
      const proposal = await tx.execute(sql`
        SELECT status, outcome->>'reason' AS reason
        FROM app.workspace_mutation_proposals
        WHERE run_id = ${sourceRunId} AND owner_id = ${principal.id}
        ORDER BY created_at ASC
        LIMIT 1
      `);
      const proposalRow = proposal.rows[0] as
        { status: string; reason: string | null } | undefined;
      entries.push({
        runId: String(row.id),
        question: row.status === "succeeded" ? (row.question ?? null) : null,
        answer: row.answer ?? null,
        mutation: proposalRow
          ? {
              status: proposalRow.status as "staged" | "rejected" | "published",
              reason: proposalRow.reason,
            }
          : null,
      });
    }
    return fitReflectionSourceContext({ sources: entries }, maxBytes);
  });
}
