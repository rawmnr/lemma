import { randomUUID } from "node:crypto";
import { and, desc, eq, gt, inArray, sql } from "drizzle-orm";
import type {
  AskAttachmentSummary,
  PersonalContextBinding,
  ReflectionOutcome,
  ReflectionRequest,
  RunDetail,
  RunDetailReflection,
  RunStatus,
  RunSummary,
  RunType,
} from "@lemma/contracts";
import { bindPersonalContextTx } from "../memory/personal-context.js";
import { canonicalJson } from "../ink/fingerprint.js";
import { readTaskSkill, type ConversationIntent } from "../llm/instructions.js";
import { fromDrizzle } from "pg-boss";
import type { Boss } from "../worker/boss.js";
import { agentRuns, runOwnership } from "../db/domain-schema.js";
import type { AppDb } from "../db/pool.js";
import {
  withPrincipal,
  type DbExecutor,
  type Principal,
} from "../db/principal.js";
import { ApiError } from "../http/errors.js";
import {
  queueForRunType,
  RUN_JOB_QUEUES_SQL,
  runSendOptions,
} from "../worker/queue.js";
import { workspaceReadCapabilitySha256 } from "../agent-read/workspace-read.js";
import { workspaceMutationCapabilitySha256 } from "../agent-read/workspace-mutation.js";

export interface RunRepo {
  db: AppDb;
  boss: Boss | null;
}

export type RunRequestPayload =
  | {
      idempotencyKey: string;
      prompt?: string;
      personalContext?: PersonalContextBinding;
    }
  | {
      idempotencyKey: string;
      documentId?: string;
      revisionId?: string;
      blockId?: string;
      question: string;
      conversationId?: string;
      /**
       * P2.0-E: intent of a global conversation turn (no document anchors).
       * Verified against the conversation row at admission.
       */
      intent?: ConversationIntent;
      attachments?: AskAttachmentSummary[];
      /**
       * P2.0-D1: server-generated immutable binding of the accepted USER.md /
       * SOUL.md revisions, written inside the admission transaction. Never
       * client-supplied and never part of the learner-input idempotency
       * fingerprint; absent on legacy pre-D1 runs and on diagnostics.
       */
      personalContext?: PersonalContextBinding;
    }
  | {
      idempotencyKey: string;
      /**
       * P2.0-D4: the admitted reflection batch, bound server-side at
       * admission (never client-supplied). Carries the immutable source run
       * identities plus the server-generated personal-context binding.
       */
      reflection: ReflectionRequest;
      personalContext?: PersonalContextBinding;
    };

export interface RunRow {
  id: string;
  ownerId: string;
  status: RunStatus;
  runType: RunType;
  jobId: string | null;
  request: RunRequestPayload;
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

export type RunRequest =
  | { runType: "diagnostic"; prompt?: never }
  | { runType: "document_generation"; prompt: string }
  | {
      runType: "contextual_ask";
      documentId?: string;
      revisionId?: string;
      blockId?: string;
      question: string;
      conversationId?: string;
      /** P2.0-E: global conversation intent (mutually exclusive with anchors). */
      intent?: ConversationIntent;
      attachments?: AskAttachmentSummary[];
    }
  | {
      runType: "reflection";
      /** Server-bound source batch (see reflection-service admission). */
      reflection: ReflectionRequest;
    };

/**
 * Canonical form of the attachment fingerprints stored in the run request, so
 * idempotency comparison is independent of client key order.
 */
function canonicalAttachments(
  attachments: AskAttachmentSummary[] | undefined,
): string {
  return canonicalJson(
    [...(attachments ?? [])].sort((a, b) =>
      a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0,
    ),
  );
}

function assertMatchingIdempotencyRequest(
  run: RunRow,
  request: RunRequest,
): void {
  const stored = run.request;
  // P2.0-E: global conversation turns have no documentId; the ask payload is
  // identified by its (always present) question field.
  const askStored = "question" in stored ? stored : null;
  const storedConversation = askStored?.conversationId;
  const reflectionStored = "reflection" in stored ? stored : null;
  const matches =
    run.runType === request.runType &&
    (request.runType !== "document_generation" ||
      ("prompt" in stored && stored.prompt === request.prompt)) &&
    (request.runType !== "contextual_ask" ||
      (askStored !== null &&
        // P2.0-E: anchors are optional on global conversation turns.
        (askStored.documentId ?? null) === (request.documentId ?? null) &&
        (askStored.revisionId ?? null) === (request.revisionId ?? null) &&
        (askStored.blockId ?? null) === (request.blockId ?? null) &&
        askStored.question === request.question &&
        (typeof storedConversation === "string"
          ? storedConversation.toLowerCase()
          : (storedConversation ?? null)) ===
          (request.conversationId?.toLowerCase() ?? null) &&
        (askStored.intent ?? null) === (request.intent ?? null) &&
        // P1.2-D2: a reused key with changed attachment content (different
        // sha256/size) is rejected, never silently replayed.
        canonicalAttachments(askStored.attachments) ===
          canonicalAttachments(request.attachments))) &&
    // P2.0-D4: a reused reflection idempotency key must replay the exact
    // admitted batch, never a different one.
    (request.runType !== "reflection" ||
      (reflectionStored !== null &&
        canonicalJson(reflectionStored.reflection) ===
          canonicalJson(request.reflection)));
  if (!matches) {
    throw new ApiError(
      409,
      "IDEMPOTENCY_KEY_REUSED",
      "Idempotency key was already used with a different run request.",
    );
  }
}

const ACTIVE_STATUSES: RunStatus[] = ["queued", "running"];

function iso(d: Date | null): string | null {
  return d ? new Date(d).toISOString() : null;
}

export function toRunSummary(run: RunRow): RunSummary {
  return {
    id: run.id,
    status: run.status,
    runType: run.runType,
    createdAt: new Date(run.createdAt).toISOString(),
    providerName: run.providerName,
    modelName: run.modelName,
  };
}

export function toRunDetail(
  run: RunRow,
  reflection?: RunDetailReflection,
): RunDetail {
  return {
    id: run.id,
    status: run.status,
    runType: run.runType,
    createdAt: new Date(run.createdAt).toISOString(),
    providerName: run.providerName,
    modelName: run.modelName,
    startedAt: iso(run.startedAt),
    completedAt: iso(run.finishedAt),
    result: run.output,
    errorCode: run.errorCode,
    usage: run.usage,
    // P2.0-D4: owner-scoped reflection visibility (source batch, kind,
    // mutation outcome); absent on every non-reflection run.
    ...(reflection === undefined ? {} : { reflection }),
  };
}

/**
 * Takes ONLY the per-owner admission advisory lock (transaction-scoped).
 * Shared by run admission (lockAccountForAdmission) and run finalization
 * (worker/reconciler), so admission and finalization serialize on one lock
 * and a concurrent successful finalization can never make an admission's
 * source selection stale (P2.0-D4 review R1).
 */
export async function lockRunAdmissionTx(
  tx: Parameters<Parameters<AppDb["transaction"]>[0]>[0],
  ownerId: string,
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended('lemma:run-admission:' || ${ownerId}, 0))`,
  );
}

/**
 * Locks the account row (FOR SHARE) and takes the per-owner admission advisory
 * lock. Exported for the P2.0-D4 reflection admission, which must run its
 * limit checks under the same lock before admitting a reflection run.
 */
export async function lockAccountForAdmission(
  tx: Parameters<Parameters<AppDb["transaction"]>[0]>[0],
  principal: Principal,
): Promise<void> {
  const identity = await tx.execute(
    sql`SELECT banned FROM public."user" WHERE id = ${principal.id} FOR SHARE`,
  );
  const banned = identity.rows[0]?.["banned"];
  if (identity.rows.length === 0 || banned === true) {
    throw new ApiError(
      403,
      "OWNER_DISABLED",
      "Account is disabled; runs cannot be created.",
    );
  }
  await lockRunAdmissionTx(tx, principal.id);
}

async function assertRunBudget(
  tx: Parameters<Parameters<AppDb["transaction"]>[0]>[0],
  principal: Principal,
  maxActiveRunsPerOwner: number,
): Promise<void> {
  const counted = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.ownerId, principal.id),
        inArray(agentRuns.status, [
          "queued",
          "running",
          "cancellation_requested",
        ]),
      ),
    );
  const active = counted[0]?.n ?? 0;
  if (active >= maxActiveRunsPerOwner) {
    throw new ApiError(
      409,
      "RUN_BUDGET_EXCEEDED",
      "Too many active runs; wait for a run to finish.",
    );
  }
}
async function assertSubmissionRate(
  tx: Parameters<Parameters<AppDb["transaction"]>[0]>[0],
  principal: Principal,
  maxSubmissionsPerMinute: number,
): Promise<void> {
  const counted = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.ownerId, principal.id),
        gt(agentRuns.createdAt, sql`now() - interval '1 minute'`),
      ),
    );
  if ((counted[0]?.n ?? 0) >= maxSubmissionsPerMinute) {
    throw new ApiError(
      429,
      "RUN_RATE_LIMITED",
      "Too many run submissions; wait a minute before trying again.",
    );
  }
}

async function assertGlobalQueueBudget(
  tx: Parameters<Parameters<AppDb["transaction"]>[0]>[0],
  maxGlobalQueuedRuns: number,
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended('lemma:run-admission:global', 0))`,
  );
  const counted = await tx.execute(sql`
    SELECT count(*)::int AS n
    FROM pgboss.job
    WHERE name IN (${RUN_JOB_QUEUES_SQL})
      AND state IN ('created', 'retry', 'active')
  `);
  if (Number(counted.rows[0]?.["n"] ?? 0) >= maxGlobalQueuedRuns) {
    throw new ApiError(
      503,
      "GLOBAL_QUEUE_FULL",
      "The instance queue is full; try again when a run completes or is cancelled.",
    );
  }
}

/**
 * Admission hook run inside the admission transaction, after the run row is
 * inserted (so dependent rows like the ask interaction anchor can reference
 * it) and before the job is enqueued. Throwing (e.g. ApiError) rolls back the
 * whole admission.
 */
export type AdmitHook = (tx: DbExecutor, runId: string) => Promise<void>;

function normalizeRunRequest(request: RunRequest): RunRequest {
  return request.runType === "document_generation"
    ? { runType: "document_generation", prompt: request.prompt.trim() }
    : request.runType === "contextual_ask"
      ? {
          ...request,
          question: request.question.trim(),
          // Canonical order so the stored request and the idempotency
          // comparison never depend on client attachment order.
          ...(request.attachments === undefined
            ? {}
            : {
                attachments: [...request.attachments].sort((a, b) =>
                  a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0,
                ),
              }),
        }
      : request;
}

/**
 * The admission core, run inside the CALLER's transaction so reflection
 * admission can make source reservation, run admission and job enqueue one
 * atomic unit (P2.0-D4). `createRun` wraps it in the owner transaction.
 */
export async function createRunTx(
  tx: DbExecutor,
  boss: Boss,
  principal: Principal,
  idempotencyKey: string,
  maxRunSeconds: number,
  maxActiveRunsPerOwner: number,
  maxGlobalQueuedRuns: number,
  maxSubmissionsPerMinute: number,
  request: RunRequest,
  admit?: AdmitHook,
  fixedRunId?: string,
): Promise<{ run: RunRow; created: boolean }> {
  const normalizedRequest = normalizeRunRequest(request);
  await lockAccountForAdmission(tx, principal);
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
  if (existing[0]) {
    const run = existing[0] as RunRow;
    assertMatchingIdempotencyRequest(run, normalizedRequest);
    return { run, created: false };
  }

  await assertRunBudget(tx, principal, maxActiveRunsPerOwner);
  await assertSubmissionRate(tx, principal, maxSubmissionsPerMinute);
  await assertGlobalQueueBudget(tx, maxGlobalQueuedRuns);

  const id = fixedRunId ?? randomUUID();
  // P2.0-D1: every newly admitted PERSONALIZED run (contextual ask —
  // standalone or conversation turn —, document generation and reflection)
  // binds the coherent USER.md/SOUL.md snapshot of this admission transaction,
  // inside the same transaction as the run row and the pg-boss publish, so the
  // binding, the run and the job commit atomically and a failure rolls all
  // three back. The binding is derived from the trusted run type, not from
  // caller discipline: diagnostic runs never carry one and stay
  // non-personalized. Only the insert path binds — an idempotent replay
  // returns the original run with its original binding.
  // P2.0-D3: contextual ask turns are admitted with binding version 4,
  // which additionally pins the workspace-mutation capability fingerprint
  // (the native propose_workspace_update tool). Document generation stays
  // read-only (v3) with respect to the intellectual workspace.
  // P2.0-D4: reflection runs are admitted with the same v4 read+mutation
  // binding, so the deferred pass reuses the read tools and the single
  // validated mutation tool.
  const personalContext =
    normalizedRequest.runType === "diagnostic"
      ? undefined
      : await bindPersonalContextTx(
          tx,
          principal.id,
          // P2.0-E: a global conversation turn binds the task skill of its
          // intent (onboarding / learning companion); block conversations
          // and standalone asks keep the margin-tutor skill.
          await readTaskSkill(
            normalizedRequest.runType,
            normalizedRequest.runType === "contextual_ask"
              ? normalizedRequest.intent
              : undefined,
          ),
          workspaceReadCapabilitySha256,
          normalizedRequest.runType === "contextual_ask" ||
            normalizedRequest.runType === "reflection"
            ? workspaceMutationCapabilitySha256
            : undefined,
        );
  const inserted = await tx
    .insert(agentRuns)
    .values({
      id,
      ownerId: principal.id,
      runType: normalizedRequest.runType,
      status: "queued",
      idempotencyKey,
      request:
        normalizedRequest.runType === "document_generation"
          ? {
              idempotencyKey,
              prompt: normalizedRequest.prompt,
              ...(personalContext === undefined ? {} : { personalContext }),
            }
          : normalizedRequest.runType === "contextual_ask"
            ? {
                idempotencyKey,
                // P2.0-E: global conversation turns carry no anchors.
                ...(normalizedRequest.documentId === undefined
                  ? {}
                  : {
                      documentId: normalizedRequest.documentId,
                      revisionId: normalizedRequest.revisionId,
                      blockId: normalizedRequest.blockId,
                    }),
                question: normalizedRequest.question,
                ...(normalizedRequest.conversationId === undefined
                  ? {}
                  : { conversationId: normalizedRequest.conversationId }),
                ...(normalizedRequest.intent === undefined
                  ? {}
                  : { intent: normalizedRequest.intent }),
                ...(normalizedRequest.attachments === undefined
                  ? {}
                  : { attachments: normalizedRequest.attachments }),
                ...(personalContext === undefined ? {} : { personalContext }),
              }
            : normalizedRequest.runType === "reflection"
              ? {
                  idempotencyKey,
                  reflection: normalizedRequest.reflection,
                  ...(personalContext === undefined ? {} : { personalContext }),
                }
              : { idempotencyKey },
    })
    .onConflictDoNothing({
      target: [agentRuns.ownerId, agentRuns.idempotencyKey],
    })
    .returning();
  if (inserted[0]) {
    // Runs after the run insert so dependent rows (ask anchor, reflection
    // source reservation) can reference it; still inside the admission
    // transaction, so a throw rolls back both.
    if (admit) await admit(tx, id);
    const queue = queueForRunType(normalizedRequest.runType);
    const jobId = await boss.send(
      queue,
      { runId: id },
      { db: fromDrizzle(tx, sql), ...runSendOptions(queue, maxRunSeconds) },
    );
    await tx.execute(
      sql`UPDATE app.agent_runs SET
            job_id = ${String(jobId)},
            deadline_at = now() + ${Math.max(1, Math.trunc(maxRunSeconds))} * interval '1 second',
            updated_at = now()
          WHERE id = ${id}`,
    );
    await tx
      .insert(runOwnership)
      .values({ runId: id, ownerId: principal.id, createdAt: new Date() })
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
  const run = raced[0] as RunRow;
  assertMatchingIdempotencyRequest(run, normalizedRequest);
  return { run, created: false };
}

export async function createRun(
  repo: RunRepo,
  principal: Principal,
  idempotencyKey: string,
  maxRunSeconds: number,
  maxActiveRunsPerOwner: number,
  maxGlobalQueuedRuns: number,
  maxSubmissionsPerMinute: number,
  request: RunRequest,
  admit?: AdmitHook,
): Promise<{ run: RunRow; created: boolean }> {
  const boss = repo.boss;
  if (!boss) {
    throw new ApiError(
      503,
      "JOB_BACKEND_UNAVAILABLE",
      "Job backend is not available; try again later.",
    );
  }
  return withPrincipal(repo.db, principal, async (tx) =>
    createRunTx(
      tx,
      boss,
      principal,
      idempotencyKey,
      maxRunSeconds,
      maxActiveRunsPerOwner,
      maxGlobalQueuedRuns,
      maxSubmissionsPerMinute,
      request,
      admit,
    ),
  );
}
export function createDiagnosticRun(
  repo: RunRepo,
  principal: Principal,
  idempotencyKey: string,
  maxRunSeconds: number,
  maxActiveRunsPerOwner: number,
  maxGlobalQueuedRuns = 100,
  maxSubmissionsPerMinute = 10,
): Promise<{ run: RunRow; created: boolean }> {
  return createRun(
    repo,
    principal,
    idempotencyKey,
    maxRunSeconds,
    maxActiveRunsPerOwner,
    maxGlobalQueuedRuns,
    maxSubmissionsPerMinute,
    { runType: "diagnostic" },
  );
}

export async function createDocumentGenerationRun(
  repo: RunRepo,
  principal: Principal,
  idempotencyKey: string,
  prompt: string,
  maxRunSeconds: number,
  maxActiveRunsPerOwner: number,
  maxGlobalQueuedRuns = 100,
  maxSubmissionsPerMinute = 10,
): Promise<{ run: RunRow; created: boolean }> {
  // P2.0-D1: document generation is a personalized path — createRun
  // derives the mandatory binding from the run type inside the admission tx.
  return createRun(
    repo,
    principal,
    idempotencyKey,
    maxRunSeconds,
    maxActiveRunsPerOwner,
    maxGlobalQueuedRuns,
    maxSubmissionsPerMinute,
    { runType: "document_generation", prompt },
  );
}

export async function listRuns(
  repo: RunRepo,
  principal: Principal,
  status: RunStatus | undefined,
  runType?: RunType,
  limit = 50,
): Promise<RunRow[]> {
  const bounded = Math.min(Math.max(limit, 1), 100);
  return withPrincipal(repo.db, principal, async (tx) => {
    const where = and(
      eq(agentRuns.ownerId, principal.id),
      ...(status ? [eq(agentRuns.status, status)] : []),
      ...(runType ? [eq(agentRuns.runType, runType)] : []),
    );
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
 * P2.0-D4: run detail with the owner-scoped reflection block. The mutation
 * outcome is derived from the run's staged proposal row: a succeeded
 * reflection run with a `published` row is "published", a `rejected` row is
 * "rejected", and no row is a successful "no_change". Non-terminal runs
 * carry a null outcome. Only reflection runs carry the block at all.
 */
export async function getRunDetail(
  repo: RunRepo,
  principal: Principal,
  runId: string,
): Promise<{ run: RunRow; reflection: RunDetailReflection | null } | null> {
  return withPrincipal(repo.db, principal, async (tx) => {
    const rows = await tx
      .select()
      .from(agentRuns)
      .where(and(eq(agentRuns.id, runId), eq(agentRuns.ownerId, principal.id)))
      .limit(1);
    const run = rows[0] as RunRow | undefined;
    if (!run || run.runType !== "reflection") {
      return run ? { run, reflection: null } : null;
    }
    const payload = run.request as { reflection?: ReflectionRequest };
    const reflectionRequest = payload.reflection;
    if (!reflectionRequest) return { run, reflection: null };
    let mutationOutcome: ReflectionOutcome | null = null;
    if (run.status === "succeeded") {
      // Authoritative outcome (R7): a published plan wins over earlier
      // rejected attempts of the same run; otherwise the latest proposal.
      const proposal = await tx.execute(sql`
        SELECT status FROM app.workspace_mutation_proposals
        WHERE run_id = ${runId} AND owner_id = ${principal.id}
        ORDER BY (status = 'published') DESC, created_at DESC, task_id DESC
        LIMIT 1
      `);
      const status = proposal.rows[0]?.["status"];
      mutationOutcome =
        status === "published"
          ? "published"
          : status === "rejected"
            ? "rejected"
            : "no_change";
    }
    return {
      run,
      reflection: {
        sourceRunIds: reflectionRequest.sourceRunIds,
        kind: reflectionRequest.kind,
        rootRunId: reflectionRequest.rootRunId,
        mutationOutcome,
      },
    };
  });
}

/**
 * Requests cancellation. Queued or in-flight pg-boss jobs are cancelled
 * transactionally (same tx, `{ db: tx }`); a cancelled job finalizes the run
 * as `cancelled` immediately, otherwise the run stays `cancellation_requested`
 * and the worker (or reconciler) finishes it cooperatively.
 *
 * Job and run rows are touched in job-before-run order inside this tx,
 * matching the worker's finalize tx, so the two paths cannot deadlock.
 */
export async function requestCancelRun(
  repo: RunRepo,
  principal: Principal,
  runId: string,
): Promise<RunRow> {
  return withPrincipal(repo.db, principal, async (tx) => {
    const current = await tx
      .select()
      .from(agentRuns)
      .where(and(eq(agentRuns.id, runId), eq(agentRuns.ownerId, principal.id)))
      .limit(1);
    const run = current[0] as RunRow | undefined;
    if (!run) throw new ApiError(404, "RUN_NOT_FOUND", "Run not found.");
    if (run.status === "cancellation_requested" || run.status === "cancelled") {
      return run;
    }
    if (!ACTIVE_STATUSES.includes(run.status)) {
      throw new ApiError(
        409,
        "RUN_NOT_CANCELLABLE",
        `Run cannot be cancelled in state ${run.status}.`,
      );
    }
    let cancelled = false;
    if (repo.boss) {
      const matchesRun = sql`(id = ${run.jobId} OR data->>'runId' = ${run.id})`;
      // A run can have stale duplicate jobs after queue migrations. Lock and
      // cancel every live matching job across current and legacy queues before
      // taking the run-row lock, preserving job-before-run lock order.
      const jobs = await tx.execute<{ id: string; name: string }>(sql`
        SELECT id::text AS id, name
        FROM pgboss.job
        WHERE name IN (${RUN_JOB_QUEUES_SQL})
          AND ${matchesRun}
          AND state IN ('created', 'retry', 'active')
        ORDER BY id
        FOR UPDATE
      `);
      let cancelledAny = false;
      for (const job of jobs.rows) {
        const response = await repo.boss.cancel(job.name, job.id, {
          db: fromDrizzle(tx, sql),
        });
        cancelledAny ||= response.affected > 0;
      }
      if (cancelledAny) {
        const remaining = await tx.execute(sql`
          SELECT 1 FROM pgboss.job
          WHERE name IN (${RUN_JOB_QUEUES_SQL})
            AND ${matchesRun}
            AND state IN ('created', 'retry', 'active')
          LIMIT 1
        `);
        cancelled = remaining.rows.length === 0;
      }
    }
    if (cancelled) {
      const finalized = await tx
        .update(agentRuns)
        .set({
          status: "cancelled",
          finishedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(agentRuns.id, run.id),
            eq(agentRuns.ownerId, principal.id),
            inArray(agentRuns.status, ACTIVE_STATUSES),
          ),
        )
        .returning();
      if (finalized[0]) {
        await tx.execute(sql`
          UPDATE app.run_ownership
          SET reconciliation_pending = false
          WHERE run_id = ${run.id} AND owner_id = ${principal.id}
        `);
        await tx.execute(sql`
          UPDATE app.workspace_mutation_proposals
          SET status = 'rejected',
              outcome = ${JSON.stringify({
                published: false,
                reason: "RUN_ABANDONED",
              })}::jsonb,
              updated_at = now()
          WHERE run_id = ${run.id}
            AND owner_id = ${principal.id}
            AND status = 'staged'
        `);
        return finalized[0] as RunRow;
      }
    }
    const flagged = await tx
      .update(agentRuns)
      .set({
        status: "cancellation_requested",
        cancelRequestedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(agentRuns.id, run.id),
          eq(agentRuns.ownerId, principal.id),
          inArray(agentRuns.status, ACTIVE_STATUSES),
        ),
      )
      .returning();
    if (flagged[0]) return flagged[0] as RunRow;
    const reread = await tx
      .select()
      .from(agentRuns)
      .where(and(eq(agentRuns.id, run.id), eq(agentRuns.ownerId, principal.id)))
      .limit(1);
    return reread[0] as RunRow;
  });
}
