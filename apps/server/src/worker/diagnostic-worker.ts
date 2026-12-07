import { and, eq, inArray, sql } from "drizzle-orm";
import type { Job } from "pg-boss";
import { diagnosticResultSchema } from "@lemma/contracts";
import type { Envelope } from "../crypto/envelope.js";
import {
  agentRuns,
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

export interface WorkerContext {
  db: AppDb;
  envelope: Envelope | null;
  maxRunSeconds: number;
  diagnosticMaxOutputTokens: number;
  log(message: string): void;
}

export const RETRY_LIMIT = 2;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLAIMABLE: ("queued" | "running")[] = ["queued", "running"];
const ACTIVE: ("queued" | "running" | "cancellation_requested")[] = [
  "queued",
  "running",
  "cancellation_requested",
];
const RETRIABLE_CODES: Record<string, true> = {
  PROVIDER_ERROR: true,
  REQUEST_ABORTED: true,
  PROVIDER_FAILED: true,
};

const SECRET_CONTEXT = (providerId: string) =>
  `lemma:v1:provider-secret:${providerId}:api_key`;

interface RunRow {
  id: string;
  ownerId: string;
  status: string;
  errorCode: string | null;
  createdAt: Date;
}

async function selectRun(
  ctx: WorkerContext,
  ownerId: string,
  runId: string,
): Promise<RunRow | null> {
  return withPrincipal(ctx.db, { id: ownerId, role: "learner" }, async (tx) => {
    const rows = await tx
      .select()
      .from(agentRuns)
      .where(eq(agentRuns.id, runId))
      .limit(1);
    return (rows[0] as RunRow | undefined) ?? null;
  });
}

async function finalizeRun(
  ctx: WorkerContext,
  ownerId: string,
  runId: string,
  status: "succeeded" | "failed" | "cancelled",
  errorCode: string | null,
): Promise<void> {
  await withPrincipal(ctx.db, { id: ownerId, role: "learner" }, async (tx) => {
    await tx
      .update(agentRuns)
      .set({ status, errorCode, finishedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(agentRuns.id, runId), inArray(agentRuns.status, ACTIVE)));
  });
}

async function isCancellationRequested(
  ctx: WorkerContext,
  ownerId: string,
  runId: string,
): Promise<boolean> {
  const run = await selectRun(ctx, ownerId, runId);
  return run?.status === "cancellation_requested";
}

/**
 * Durable diagnostic job handler. Reauthorizes from the run row (never from
 * job/client input): the owner id is derived through the SECURITY DEFINER
 * bridge, the account must exist and not be banned, and every domain write
 * happens under that owner's transaction-local principal. Routing resolves
 * the configured general_reasoning model; execution is a fixed, harmless,
 * bounded completion through pi-ai with per-call credentials and a pinned
 * fetch. Cancellation is cooperative: the flag is polled and the provider
 * stream aborted.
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
  const userResult = await ctx.db.execute(
    sql`SELECT banned FROM "user" WHERE id = ${ownerId}`,
  );
  const banned = userResult.rows[0]?.["banned"];
  if (banned === undefined) return; // account deleted
  if (banned === true) {
    await finalizeRun(ctx, ownerId, runId, "failed", "OWNER_DISABLED");
    return;
  }
  const owner: Principal = { id: ownerId, role: "learner" };

  // 2. Claim, with bounded lifecycle.
  const run = await withPrincipal(ctx.db, owner, async (tx) => {
    const claimed = await tx
      .update(agentRuns)
      .set({ status: "running", startedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(agentRuns.id, runId), inArray(agentRuns.status, CLAIMABLE)))
      .returning();
    if (claimed[0]) return claimed[0] as RunRow;
    const rows = await tx
      .select()
      .from(agentRuns)
      .where(eq(agentRuns.id, runId))
      .limit(1);
    return rows[0] as RunRow | undefined;
  });
  if (!run) return;
  if (run.status === "cancelled") return;
  if (run.status === "cancellation_requested") {
    await finalizeRun(ctx, ownerId, runId, "cancelled", null);
    return;
  }
  const lifecycleDeadline =
    new Date(run.createdAt).getTime() + ctx.maxRunSeconds * 1000;
  if (Date.now() > lifecycleDeadline) {
    await finalizeRun(ctx, ownerId, runId, "failed", "RUN_TIMEOUT");
    return;
  }
  if (run.status !== "running") return;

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
    await finalizeRun(ctx, ownerId, runId, "failed", "ROUTE_NOT_CONFIGURED");
    return;
  }
  if (!config.model) {
    await finalizeRun(ctx, ownerId, runId, "failed", "MODEL_NOT_FOUND");
    return;
  }
  if (!config.provider) {
    await finalizeRun(ctx, ownerId, runId, "failed", "PROVIDER_NOT_FOUND");
    return;
  }
  const { model, provider, secret } = config;
  if (!provider.enabled) {
    await finalizeRun(ctx, ownerId, runId, "failed", "PROVIDER_DISABLED");
    return;
  }
  let apiKey: string | null = null;
  if (secret) {
    if (!ctx.envelope) {
      await finalizeRun(
        ctx,
        ownerId,
        runId,
        "failed",
        "MISSING_ENCRYPTION_KEY",
      );
      return;
    }
    if (secret.keyIdentifier !== ctx.envelope.keyId) {
      await finalizeRun(ctx, ownerId, runId, "failed", "SECRET_KEY_ROTATED");
      return;
    }
    apiKey = ctx.envelope.open(secret.payload, SECRET_CONTEXT(provider.id));
  }
  if (!apiKey) {
    await finalizeRun(ctx, ownerId, runId, "failed", "MISSING_CREDENTIAL");
    return;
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
    const cancelled = await isCancellationRequested(ctx, ownerId, runId);
    if (cancelled) {
      await finalizeRun(ctx, ownerId, runId, "cancelled", null);
      cleanup();
      return;
    }
    const text = outcome.text.trim();
    const validated = diagnosticResultSchema.safeParse({ text });
    if (!validated.success) {
      await finalizeRun(ctx, ownerId, runId, "failed", "INVALID_OUTPUT");
      cleanup();
      return;
    }
    await withPrincipal(ctx.db, owner, async (tx) => {
      const updated = await tx
        .update(agentRuns)
        .set({
          status: "succeeded",
          output: { text: validated.data.text },
          usage: {
            inputTokens: outcome.inputTokens,
            outputTokens: outcome.outputTokens,
            costUsd: outcome.costUsd,
          },
          providerName: provider.name,
          modelName: model.modelId,
          finishedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(agentRuns.id, runId),
            inArray(agentRuns.status, ["queued", "running"]),
          ),
        )
        .returning();
      if (updated[0]) {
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
    // A cancellation that landed between the poll and the write left the run
    // in cancellation_requested: finalize it cancelled now.
    const finalState = await selectRun(ctx, ownerId, runId);
    if (finalState && finalState.status === "cancellation_requested") {
      await finalizeRun(ctx, ownerId, runId, "cancelled", null);
    }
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
    await finalizeRun(
      ctx,
      ownerId,
      runId,
      cancelled ? "cancelled" : "failed",
      cancelled ? null : code,
    );
    cleanup();
  }
}
