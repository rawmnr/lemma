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
  LiveDoc,
  SystemEntry,
  ToolResultEntry,
  UserEntry,
  createRegistry,
  defineExtension,
  defineTool,
  type Conversation,
  type EntryId,
  type Extension,
  type SubmissionRecord,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
  createWorkspaceReadExtension,
  workspaceReadCapabilitySha256,
  WORKSPACE_READ_EXECUTION_BUDGET,
  type WorkspaceReadExtensionInput,
} from "../agent-read/workspace-read.js";
import {
  createWorkspaceMutationExtension,
  workspaceMutationCapabilitySha256,
  type WorkspaceMutationControl,
} from "../agent-read/workspace-mutation.js";
import {
  codePointLength,
  generatedDocumentSchema,
  MAX_LEARNER_ANSWER_LENGTH,
  MAX_INTERNAL_RUN_RESULT_LENGTH,
  type DocumentAst,
  type GeneratedDocument,
} from "@lemma/contracts";
import {
  ProviderCallError,
  OUTPUT_LIMIT_EXCEEDED_SENTINEL,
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
  type ConversationIntent,
} from "./instructions.js";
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
  /** Present only on mutation-binding-v4 runs (P2.0-D3). */
  workspaceMutationSha256?: string;
  workspaceMutation?: { control: WorkspaceMutationControl };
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
  acceptedWorkspaceMutation?: string;
  currentWorkspaceMutation?: string;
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
  if (
    contract?.acceptedWorkspaceMutation !== undefined &&
    contract.acceptedWorkspaceMutation !== contract.currentWorkspaceMutation
  ) {
    throw new ProviderCallError(
      "CAPABILITY_CONTRACT_MISMATCH",
      "The admitted workspace-mutation capability contract is no longer available.",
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
  mutationExtension: Extension | undefined;
  maxTurns: number | undefined;
} {
  if (personal?.workspaceReadSha256 === undefined) {
    return {
      extension: undefined,
      mutationExtension: undefined,
      maxTurns: undefined,
    };
  }
  if (personal.workspaceRead === undefined) {
    throw new ProviderCallError(
      "CAPABILITY_CONTRACT_MISMATCH",
      "The admitted workspace-read capability contract is no longer available.",
    );
  }
  // P2.0-D3: only a v4 binding carries the mutation fingerprint; the worker
  // only sets workspaceMutation when the admitted fingerprint matched, so a
  // read-only (v3) run never receives the proposal tool.
  const mutationExtension =
    personal.workspaceMutationSha256 === undefined ||
    personal.workspaceMutation === undefined
      ? undefined
      : createWorkspaceMutationExtension(personal.workspaceMutation);
  return {
    extension: createWorkspaceReadExtension(personal.workspaceRead),
    mutationExtension,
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

/** P2.0-D4: the deferred reflection task extension (tools come from the read/mutation extensions). */
const workspaceReflection = defineExtension({
  name: "lemma_workspace_reflection",
  tools: [],
});

/** Contextual Ask input: the learner's question plus the one selected block. */
export interface AskRunInput {
  question: string;
  /**
   * P2.0-E: null on global conversation turns (onboarding/learning), which
   * have no document anchor; the first turn then carries only the question
   * plus the conversation intent.
   */
  documentTitle?: string | null | undefined;
  block?: DocumentAst["blocks"][number] | null | undefined;
  /** P2.0-E: the intent of a global conversation turn. */
  intent?: ConversationIntent | undefined;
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
  // P2.0-E: a global conversation turn has no block; its first message names
  // the conversation kind and intent so the task skill knows its context.
  if (input.block == null) {
    return JSON.stringify({
      question: input.question,
      conversation: { kind: "global", intent: input.intent ?? null },
    });
  }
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

type NativeStorage = Awaited<ReturnType<typeof openNodeSqliteStorage>>;
type NativeInput = Extract<SubmissionRecord, { type: "input" }>;
type NativeAnswer = Extract<NativeInput, { status: "done" }>;
type CommittedAnswer = { runId: string; text: string };
// Retain this native marker value so existing durable conversations can be resumed.
const CANCELLED_TURN_WITHDRAWAL_KIND = "lemma.cancelled-turn-withdrawal";

export class DurableOutputValidationError extends Error {
  constructor(
    public readonly code:
      "INVALID_OUTPUT" | "OUTPUT_TOO_LARGE" | "OUTPUT_TRUNCATED",
    public readonly outcome: DiagnosticOutcome,
  ) {
    super(code);
    this.name = "DurableOutputValidationError";
  }
}

function sessionInconsistent(): ProviderCallError {
  return new ProviderCallError(
    "SESSION_INCONSISTENT",
    "The durable session does not match the committed conversation turns.",
  );
}

function terminalAssistant(message: AssistantMessage): boolean {
  return (
    message.stopReason !== "error" &&
    message.stopReason !== "aborted" &&
    !message.content.some(({ type }) => type === "toolCall")
  );
}

async function nativeLineageMatches(
  storage: NativeStorage,
  conversation: Conversation,
  committed: readonly CommittedAnswer[],
  current: SubmissionRecord | undefined,
  withdrawnEntries: ReadonlySet<EntryId>,
  context: Context,
): Promise<boolean> {
  const ranges: { entry: EntryId; answer?: EntryId; text?: string }[] = [];
  for (const { runId, text } of committed) {
    const historical = await storage.submissionByRequest(
      conversation.id,
      runId,
      context,
    );
    if (historical?.type !== "input" || historical.status !== "done")
      return false;
    ranges.push({ entry: historical.entry, answer: historical.answer, text });
  }
  if (current !== undefined) {
    if (
      current.type !== "input" ||
      (current.status !== "queued" &&
        current.status !== "placed" &&
        current.status !== "done")
    )
      return false;
    if (current.status === "placed" || current.status === "done") {
      ranges.push(
        current.status === "done"
          ? { entry: current.entry, answer: current.answer }
          : { entry: current.entry },
      );
    }
  }

  const view = await conversation.context(context);
  if (view.head !== undefined) return false;
  let index = 0;
  let placed = false;
  for (const entry of view.entries) {
    if (withdrawnEntries.has(entry.id)) continue;
    if (entry.kind === CANCELLED_TURN_WITHDRAWAL_KIND) {
      const edits = entry.edits ?? [];
      if (
        entry.model !== undefined ||
        edits.some(
          (edit) =>
            edit.action !== "omit" || !withdrawnEntries.has(edit.target),
        ) ||
        new Set(edits.map(({ target }) => target)).size !== edits.length
      )
        return false;
      continue;
    }
    const messages = entry.model;
    if (entry.edits?.length) return false;
    if (!messages?.length || SystemEntry.is(entry)) continue;
    const message = messages[0];
    const range = ranges[index];
    if (!range || messages.length !== 1 || !message) return false;
    if (!placed) {
      if (
        entry.id !== range.entry ||
        !UserEntry.is(entry) ||
        message.role !== "user"
      )
        return false;
      placed = true;
    } else if (AssistantEntry.is(entry) && message.role === "assistant") {
      const terminal = terminalAssistant(message);
      if (entry.id === range.answer) {
        if (
          !terminal ||
          (range.text !== undefined &&
            diagnosticAnswer(message).text.trim() !== range.text)
        )
          return false;
        placed = false;
        index += 1;
      } else if (terminal) {
        return false;
      }
    } else if (!ToolResultEntry.is(entry) || message.role !== "toolResult") {
      return false;
    }
  }
  return current?.status === "placed"
    ? placed && index === ranges.length - 1
    : !placed && index === ranges.length;
}

async function withdrawUncommittedTurns(
  storage: NativeStorage,
  harness: Harness,
  conversation: Conversation,
  committedAnswers: readonly CommittedAnswer[],
  current: SubmissionRecord | undefined,
  withdrawnRunIds: readonly string[],
  context: Context,
): Promise<ReadonlySet<EntryId>> {
  if (withdrawnRunIds.length === 0) return new Set();
  const submissions: Extract<SubmissionRecord, { type: "input" }>[] = [];
  const committedInputs = new Set<EntryId>();
  for (const { runId } of committedAnswers) {
    const submission = await storage.submissionByRequest(
      conversation.id,
      runId,
      context,
    );
    if (submission?.type !== "input" || submission.status !== "done")
      throw sessionInconsistent();
    committedInputs.add(submission.entry);
  }
  if (
    current?.type === "input" &&
    (current.status === "placed" || current.status === "done")
  )
    committedInputs.add(current.entry);
  for (const runId of withdrawnRunIds) {
    const submission = await storage.submissionByRequest(
      conversation.id,
      runId,
      context,
    );
    if (!submission) continue;
    if (submission.type !== "input") throw sessionInconsistent();
    if (submission.status === "queued") {
      const queuedSubmission = await harness.submission(submission.id, context);
      if (!queuedSubmission) throw sessionInconsistent();
      await queuedSubmission.abort(context);
    } else if (submission.status === "placed") {
      await conversation.abort(context);
    }
    const settled = await storage.submission(submission.id, context);
    if (
      settled?.type !== "input" ||
      (settled.status !== "unanswered" && settled.status !== "done")
    )
      throw sessionInconsistent();
    submissions.push(settled);
  }
  const view = await conversation.context(context);
  const first = submissions.find(({ entry }) => entry !== undefined)?.entry;
  if (first === undefined) {
    if (
      view.entries.some(
        (entry) => entry.kind === CANCELLED_TURN_WITHDRAWAL_KIND,
      )
    )
      throw sessionInconsistent();
    return new Set();
  }
  const start = view.entries.findIndex(({ id }) => id === first);
  if (start < 0) throw sessionInconsistent();
  const withdrawnEntries = new Set(
    submissions.flatMap(({ entry }) => (entry === undefined ? [] : [entry])),
  );
  const withdrawnAnswers = new Set(
    submissions.flatMap((submission) =>
      submission.status === "done" ? [submission.answer] : [],
    ),
  );
  const tail = view.entries.slice(start);
  const targets = new Set<EntryId>();
  const markers = [];
  let inWithdrawnTurn = false;
  for (const entry of tail) {
    if (entry.kind === CANCELLED_TURN_WITHDRAWAL_KIND) {
      markers.push(entry);
      continue;
    }
    if (SystemEntry.is(entry)) continue;
    if (entry.edits?.length) throw sessionInconsistent();
    if (UserEntry.is(entry)) {
      if (withdrawnEntries.has(entry.id)) {
        inWithdrawnTurn = true;
        targets.add(entry.id);
        continue;
      }
      if (committedInputs.has(entry.id)) {
        inWithdrawnTurn = false;
        continue;
      }
      throw sessionInconsistent();
    }
    if (!AssistantEntry.is(entry) && !ToolResultEntry.is(entry))
      throw sessionInconsistent();
    if (!inWithdrawnTurn) continue;
    if (withdrawnAnswers.has(entry.id)) {
      const message = entry.model?.[0];
      if (
        !AssistantEntry.is(entry) ||
        message?.role !== "assistant" ||
        !terminalAssistant(message)
      )
        throw sessionInconsistent();
    }
    targets.add(entry.id);
  }
  const edits = markers.flatMap((entry) => entry.edits ?? []);
  const edited = new Set(edits.map(({ target }) => target));
  if (
    edits.some((edit) => edit.action !== "omit") ||
    edits.length !== edited.size ||
    [...edited].some((id) => !targets.has(id))
  )
    throw sessionInconsistent();
  const missing = [...targets].filter((id) => !edited.has(id));
  if (missing.length > 0) {
    await conversation.commit(
      (tx) =>
        tx.appendEntry(conversation.id, {
          kind: CANCELLED_TURN_WITHDRAWAL_KIND,
          edits: missing.map((target) => ({ target, action: "omit" })),
        }),
      context,
    );
  }
  return targets;
}

async function withdrawnNativeTargets(
  storage: NativeStorage,
  conversation: Conversation,
  submissions: readonly Extract<SubmissionRecord, { type: "input" }>[],
  context: Context,
): Promise<ReadonlySet<EntryId>> {
  const view = await conversation.context(context);
  const targets = new Set<EntryId>();
  for (const submission of submissions) {
    if (submission.entry === undefined) continue;
    const start = view.entries.findIndex(({ id }) => id === submission.entry);
    const input = view.entries[start];
    if (
      start < 0 ||
      !UserEntry.is(input) ||
      input.conversationId !== conversation.id ||
      input.edits?.length ||
      input.model?.length !== 1 ||
      input.model[0]?.role !== "user"
    )
      throw sessionInconsistent();
    targets.add(input.id);
    let foundAnswer = false;
    for (const entry of view.entries.slice(start + 1)) {
      if (UserEntry.is(entry)) break;
      if (
        entry.kind === CANCELLED_TURN_WITHDRAWAL_KIND ||
        SystemEntry.is(entry)
      )
        continue;
      if (
        entry.conversationId !== conversation.id ||
        entry.edits?.length ||
        (!AssistantEntry.is(entry) && !ToolResultEntry.is(entry))
      )
        throw sessionInconsistent();
      const message = entry.model?.[0];
      if (AssistantEntry.is(entry)) {
        if (!message || message.role !== "assistant")
          throw sessionInconsistent();
        if (submission.status === "done" && entry.id === submission.answer) {
          if (!terminalAssistant(message) || foundAnswer)
            throw sessionInconsistent();
          foundAnswer = true;
        } else if (terminalAssistant(message)) {
          throw sessionInconsistent();
        }
      } else if (!message || message.role !== "toolResult") {
        throw sessionInconsistent();
      }
      targets.add(entry.id);
    }
    if (submission.status === "done" && !foundAnswer)
      throw sessionInconsistent();
    if (
      submission.status !== "done" &&
      submission.status !== "placed" &&
      submission.status !== "unanswered"
    )
      throw sessionInconsistent();
    if (submission.status === "done") {
      const answer = (await storage.entry(submission.answer, context))?.entry;
      const message = answer?.model?.[0];
      if (
        !AssistantEntry.is(answer) ||
        answer.conversationId !== conversation.id ||
        message?.role !== "assistant" ||
        !terminalAssistant(message)
      )
        throw sessionInconsistent();
    }
  }
  return targets;
}

async function readNativeOutcome(
  storage: NativeStorage,
  conversation: Conversation,
  settled: NativeAnswer,
  aggregateUsage: boolean,
  context: Context,
): Promise<{
  outcome: DiagnosticOutcome;
  applicationOutputLimitExceeded: boolean;
}> {
  const record = (await storage.entry(settled.answer, context))?.entry;
  const message = record?.model?.[0];
  if (
    !AssistantEntry.is(record) ||
    record.conversationId !== conversation.id ||
    message?.role !== "assistant" ||
    !terminalAssistant(message)
  ) {
    throw new Error("INVALID_OUTPUT");
  }
  const outcome = diagnosticAnswer(message);
  const applicationOutputLimitExceeded =
    message.errorMessage === OUTPUT_LIMIT_EXCEEDED_SENTINEL;
  if (!aggregateUsage) return { outcome, applicationOutputLimitExceeded };

  outcome.inputTokens = null;
  outcome.outputTokens = null;
  outcome.costUsd = null;
  outcome.durationMs = 0;
  let cursor: Awaited<ReturnType<Conversation["entries"]>>["next"];
  do {
    const page = await conversation.entries(
      {
        minEntryId: settled.entry,
        maxEntryId: settled.answer,
        order: "ascending",
      },
      64,
      cursor,
      context,
    );
    for (const entry of page.items) {
      if (!AssistantEntry.is(entry)) continue;
      const response = entry.model?.[0];
      if (response?.role !== "assistant") continue;
      const { usage } = response;
      if (usage.input + usage.output + usage.cacheRead + usage.cacheWrite > 0) {
        outcome.inputTokens = (outcome.inputTokens ?? 0) + usage.input;
        outcome.outputTokens = (outcome.outputTokens ?? 0) + usage.output;
        if (usage.cost.total > 0)
          outcome.costUsd = (outcome.costUsd ?? 0) + usage.cost.total;
      }
      outcome.durationMs += response.durationMs ?? 0;
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return { outcome, applicationOutputLimitExceeded };
}

export async function runDurableConversationTurn(
  ref: DiagnosticModelRef,
  runId: string,
  databasePath: string,
  input: AskRunInput & {
    committedAnswers: readonly CommittedAnswer[];
    withdrawnRunIds?: readonly string[];
  },
  signal: AbortSignal,
  personal?: PersonalContextInput,
): Promise<DiagnosticOutcome> {
  await mkdir(dirname(databasePath), { recursive: true, mode: 0o700 });
  // P2.0-E: a global conversation turn executes with the task skill of its
  // intent (onboarding / learning companion); block turns keep margin-tutor.
  const skill = await readTaskSkill("contextual_ask", input.intent);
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
  if (
    personal?.workspaceMutationSha256 !== undefined &&
    contract !== undefined
  ) {
    contract.acceptedWorkspaceMutation = personal.workspaceMutationSha256;
    contract.currentWorkspaceMutation = workspaceMutationCapabilitySha256;
  }
  const taskExtensions = [
    marginTutor,
    ...(workspace.extension === undefined ? [] : [workspace.extension]),
    ...(workspace.mutationExtension === undefined
      ? []
      : [workspace.mutationExtension]),
  ];
  // Learner-facing path (conversation turn): the stream budget is the
  // learner answer budget in code points, enforced fail-closed by the
  // outcome checks below — never a silently truncated answer.
  const { models, model } = diagnosticModel(
    {
      ...ref,
      maxOutputChars: MAX_LEARNER_ANSWER_LENGTH,
    },
    "learner",
  );
  const registry = createRegistry();
  registry.install(marginTutor);
  if (workspace.extension) registry.install(workspace.extension);
  if (workspace.mutationExtension)
    registry.install(workspace.mutationExtension);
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
    const prior = await storage.submissionByRequest(
      conversation.id,
      runId,
      context,
    );
    if (
      prior !== undefined &&
      (prior.requestId !== runId || prior.conversationId !== conversation.id)
    )
      throw sessionInconsistent();
    const withdrawnRunIds = input.withdrawnRunIds ?? [];
    const withdrawnSubmissions = [];
    for (const withdrawnRunId of withdrawnRunIds) {
      const withdrawn = await storage.submissionByRequest(
        conversation.id,
        withdrawnRunId,
        context,
      );
      if (
        withdrawn !== undefined &&
        (withdrawn.type !== "input" ||
          withdrawn.requestId !== withdrawnRunId ||
          withdrawn.conversationId !== conversation.id)
      )
        throw sessionInconsistent();
      if (withdrawn?.type === "input") withdrawnSubmissions.push(withdrawn);
    }
    const { submissions } = await harness.inspect(context);
    const knownIds = new Set([
      ...(prior === undefined ? [] : [prior.id]),
      ...withdrawnSubmissions.map(({ id }) => id),
    ]);
    const live = (await harness.snapshot(LiveDoc, conversation.id, context))
      ?.run;
    const placed = submissions.filter(({ status }) => status === "placed");
    if (
      submissions.some((submission) => !knownIds.has(submission.id)) ||
      (placed.length === 0
        ? live !== undefined
        : placed.length !== 1 ||
          placed[0]?.type !== "input" ||
          live === undefined ||
          live.first !== placed[0].entry ||
          live.inputs.length !== 1 ||
          live.inputs[0] !== placed[0].id)
    )
      throw sessionInconsistent();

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
    for (const { runId: committedRunId, text } of input.committedAnswers) {
      const committed = await storage.submissionByRequest(
        conversation.id,
        committedRunId,
        context,
      );
      if (
        committed?.type !== "input" ||
        committed.status !== "done" ||
        committed.requestId !== committedRunId ||
        committed.conversationId !== conversation.id
      )
        throw sessionInconsistent();
      const answer = (await storage.entry(committed.answer, context))?.entry;
      const message = answer?.model?.[0];
      if (
        !AssistantEntry.is(answer) ||
        answer.conversationId !== conversation.id ||
        message?.role !== "assistant" ||
        !terminalAssistant(message) ||
        diagnosticAnswer(message).text.trim() !== text
      )
        throw sessionInconsistent();
    }

    const preflightTargets = await withdrawnNativeTargets(
      storage,
      conversation,
      withdrawnSubmissions,
      context,
    );
    if (
      !(await nativeLineageMatches(
        storage,
        conversation,
        input.committedAnswers,
        prior,
        preflightTargets,
        context,
      ))
    )
      throw sessionInconsistent();

    const firstTurn = input.committedAnswers.length === 0;
    const withdrawnEntries = await withdrawUncommittedTurns(
      storage,
      harness,
      conversation,
      input.committedAnswers,
      prior,
      withdrawnRunIds,
      context,
    );
    if (
      !(await nativeLineageMatches(
        storage,
        conversation,
        input.committedAnswers,
        prior,
        withdrawnEntries,
        context,
      ))
    ) {
      throw sessionInconsistent();
    }

    const readAnswer = async (answer: NativeAnswer) => {
      const native = await readNativeOutcome(
        storage,
        conversation,
        answer,
        workspace.extension !== undefined,
        context,
      );
      return validateLearnerOutcome(
        native.outcome,
        native.applicationOutputLimitExceeded,
      );
    };

    if (prior?.type === "input" && prior.status === "done")
      return await readAnswer(prior);
    if (prior !== undefined) {
      const submission = await harness.submission(prior.id, context);
      if (!submission) throw sessionInconsistent();
      const settled = await submission.wait(context);
      if (settled.status !== "done" || settled.type !== "input") {
        throw new ProviderCallError(
          "PROVIDER_ERROR",
          "The conversation turn failed.",
        );
      }
      return await readAnswer(settled);
    }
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
    return await readAnswer(settled);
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

function validateLearnerOutcome(
  outcome: DiagnosticOutcome,
  applicationOutputLimitExceeded: boolean,
): DiagnosticOutcome {
  if (applicationOutputLimitExceeded)
    throw new DurableOutputValidationError("OUTPUT_TOO_LARGE", outcome);
  if (outcome.stopReason === "length")
    throw new DurableOutputValidationError("OUTPUT_TRUNCATED", outcome);
  if (codePointLength(outcome.text) > MAX_LEARNER_ANSWER_LENGTH)
    throw new DurableOutputValidationError("OUTPUT_TOO_LARGE", outcome);
  if (!outcome.text.trim())
    throw new DurableOutputValidationError("INVALID_OUTPUT", outcome);
  return outcome;
}

/**
 * P2.0-D4 deferred reflection: one durable run over a bounded, server-bound
 * batch of newly committed learner interactions. The run gets its own native
 * execution database (`<runId>.sqlite`), the workspace-reflection task skill,
 * the admitted USER.md/SOUL.md context, the read tools and the single
 * validated mutation tool (v4 binding). The submission content is the
 * server-built, byte-bounded source-context envelope; everything in it is
 * untrusted data. The terminal answer is a short plain-text summary validated
 * against the same 12k bound; business mutations publish only through the
 * worker's fenced transaction.
 */
export async function runDurableReflection(
  ref: DiagnosticModelRef,
  runId: string,
  databasePath: string,
  sourceContextJson: string,
  signal: AbortSignal,
  personal?: PersonalContextInput,
): Promise<DiagnosticOutcome> {
  await mkdir(dirname(databasePath), { recursive: true, mode: 0o700 });
  const skill = await readTaskSkill("reflection");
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
  if (
    personal?.workspaceMutationSha256 !== undefined &&
    contract !== undefined
  ) {
    contract.acceptedWorkspaceMutation = personal.workspaceMutationSha256;
    contract.currentWorkspaceMutation = workspaceMutationCapabilitySha256;
  }
  const taskExtensions = [
    workspaceReflection,
    ...(workspace.extension === undefined ? [] : [workspace.extension]),
    ...(workspace.mutationExtension === undefined
      ? []
      : [workspace.mutationExtension]),
  ];
  // Internal path (reflection): the stream budget is the internal run
  // result budget in code points; its provider output ceiling remains 4096.
  const { models, model } = diagnosticModel(
    {
      ...ref,
      maxOutputChars: MAX_INTERNAL_RUN_RESULT_LENGTH,
    },
    "reflection",
  );
  const registry = createRegistry();
  registry.install(workspaceReflection);
  if (workspace.extension) registry.install(workspace.extension);
  if (workspace.mutationExtension)
    registry.install(workspace.mutationExtension);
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
          content: sourceContextJson,
          requestId: runId,
        },
        context,
      )
      .then((submission) => submission.wait(context));
    if (settled.status !== "done" || settled.type !== "input") {
      throw new ProviderCallError(
        "PROVIDER_ERROR",
        "The reflection provider request failed.",
      );
    }
    const native = await readNativeOutcome(
      storage,
      root,
      settled,
      workspace.extension !== undefined,
      context,
    );
    const { outcome } = native;
    if (
      native.applicationOutputLimitExceeded ||
      codePointLength(outcome.text) > MAX_INTERNAL_RUN_RESULT_LENGTH
    ) {
      throw new DurableOutputValidationError("OUTPUT_TOO_LARGE", outcome);
    }
    if (!outcome.text.trim())
      throw new DurableOutputValidationError("INVALID_OUTPUT", outcome);
    return outcome;
  } catch (error) {
    if (signal.aborted) {
      throw new ProviderCallError(
        "REQUEST_ABORTED",
        "The reflection run was interrupted.",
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
  // Internal path (diagnostic): the stream budget is the internal run
  // result budget in code points; its provider output ceiling remains 4096.
  const { models, model } = diagnosticModel(
    {
      ...ref,
      maxOutputChars: MAX_INTERNAL_RUN_RESULT_LENGTH,
    },
    "diagnostic",
  );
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
    if (message.errorMessage === OUTPUT_LIMIT_EXCEEDED_SENTINEL)
      throw new DurableOutputValidationError("OUTPUT_TOO_LARGE", outcome);
    if (codePointLength(outcome.text) > MAX_INTERNAL_RUN_RESULT_LENGTH)
      throw new DurableOutputValidationError("OUTPUT_TOO_LARGE", outcome);
    if (!outcome.text.trim())
      throw new DurableOutputValidationError("INVALID_OUTPUT", outcome);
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
  if (
    personal?.workspaceMutationSha256 !== undefined &&
    contract !== undefined
  ) {
    contract.acceptedWorkspaceMutation = personal.workspaceMutationSha256;
    contract.currentWorkspaceMutation = workspaceMutationCapabilitySha256;
  }
  const taskExtensions = [
    documentAuthor,
    ...(workspace.extension === undefined ? [] : [workspace.extension]),
    ...(workspace.mutationExtension === undefined
      ? []
      : [workspace.mutationExtension]),
  ];
  // Document generation retains its historical 4096-token provider cap.
  const { models, model } = diagnosticModel(ref, "document");
  const registry = createRegistry();
  registry.install(documentAuthor);
  if (workspace.extension) registry.install(workspace.extension);
  if (workspace.mutationExtension)
    registry.install(workspace.mutationExtension);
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
    const native = await readNativeOutcome(
      storage,
      root,
      settled,
      workspace.extension !== undefined,
      context,
    );
    const { outcome } = native;
    if (native.applicationOutputLimitExceeded)
      throw new DurableOutputValidationError("OUTPUT_TOO_LARGE", outcome);
    let value: unknown;
    try {
      value = JSON.parse(outcome.text);
    } catch {
      throw new DurableOutputValidationError("INVALID_OUTPUT", outcome);
    }
    const result = generatedDocumentSchema.safeParse(value);
    if (!result.success)
      throw new DurableOutputValidationError("INVALID_OUTPUT", outcome);
    return { document: result.data, ...outcome };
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
 * 65,536-code-point learner answer bound.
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
  if (
    personal?.workspaceMutationSha256 !== undefined &&
    contract !== undefined
  ) {
    contract.acceptedWorkspaceMutation = personal.workspaceMutationSha256;
    contract.currentWorkspaceMutation = workspaceMutationCapabilitySha256;
  }
  const taskExtensions = [
    marginTutor,
    ...(workspace.extension === undefined ? [] : [workspace.extension]),
    ...(workspace.mutationExtension === undefined
      ? []
      : [workspace.mutationExtension]),
  ];
  // Learner-facing path (contextual ask): the stream budget is the learner
  // answer budget in code points, enforced fail-closed by the outcome check
  // below — never a silently truncated answer.
  const { models, model } = diagnosticModel(
    {
      ...ref,
      maxOutputChars: MAX_LEARNER_ANSWER_LENGTH,
    },
    "learner",
  );
  const registry = createRegistry();
  registry.install(marginTutor);
  if (workspace.extension) registry.install(workspace.extension);
  if (workspace.mutationExtension)
    registry.install(workspace.mutationExtension);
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
    const native = await readNativeOutcome(
      storage,
      root,
      settled,
      workspace.extension !== undefined,
      context,
    );
    return validateLearnerOutcome(
      native.outcome,
      native.applicationOutputLimitExceeded,
    );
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
