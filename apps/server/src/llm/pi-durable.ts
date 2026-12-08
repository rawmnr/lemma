import {
  BACKGROUND_CONTEXT,
  withAbortSignal,
} from "@earendil-works/chord/context";
import { mkdir } from "node:fs/promises";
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
  ProviderCallError,
  diagnosticAnswer,
  diagnosticModel,
  DIAGNOSTIC_SYSTEM_PROMPT,
} from "./pi.js";
import type { DiagnosticModelRef, DiagnosticOutcome } from "./pi.js";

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
