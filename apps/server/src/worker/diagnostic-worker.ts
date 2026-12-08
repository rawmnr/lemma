import { eq, sql } from "drizzle-orm";
import type { Job } from "pg-boss";
import { diagnosticResultSchema } from "@lemma/contracts";
import type { Envelope } from "../crypto/envelope.js";
import {
  encryptedSecrets,
  models as modelsTable,
  providerConnections,
  roleRoutes,
  runOwnership,
  usageEvents,
} from "../db/domain-schema.js";
import type { AppDb } from "../db/pool.js";
import {
  SYSTEM_ADMIN,
  withPrincipal,
  type Principal,
} from "../db/principal.js";
import {
  ProviderCallError,
  runDiagnosticCompletion,
  type DiagnosticModelRef,
} from "../llm/pi.js";
import { DIAGNOSTIC_RETRY_LIMIT } from "./queue.js";
import {
  claimRun,
  finalizeRun,
  lockUserBanned,
  readRun,
  settleDiagnosticJob,
  type LifecycleContext,
} from "./lifecycle.js";

export interface WorkerContext extends LifecycleContext {
  db: AppDb;
  envelope: Envelope | null;
  diagnosticMaxOutputTokens: number;
  maxActiveRunsPerOwner: number;
}

export const RETRY_LIMIT = DIAGNOSTIC_RETRY_LIMIT;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RETRIABLE_CODES: Record<string, true> = {
  PROVIDER_ERROR: true,
  REQUEST_ABORTED: true,
  PROVIDER_FAILED: true,
};

const SECRET_CONTEXT = (providerId: string) =>
  `lemma:v1:provider-secret:${providerId}:api_key`;

async function isCancellationRequested(
  ctx: WorkerContext,
  ownerId: string,
  runId: string,
): Promise<boolean> {
  return withPrincipal(ctx.db, { id: ownerId, role: "learner" }, async (tx) => {
    const run = await readRun(tx, runId);
    return run?.status === "cancellation_requested";
  });
}

/**
 * Terminal finalize for a failure that happens after the claim: the auth
 * owner row is re-checked under lock (a racing admin disable wins over
 * failure too), the pg-boss job is settled fenced to this attempt, and the
 * run write is fenced to the exact job and attempt.
 */
async function finalizePostClaim(
  ctx: WorkerContext,
  job: Job<unknown>,
  owner: Principal,
  runId: string,
  code: string | null,
): Promise<void> {
  await withPrincipal(ctx.db, owner, async (tx) => {
    const banned = await lockUserBanned(tx, owner.id);
    if (banned) {
      await finalizeRun(ctx, tx, runId, "cancelled", null, {
        jobId: job.id,
        jobRetryCount: job.retryCount,
        requireClaim: true,
      });
      return;
    }
    await finalizeRun(ctx, tx, runId, "failed", code, {
      jobId: job.id,
      jobRetryCount: job.retryCount,
      requireClaim: true,
    });
  });
}

/**
 * Durable diagnostic job handler. Reauthorizes from the run row (never from
 * job/client input): the owner id is derived through the SECURITY DEFINER
 * bridge, and every domain write happens under that owner's transaction-local
 * principal after locking the auth owner row (S4 admission/claim) or re-
 * checking it (success/failure finalization), so a racing admin disable
 * always wins. Routing resolves the configured general_reasoning model;
 * execution is a fixed, harmless, bounded completion through pi-ai with
 * per-call credentials and a pinned fetch. Cancellation is cooperative: the
 * flag is polled and the provider stream aborted. Retryable provider errors
 * rethrow (pg-boss requeues with backoff); the final attempt persists only a
 * stable error code, never raw provider text.
 */
export async function handleDiagnosticJob(
  ctx: WorkerContext,
  job: Job<{ runId?: unknown }>,
  shutdownSignal: AbortSignal,
): Promise<void> {
  const payload: { runId?: unknown } = job.data ?? {};
  const runId =
    typeof payload.runId === "string" && UUID_RE.test(payload.runId)
      ? payload.runId
      : null;
  if (!runId)
    throw new Error("invalid job payload: runId missing or malformed");

  // 1. Worker reauthorization: owner derived from the DB ownership directory
  //    (written transactionally with the run; never from job/client input).
  const ownerResult = await ctx.db
    .select({ ownerId: runOwnership.ownerId })
    .from(runOwnership)
    .where(eq(runOwnership.runId, runId))
    .limit(1);
  const ownerId: unknown = ownerResult[0]?.ownerId;
  if (typeof ownerId !== "string") return; // run gone (tenant deleted): nothing to authorize
  const owner: Principal = { id: ownerId, role: "learner" };

  // 2. Fenced claim: user row lock (S4), terminal/deadline/budget branches,
  //    then the queued->running transition recording job id + attempt.
  const claimOutcome = await withPrincipal(ctx.db, owner, async (tx) =>
    claimRun(ctx, tx, job, runId, ownerId),
  );
  if (claimOutcome !== "claimed") return;

  // 3. Routing + provider config (trusted worker reads under system admin).
  const config = await withPrincipal(ctx.db, SYSTEM_ADMIN, async (tx) => {
    const routes = await tx
      .select()
      .from(roleRoutes)
      .where(eq(roleRoutes.role, "general_reasoning"))
      .limit(1);
    const modelId = routes[0]?.modelId ?? null;
    if (!modelId) return null;
    const model = await tx
      .select()
      .from(modelsTable)
      .where(eq(modelsTable.id, modelId))
      .limit(1);
    if (!model[0] || !model[0].enabled) return null;
    const provider = await tx
      .select()
      .from(providerConnections)
      .where(eq(providerConnections.id, model[0].providerConnectionId))
      .limit(1);
    const secret = await tx
      .select()
      .from(encryptedSecrets)
      .where(
        eq(
          encryptedSecrets.providerConnectionId,
          model[0].providerConnectionId,
        ),
      )
      .limit(1);
    return { model: model[0], provider: provider[0], secret: secret[0] };
  });

  if (!config) {
    await finalizePostClaim(ctx, job, owner, runId, "ROUTE_NOT_CONFIGURED");
    return;
  }
  if (!config.model) {
    await finalizePostClaim(ctx, job, owner, runId, "MODEL_NOT_FOUND");
    return;
  }
  if (!config.provider) {
    await finalizePostClaim(ctx, job, owner, runId, "PROVIDER_NOT_FOUND");
    return;
  }
  const { model, provider, secret } = config;
  if (!provider.enabled) {
    await finalizePostClaim(ctx, job, owner, runId, "PROVIDER_DISABLED");
    return;
  }
  // S5: an explicitly keyless connection needs no credential — pass apiKey
  // null so pi-ai sends no credential header. Otherwise a stored secret must
  // exist, be decryptable and match the mounted key (stable codes only).
  let apiKey: string | null = null;
  if (provider.keyless !== true) {
    if (!secret) {
      await finalizePostClaim(ctx, job, owner, runId, "MISSING_CREDENTIAL");
      return;
    }
    if (!ctx.envelope) {
      await finalizePostClaim(ctx, job, owner, runId, "MISSING_ENCRYPTION_KEY");
      return;
    }
    if (secret.keyIdentifier !== ctx.envelope.keyId) {
      await finalizePostClaim(ctx, job, owner, runId, "SECRET_KEY_ROTATED");
      return;
    }
    apiKey = ctx.envelope.open(secret.payload, SECRET_CONTEXT(provider.id));
  }

  const ref: DiagnosticModelRef = {
    protocol: provider.protocol as "pi_native" | "openai_compatible",
    providerName: provider.name,
    modelId: model.modelId,
    baseUrl: provider.baseUrl,
    allowPrivateNetwork: provider.allowPrivateNetwork,
    apiKey,
    timeoutMs: provider.timeoutMs,
    maxOutputTokens:
      model.outputLimit && model.outputLimit > 0
        ? model.outputLimit
        : ctx.diagnosticMaxOutputTokens,
  };

  // 4. Execute with cooperative cancellation + process-shutdown abort.
  const controller = new AbortController();
  const onShutdown = () => controller.abort();
  shutdownSignal.addEventListener("abort", onShutdown, { once: true });
  const cancelPoll = setInterval(() => {
    isCancellationRequested(ctx, ownerId, runId)
      .then((requested) => {
        if (requested) controller.abort();
      })
      .catch(() => {
        // transient DB error: poll again on the next tick
      });
  }, 2_000);
  const cleanup = () => {
    clearInterval(cancelPoll);
    shutdownSignal.removeEventListener("abort", onShutdown);
  };

  try {
    const outcome = await runDiagnosticCompletion(ref, {
      signal: AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(ref.timeoutMs + 10_000),
      ]),
    });
    // 5. Atomic success: lock the auth owner row first (a disable that
    //    committed wins), settle the job fenced to this attempt, then write
    //    output + usage + usage event in the same transaction.
    await withPrincipal(ctx.db, owner, async (tx) => {
      const banned = await lockUserBanned(tx, ownerId);
      const run = await readRun(tx, runId);
      if (!run) return;
      if (
        run.status === "cancelled" ||
        run.status === "failed" ||
        run.status === "succeeded"
      ) {
        // Terminal (e.g. an admin cancel landed): settle the job, keep state.
        await settleDiagnosticJob(
          ctx,
          tx,
          job.id,
          job.retryCount,
          run.status === "cancelled" ? "cancel" : "complete",
        );
        return;
      }
      if (banned || run.status === "cancellation_requested") {
        await finalizeRun(ctx, tx, runId, "cancelled", null, {
          jobId: job.id,
          jobRetryCount: job.retryCount,
          requireClaim: false,
        });
        return;
      }
      if (run.attempt !== job.retryCount) {
        // A newer attempt owns the run (only reachable in exotic race
        // states); settle this attempt's job — fenced to it — and leave the
        // run to the owner.
        await settleDiagnosticJob(ctx, tx, job.id, job.retryCount, "complete");
        return;
      }
      const text = outcome.text.trim();
      const validated = diagnosticResultSchema.safeParse({ text });
      if (!validated.success) {
        await finalizeRun(ctx, tx, runId, "failed", "INVALID_OUTPUT", {
          jobId: job.id,
          jobRetryCount: job.retryCount,
          requireClaim: true,
        });
        return;
      }
      const outputJson = JSON.stringify({ text: validated.data.text });
      const usageJson = JSON.stringify({
        inputTokens: outcome.inputTokens,
        outputTokens: outcome.outputTokens,
        costUsd: outcome.costUsd,
      });
      // Settle the job first (job-before-run order); fenced to this attempt.
      await settleDiagnosticJob(ctx, tx, job.id, job.retryCount, "complete");
      const updated = await tx.execute(sql`
        UPDATE app.agent_runs
        SET status = 'succeeded',
            output = ${outputJson}::jsonb,
            usage = ${usageJson}::jsonb,
            provider_name = ${provider.name},
            model_name = ${model.modelId},
            finished_at = now(),
            updated_at = now()
        WHERE id = ${runId}
          AND status IN ('queued','running','cancellation_requested')
          AND job_id = ${run.jobId}
          AND attempt = ${job.retryCount}
        RETURNING id
      `);
      if (updated.rows.length > 0) {
        await tx
          .insert(usageEvents)
          .values({
            runId,
            ownerId,
            providerConnectionId: provider.id,
            modelId: model.id,
            inputTokens: outcome.inputTokens,
            outputTokens: outcome.outputTokens,
            costUsd: outcome.costUsd === null ? null : String(outcome.costUsd),
            durationMs: outcome.durationMs,
          })
          .onConflictDoNothing();
      }
    });
    cleanup();
  } catch (err) {
    const code =
      err instanceof ProviderCallError ? err.code : "PROVIDER_FAILED";
    const cancelled = await isCancellationRequested(ctx, ownerId, runId);
    const retryCount = typeof job.retryCount === "number" ? job.retryCount : 0;
    if (
      !cancelled &&
      RETRIABLE_CODES[code] === true &&
      retryCount < RETRY_LIMIT
    ) {
      // Transient provider failure: keep the run visible as running; pg-boss
      // requeues with backoff. Final attempt fails the run deterministically.
      cleanup();
      throw err;
    }
    await finalizePostClaim(ctx, job, owner, runId, cancelled ? null : code);
    cleanup();
  }
}
