import {
  BACKGROUND_CONTEXT,
  withAbortSignal,
  type Context,
} from "@earendil-works/chord/context";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type {
  AssistantMessage,
  ImageContent,
  TextContent,
} from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  Harness,
  createRegistry,
  defineExtension,
  defineTool,
  type Conversation,
  type Extension,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
  createWorkspaceReadExtension,
  WORKSPACE_READ_EXECUTION_BUDGET,
  type WorkspaceReadExtensionInput,
} from "../agent-read/workspace-read.js";
import {
  generatedDocumentSchema,
  type DocumentAst,
  type GeneratedDocument,
} from "@lemma/contracts";
import {
  ProviderCallError,
  diagnosticAnswer,
  diagnosticModel,
  DIAGNOSTIC_SYSTEM_PROMPT,
  type DiagnosticModelRef,
  type DiagnosticOutcome,
} from "./pi.js";
import {
  composePersonalizedInstructions,
  instructionContractSha256,
  readTaskSkill,
} from "./instructions.js";
import { workspaceReadCapabilitySha256 } from "../agent-read/workspace-read.js";

/**
 * P2.0-D1: the exact personal-memory contents an admitted run was bound to
 * (resolved server-side from the immutable run binding, never from the
 * latest documents), plus the instruction-contract fingerprint accepted at
 * admission. When present, the effective instructions are the composed
 * invariant + skill + SOUL.md + USER.md layers; when absent (legacy pre-D1
 * runs, diagnostics) the instructions stay exactly as before.
 */
export interface PersonalContextInput {
  user: string;
  soul: string;
  /** The binding's accepted instruction-contract fingerprint. */
  instructionsSha256: string;
  /** Present only on new capability-binding-v3 personalized runs. */
  workspaceReadSha256?: string;
  workspaceRead?: WorkspaceReadExtensionInput;
}

/**
 * The instruction-contract pair checked before a NEW native submission is
 * issued: the fingerprint accepted at admission vs. the fingerprint of the
 * current authoritative sources (invariant text + task skill + composition
 * version). A mismatch fails the run closed instead of silently executing
 * with different application-managed instructions.
 */
interface InstructionContractCheck {
  accepted: string;
  current: string;
  acceptedWorkspaceRead?: string;
  currentWorkspaceRead?: string;
}

/**
 * Reconciles the native conversation configuration with the instructions the
 * run was admitted with — but only when no native submission exists yet for
 * this run id. A recorded submission keeps its accepted context: recovery
 * reacquires it by request id and is never reconfigured, and its accepted
 * instruction contract is not re-validated either (a durably recorded answer
 * stays recoverable across an application-instruction upgrade). Before the
 * first submission of a personalized run, the accepted contract fingerprint
 * is validated against the current sources. When the stored agent
 * instructions already equal the desired ones (fresh root created with
 * them, or an unchanged-memory turn), nothing is committed at all, so
 * repeated turns with unchanged memory add no configuration entries.
 * Qualified by the P2.0-D1 WP1 probes (pi-context-probe.test.ts).
 */
async function reconcileInstructions(
  conversation: Conversation,
  storage: Awaited<ReturnType<typeof openNodeSqliteStorage>>,
  runId: string,
  instructions: string,
  contract: InstructionContractCheck | undefined,
  extensions: readonly Extension[],
  maxTurns: number | undefined,
  context: Context,
): Promise<void> {
  const prior = await storage.submissionByRequest(
    conversation.id,
    runId,
    context,
  );
  if (prior !== undefined) return;
  if (contract !== undefined && contract.accepted !== contract.current) {
    throw new ProviderCallError(
      "INSTRUCTION_CONTRACT_MISMATCH",
      "The admitted instruction contract no longer matches the current application instructions.",
    );
  }
  if (
    contract?.acceptedWorkspaceRead !== undefined &&
    contract.acceptedWorkspaceRead !== contract.currentWorkspaceRead
  ) {
    throw new ProviderCallError(
      "CAPABILITY_CONTRACT_MISMATCH",
      "The admitted workspace-read capability contract is no longer available.",
    );
  }
  const agent = await conversation.agent(context);
  const currentExtensions = agent.extensions.map(({ name }) => name);
  const desiredExtensions = extensions.map(({ name }) => name);
  if (
    agent.instructions !== instructions ||
    JSON.stringify(currentExtensions) !== JSON.stringify(desiredExtensions) ||
    agent.maxTurns !== (maxTurns ?? undefined)
  ) {
    await conversation.configure(
      { instructions, extensions, maxTurns: maxTurns ?? null },
      context,
    );
  }
}

function workspaceAgentConfiguration(
  personal: PersonalContextInput | undefined,
): {
  extension: Extension | undefined;
  maxTurns: number | undefined;
} {
  if (personal?.workspaceReadSha256 === undefined) {
    return { extension: undefined, maxTurns: undefined };
  }
  if (personal.workspaceRead === undefined) {
    throw new ProviderCallError(
      "CAPABILITY_CONTRACT_MISMATCH",
      "The admitted workspace-read capability contract is no longer available.",
    );
  }
  return {
    extension: createWorkspaceReadExtension(personal.workspaceRead),
    maxTurns: WORKSPACE_READ_EXECUTION_BUDGET.toolResponseRounds + 1,
  };
}

const output = defineTool({
  name: "diagnostic_acknowledgement",
  description: "Return the fixed diagnostic acknowledgement.",
  parameters: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
  replay: "safe",
  execute: async () => ({
    output: [{ type: "text", text: "DIAGNOSTIC_TOOL_OK" }],
  }),
});

const diagnostic = defineExtension({
  name: "lemma_diagnostic",
  tools: [output],
});

const documentAuthor = defineExtension({
  name: "lemma_document_author",
  tools: [],
});

const marginTutor = defineExtension({
  name: "lemma_margin_tutor",
  tools: [],
});

/** Contextual Ask input: the learner's question plus the one selected block. */
export interface AskRunInput {
  question: string;
  documentTitle: string;
  block: DocumentAst["blocks"][number];
  /**
   * P1.2-D2: accepted attachments of this turn. `ink` is the immutable vector
   * snapshot (delivered inside the text payload — bounded JSON), `image` is
   * the derived crop delivered as a native Pi image content block.
   */
  ink?: unknown;
  image?: { dataBase64: string; mimeType: string } | null;
  /**
   * P1.2-D2 follow-up turns: validated excerpts of additional selected blocks
   * (resolved server-side from the same immutable revision), so a multimodal
   * follow-up carries meaningful semantic context beyond the primary anchor.
   */
  contextBlocks?: { id: string; excerpt: string }[];
}

/**
 * Builds the durable submission content for one ask turn. With an image
 * attachment the content is the native Pi multimodal shape
 * `[{type:"text",…},{type:"image",…}]` (never serialized into the text);
 * without one it stays the plain JSON string used since P1.2-A.
 */
function askContent(
  input: AskRunInput,
  textPart: string,
  model: { input: readonly string[] },
): string | (TextContent | ImageContent)[] {
  if (!input.image) return textPart;
  if (!model.input.includes("image")) {
    // Fail closed: never let an image silently reach a text-only model.
    throw new ProviderCallError(
      "VISION_NOT_SUPPORTED",
      "The routed model does not support image input.",
    );
  }
  return [
    { type: "text", text: textPart },
    {
      type: "image",
      data: input.image.dataBase64,
      mimeType: input.image.mimeType,
    },
  ];
}

/** The text part of an ask turn: question + resolved block (+ ink snapshot). */
function askTextPart(input: AskRunInput): string {
  return JSON.stringify({
    question: input.question,
    documentTitle: input.documentTitle,
    block: input.block,
    ...(input.ink === undefined ? {} : { ink: input.ink }),
  });
}

/**
 * The text part of a follow-up conversation turn. Plain legacy follow-ups
 * (no attachments) keep the exact historical shape — the bare question string;
 * the transcript already carries the anchor. A turn with attachments must not
 * silently drop them: it carries the new immutable vector snapshot (and the
 * validated excerpts of any additional selected blocks) in ITS OWN new user
 * message, alongside the image content block added by askContent.
 */
function followUpTextPart(input: AskRunInput): string {
  if (input.ink == null && !input.image) return input.question;
  return JSON.stringify({
    question: input.question,
    ...(input.ink == null ? {} : { ink: input.ink }),
    ...(input.contextBlocks && input.contextBlocks.length > 0
      ? { contextBlocks: input.contextBlocks }
      : {}),
  });
}

/**
 * One turn of a persistent tutor conversation (P1.2-B). The SQLite database
 * is per conversation (`<conversationId>.sqlite`): the root conversation is
 * created with the margin-tutor instructions on the first turn and resumed
 * on every later turn, so the provider sees the full committed transcript
 * without the server reconstructing the prompt. `runId` is the submission
 * request id, so pg-boss redelivery after a worker crash reattaches to the
 * same submission instead of duplicating it.
 *
 * Consistency with authoritative PostgreSQL (review P1.2-B #1/#2): before
 * submitting, the worker-passed `committedAnswers` (answer rows in
 * app.tutor_messages) is verified against the model-visible transcript —
 * every committed answer must have exactly one assistant message and every
 * assistant message exactly one user message. A durably completed turn whose
 * SQL success never happened (crash between Pi commit and the PG fence) is
 * recovered natively via `submissionByRequest` without a new provider call.
 * When no safe recovery exists, the turn throws SESSION_INCONSISTENT and the
 * conversation becomes read-only; a persisted agent model that no longer
 * matches the current route throws SESSION_MODEL_MISMATCH.
 */
async function nativeLineageAssistantCount(
  storage: Awaited<ReturnType<typeof openNodeSqliteStorage>>,
  conversationId: Conversation["id"],
  runIds: readonly string[],
  context: Context,
): Promise<number | null> {
  const submissions = await Promise.all(
    runIds.map((id) =>
      storage.submissionByRequest(conversationId, id, context),
    ),
  );
  if (
    submissions.some(
      (submission) =>
        submission?.type !== "input" ||
        (submission.status !== "done" && submission.status !== "placed") ||
        submission.entry === undefined,
    )
  ) {
    return null;
  }

  const entries: { id: string; assistant: number; user: number }[] = [];
  let cursor: Awaited<ReturnType<typeof storage.scanEntries>>["next"];
  do {
    const page = await storage.scanEntries(
      { conversationId, order: "ascending" },
      1_000,
      cursor,
      context,
    );
    for (const record of page.items) {
      entries.push({
        id: String(record.id),
        assistant:
          record.model?.filter((message) => message.role === "assistant")
            .length ?? 0,
        user:
          record.model?.filter((message) => message.role === "user").length ??
          0,
      });
    }
    cursor = page.next;
  } while (cursor !== undefined);

  const expected = submissions.map((submission) => {
    if (!submission || submission.type !== "input") return null;
    const start = entries.findIndex(
      (entry) => entry.id === String(submission.entry),
    );
    const end =
      submission.status === "done"
        ? entries.findIndex((entry) => entry.id === String(submission.answer))
        : entries.length - 1;
    return start >= 0 && end >= start ? { start, end } : null;
  });
  if (expected.some((range) => range === null)) return null;
  const ranges = expected as { start: number; end: number }[];
  ranges.sort((left, right) => left.start - right.start);
  let assistant = 0;
  let users = 0;
  let previousEnd = -1;
  for (const range of ranges) {
    if (range.start <= previousEnd) return null;
    for (let index = range.start; index <= range.end; index += 1) {
      assistant += entries[index]?.assistant ?? 0;
      users += entries[index]?.user ?? 0;
    }
    previousEnd = range.end;
  }
  if (
    users !== runIds.length ||
    assistant !== entries.reduce((sum, entry) => sum + entry.assistant, 0)
  ) {
    return null;
  }
  return assistant;
}

export async function runDurableConversationTurn(
  ref: DiagnosticModelRef,
  runId: string,
  databasePath: string,
  input: AskRunInput & {
    committedAnswers: number;
    committedRunIds?: readonly string[];
  },
  signal: AbortSignal,
  personal?: PersonalContextInput,
): Promise<DiagnosticOutcome> {
  await mkdir(dirname(databasePath), { recursive: true, mode: 0o700 });
  const skill = await readTaskSkill("contextual_ask");
  // P2.0-D1: with an admitted personal-context binding, the effective
  // instructions are the composed invariant + skill + SOUL.md + USER.md
  // layers; without one (legacy run), exactly the skill as before.
  const instructions = personal
    ? composePersonalizedInstructions({
        skill,
        user: personal.user,
        soul: personal.soul,
      })
    : skill;
  // The instruction-contract check runs only before a NEW submission (see
  // reconcileInstructions); it is computed from the same skill source used
  // for composition.
  const contract: InstructionContractCheck | undefined = personal
    ? {
        accepted: personal.instructionsSha256,
        current: instructionContractSha256(skill),
      }
    : undefined;
  const workspace = workspaceAgentConfiguration(personal);
  if (personal?.workspaceReadSha256 !== undefined && contract !== undefined) {
    contract.acceptedWorkspaceRead = personal.workspaceReadSha256;
    contract.currentWorkspaceRead = workspaceReadCapabilitySha256;
  }
  const taskExtensions = [
    marginTutor,
    ...(workspace.extension === undefined ? [] : [workspace.extension]),
  ];
  const { models, model } = diagnosticModel(ref);
  const registry = createRegistry();
  registry.install(marginTutor);
  if (workspace.extension) registry.install(workspace.extension);
  const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
  // The storage handle is kept for native submission/entry lookups by exact
  // request id and answer entry id (single-writer: no concurrent harness).
  const storage = await openNodeSqliteStorage(databasePath);
  const harness = await Harness.open(
    storage,
    {
      models,
      registry,
      settings: {
        afterFailedRun: "withdraw",
        retry: { enabled: true, maxRetries: 1, baseDelayMs: 1000 },
        restartLimit: 2,
        stream: { maxRetries: 0, timeoutMs: ref.timeoutMs, transport: "sse" },
      },
    },
    context,
  );
  try {
    // root() creates the conversation with the agent config when absent and
    // returns the existing one untouched otherwise (verified in pi-durable
    // 1.8.0 harness.js #create), which is exactly the resume semantics needed.
    const conversation = await harness.root(context, {
      agent: {
        model: { provider: model.provider, modelId: model.id },
        extensions: taskExtensions,
        instructions,
        ...(workspace.maxTurns === undefined
          ? {}
          : { maxTurns: workspace.maxTurns }),
      },
    });
    const inconsistent = (): ProviderCallError =>
      new ProviderCallError(
        "SESSION_INCONSISTENT",
        "The durable session does not match the committed conversation turns.",
      );
    // Extract the answer that belongs to one specific submission's answer
    // entry — never an arbitrary last assistant message.
    const extractFromEntry = async (answerId: unknown) => {
      const record = await storage.entry(answerId as never, context);
      const message = record?.entry.model?.find((m) => m.role === "assistant");
      if (!message) throw new Error("INVALID_OUTPUT");
      const outcome = diagnosticAnswer(message as AssistantMessage);
      if (!outcome.text || outcome.text.length > 12_000) {
        throw new Error("INVALID_OUTPUT");
      }
      return outcome;
    };

    // Session lineage is verified against the committed PostgreSQL answers
    // (worker-passed `committedAnswers`) AND the exact native submission with
    // requestId === runId. Message counts or question text alone never
    // establish run identity — two turns may carry identical question text.
    const view = await conversation.context(context);
    const userCount = view.messages.filter((m) => m.role === "user").length;
    const assistantCount = view.messages.filter(
      (m) => m.role === "assistant",
    ).length;
    const committed = input.committedAnswers;
    const prior = await storage.submissionByRequest(
      conversation.id,
      runId,
      context,
    );
    const committedAssistantCount = input.committedRunIds
      ? await nativeLineageAssistantCount(
          storage,
          conversation.id,
          input.committedRunIds,
          context,
        )
      : committed;
    const activeAssistantCount =
      input.committedRunIds &&
      prior?.type === "input" &&
      (prior.status === "done" || prior.status === "placed")
        ? await nativeLineageAssistantCount(
            storage,
            conversation.id,
            [...input.committedRunIds, runId],
            context,
          )
        : prior?.type === "input" && prior.status === "done"
          ? committed + 1
          : committed;
    const fresh =
      committedAssistantCount !== null &&
      userCount === committed &&
      assistantCount === committedAssistantCount;
    const placedShape =
      userCount === committed + 1 &&
      (input.committedRunIds === undefined
        ? assistantCount === committed
        : activeAssistantCount !== null);
    const recoveredShape =
      userCount === committed + 1 &&
      (input.committedRunIds === undefined
        ? assistantCount === committed + 1
        : prior?.type === "input" &&
          prior.status === "done" &&
          activeAssistantCount !== null);

    // The first turn (no committed answers yet) always carries the authorized
    // anchor as its opening message: an empty session is (re)initialized from
    // it, and a session whose first turn was cancelled before execution is too.
    // Later turns send the plain question when they carry no attachments (the
    // transcript already carries the anchor); a multimodal follow-up instead
    // sends its own question + newly attached vector context in the new user
    // message — never relying on the previous turn's image being replayed.
    const firstTurn = committed === 0;
    if (!firstTurn) {
      // Route/model compatibility: the persisted agent model must match the
      // currently routed model, otherwise continuation is refused rather than
      // silently re-routed.
      const agent = await conversation.agent(context);
      if (
        !agent.model ||
        agent.model.provider !== model.provider ||
        agent.model.modelId !== model.id
      ) {
        throw new ProviderCallError(
          "SESSION_MODEL_MISMATCH",
          "The conversation was created with a different model route.",
        );
      }
    }

    // Single-writer contract: turn admission locks the conversation row FOR
    // UPDATE and refuses a second active run (CONVERSATION_BUSY), so at most
    // one worker executes this conversation at a time.
    if (prior?.type === "input" && prior.status === "done") {
      // Native recovery: this exact runId already completed in the durable
      // session. Replay its recorded answer — no new provider call, no new
      // submission. Two durable sub-boundaries are distinguished: the answer
      // entry already committed (recoveredShape) vs. a crash between
      // submission settlement and the entry commit (placedShape) — there
      // the recorded answer entry is committed now (re-committing an already
      // committed entry is a safe no-op).
      if (!recoveredShape && !placedShape) throw inconsistent();
      await conversation.commit(
        (tx) => tx.entry(AssistantEntry, prior.answer),
        context,
      );
      return extractFromEntry(prior.answer);
    }
    if (prior) {
      // A placed/queued submission from a crashed worker: the reopened
      // harness resumes its run and the exact request id reacquires it.
      if (!placedShape) throw inconsistent();
      const submission = await harness.submission(prior.id, context);
      if (!submission) throw inconsistent();
      const settled = await submission.wait(context);
      if (settled.status !== "done" || settled.type !== "input") {
        throw new ProviderCallError(
          "PROVIDER_ERROR",
          "The conversation turn failed.",
        );
      }
      await conversation.commit(
        (tx) => tx.entry(AssistantEntry, settled.answer),
        context,
      );
      return extractFromEntry(settled.answer);
    }
    // No prior submission for this runId: only a fresh lineage may submit a
    // new request. A non-fresh transcript without this run's submission is a
    // divergent session (e.g. another turn completed durably but was
    // cancelled in PG) — fail closed, never submit on it.
    if (!fresh) throw inconsistent();
    // P2.0-D1: reconcile the native configuration with the admitted context
    // (no-op when a submission already exists, when the root was just created
    // with these instructions, or when memory is unchanged since the last
    // turn) before placing the submission. For personalized runs the
    // accepted instruction-contract fingerprint is validated first — but only
    // when no submission exists yet.
    await reconcileInstructions(
      conversation,
      storage,
      runId,
      instructions,
      contract,
      taskExtensions,
      workspace.maxTurns,
      context,
    );
    const settled = await conversation
      .submit(
        {
          type: "input",
          content: askContent(
            input,
            firstTurn ? askTextPart(input) : followUpTextPart(input),
            model,
          ),
          requestId: runId,
          // Turns are serialized at admission; a busy conversation here means
          // a stale/duplicate dispatch, which must fail rather than queue.
          whenBusy: "reject",
        },
        context,
      )
      .then((submission) => submission.wait(context));
    if (settled.status !== "done" || settled.type !== "input") {
      throw new ProviderCallError(
        "PROVIDER_ERROR",
        "The conversation turn failed.",
      );
    }
    await conversation.commit(
      (tx) => tx.entry(AssistantEntry, settled.answer),
      context,
    );
    return extractFromEntry(settled.answer);
  } catch (error) {
    if (signal.aborted) {
      throw new ProviderCallError(
        "REQUEST_ABORTED",
        "The conversation turn was interrupted.",
      );
    }
    throw error;
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
}

export async function runDurableDiagnostic(
  ref: DiagnosticModelRef,
  runId: string,
  databasePath: string,
  signal: AbortSignal,
): Promise<DiagnosticOutcome> {
  await mkdir(dirname(databasePath), { recursive: true, mode: 0o700 });
  const { models, model } = diagnosticModel(ref);
  const registry = createRegistry();
  registry.install(diagnostic);
  const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
  const harness = await Harness.open(
    await openNodeSqliteStorage(databasePath),
    {
      models,
      registry,
      settings: {
        afterFailedRun: "withdraw",
        retry: { enabled: true, maxRetries: 1, baseDelayMs: 1000 },
        restartLimit: 2,
        stream: { maxRetries: 0, timeoutMs: ref.timeoutMs, transport: "sse" },
      },
    },
    context,
  );
  try {
    const root = await harness.root(context, {
      agent: {
        model: { provider: model.provider, modelId: model.id },
        extensions: [diagnostic],
        instructions: DIAGNOSTIC_SYSTEM_PROMPT,
      },
    });
    const submission = await root.submit(
      {
        type: "input",
        content: "Reply with READY and call diagnostic_acknowledgement once.",
        requestId: runId,
      },
      context,
    );
    const settled = await submission.wait(context);
    if (settled.status !== "done" || settled.type !== "input") {
      throw new ProviderCallError(
        "PROVIDER_ERROR",
        "The diagnostic provider request failed.",
      );
    }
    const answer = await root.commit(
      (tx) => tx.entry(AssistantEntry, settled.answer),
      context,
    );
    const message = answer?.model?.find((entry) => entry.role === "assistant");
    if (!message || message.role !== "assistant") {
      throw new Error("INVALID_OUTPUT");
    }
    const outcome = diagnosticAnswer(message);
    if (!outcome.text || outcome.text.length > 12_000) {
      throw new Error("INVALID_OUTPUT");
    }
    return outcome;
  } catch (error) {
    if (signal.aborted) {
      throw new ProviderCallError(
        "REQUEST_ABORTED",
        "The diagnostic run was interrupted.",
      );
    }
    throw error;
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
}

export async function runDurableDocument(
  ref: DiagnosticModelRef,
  runId: string,
  databasePath: string,
  prompt: string,
  signal: AbortSignal,
  personal?: PersonalContextInput,
): Promise<DiagnosticOutcome & { document: GeneratedDocument }> {
  await mkdir(dirname(databasePath), { recursive: true, mode: 0o700 });
  const skill = await readTaskSkill("document_generation");
  const instructions = personal
    ? composePersonalizedInstructions({
        skill,
        user: personal.user,
        soul: personal.soul,
      })
    : skill;
  const contract: InstructionContractCheck | undefined = personal
    ? {
        accepted: personal.instructionsSha256,
        current: instructionContractSha256(skill),
      }
    : undefined;
  const workspace = workspaceAgentConfiguration(personal);
  if (personal?.workspaceReadSha256 !== undefined && contract !== undefined) {
    contract.acceptedWorkspaceRead = personal.workspaceReadSha256;
    contract.currentWorkspaceRead = workspaceReadCapabilitySha256;
  }
  const taskExtensions = [
    documentAuthor,
    ...(workspace.extension === undefined ? [] : [workspace.extension]),
  ];
  const { models, model } = diagnosticModel(ref);
  const registry = createRegistry();
  registry.install(documentAuthor);
  if (workspace.extension) registry.install(workspace.extension);
  const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
  const storage = await openNodeSqliteStorage(databasePath);
  const harness = await Harness.open(
    storage,
    {
      models,
      registry,
      settings: {
        afterFailedRun: "withdraw",
        retry: { enabled: true, maxRetries: 1, baseDelayMs: 1000 },
        restartLimit: 2,
        stream: { maxRetries: 0, timeoutMs: ref.timeoutMs, transport: "sse" },
      },
    },
    context,
  );
  try {
    const root = await harness.root(context, {
      agent: {
        model: { provider: model.provider, modelId: model.id },
        extensions: taskExtensions,
        instructions,
        ...(workspace.maxTurns === undefined
          ? {}
          : { maxTurns: workspace.maxTurns }),
      },
    });
    await reconcileInstructions(
      root,
      storage,
      runId,
      instructions,
      contract,
      taskExtensions,
      workspace.maxTurns,
      context,
    );
    const settled = await root
      .submit(
        {
          type: "input",
          content:
            "Learner's requested learning goal: " +
            prompt +
            "\nReturn only the JSON object described in your instructions.",
          requestId: runId,
        },
        context,
      )
      .then((submission) => submission.wait(context));
    if (settled.status !== "done" || settled.type !== "input") {
      throw new ProviderCallError(
        "PROVIDER_ERROR",
        "The document provider request failed.",
      );
    }
    const answer = await root.commit(
      (tx) => tx.entry(AssistantEntry, settled.answer),
      context,
    );
    const message = answer?.model?.find((entry) => entry.role === "assistant");
    if (!message || message.role !== "assistant")
      throw new Error("INVALID_OUTPUT");
    let value: unknown;
    try {
      value = JSON.parse(diagnosticAnswer(message).text);
    } catch {
      throw new Error("INVALID_OUTPUT");
    }
    const result = generatedDocumentSchema.safeParse(value);
    if (!result.success) throw new Error("INVALID_OUTPUT");
    return { document: result.data, ...diagnosticAnswer(message) };
  } catch (error) {
    if (signal.aborted) {
      throw new ProviderCallError(
        "REQUEST_ABORTED",
        "The document run was interrupted.",
      );
    }
    throw error;
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
}

/**
 * Contextual Ask (P1.2-A): one learner question against one selected semantic
 * block. The block content is resolved server-side from the immutable
 * revision by the caller; this function only renders the durable request.
 * The answer is plain text (LaTeX math allowed) validated against the shared
 * 12k result bound, same as the diagnostic outcome.
 */
export async function runDurableAsk(
  ref: DiagnosticModelRef,
  runId: string,
  databasePath: string,
  input: AskRunInput,
  signal: AbortSignal,
  personal?: PersonalContextInput,
): Promise<DiagnosticOutcome> {
  await mkdir(dirname(databasePath), { recursive: true, mode: 0o700 });
  const skill = await readTaskSkill("contextual_ask");
  const instructions = personal
    ? composePersonalizedInstructions({
        skill,
        user: personal.user,
        soul: personal.soul,
      })
    : skill;
  const contract: InstructionContractCheck | undefined = personal
    ? {
        accepted: personal.instructionsSha256,
        current: instructionContractSha256(skill),
      }
    : undefined;
  const workspace = workspaceAgentConfiguration(personal);
  if (personal?.workspaceReadSha256 !== undefined && contract !== undefined) {
    contract.acceptedWorkspaceRead = personal.workspaceReadSha256;
    contract.currentWorkspaceRead = workspaceReadCapabilitySha256;
  }
  const taskExtensions = [
    marginTutor,
    ...(workspace.extension === undefined ? [] : [workspace.extension]),
  ];
  const { models, model } = diagnosticModel(ref);
  const registry = createRegistry();
  registry.install(marginTutor);
  if (workspace.extension) registry.install(workspace.extension);
  const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
  const storage = await openNodeSqliteStorage(databasePath);
  const harness = await Harness.open(
    storage,
    {
      models,
      registry,
      settings: {
        afterFailedRun: "withdraw",
        retry: { enabled: true, maxRetries: 1, baseDelayMs: 1000 },
        restartLimit: 2,
        stream: { maxRetries: 0, timeoutMs: ref.timeoutMs, transport: "sse" },
      },
    },
    context,
  );
  try {
    const root = await harness.root(context, {
      agent: {
        model: { provider: model.provider, modelId: model.id },
        extensions: taskExtensions,
        instructions,
        ...(workspace.maxTurns === undefined
          ? {}
          : { maxTurns: workspace.maxTurns }),
      },
    });
    await reconcileInstructions(
      root,
      storage,
      runId,
      instructions,
      contract,
      taskExtensions,
      workspace.maxTurns,
      context,
    );
    const settled = await root
      .submit(
        {
          type: "input",
          content: askContent(input, askTextPart(input), model),
          requestId: runId,
        },
        context,
      )
      .then((submission) => submission.wait(context));
    if (settled.status !== "done" || settled.type !== "input") {
      throw new ProviderCallError(
        "PROVIDER_ERROR",
        "The ask provider request failed.",
      );
    }
    const answer = await root.commit(
      (tx) => tx.entry(AssistantEntry, settled.answer),
      context,
    );
    const message = answer?.model?.find((entry) => entry.role === "assistant");
    if (!message || message.role !== "assistant")
      throw new Error("INVALID_OUTPUT");
    const outcome = diagnosticAnswer(message);
    if (!outcome.text || outcome.text.length > 12_000) {
      throw new Error("INVALID_OUTPUT");
    }
    return outcome;
  } catch (error) {
    if (signal.aborted) {
      throw new ProviderCallError(
        "REQUEST_ABORTED",
        "The ask run was interrupted.",
      );
    }
    throw error;
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
}
