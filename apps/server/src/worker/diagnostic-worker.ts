import { randomUUID } from "node:crypto";
import { access, opendir } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Job } from "pg-boss";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID, UserEntry } from "@earendil-works/pi-durable";

import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { eq, sql } from "drizzle-orm";
import {
  diagnosticResultSchema,
  documentAstSchema,
  hasPersonalContextField,
  learnerAnswerResultSchema,
  PERSONAL_CONTEXT_MUTATION_BINDING_VERSION,
  personalContextOfRequest,
  providerCapabilitiesSchema,
  type AgentMutationReceipt,
  type DocumentAst,
} from "@lemma/contracts";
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
import { storeDocumentDraft } from "../documents/documents.js";
import type { AppDb } from "../db/pool.js";
import {
  SYSTEM_ADMIN,
  withPrincipal,
  type Principal,
} from "../db/principal.js";
import {
  CONVERSATION_TITLE_TIMEOUT_MS,
  MAX_LEARNER_OUTPUT_TOKENS,
  ProviderCallError,
  runConversationTitleCompletion,
  type DiagnosticModelRef,
  type DiagnosticOutcome,
} from "../llm/pi.js";
import {
  DurableOutputValidationError,
  runDurableAsk,
  runDurableConversationTurn,
  runDurableDiagnostic,
  runDurableDocument,
  runDurableReflection,
  type PersonalContextInput,
} from "../llm/pi-durable.js";
import { resolvePersonalContext } from "../memory/personal-context.js";
import {
  buildReflectionSourceContext,
  reflectionRequestOf,
  settleReflectionSourcesTx,
} from "../reflection/reflection-service.js";
import {
  blockExcerptText,
  generateConversationTitleIfFirstAnswer,
  resolveAuthorizedBlockTx,
  storeAnswerMessage,
} from "../ask/ask-service.js";
import {
  loadAskAttachment,
  requestAttachmentSummaries,
  verifyLoadedAttachments,
  type StoredAttachment,
} from "../ask/attachments.js";
import { ApiError } from "../http/errors.js";
import {
  claimRun,
  finalizeFailedRunTx,
  finalizeRun,
  lockUserBanned,
  readRun,
  settleRunJob,
  type FinalizeOptions,
  type LifecycleContext,
} from "./lifecycle.js";
import { lockRunAdmissionTx } from "../runs/runs-service.js";
import { providerSecretContext } from "../providers/secrets.js";
import {
  createAgentReadHandlers,
  type AgentReadContext,
} from "../agent-read/agent-read.js";
import { createWorkspaceReadControl } from "../agent-read/workspace-read-budget.js";
import { workspaceReadCapabilitySha256 } from "../agent-read/workspace-read.js";
import {
  createWorkspaceMutationControl,
  workspaceMutationCapabilitySha256,
} from "../agent-read/workspace-mutation.js";
import {
  loadStagedProposal,
  loadStagedProposalTx,
  planMatchesContentHash,
  publishStagedProposalTx,
  verifyProposalLineage,
  type StagedProposalRow,
} from "../agent-read/mutation-publication.js";
import {
  instructionContractSha256,
  readTaskSkill,
  type ConversationIntent,
} from "../llm/instructions.js";

export interface WorkerContext extends LifecycleContext {
  db: AppDb;
  envelope: Envelope | null;
  diagnosticMaxOutputTokens: number;
  maxActiveRunsPerOwner: number;
  piDurableDir: string;
  /**
   * Test-only deterministic recovery seams — never set by production entry
   * points (worker.ts leaves them undefined). Native recovery tests use them
   * to terminate a real worker child process at an exact cross-store
   * boundary: `onProposalSettled` fires right after the staging transaction
   * has committed (the native tool result is not yet durable), and
   * `onPublicationFence` fires inside the fenced successful-run transaction
   * immediately before the verified plan is applied (before commit).
   */
  onProposalSettled?: (settled: {
    proposalId: string;
    receipt: AgentMutationReceipt;
  }) => void;
  onPublicationFence?: () => void;
  /**
   * Test-only seam fired after each actual business mutation step (graph
   * addition, each observation, memory update) but before the transaction
   * commits — used to terminate a real worker child process mid-publication
   * with business writes already executed.
   */
  onPublicationMutation?: (step: string) => void;
  /**
   * P2.0-D4 review (R9) test-only seam: fires after the native submission has
   * reached status "done" (durable tool results included) and BEFORE any
   * PostgreSQL publication write — used to terminate a real worker child
   * process at the exact "native completion committed, publication not yet"
   * boundary.
   */
  onNativeSubmissionDone?: () => void | Promise<void>;
  /** Test-only notification that a delivery is waiting for its native SQLite session. */
  onSqliteWait?: (runId: string) => void;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SECRET_CONTEXT = providerSecretContext;

/**
 * The admitted native input of a prior delivery of this run, read from its
 * Pi Durable database.
 *
 * P2.0-D4 review (R10): on redelivery the recovered native submission is
 * authoritative — the rebuilt source-context envelope must be byte-identical
 * to it. R13: legitimate ABSENCE is distinguished from UNREADABLE or INVALID
 * existing native input. Absent means the native database file does not
 * exist (ENOENT only — any other filesystem error propagates), no submission
 * is recorded, or the input submission is still queued (admitted but not
 * placed in the transcript, so no native input text exists) — the pre-input
 * recovery semantics are preserved. Anything else about an EXISTING database
 * or submission — open/read/scan errors, a non-input record under this
 * request id, an entry-less submission in a non-queued lifecycle state, or a
 * placed submission whose user text cannot be extracted — throws, so an
 * existing submission is never recovered without validating its admitted
 * context.
 */
export type AdmittedNativeInput =
  | { readonly kind: "absent" }
  | { readonly kind: "input"; readonly text: string };

export async function readAdmittedNativeInput(
  databasePath: string,
  runId: string,
): Promise<AdmittedNativeInput> {
  // Legitimate absence: the run's native database file does not exist yet
  // (ENOENT), so no submission was ever admitted. R13 final hardening: ONLY
  // ENOENT is absence — any other filesystem error (EACCES, EPERM, EIO,
  // ENOTDIR, ELOOP, …) on an existing path is NOT absence and propagates to
  // the caller's fail-closed NATIVE_INPUT_INVALID path.
  try {
    await access(databasePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { kind: "absent" };
    }
    throw error;
  }
  // R13: an EXISTING database must be readable. Any open/read/scan error is
  // NOT absence — it fails closed (the error propagates to the caller).
  const storage = await openNodeSqliteStorage(databasePath);
  try {
    const submission = await storage.submissionByRequest(
      ROOT_CONVERSATION_ID,
      runId,
      BACKGROUND_CONTEXT,
    );
    if (!submission) return { kind: "absent" };
    // The worker only ever submits one `input` submission under this request
    // id on the root conversation; any other existing record is invalid.
    if (submission.type !== "input") throw new Error("NATIVE_INPUT_INVALID");
    if (submission.entry === undefined) {
      // R13 final hardening: an entry-less submission is pre-input absence
      // ONLY when its lifecycle state genuinely permits it — a still-queued
      // input (admitted, not yet placed in the transcript, so no native
      // input text exists). Any other entry-less state (e.g. terminal
      // "unanswered") is invalid existing native input and fails closed.
      if (submission.status === "queued") return { kind: "absent" };
      throw new Error("NATIVE_INPUT_INVALID");
    }
    let cursor: Awaited<ReturnType<typeof storage.scanEntries>>["next"];
    do {
      const page = await storage.scanEntries(
        {
          conversationId: ROOT_CONVERSATION_ID,
          minEntryId: submission.entry,
          ...(submission.answer === undefined
            ? {}
            : { maxEntryId: submission.answer }),
          order: "ascending",
        },
        64,
        cursor,
        BACKGROUND_CONTEXT,
      );
      for (const entry of page.items) {
        if (!UserEntry.is(entry)) continue;
        const message = entry.model?.[0];
        if (message?.role !== "user") continue;
        const content = message.content;
        if (typeof content === "string") {
          return { kind: "input", text: content };
        }
        const text = content.find((item) => item.type === "text");
        if (text?.type === "text" && typeof text.text === "string") {
          return { kind: "input", text: text.text };
        }
      }
      cursor = page.next;
    } while (cursor !== undefined);
    // R13: a placed submission exists, but its admitted user text cannot be
    // extracted — invalid existing native input, never recovered silently.
    throw new Error("NATIVE_INPUT_INVALID");
  } finally {
    await storage.close(BACKGROUND_CONTEXT);
  }
}

async function isCancellationRequested(
  ctx: WorkerContext,
  ownerId: string,
  runId: string,
): Promise<boolean> {
  return withPrincipal(ctx.db, { id: ownerId, role: "learner" }, async (tx) => {
    const [run] = await tx
      .select({ status: agentRuns.status })
      .from(agentRuns)
      .where(eq(agentRuns.id, runId))
      .limit(1);
    return (
      run?.status === "cancellation_requested" || run?.status === "cancelled"
    );
  });
}

function failedGenerationUsage(
  outcome: DiagnosticOutcome,
  provider: { id: string; name: string },
  model: { id: string; modelId: string },
): NonNullable<FinalizeOptions["failureUsage"]> {
  return {
    providerConnectionId: provider.id,
    modelId: model.id,
    providerName: provider.name,
    modelName: model.modelId,
    inputTokens: outcome.inputTokens,
    outputTokens: outcome.outputTokens,
    costUsd: outcome.costUsd,
    durationMs: outcome.durationMs,
  };
}

async function finalizePostClaim(
  ctx: WorkerContext,
  job: Job<unknown>,
  owner: Principal,
  runId: string,
  code: string | null,
  failureUsage?: FinalizeOptions["failureUsage"],
): Promise<void> {
  await withPrincipal(ctx.db, owner, async (tx) => {
    const banned = await lockUserBanned(tx, owner.id);
    // Share the admission advisory lock with reflection admission (R1), so
    // a terminal failure's batch reservation can never race an admission's
    // source selection.
    await lockRunAdmissionTx(tx, owner.id);
    const run = await readRun(tx, runId);
    if (banned || run?.status === "cancellation_requested") {
      await finalizeRun(ctx, tx, runId, "cancelled", null, {
        jobId: job.id,
        jobRetryCount: job.retryCount,
        requireClaim: true,
      });
      return;
    }
    // R12: the shared fenced failure finalizer also reserves a reflection
    // batch for explicit retry, atomically with the failed transition.
    await finalizeFailedRunTx(ctx, tx, owner.id, runId, code, {
      jobId: job.id,
      jobRetryCount: job.retryCount,
      requireClaim: true,
      ...(failureUsage === undefined ? {} : { failureUsage }),
    });
  });
}

// Admission's conversation lock ends at commit. A cancelled turn can still
// be unwinding native execution when its successor is fetched.
const sqliteUsers = new Map<string, Promise<void>>();

export function isRunSqliteInUse(directory: string, id: string): boolean {
  return sqliteUsers.has(resolve(directory, `${id.toLowerCase()}.sqlite`));
}

// A historical request may have written the same UUID with different casing.
// Match the physical filename (including on case-insensitive filesystems);
// two physical databases cannot be combined into a verified session.
async function historicalConversationPath(
  directory: string,
  conversationId: string,
  canonicalPath: string,
): Promise<string | null> {
  let dir;
  try {
    dir = await opendir(directory);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    return canonicalPath;
  }
  let existing: string | undefined;
  const filename = `${conversationId}.sqlite`;
  for await (const entry of dir) {
    if (entry.name.toLowerCase() !== filename) continue;
    if (existing !== undefined) return null;
    existing = entry.name;
  }
  return existing === undefined ? canonicalPath : join(directory, existing);
}

export async function handleDiagnosticJob(
  ctx: WorkerContext,
  job: Job<{ runId?: unknown }>,
  shutdownSignal: AbortSignal,
): Promise<void> {
  const payload: { runId?: unknown } = job.data ?? {};
  const runId =
    typeof payload.runId === "string" && UUID_RE.test(payload.runId)
      ? payload.runId.toLowerCase()
      : null;
  if (!runId)
    throw new Error("invalid job payload: runId missing or malformed");

  const ownerResult = await ctx.db
    .select({ ownerId: runOwnership.ownerId })
    .from(runOwnership)
    .where(eq(runOwnership.runId, runId))
    .limit(1);
  const ownerId: unknown = ownerResult[0]?.ownerId;
  if (typeof ownerId !== "string") {
    throw new Error(`Run ${runId} has no ownership record.`);
  }
  const owner: Principal = { id: ownerId, role: "learner" };

  const execution = await withPrincipal(ctx.db, owner, async (tx) => {
    const rows = await tx
      .select({ runType: agentRuns.runType, request: agentRuns.request })
      .from(agentRuns)
      .where(eq(agentRuns.id, runId))
      .limit(1);
    return rows[0] ?? null;
  });
  if (!execution)
    throw new Error(`Run ${runId} is missing its agent_runs row.`);
  const storedConversationId =
    execution.runType === "contextual_ask" &&
    "conversationId" in execution.request
      ? execution.request.conversationId
      : undefined;
  const conversationId =
    typeof storedConversationId === "string" &&
    UUID_RE.test(storedConversationId)
      ? storedConversationId.toLowerCase()
      : undefined;
  const key = resolve(ctx.piDurableDir, `${conversationId ?? runId}.sqlite`);
  const claim = () =>
    withPrincipal(ctx.db, owner, (tx) =>
      claimRun(ctx, tx, job, runId, ownerId),
    );
  const controller = new AbortController();
  const onShutdown = () => controller.abort();
  shutdownSignal.addEventListener("abort", onShutdown, { once: true });
  let polling = false;
  const cancelPoll = setInterval(() => {
    if (polling) return;
    polling = true;
    isCancellationRequested(ctx, ownerId, runId)
      .then((cancelled) => {
        if (cancelled) controller.abort();
      })
      .catch((err: unknown) => {
        ctx.log(
          `cancel poll failed for ${runId} (${(err as Error).name ?? "Error"})`,
        );
      })
      .finally(() => {
        polling = false;
      });
  }, 2_000);
  let releaseSqlite: (() => void) | undefined;
  try {
    let previous: Promise<void> | undefined;
    while (!controller.signal.aborted && (previous = sqliteUsers.get(key))) {
      shutdownSignal.throwIfAborted();
      ctx.onSqliteWait?.(runId);
      let abort = () => {};
      const aborted = new Promise<void>((resolve) => {
        abort = resolve;
        controller.signal.addEventListener("abort", abort, { once: true });
      });
      try {
        await Promise.race([previous, aborted]);
      } finally {
        controller.signal.removeEventListener("abort", abort);
      }
    }
    shutdownSignal.throwIfAborted();
    if (controller.signal.aborted) {
      // Finish cancelling this delivery without changing the holder's lock.
      await claim();
      return;
    }
    let unlock = () => {};
    const lock = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    sqliteUsers.set(key, lock);
    releaseSqlite = () => {
      if (sqliteUsers.get(key) === lock) sqliteUsers.delete(key);
      unlock();
    };
    if ((await claim()) !== "claimed") return;
    if (storedConversationId !== undefined && conversationId === undefined) {
      await finalizePostClaim(ctx, job, owner, runId, "INVALID_REQUEST");
      return;
    }
    let databasePath = key;
    if (conversationId !== undefined) {
      const historical = await withPrincipal(ctx.db, owner, (tx) =>
        tx.execute(sql`
            SELECT 1 FROM app.tutor_messages m
            JOIN app.agent_runs r ON r.id = m.run_id AND r.owner_id = m.owner_id
            WHERE m.conversation_id = ${conversationId} AND m.role = 'question'
              AND r.request->>'conversationId' <> ${conversationId}
              AND lower(r.request->>'conversationId') = ${conversationId}
            LIMIT 1
          `),
      );
      if (
        historical.rows.length > 0 ||
        storedConversationId !== conversationId
      ) {
        const historicalPath = await historicalConversationPath(
          ctx.piDurableDir,
          conversationId,
          key,
        );
        if (historicalPath === null) {
          await finalizePostClaim(
            ctx,
            job,
            owner,
            runId,
            "SESSION_INCONSISTENT",
          );
          return;
        }
        databasePath = historicalPath;
      }
    }
    await executeClaimedRun(
      ctx,
      job,
      shutdownSignal,
      runId,
      owner,
      execution,
      conversationId ?? null,
      databasePath,
      controller,
      releaseSqlite,
    );
  } finally {
    releaseSqlite?.();
    clearInterval(cancelPoll);
    shutdownSignal.removeEventListener("abort", onShutdown);
  }
}

async function executeClaimedRun(
  ctx: WorkerContext,
  job: Job<{ runId?: unknown }>,
  shutdownSignal: AbortSignal,
  runId: string,
  owner: Principal,
  execution: Pick<typeof agentRuns.$inferSelect, "runType" | "request">,
  conversationId: string | null,
  databasePath: string,
  controller: AbortController,
  releaseSqlite: () => void,
): Promise<void> {
  const ownerId = owner.id;
  const documentRun = execution.runType === "document_generation";
  const askRun = execution.runType === "contextual_ask";
  const reflectionRun = execution.runType === "reflection";
  const prompt =
    documentRun && "prompt" in execution.request
      ? execution.request.prompt
      : undefined;
  if (documentRun && !prompt) {
    await finalizePostClaim(ctx, job, owner, runId, "INVALID_REQUEST");
    return;
  }
  // P2.0-E: every contextual_ask run carries a question; a run WITHOUT
  // document anchors is a turn of a global conversation (onboarding or
  // learning) and takes the text-only path below.
  const askRequest =
    askRun && "question" in execution.request ? execution.request : null;
  if (askRun && !askRequest) {
    await finalizePostClaim(ctx, job, owner, runId, "INVALID_REQUEST");
    return;
  }
  // P2.0-E: boolean views over the ask request (no `in`-narrowing, which
  // does not narrow optional properties of a single object type).
  const askAnchored = askRequest !== null && "documentId" in askRequest;
  const askGlobal = askRequest !== null && !askAnchored;
  const askIntent: ConversationIntent | undefined =
    askRequest !== null && askRequest.intent !== undefined
      ? askRequest.intent
      : undefined;
  // P2.0-D4: the server-bound reflection batch of a reflection run.
  const reflectionRequest = reflectionRun
    ? reflectionRequestOf(execution.request)
    : null;
  if (reflectionRun && !reflectionRequest) {
    await finalizePostClaim(ctx, job, owner, runId, "INVALID_REQUEST");
    return;
  }

  // P2.0-D1: resolve the immutable admitted-context binding to the exact
  // accepted USER.md/SOUL.md contents under the trusted run owner. The
  // binding is server-generated at admission; it is never taken from client
  // or model input. Legacy pre-D1 runs carry no binding field and keep their
  // non-personalized execution contract; a present-but-invalid binding is NOT
  // legacy — it fails closed. Diagnostic runs never carry one. Resolution
  // failures fail closed — no provider call is made.
  let personal: PersonalContextInput | null = null;
  // P2.0-D4 review (R2): the admitted USER.md revision of the run's immutable
  // binding — a reflection plan's USER.md update must match THIS revision.
  const admittedBinding = hasPersonalContextField(execution.request)
    ? personalContextOfRequest(execution.request)
    : null;
  const admittedUserRevision =
    reflectionRun && admittedBinding !== null
      ? admittedBinding.user.revision
      : undefined;
  // P2.0-D4 review (R11): reflection has no legitimate legacy execution mode.
  // A valid v4 personal-context binding is MANDATORY before any inference —
  // missing, invalid or older (v2/v3) bindings are rejected fail-closed.
  if (
    reflectionRun &&
    (admittedBinding === null ||
      admittedBinding.version !== PERSONAL_CONTEXT_MUTATION_BINDING_VERSION)
  ) {
    await finalizePostClaim(ctx, job, owner, runId, "CONTEXT_UNRESOLVABLE");
    return;
  }
  // P2.0-D4 review (R10/R13): the ACTUAL admitted native input of a prior
  // delivery (recovered from the run's Pi Durable database), when one exists.
  // R13: only legitimate absence (no database / no placed submission yet)
  // proceeds; unreadable or invalid EXISTING native input fails the run
  // closed — an existing submission is never recovered without validation.
  let admittedNativeInput: string | null = null;
  if (reflectionRun) {
    try {
      const admitted = await readAdmittedNativeInput(databasePath, runId);
      if (admitted.kind === "input") admittedNativeInput = admitted.text;
    } catch {
      await finalizePostClaim(ctx, job, owner, runId, "NATIVE_INPUT_INVALID");
      return;
    }
  }
  if (hasPersonalContextField(execution.request)) {
    const binding = admittedBinding;
    try {
      if (binding === null) {
        throw new ApiError(
          500,
          "CONTEXT_UNRESOLVABLE",
          "The admitted personal-context binding is invalid or unsupported.",
        );
      }
      const resolved = await resolvePersonalContext(
        { db: ctx.db },
        owner,
        binding,
      );
      personal = {
        user: resolved.user,
        soul: resolved.soul,
        instructionsSha256: resolved.binding.instructionsSha256,
        ...(resolved.binding.version === 3 || resolved.binding.version === 4
          ? { workspaceReadSha256: resolved.binding.workspaceReadSha256 }
          : {}),
        ...(resolved.binding.version === 4
          ? {
              workspaceMutationSha256: resolved.binding.workspaceMutationSha256,
            }
          : {}),
      };
    } catch (err) {
      if (err instanceof ApiError && err.code === "CONTEXT_UNRESOLVABLE") {
        await finalizePostClaim(ctx, job, owner, runId, err.code);
        return;
      }
      throw err;
    }
  }

  // Defense in depth: re-resolve and authorize the selected block server-side
  // from the immutable revision before any provider call. Admission already
  // validated the same triple; revisions are immutable so this cannot drift.
  let askContext: {
    question: string;
    documentTitle: string | null;
    block: DocumentAst["blocks"][number] | null;
    conversationId: string | null;
    committedAnswers: { runId: string; text: string }[];
    withdrawnRunIds: string[];
    ink: unknown;
    image: { dataBase64: string; mimeType: string } | null;
    contextBlocks: { id: string; excerpt: string }[];
    /** P2.0-E: the intent of a global conversation turn (undefined otherwise). */
    intent: ConversationIntent | undefined;
  } | null = null;
  if (askRun && askRequest && askGlobal) {
    // P2.0-E: a turn of a GLOBAL conversation (onboarding/learning): no
    // document anchor, text-only (admission rejected attachments and verified
    // the intent against the conversation row). Only the committed answers of
    // the conversation are loaded, exactly as for block conversations.
    const committedAnswers = await withPrincipal(ctx.db, owner, async (tx) => {
      if (!conversationId)
        return {
          committedAnswers: [] as { runId: string; text: string }[],
          withdrawnRunIds: [] as string[],
        };
      const answers = await tx.execute<{ run_id: string; text: string }>(sql`
        SELECT run_id, text
        FROM app.tutor_messages
        WHERE conversation_id = ${conversationId}
          AND role = 'answer'
        ORDER BY created_at, id
      `);
      const withdrawn = await tx.execute<{ run_id: string }>(sql`
        SELECT q.run_id
        FROM app.tutor_messages q
        JOIN app.agent_runs r ON r.id = q.run_id AND r.owner_id = q.owner_id
        WHERE q.conversation_id = ${conversationId}
          AND q.role = 'question'
          AND r.status IN ('cancelled', 'failed')
        ORDER BY q.created_at, q.id
      `);
      return {
        committedAnswers: answers.rows.map(({ run_id, text }) => ({
          runId: run_id,
          text,
        })),
        withdrawnRunIds: withdrawn.rows.map(({ run_id }) => run_id),
      };
    });
    askContext = {
      question: askRequest.question,
      documentTitle: null,
      block: null,
      conversationId,
      committedAnswers: committedAnswers.committedAnswers,
      withdrawnRunIds: committedAnswers.withdrawnRunIds,
      ink: null,
      image: null,
      contextBlocks: [],
      intent: askIntent,
    };
  }
  if (askRun && askRequest && askAnchored) {
    const manifest = requestAttachmentSummaries(askRequest);
    const loaded = new Map<string, StoredAttachment | null>();
    const resolved = await withPrincipal(ctx.db, owner, async (tx) => {
      const block = await resolveAuthorizedBlockTx(
        tx,
        ownerId,
        // The anchored branch guarantees the full triple (admission-checked).
        askRequest.documentId!,
        askRequest.revisionId!,
        askRequest.blockId!,
      );
      if (block.kind !== "ok") return block;
      let committedAnswers: { runId: string; text: string }[] = [];
      let withdrawnRunIds: string[] = [];
      if (conversationId) {
        const answers = await tx.execute<{ run_id: string; text: string }>(sql`
          SELECT run_id, text
          FROM app.tutor_messages
          WHERE conversation_id = ${conversationId}
            AND role = 'answer'
          ORDER BY created_at, id
        `);
        committedAnswers = answers.rows.map(({ run_id, text }) => ({
          runId: run_id,
          text,
        }));
        const withdrawn = await tx.execute<{ run_id: string }>(sql`
          SELECT q.run_id
          FROM app.tutor_messages q
          JOIN app.agent_runs r ON r.id = q.run_id AND r.owner_id = q.owner_id
          WHERE q.conversation_id = ${conversationId}
            AND q.role = 'question'
            AND r.status IN ('cancelled', 'failed')
          ORDER BY q.created_at, q.id
        `);
        withdrawnRunIds = withdrawn.rows.map(({ run_id }) => run_id);
      }
      // P1.2-D2: load only the attachments belonging to this accepted turn
      // (revalidated here: the run must still be owner-authorized). The loaded
      // rows are verified against the accepted manifest stored in the run
      // request AFTER the transaction (see below) — an accepted image that
      // cannot be loaded fails closed instead of silently becoming a
      // text-only turn.
      for (const summary of manifest) {
        loaded.set(
          summary.kind,
          await loadAskAttachment(tx, runId, ownerId, summary.kind),
        );
      }
      const ink = loaded.get("ink");
      const image = loaded.get("image");
      // Validated semantic context for additional selected blocks: resolved
      // server-side from the same immutable revision the ink snapshot is
      // anchored to (the primary anchor block is already carried in full).
      const inkSnapshot = ink?.payload as
        { blocks?: unknown } | null | undefined;
      const astBlocks = block.kind === "ok" ? block.ast.blocks : [];
      const byId = new Map(astBlocks.map((b) => [b.id, b]));
      const contextBlocks = Array.isArray(inkSnapshot?.blocks)
        ? (inkSnapshot.blocks as unknown[])
            .filter(
              (id): id is string =>
                typeof id === "string" && id !== askRequest.blockId,
            )
            .slice(0, 8)
            .map((id) => byId.get(id))
            .filter((b) => b !== undefined)
            .map((b) => ({ id: b.id, excerpt: blockExcerptText(b) }))
        : [];
      return {
        ...block,
        conversationId,
        committedAnswers,
        withdrawnRunIds,
        ink: ink?.payload ?? null,
        contextBlocks,
        image:
          image?.data != null
            ? {
                dataBase64: image.data.toString("base64"),
                mimeType: image.mime,
              }
            : null,
      };
    });
    // Known attachment integrity failures after the run claim are terminal:
    // finalize through the fenced post-claim path with the EXACT error code.
    // Letting the ApiError escape here would make the queue retry the job and
    // the reconciler downgrade it to a generic RUN_UNSETTLED instead of
    // persisting ATTACHMENT_MISSING / ATTACHMENT_MANIFEST_MISMATCH.
    try {
      verifyLoadedAttachments(manifest, loaded);
    } catch (err) {
      if (
        err instanceof ApiError &&
        (err.code === "ATTACHMENT_MISSING" ||
          err.code === "ATTACHMENT_MANIFEST_MISMATCH")
      ) {
        await finalizePostClaim(ctx, job, owner, runId, err.code);
        return;
      }
      throw err;
    }
    if (resolved.kind !== "ok") {
      await finalizePostClaim(ctx, job, owner, runId, "BLOCK_NOT_FOUND");
      return;
    }
    askContext = {
      question: askRequest.question,
      documentTitle: resolved.title,
      block: resolved.block,
      conversationId: resolved.conversationId,
      committedAnswers: resolved.committedAnswers,
      withdrawnRunIds: resolved.withdrawnRunIds,
      ink: resolved.ink,
      image: resolved.image,
      intent: undefined,
      contextBlocks: resolved.contextBlocks,
    };
  }

  // P2.0-D4: build the bounded source-context envelope for a reflection run
  // (committed questions, answers and immediate D3 mutation outcomes of the
  // admitted batch), capped at the PINNED injected-context budget recorded in
  // the run request at admission (R10). All of it is untrusted data for the
  // reflection agent. The builder fails closed on any
  // missing/invalid/duplicated/mismatched source or reservation (R3/R11) and
  // returns the explicit truncation metadata (R5).
  let reflectionContext: string | null = null;
  let truncatedQuestionRunIds: string[] = [];
  if (reflectionRun && reflectionRequest) {
    // P2.0-D4 review (R3/R10): the builder fails closed on any
    // missing/invalid/duplicated/mismatched source or reservation; the run is
    // finalized failed with the exact code (never silently skipped).
    try {
      const built = await buildReflectionSourceContext(
        ctx.db,
        owner,
        runId,
        reflectionRequest.sourceRunIds,
        // R10: the pinned budget from the admission request, never the current
        // worker configuration.
        reflectionRequest.sourceContext.maxBytes,
      );
      if (admittedNativeInput !== null) {
        // Redelivery: the admitted native input is authoritative. The
        // rebuild under the pinned policy must be byte-identical to it — any
        // drift (changed sources, changed policy) fails closed, so evidence
        // restrictions always correspond to the actual admitted input.
        if (built.text !== admittedNativeInput) {
          throw new ApiError(
            422,
            "REFLECTION_SOURCE_INVALID",
            "The rebuilt source context diverges from the admitted native input.",
          );
        }
      }
      reflectionContext = built.text;
      truncatedQuestionRunIds = built.truncatedQuestionRunIds;
    } catch (err) {
      if (err instanceof ApiError && err.code === "REFLECTION_SOURCE_INVALID") {
        await finalizePostClaim(ctx, job, owner, runId, err.code);
        return;
      }
      throw err;
    }
  }

  const config = await withPrincipal(ctx.db, SYSTEM_ADMIN, async (tx) => {
    const routes = await tx
      .select()
      .from(roleRoutes)
      .where(
        eq(
          roleRoutes.role,
          askRun
            ? "margin_tutoring"
            : documentRun
              ? "document_generation"
              : "general_reasoning",
        ),
      )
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
  // P1.2-D2: a multimodal turn needs a routed model whose probed capabilities
  // actually include image input. Missing vision capability is an explicit
  // failure — never a silent fallback to a cloud model and never a silent
  // omission of the attached crop.
  const capabilities = providerCapabilitiesSchema.parse(model.capabilities);
  const visionCapable = capabilities.image === true;
  if (askContext?.image && !visionCapable) {
    await finalizePostClaim(ctx, job, owner, runId, "VISION_NOT_SUPPORTED");
    return;
  }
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

  if (personal !== null) {
    let completedSubmission = false;
    let ledgerExists = true;
    try {
      await access(databasePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        ledgerExists = false;
      } else {
        throw err;
      }
    }
    if (ledgerExists) {
      const storage = await openNodeSqliteStorage(databasePath);
      try {
        const submission = await storage.submissionByRequest(
          ROOT_CONVERSATION_ID,
          runId,
          BACKGROUND_CONTEXT,
        );
        completedSubmission =
          submission?.type === "input" && submission.status === "done";
      } finally {
        await storage.close(BACKGROUND_CONTEXT);
      }
    }
    const skill = await readTaskSkill(
      documentRun
        ? "document_generation"
        : askRun
          ? "contextual_ask"
          : // P2.0-D4: reflection runs are checked against their own skill.
            "reflection",
      // P2.0-E: a global conversation turn is contract-checked against the
      // task skill of its intent (onboarding / learning companion).
      askRun ? askIntent : undefined,
    );
    if (
      !completedSubmission &&
      personal.instructionsSha256 !== instructionContractSha256(skill)
    ) {
      await finalizePostClaim(
        ctx,
        job,
        owner,
        runId,
        "INSTRUCTION_CONTRACT_MISMATCH",
      );
      return;
    }
    // P2.0-E R1b: only the admitted-and-current read capability is executable.
    // Any other fingerprint would run a contract this process cannot honor, so
    // it fails closed — unless a durable native submission already exists
    // (`completedSubmission`), which is recovered without re-execution.
    if (
      !completedSubmission &&
      personal.workspaceReadSha256 !== undefined &&
      personal.workspaceReadSha256 !== workspaceReadCapabilitySha256
    ) {
      await finalizePostClaim(
        ctx,
        job,
        owner,
        runId,
        "CAPABILITY_CONTRACT_MISMATCH",
      );
      return;
    }
    // P2.0-D3: only a v4 binding carries the admitted mutation fingerprint;
    // a drift before the first native submission fails the run closed, and a
    // read-only v3 run never receives the mutation tool.
    if (
      !completedSubmission &&
      personal.workspaceMutationSha256 !== undefined &&
      personal.workspaceMutationSha256 !== workspaceMutationCapabilitySha256
    ) {
      await finalizePostClaim(
        ctx,
        job,
        owner,
        runId,
        "CAPABILITY_CONTRACT_MISMATCH",
      );
      return;
    }
    if (
      !completedSubmission &&
      personal.workspaceReadSha256 !== undefined &&
      capabilities.tools !== true
    ) {
      await finalizePostClaim(ctx, job, owner, runId, "TOOLS_NOT_SUPPORTED");
      return;
    }
    if (personal.workspaceReadSha256 !== undefined) {
      const readContext: AgentReadContext = {
        principal: owner,
        db: ctx.db,
        graph: { db: ctx.db },
        mastery: { db: ctx.db },
        memory: { db: ctx.db },
        documents: { db: ctx.db },
        ask: { db: ctx.db },
      };
      personal.workspaceRead = {
        handlers: createAgentReadHandlers(readContext),
        control: createWorkspaceReadControl({
          db: ctx.db,
          principal: owner,
          runId,
          jobId: job.id,
          attempt: job.retryCount,
          onInvalidated: () => controller.abort(),
        }),
      };
    }
    if (personal.workspaceMutationSha256 !== undefined) {
      personal.workspaceMutation = {
        control: createWorkspaceMutationControl({
          db: ctx.db,
          principal: owner,
          runId,
          jobId: job.id,
          attempt: job.retryCount,
          onInvalidated: () => controller.abort(),
          // P2.0-D4: a reflection run's demonstrated evidence may only cite a
          // committed textual learner source within its admitted batch.
          ...(reflectionRequest === null
            ? {}
            : {
                reflectionBatch: reflectionRequest.sourceRunIds,
                // P2.0-D4 review (R2/R5): the admitted USER.md revision and
                // the batch sources whose question was truncated.
                ...(admittedUserRevision === undefined
                  ? {}
                  : { admittedUserRevision }),
                truncatedQuestionSources: truncatedQuestionRunIds,
              }),
          ...(ctx.onProposalSettled !== undefined
            ? { onProposalSettled: ctx.onProposalSettled }
            : {}),
        }),
      };
    }
  }
  const readControl = personal?.workspaceRead?.control;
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
        : askRun
          ? MAX_LEARNER_OUTPUT_TOKENS
          : ctx.diagnosticMaxOutputTokens,
    vision: visionCapable,
    ...(readControl === undefined
      ? {}
      : {
          beforeProviderSend: async () => {
            if (!(await readControl.authorize())) controller.abort();
            controller.signal.throwIfAborted();
          },
        }),
  };

  try {
    let outcome: DiagnosticOutcome;
    let documentAst: DocumentAst | null = null;
    if (askRun && askContext) {
      outcome = askContext.conversationId
        ? await runDurableConversationTurn(
            ref,
            runId,
            databasePath,
            askContext,
            AbortSignal.any([
              controller.signal,
              AbortSignal.timeout(ref.timeoutMs + 10_000),
            ]),
            personal ?? undefined,
          )
        : await runDurableAsk(
            ref,
            runId,
            databasePath,
            askContext,
            AbortSignal.any([
              controller.signal,
              AbortSignal.timeout(ref.timeoutMs + 10_000),
            ]),
            personal ?? undefined,
          );
    } else if (documentRun) {
      const result = await runDurableDocument(
        ref,
        runId,
        databasePath,
        prompt!,
        AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(ref.timeoutMs + 10_000),
        ]),
        personal ?? undefined,
      );
      outcome = result;
      documentAst = documentAstSchema.parse({
        ...result.document,
        blocks: result.document.blocks.map((block) => ({
          ...block,
          id: randomUUID(),
        })),
      });
    } else if (
      reflectionRun &&
      reflectionRequest &&
      reflectionContext !== null
    ) {
      // P2.0-D4: deferred reflection over the admitted batch, in the run's
      // own native execution database, with the workspace-reflection skill.
      outcome = await runDurableReflection(
        ref,
        runId,
        databasePath,
        reflectionContext,
        AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(ref.timeoutMs + 10_000),
        ]),
        personal ?? undefined,
      );
    } else {
      outcome = await runDurableDiagnostic(
        ref,
        runId,
        databasePath,
        AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(ref.timeoutMs + 10_000),
        ]),
      );
    }
    // P2.0-D3: before any publication write, verify a staged proposal's
    // lineage against the exact admitted native submission and its recorded
    // tool results. Divergent native submissions fail the run closed — no
    // mutation is ever published from assistant text or a tampered record.
    let stagedProposal: StagedProposalRow | null = null;
    if (personal?.workspaceMutation !== undefined) {
      stagedProposal = await loadStagedProposal(ctx.db, owner, runId);
      if (stagedProposal !== null) {
        const lineage = await verifyProposalLineage(
          databasePath,
          runId,
          stagedProposal,
        );
        if (!lineage.ok) {
          await finalizePostClaim(
            ctx,
            job,
            owner,
            runId,
            "MUTATION_LINEAGE_INVALID",
          );
          return;
        }
      }
    }
    // P2.0-D4 review (R9) test-only seam: the native submission is done
    // (durable), no PostgreSQL publication write has happened yet.
    await ctx.onNativeSubmissionDone?.();
    await withPrincipal(ctx.db, owner, async (tx) => {
      const banned = await lockUserBanned(tx, ownerId);
      // P2.0-D4 review (R1): finalization shares the admission advisory lock,
      // so a concurrent admission either runs fully before this finalization
      // (and observes the active run) or fully after it (and observes the
      // processed checkpoints) — never in between with a stale selection.
      await lockRunAdmissionTx(tx, ownerId);
      const run = await readRun(tx, runId);
      if (!run) return;
      if (
        run.status === "cancelled" ||
        run.status === "failed" ||
        run.status === "succeeded"
      ) {
        await settleRunJob(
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
      if (run.jobId !== job.id || run.attempt !== job.retryCount) return;
      if (
        readControl !== undefined &&
        run.deadlineAt &&
        run.deadlineAt <= new Date()
      ) {
        // R12: shared fenced failure finalizer (reserves the reflection
        // batch atomically with the failed transition).
        await finalizeFailedRunTx(ctx, tx, ownerId, runId, "RUN_TIMEOUT", {
          jobId: job.id,
          jobRetryCount: job.retryCount,
          requireClaim: true,
        });
        return;
      }
      // PR #128 R1: the result budget follows the run type. Learner-facing
      // runs (contextual asks, tutor and global conversation turns) validate
      // against the learner answer budget; diagnostics and reflections keep
      // the internal bound; document generation persists a document AST, not
      // a text result.
      const resultSchema = documentRun
        ? null
        : askRun
          ? learnerAnswerResultSchema
          : diagnosticResultSchema;
      const validated =
        resultSchema === null
          ? null
          : resultSchema.safeParse({ text: outcome.text.trim() });
      if (resultSchema !== null && !validated?.success) {
        // R12: shared fenced failure finalizer (reserves the reflection
        // batch atomically with the failed transition).
        await finalizeFailedRunTx(ctx, tx, ownerId, runId, "INVALID_OUTPUT", {
          jobId: job.id,
          jobRetryCount: job.retryCount,
          requireClaim: true,
          failureUsage: failedGenerationUsage(outcome, provider, model),
        });
        return;
      }
      const outputJson = validated?.success
        ? JSON.stringify({ text: validated.data.text })
        : null;
      const usageJson = JSON.stringify({
        inputTokens: outcome.inputTokens,
        outputTokens: outcome.outputTokens,
        costUsd: outcome.costUsd,
      });
      // Preserve the job-before-run lock order shared with cancellation.
      const settled = await settleRunJob(
        ctx,
        tx,
        job.id,
        job.retryCount,
        "complete",
      );
      if (!settled) return;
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
          AND status IN ('queued','running')
          AND job_id = ${job.id}
          AND attempt = ${job.retryCount}
        RETURNING id
      `);
      if (updated.rows.length === 0) {
        const latest = await readRun(tx, runId);
        if (
          latest?.status === "cancellation_requested" &&
          latest.jobId === job.id &&
          latest.attempt === job.retryCount
        ) {
          await finalizeRun(ctx, tx, runId, "cancelled", null, {
            jobId: job.id,
            jobRetryCount: job.retryCount,
            requireClaim: true,
          });
        }
        return;
      }
      // Only a won fenced success transition may create a publishable draft.
      if (documentAst)
        await storeDocumentDraft(tx, runId, ownerId, documentAst);
      // Same fence for conversation turns: only the winning attempt commits
      // the answer message (the partial unique index dedupes replays).
      if (askContext?.conversationId && validated?.success)
        await storeAnswerMessage(
          tx,
          runId,
          ownerId,
          askContext.conversationId,
          validated.data.text,
        );
      // P2.0-D3: publish the staged mutation plan in this same fenced
      // transaction, after the run has won its success transition and the
      // committed source records (answer message, question lineage) exist
      // transactionally — so current-run demonstrated evidence resolves
      // against the succeeded run inside this transaction. The plan applies
      // all-or-nothing (savepoint); a controlled rejection records a
      // rejected receipt and still commits the run answer. Account/job/run
      // locks were already taken in order; the shared services take the
      // owner-wide mutation advisory lock next, preserving the established
      // ordering.
      if (stagedProposal !== null) {
        const current = await loadStagedProposalTx(tx, ownerId, runId);
        // The published row must be exactly the lineage-verified row: same
        // proposal identity and content hash, and the ACTUAL reloaded plan
        // must still canonicalize to that hash. Anything else fails closed.
        if (
          current === null ||
          current.proposalId !== stagedProposal.proposalId ||
          current.contentSha256 !== stagedProposal.contentSha256 ||
          current.taskId !== stagedProposal.taskId ||
          !planMatchesContentHash(current) ||
          !planMatchesContentHash(stagedProposal)
        ) {
          throw new ProviderCallError(
            "MUTATION_LINEAGE_INVALID",
            "The staged proposal changed between lineage verification and publication.",
          );
        }
        // Test-only recovery seam: terminate inside the fenced transaction
        // before the plan is applied (the commit never happens).
        ctx.onPublicationFence?.();
        // The exact reloaded, hash-reverified row is the content the business
        // mutation services receive.
        await publishStagedProposalTx(tx, owner, runId, current, {
          ...(ctx.onPublicationMutation !== undefined
            ? { onMutation: ctx.onPublicationMutation }
            : {}),
          // P2.0-D4: reflection-specific plan restrictions are re-enforced at
          // publication inside the fence (controlled rejection).
          ...(reflectionRequest === null
            ? {}
            : {
                reflectionBatch: reflectionRequest.sourceRunIds,
                ...(admittedUserRevision === undefined
                  ? {}
                  : { admittedUserRevision }),
                truncatedQuestionSources: truncatedQuestionRunIds,
              }),
        });
      }
      // P2.0-D4: commit the processed-source checkpoints atomically with the
      // successful reflection finalization — the run success transition, the
      // mutation outcome and the usage rows are all in this same fenced
      // transaction, so a successful reflection (no_change, published or
      // controlled rejection) consumes its batch exactly once. The EXACT
      // checkpoint identities are re-read and verified inside this
      // transaction (R3); the database-level partial unique index (R1) makes a
      // duplicate processed source impossible even across racing runs.
      if (reflectionRequest !== null) {
        const meta = await tx.execute(sql`
          SELECT request FROM app.agent_runs WHERE id = ${runId}
        `);
        const requestRow = meta.rows[0] as { request: unknown } | undefined;
        const bound = requestRow
          ? reflectionRequestOf(requestRow.request)
          : null;
        if (
          bound === null ||
          bound.sourceRunIds.join() !== reflectionRequest.sourceRunIds.join()
        ) {
          throw new Error("REFLECTION_SOURCE_BINDING_INVALID");
        }
        await settleReflectionSourcesTx(
          tx,
          ownerId,
          runId,
          bound.sourceRunIds,
          "processed",
        );
      }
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
    });
    // P2.0-F (#58): after the FIRST committed answer of a global
    // conversation, generate a short title over the existing provider route
    // (same routed model). Strictly bounded and fail-soft: any provider
    // failure, timeout, invalid or oversized title leaves `title` NULL and
    // never affects the turn, which was already committed as succeeded here.
    // No new durable run, job or session is created; the attempt is claimed
    // exactly once per conversation (so a replayed job after a failure never
    // calls the provider again) and the persistence is gated on `title IS
    // NULL` so the title is set once, never overwritten.
    if (askContext?.conversationId && askContext.intent !== undefined) {
      releaseSqlite();
      await generateConversationTitleIfFirstAnswer(
        { db: ctx.db },
        owner,
        runId,
        askContext.conversationId,
        (prompt, signal) =>
          runConversationTitleCompletion(ref, prompt, { signal }).then(
            (outcome) => outcome.title,
          ),
        {
          signal: AbortSignal.timeout(CONVERSATION_TITLE_TIMEOUT_MS),
          log: (message) => ctx.log(message),
        },
      );
    }
  } catch (err) {
    let code =
      err instanceof DurableOutputValidationError
        ? err.code
        : err instanceof ProviderCallError
          ? err.code
          : err instanceof ApiError
            ? err.code
            : err instanceof Error &&
                (err.message === "INVALID_OUTPUT" ||
                  err.message === "MUTATION_LINEAGE_INVALID" ||
                  err.message === "REFLECTION_SOURCE_BINDING_INVALID")
              ? err.message
              : "PROVIDER_FAILED";
    if (shutdownSignal.aborted && code === "REQUEST_ABORTED") throw err;
    if (!shutdownSignal.aborted && controller.signal.aborted) {
      const expired = await withPrincipal(ctx.db, owner, async (tx) => {
        const run = await readRun(tx, runId);
        const deadlineAt =
          run?.deadlineAt ??
          (run?.createdAt
            ? new Date(run.createdAt.getTime() + ctx.maxRunSeconds * 1_000)
            : null);
        return deadlineAt !== null && deadlineAt.getTime() <= Date.now();
      });
      if (expired) code = "RUN_TIMEOUT";
    }
    await finalizePostClaim(
      ctx,
      job,
      owner,
      runId,
      code,
      err instanceof DurableOutputValidationError
        ? failedGenerationUsage(err.outcome, provider, model)
        : undefined,
    );
  }
}
