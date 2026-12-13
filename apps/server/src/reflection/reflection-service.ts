import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import {
  REFLECTION_MAX_ACTIVE_PER_OWNER,
  REFLECTION_MIN_SOURCE_CONTEXT_BYTES,
  REFLECTION_SOURCE_CONTEXT_POLICY_VERSION,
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
 * reflection limits (checked BEFORE source selection) → bounded indexed
 * eligible source selection → source reservation (`app.reflection_sources`,
 * state 'admitted') → run row + admitted USER.md/SOUL.md/capability binding
 * → pg-boss enqueue. Concurrent triggers dedupe through the per-owner
 * admission advisory lock, which finalization also takes, so admission and
 * finalization serialize and can never interleave on a stale selection.
 * Processed-source checkpointing is per source run id (never a timestamp
 * watermark), unique per (owner, source) at the database level, verified for
 * exact batch membership inside the publication transaction, and commits
 * atomically with successful reflection finalization. Terminally failed
 * batches are reserved (`failed`) for explicit bounded retry.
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

interface EligibleSourceSelection {
  /** The FIFO batch (at most maxBatchSources rows — bounded in SQL). */
  batch: EligibleSourceRow[];
  /** Total pending eligible sources (window count over the FULL set). */
  pendingCount: number;
  /** Last committed eligible activity (window max over the FULL set). */
  lastActivityAt: Date | null;
}

/**
 * Eligible sources: successfully committed contextual Ask/tutor runs of the
 * owner with no processed checkpoint and no failed (reserved) batch. The
 * query is bounded (LIMIT in SQL — never every pending row loaded and sliced in
 * the app) and indexed (migration 0019); the window functions still see the
 * FULL pending set, so the trigger count and the inactivity timestamp are
 * exact while only the batch rows cross the wire. Ordered oldest-first for a
 * deterministic, FIFO batch.
 */
async function selectEligibleSourcesTx(
  tx: DbExecutor,
  ownerId: string,
  maxBatchSources: number,
): Promise<EligibleSourceSelection> {
  const result = await tx.execute(sql`
    SELECT e.id, e.created_at, e.finished_at,
           e.pending_count::int AS pending_count, e.last_activity
    FROM (
      SELECT r.id, r.created_at, r.finished_at,
             count(*) OVER () AS pending_count,
             max(COALESCE(r.finished_at, r.created_at)) OVER () AS last_activity
      FROM app.agent_runs r
      WHERE r.owner_id = ${ownerId}
        AND r.run_type = 'contextual_ask'
        AND r.status = 'succeeded'
        AND NOT EXISTS (
          SELECT 1 FROM app.reflection_sources s
          WHERE s.owner_id = r.owner_id
            AND s.source_run_id = r.id
            AND s.state IN ('processed', 'failed')
        )
    ) e
    ORDER BY e.created_at ASC, e.id ASC
    LIMIT ${maxBatchSources}
  `);
  const rows = result.rows as {
    id: string;
    created_at: string;
    finished_at: string | null;
    pending_count: number;
    last_activity: string | null;
  }[];
  const first = rows[0];
  return {
    batch: rows.map((row) => ({
      id: String(row["id"]),
      createdAt: new Date(String(row["created_at"])),
      finishedAt:
        row["finished_at"] == null
          ? null
          : new Date(String(row["finished_at"])),
    })),
    pendingCount: Number(first?.["pending_count"] ?? 0),
    lastActivityAt:
      first?.["last_activity"] == null
        ? null
        : new Date(String(first["last_activity"])),
  };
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
    // Take the per-owner admission lock BEFORE reading anything, so concurrent
    // triggers serialize and the second one observes the first's committed
    // active reflection (concurrent-trigger deduplication). The same lock is
    // taken by run finalization (worker/reconciler), so admission and
    // finalization never interleave (R1: no stale source selection).
    await lockAccountForAdmission(tx, principal);
    // Limit checks BEFORE source selection: the active-reflection/cooldown/cap
    // verdict must be computed on the state a concurrent finalization is
    // about to commit, not on a stale snapshot taken before it (R1).
    const limit = await checkReflectionLimitsTx(
      tx,
      principal.id,
      policy,
      "automatic",
    );
    if (limit !== null) return { status: "skipped", reason: limit };
    const selection = await selectEligibleSourcesTx(
      tx,
      principal.id,
      policy.maxBatchSources,
    );
    const triggered = evaluateReflectionTrigger({
      pendingCount: selection.pendingCount,
      lastActivityAt: selection.lastActivityAt,
      now: new Date(),
      policy,
    });
    if (!triggered) return { status: "skipped", reason: "not_triggered" };
    const sourceRunIds = selection.batch.map((source) => source.id);
    const runId = randomUUID();
    // P2.0-D4 review (R10): pin the source-context policy into the run
    // request at admission, so every redelivery rebuilds the exact admitted
    // native input regardless of later configuration changes.
    const reflection: ReflectionRequest = {
      sourceRunIds,
      kind: "automatic",
      rootRunId: runId,
      sourceContext: {
        version: REFLECTION_SOURCE_CONTEXT_POLICY_VERSION,
        maxBytes: policy.maxSourceContextBytes,
      },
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
            sourceContext: targetRequest.sourceContext,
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
    // The active-reflection check runs BEFORE any source re-validation, on the
    // state a concurrent finalization is about to commit (R1 ordering).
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
    // this owner; a consumed batch cannot be retried. Sources reserved by a
    // terminally failed batch (state 'failed') stay retryable — the failed
    // batch is reserved for exactly this explicit, bounded retry (R8).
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
    const reflection: ReflectionRequest = {
      sourceRunIds: request.sourceRunIds,
      kind: "retry",
      rootRunId: request.rootRunId,
      // The retry re-pins the ORIGINAL batch's source-context policy (R10):
      // the retry run reproduces the same admitted native input.
      sourceContext: request.sourceContext,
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
  // Fair, restart-safe discovery (R4): least-recently-SCANNED owners first
  // (NULLS FIRST), so the same most-recently-active owners cannot monopolize
  // every bounded sweep and older owners cannot starve. The scan cursor is the
  // persisted `last_reflection_scan` marker in the existing non-RLS ownership
  // directory, so it survives process restarts.
  const result = await db.execute(sql`
    SELECT o.owner_id, max(o.last_reflection_scan) AS last_scan
    FROM app.run_ownership o
    JOIN public."user" u ON u.id = o.owner_id
    WHERE u.banned = false
    GROUP BY o.owner_id
    ORDER BY last_scan ASC NULLS FIRST, o.owner_id
    LIMIT ${limit}
  `);
  return result.rows.map((row) => String(row["owner_id"]));
}

/**
 * Persists the discovery cursor for the owners a reconciler pass scanned
 * (admitted or skipped alike) — the restart-safe fairness marker of R4.
 */
export async function markReflectionOwnersScanned(
  db: AppDb,
  ownerIds: readonly string[],
): Promise<void> {
  if (ownerIds.length === 0) return;
  const list = sql.join(
    ownerIds.map((id) => sql`${id}`),
    sql`, `,
  );
  await db.execute(sql`
    UPDATE app.run_ownership
    SET last_reflection_scan = now()
    WHERE owner_id IN (${list})
  `);
}

/**
 * Source-checkpoint settlement inside the worker's fenced publication
 * transaction (R1/R3). Verifies the EXACT checkpoint identities — the
 * reservation rows of this reflection run must match the run request's admitted
 * batch one-to-one (no missing, extra, duplicated or wrongly-stated rows) —
 * and then flips them atomically:
 *
 * - "processed": successful finalization; commits with the run success,
 *   the mutation outcome and usage. The partial unique index of migration
 *   0019 additionally enforces at the database level that a given source
 *   run id is successfully processed at most once per owner across ALL
 *   reflection runs.
 * - "failed": terminal failure; the batch is RESERVED for explicit retry and
 *   is never automatically re-admitted with a fresh root identity (R8).
 *
 * Any mismatch fails the whole transaction closed (internal error, never a
 * silent partial checkpoint).
 */
export async function settleReflectionSourcesTx(
  tx: DbExecutor,
  ownerId: string,
  reflectionRunId: string,
  expectedSourceRunIds: readonly string[],
  outcome: "processed" | "failed",
): Promise<void> {
  if (outcome === "processed") {
    // Strict exact-membership verification for the success checkpoint: the
    // reservation rows of this run must be EXACTLY the admitted batch, all
    // still 'admitted' — no missing, extra, duplicated or wrongly-stated rows.
    const result = await tx.execute(sql`
      SELECT source_run_id::text AS src, state
      FROM app.reflection_sources
      WHERE owner_id = ${ownerId} AND reflection_run_id = ${reflectionRunId}
    `);
    const rows = result.rows as { src: string; state: string }[];
    const expected = [...expectedSourceRunIds].sort();
    const actual = rows.map((row) => row.src).sort();
    const exact =
      rows.length === expected.length &&
      expected.every((value, index) => value === actual[index]) &&
      rows.every((row) => row.state === "admitted");
    if (!exact) {
      throw new Error("REFLECTION_SOURCE_BINDING_INVALID");
    }
    const updated = await tx.execute(sql`
      UPDATE app.reflection_sources
      SET state = 'processed', processed_at = now()
      WHERE owner_id = ${ownerId}
        AND reflection_run_id = ${reflectionRunId}
        AND state = 'admitted'
    `);
    if (Number(updated.rowCount ?? 0) !== expected.length) {
      throw new Error("REFLECTION_SOURCE_BINDING_INVALID");
    }
  } else {
    // Terminal-failure reservation: flip this run's still-admitted rows. (The
    // strict identity check above guards the success checkpoint; the failure
    // path must never cascade into an unfinalizable run.)
    await reserveAdmittedReflectionSourcesTx(tx, ownerId, reflectionRunId);
  }
}

/**
 * Flips a reflection run's still-`admitted` source rows to `failed` (reserved
 * for explicit retry). Keyed purely by the trusted owner/run identity stored
 * in the reservation rows themselves — never by parsing the run request.
 */
export async function reserveAdmittedReflectionSourcesTx(
  tx: DbExecutor,
  ownerId: string,
  reflectionRunId: string,
): Promise<void> {
  await tx.execute(sql`
    UPDATE app.reflection_sources
    SET state = 'failed'
    WHERE owner_id = ${ownerId}
      AND reflection_run_id = ${reflectionRunId}
      AND state = 'admitted'
  `);
}

/**
 * Reserves the batch of a terminally FAILED reflection run for explicit retry
 * (R8/R12). Called from the shared fenced terminal-failure finalization path
 * (`finalizeFailedRunTx` in worker/lifecycle), atomically with the run's
 * failed transition; a no-op for non-reflection runs and for runs without a
 * server-bound batch.
 *
 * R14: reservation never depends on request validity. The run type comes
 * from the trusted `agent_runs` row and the admitted source rows are reserved
 * directly by owner/run identity — even when the malformed request payload is
 * what caused the terminal failure.
 */
export async function reserveFailedReflectionBatchTx(
  tx: DbExecutor,
  ownerId: string,
  runId: string,
): Promise<void> {
  const meta = await tx.execute(sql`
    SELECT run_type FROM app.agent_runs WHERE id = ${runId}
  `);
  const row = meta.rows[0] as { run_type: string } | undefined;
  if (!row || String(row["run_type"]) !== "reflection") return;
  await reserveAdmittedReflectionSourcesTx(tx, ownerId, runId);
}

/** The result of fitting a source-context envelope to its byte budget. */
export interface FittedReflectionSourceContext {
  /** The serialized envelope; its exact UTF-8 byte length never exceeds maxBytes. */
  text: string;
  /** The fitted context, with explicit per-entry truncation flags. */
  context: ReflectionSourceContext;
  /** Run ids whose committed question was truncated (incomplete learner text). */
  truncatedQuestionRunIds: string[];
}

/**
 * Builds the bounded source-context envelope injected into the reflection
 * run's native submission. The serialized envelope never exceeds maxBytes
 * (exact UTF-8 byte ceiling, measured with Buffer.byteLength). When it would,
 * the currently longest truncatable field (question, answer or a mutation
 * reason; ties broken by batch order, then field order) is replaced by its
 * first floor((len-1)/2) code units — strictly shorter than before, never
 * lengthened by an in-band marker — until the envelope fits. Every truncation
 * is recorded as an explicit per-entry flag, never appended to the text, so
 * each iteration strictly reduces the byte length: termination is bounded and
 * monotonic. Throws (fails closed) when the budget is below the minimum
 * supported value or when even the empty skeleton cannot fit.
 */
export function fitReflectionSourceContext(
  context: ReflectionSourceContext,
  maxBytes: number,
): FittedReflectionSourceContext {
  if (
    !Number.isInteger(maxBytes) ||
    maxBytes < REFLECTION_MIN_SOURCE_CONTEXT_BYTES
  ) {
    throw new Error("REFLECTION_SOURCE_CONTEXT_BUDGET_TOO_SMALL");
  }
  const entries = context.sources.map((entry) => ({
    ...entry,
    mutation: entry.mutation ? { ...entry.mutation } : null,
  }));
  type Field = "question" | "answer" | "reason";
  const fieldValue = (
    entry: (typeof entries)[number],
    field: Field,
  ): string | null =>
    field === "reason" ? (entry.mutation?.reason ?? null) : entry[field];
  const setField = (
    entry: (typeof entries)[number],
    field: Field,
    value: string | null,
  ): void => {
    if (field === "reason") {
      if (entry.mutation) entry.mutation.reason = value;
    } else {
      entry[field] = value;
    }
  };
  let text = JSON.stringify({ sources: entries });
  while (Buffer.byteLength(text, "utf8") > maxBytes) {
    // Deterministically pick the currently longest truncatable field.
    let target: { entry: number; field: Field; len: number } | null = null;
    let longest = 0;
    entries.forEach((entry, index) => {
      for (const field of ["question", "answer", "reason"] as const) {
        const value = fieldValue(entry, field);
        const len = value === null ? 0 : value.length;
        if (len > longest) {
          longest = len;
          target = { entry: index, field, len };
        }
      }
    });
    if (target === null) break; // only empty fields remain: minimal skeleton
    const t: { entry: number; field: Field; len: number } = target;
    const value = fieldValue(entries[t.entry]!, t.field) ?? "";
    // Strictly monotonic: keep < len for every len >= 1, and never split a
    // surrogate pair (so removed code units always remove at least one byte).
    let keep = Math.floor((t.len - 1) / 2);
    while (keep > 0 && keep < value.length) {
      const code = value.charCodeAt(keep);
      if (code >= 0xdc00 && code <= 0xdfff) keep--;
      else break;
    }
    const cut = value.slice(0, keep);
    setField(entries[t.entry]!, t.field, cut);
    if (t.field === "question") entries[t.entry]!.questionTruncated = true;
    if (t.field === "answer") entries[t.entry]!.answerTruncated = true;
    text = JSON.stringify({ sources: entries });
  }
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    // Even the empty skeleton does not fit: the budget is unsupported.
    throw new Error("REFLECTION_SOURCE_CONTEXT_BUDGET_TOO_SMALL");
  }
  return {
    text,
    context: { sources: entries },
    truncatedQuestionRunIds: entries
      .filter((entry) => entry.questionTruncated)
      .map((entry) => entry.runId),
  };
}

/** Loads the source-context entries for one admitted batch (owner-scoped). */
export async function buildReflectionSourceContext(
  db: AppDb,
  principal: Principal,
  reflectionRunId: string,
  sourceRunIds: readonly string[],
  maxBytes: number,
): Promise<FittedReflectionSourceContext> {
  // Fail closed on duplicated source identities (R3).
  if (new Set(sourceRunIds).size !== sourceRunIds.length) {
    throw new ApiError(
      422,
      "REFLECTION_SOURCE_INVALID",
      "The admitted reflection batch contains a duplicated source identity.",
    );
  }
  return withPrincipal(db, principal, async (tx) => {
    // Fail closed unless the reservation rows of this reflection run are
    // EXACTLY the admitted batch, all still 'admitted' (R3: immutable,
    // versioned source binding).
    const reservations = await tx.execute(sql`
      SELECT source_run_id::text AS src, state
      FROM app.reflection_sources
      WHERE owner_id = ${principal.id}
        AND reflection_run_id = ${reflectionRunId}
    `);
    const reserved = (
      reservations.rows as { src: string; state: string }[]
    ).map((row) => row.src);
    const exactReservation =
      reserved.length === sourceRunIds.length &&
      sourceRunIds.every((id) => reserved.includes(id)) &&
      (reservations.rows as { state: string }[]).every(
        (row) => row.state === "admitted",
      );
    if (!exactReservation) {
      throw new ApiError(
        422,
        "REFLECTION_SOURCE_INVALID",
        "The reflection source reservations do not match the admitted batch.",
      );
    }
    const entries: ReflectionSourceEntry[] = [];
    for (const sourceRunId of sourceRunIds) {
      // R11: distinguish a legitimately empty attachment-only learner question
      // (the question RECORD exists, its text is empty) from a MISSING
      // authoritative question/answer record — the latter fails closed.
      const rows = await tx.execute(sql`
        SELECT r.id, r.status,
               (q.run_id IS NOT NULL OR i.run_id IS NOT NULL) AS has_question_record,
               COALESCE(q.text, i.question) AS question,
               (a.run_id IS NOT NULL OR (r.status = 'succeeded' AND r.output IS NOT NULL)) AS has_answer_record,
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
            has_question_record: boolean;
            question: string | null;
            has_answer_record: boolean;
            answer: string | null;
          }
        | undefined;
      // Fail closed on a missing or non-succeeded source, a missing committed
      // question record, or a missing committed answer record (R3/R11) —
      // never silently skip or null them out.
      if (
        !row ||
        row.status !== "succeeded" ||
        row.has_question_record !== true ||
        row.has_answer_record !== true ||
        row.answer === null
      ) {
        throw new ApiError(
          422,
          "REFLECTION_SOURCE_INVALID",
          "An admitted reflection source is missing a committed question or answer record.",
        );
      }
      // Authoritative immediate D3 outcome of the source run (R7): a published
      // plan wins over earlier rejected attempts, otherwise the latest one.
      const proposal = await tx.execute(sql`
        SELECT status, outcome->>'reason' AS reason
        FROM app.workspace_mutation_proposals
        WHERE run_id = ${sourceRunId} AND owner_id = ${principal.id}
        ORDER BY (status = 'published') DESC, created_at DESC, task_id DESC
        LIMIT 1
      `);
      const proposalRow = proposal.rows[0] as
        { status: string; reason: string | null } | undefined;
      entries.push({
        runId: String(row.id),
        // A legitimately empty attachment-only learner question stays "" (the
        // record exists); only a MISSING record fails closed above.
        question: row.question ?? "",
        answer: row.answer,
        questionTruncated: false,
        answerTruncated: false,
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
