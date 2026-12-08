import {
  BACKGROUND_CONTEXT,
  withAbortSignal,
} from "@earendil-works/chord/context";
import { mkdir } from "node:fs/promises";
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  AssistantEntry,
  Harness,
  createRegistry,
  defineExtension,
  defineTool,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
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
}

/**
 * One turn of a persistent tutor conversation (P1.2-B). The SQLite database
 * is per conversation (`<conversationId>.sqlite`): the root conversation is
 * created with the margin-tutor instructions on the first turn and resumed
 * on every later turn, so the provider sees the full committed transcript
 * without the server reconstructing the prompt. `runId` is the submission
 * request id, so pg-boss redelivery after a worker crash resumes the turn.
 */
export async function runDurableConversationTurn(
  ref: DiagnosticModelRef,
  runId: string,
  databasePath: string,
  input: AskRunInput & { firstTurn: boolean },
  signal: AbortSignal,
): Promise<DiagnosticOutcome> {
  await mkdir(dirname(databasePath), { recursive: true, mode: 0o700 });
  const instructions = await readFile(
    new URL("../../../../skills/margin-tutor/SKILL.md", import.meta.url),
    "utf8",
  );
  const { models, model } = diagnosticModel(ref);
  const registry = createRegistry();
  registry.install(marginTutor);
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
    // root() creates the conversation with the agent config when absent and
    // returns the existing one untouched otherwise (verified in pi-durable
    // 1.8.0 harness.js #create), which is exactly the resume semantics needed.
    const conversation = await harness.root(
      context,
      input.firstTurn
        ? {
            agent: {
              model: { provider: model.provider, modelId: model.id },
              extensions: [marginTutor],
              instructions,
            },
          }
        : undefined,
    );
    const settled = await conversation
      .submit(
        {
          type: "input",
          content: input.firstTurn
            ? JSON.stringify({
                question: input.question,
                documentTitle: input.documentTitle,
                block: input.block,
              })
            : input.question,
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
    const answer = await conversation.commit(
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
): Promise<DiagnosticOutcome & { document: GeneratedDocument }> {
  await mkdir(dirname(databasePath), { recursive: true, mode: 0o700 });
  const instructions = await readFile(
    new URL("../../../../skills/document-author/SKILL.md", import.meta.url),
    "utf8",
  );
  const { models, model } = diagnosticModel(ref);
  const registry = createRegistry();
  registry.install(documentAuthor);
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
        extensions: [documentAuthor],
        instructions,
      },
    });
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
): Promise<DiagnosticOutcome> {
  await mkdir(dirname(databasePath), { recursive: true, mode: 0o700 });
  const instructions = await readFile(
    new URL("../../../../skills/margin-tutor/SKILL.md", import.meta.url),
    "utf8",
  );
  const { models, model } = diagnosticModel(ref);
  const registry = createRegistry();
  registry.install(marginTutor);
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
        extensions: [marginTutor],
        instructions,
      },
    });
    const settled = await root
      .submit(
        {
          type: "input",
          content: JSON.stringify({
            question: input.question,
            documentTitle: input.documentTitle,
            block: input.block,
          }),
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
