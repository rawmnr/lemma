import {
  BACKGROUND_CONTEXT,
  withAbortSignal,
} from "@earendil-works/chord/context";
import { mkdir } from "node:fs/promises";
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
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
export async function runDurableConversationTurn(
  ref: DiagnosticModelRef,
  runId: string,
  databasePath: string,
  input: AskRunInput & { committedAnswers: number },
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
    const conversation = await harness.root(context, {
      agent: {
        model: { provider: model.provider, modelId: model.id },
        extensions: [marginTutor],
        instructions,
      },
    });
    const extract = (message: unknown): DiagnosticOutcome => {
      if (
        !message ||
        typeof message !== "object" ||
        (message as { role?: string }).role !== "assistant"
      )
        throw new Error("INVALID_OUTPUT");
      const outcome = diagnosticAnswer(message as AssistantMessage);
      if (!outcome.text || outcome.text.length > 12_000) {
        throw new Error("INVALID_OUTPUT");
      }
      return outcome;
    };

    // Session lineage: the model-visible transcript is verified against the
    // committed PostgreSQL answers before anything is submitted. An admitted
    // question row alone proves nothing — only committed session entries do.
    // Exactly three shapes are valid: fresh (no entry for this turn yet), a
    // placed-but-unfinished turn from a crashed worker (one extra user
    // message, resumed natively), and a durably completed turn whose SQL
    // success never happened (one extra Q&A pair, recovered natively).
    const view = await conversation.context(context);
    const userCount = view.messages.filter((m) => m.role === "user").length;
    const assistantCount = view.messages.filter(
      (m) => m.role === "assistant",
    ).length;
    const committed = input.committedAnswers;
    // The first turn (no committed answers yet) always carries the authorized
    // anchor as its opening message: an empty session is (re)initialized from
    // it, and a session whose first turn was cancelled before execution is too.
    // Later turns send the plain question; the transcript carries the anchor.
    const firstTurn = committed === 0;
    const expectedContent = firstTurn
      ? JSON.stringify({
          question: input.question,
          documentTitle: input.documentTitle,
          block: input.block,
        })
      : input.question;
    const messageText = (message: (typeof view.messages)[number]): string =>
      typeof message.content === "string"
        ? message.content
        : message.content
            .map((part) => ("text" in part ? String(part.text) : ""))
            .join("");
    const lastUser = [...view.messages]
      .reverse()
      .find((m) => m.role === "user");
    // An extra entry beyond the committed turns is only valid when it is
    // exactly this run's submission (same request content); anything else is
    // an uncommitted leftover from a different turn.
    const ownExtra =
      lastUser !== undefined && messageText(lastUser) === expectedContent;
    const fresh = userCount === committed && assistantCount === committed;
    const placed =
      userCount === committed + 1 && assistantCount === committed && ownExtra;
    const recovered =
      userCount === committed + 1 &&
      assistantCount === committed + 1 &&
      ownExtra;
    if (!fresh && !placed && !recovered) {
      throw new ProviderCallError(
        "SESSION_INCONSISTENT",
        "The durable session does not match the committed conversation turns.",
      );
    }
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
    const draft = {
      type: "input" as const,
      content: firstTurn
        ? JSON.stringify({
            question: input.question,
            documentTitle: input.documentTitle,
            block: input.block,
          })
        : input.question,
      requestId: runId,
      // Turns are serialized at admission; a busy conversation here means
      // a stale/duplicate dispatch, which must fail rather than queue.
      whenBusy: "reject" as const,
    };
    let settled;
    if (placed) {
      // The crashed worker's submission is still placed; the reopened harness
      // resumes its run and the same request id reacquires it.
      const existing = (await harness.inspect(context)).submissions.find(
        (record) => record.requestId === runId,
      );
      const submission = existing
        ? await harness.submission(existing.id, context)
        : undefined;
      if (!submission) throw new Error("SESSION_INCONSISTENT");
      settled = await submission.wait(context);
    } else {
      // Fresh turn, or a durably completed one: admission dedupes by request
      // id, so resubmitting a completed turn returns its existing submission
      // without writing anything or calling the provider again.
      settled = await conversation
        .submit(draft, context)
        .then((submission) => submission.wait(context));
    }
    if (settled.status !== "done" || settled.type !== "input") {
      throw new ProviderCallError(
        "PROVIDER_ERROR",
        "The conversation turn failed.",
      );
    }
    if (!recovered) {
      await conversation.commit(
        (tx) => tx.entry(AssistantEntry, settled.answer),
        context,
      );
    }
    const after = await conversation.context(context);
    const lastAssistant = [...after.messages]
      .reverse()
      .find((m) => m.role === "assistant");
    return extract(lastAssistant);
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
