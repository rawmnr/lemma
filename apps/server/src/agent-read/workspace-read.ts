import { createHash } from "node:crypto";
import {
  agentGetGraphEntityInputSchema,
  agentGetGraphEntityResultSchema,
  agentGetGraphNeighborsInputSchema,
  agentGetGraphNeighborsResultSchema,
  agentGetMasteryInputSchema,
  agentGetMasteryResultSchema,
  agentGetPersonalMemoryInputSchema,
  agentGetPersonalMemoryResultSchema,
  agentListConversationsInputSchema,
  agentListConversationsResultSchema,
  agentListDomainsInputSchema,
  agentListDomainsResultSchema,
  agentListEvidenceInputSchema,
  agentListEvidenceResultSchema,
  agentListMemoryRevisionsInputSchema,
  agentListMemoryRevisionsResultSchema,
  agentReadConversationInputSchema,
  agentReadConversationResultSchema,
  agentReadDocumentInputSchema,
  agentReadDocumentResultSchema,
  agentSearchGraphInputSchema,
  agentSearchGraphResultSchema,
  agentSearchLibraryInputSchema,
  agentSearchLibraryResultSchema,
  agentReadErrorSchema,
  MAX_AGENT_READ_RESULT_BYTES,
  agentReadOperationNames,
  type AgentReadOperationName,
  type WorkspaceLedgerOperation,
} from "@lemma/contracts";
import {
  defineExtension,
  defineTool,
  ToolTask,
  hook,
  LiveDoc,
  type HookApi,
  type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { createAgentReadHandlers } from "./agent-read.js";
import { agentReadOperationDescriptions } from "./agent-read-descriptions.js";
import { canonicalJson } from "../ink/fingerprint.js";

export const WORKSPACE_READ_CAPABILITY_VERSION = 1;
export const WORKSPACE_READ_EXECUTION_BUDGET = {
  calls: 16,
  resultBytes: 128 * 1024,
  toolResponseRounds: 8,
  replay: "safe" as const,
};

/**
 * Thrown when the control reports the run is no longer authorized to read:
 * the owner is disabled, the run cancelled or past its deadline, the
 * job/attempt no longer owns it, or the admitted capability no longer
 * matches. The control aborts the run controller at the same moment, so the
 * native run fails instead of repeating per-tool authorization errors.
 */
export class WorkspaceReadAuthorizationError extends Error {
  constructor(message = "Workspace-read authorization for this run was lost.") {
    super(message);
    this.name = "WorkspaceReadAuthorizationError";
  }
}

const operations = [
  ["list_domains", agentListDomainsInputSchema, agentListDomainsResultSchema],
  ["search_graph", agentSearchGraphInputSchema, agentSearchGraphResultSchema],
  [
    "get_graph_entity",
    agentGetGraphEntityInputSchema,
    agentGetGraphEntityResultSchema,
  ],
  [
    "get_graph_neighbors",
    agentGetGraphNeighborsInputSchema,
    agentGetGraphNeighborsResultSchema,
  ],
  ["get_mastery", agentGetMasteryInputSchema, agentGetMasteryResultSchema],
  [
    "list_evidence",
    agentListEvidenceInputSchema,
    agentListEvidenceResultSchema,
  ],
  [
    "get_personal_memory",
    agentGetPersonalMemoryInputSchema,
    agentGetPersonalMemoryResultSchema,
  ],
  [
    "list_memory_revisions",
    agentListMemoryRevisionsInputSchema,
    agentListMemoryRevisionsResultSchema,
  ],
  [
    "search_library",
    agentSearchLibraryInputSchema,
    agentSearchLibraryResultSchema,
  ],
  [
    "read_document",
    agentReadDocumentInputSchema,
    agentReadDocumentResultSchema,
  ],
  [
    "list_conversations",
    agentListConversationsInputSchema,
    agentListConversationsResultSchema,
  ],
  [
    "read_conversation",
    agentReadConversationInputSchema,
    agentReadConversationResultSchema,
  ],
] as const;

export const workspaceReadCapability = Object.freeze(
  operations.map(([name, schema, schemaResult]) => ({
    name,
    description: agentReadOperationDescriptions[name],
    parameters: schema.toJSONSchema({ io: "input" }),
    result: schemaResult.toJSONSchema({
      io: "output",
      unrepresentable: "any",
    }),
    replay: WORKSPACE_READ_EXECUTION_BUDGET.replay,
  })),
);

export const workspaceReadCapabilitySha256 = createHash("sha256")
  .update(
    canonicalJson({
      version: WORKSPACE_READ_CAPABILITY_VERSION,
      operations: workspaceReadCapability,
      resultCompatibility: "agent-read-response-json-v1",
      resultLimitBytes: MAX_AGENT_READ_RESULT_BYTES,
      budget: WORKSPACE_READ_EXECUTION_BUDGET,
    }),
    "utf8",
  )
  .digest("hex");

/**
 * P2.0-E R1: the conversation read tools now cover global conversations too,
 * which changes the capability fingerprint. Runs already admitted under the
 * previous fingerprint keep their original contract — execution accepts both
 * fingerprints (never silently re-skilling an admitted run), while admission
 * always stamps the current one. The legacy value is the exact fingerprint of
 * the pre-P2.0-E capability (block-only conversation reads), pinned by
 * `workspace-read.test.ts`.
 */
export const LEGACY_WORKSPACE_READ_CAPABILITY_SHA256 =
  "d589bdbc9555503053ea02c4d22ebd79843404e32963f8696f1565493815941a";

export const ACCEPTED_WORKSPACE_READ_CAPABILITY_SHA256: ReadonlySet<string> =
  new Set([
    workspaceReadCapabilitySha256,
    LEGACY_WORKSPACE_READ_CAPABILITY_SHA256,
  ]);

/** Whether an admitted run's workspace-read fingerprint is still executable. */
export function isAcceptedWorkspaceReadSha256(sha256: string): boolean {
  return ACCEPTED_WORKSPACE_READ_CAPABILITY_SHA256.has(sha256);
}

export interface WorkspaceReadControl {
  authorize(): Promise<boolean>;
  reserveCall(
    taskId: string,
    operation: WorkspaceLedgerOperation,
  ): Promise<boolean>;
  recordResult(
    taskId: string,
    operation: WorkspaceLedgerOperation,
    bytes: number,
  ): Promise<boolean>;
}

export interface WorkspaceReadExtensionInput {
  handlers: ReturnType<typeof createAgentReadHandlers>;
  control: WorkspaceReadControl;
}

const budgetExhausted =
  '{"ok":false,"error":{"code":"EXECUTION_BUDGET_EXHAUSTED","message":"Workspace-read execution budget exhausted."}}';

const unauthorized =
  '{"ok":false,"error":{"code":"UNAUTHORIZED_PRINCIPAL","message":"Learner authorization is required."}}';

export const withinToolResponseRounds = async (
  api: Pick<HookApi, "conversationId" | "snapshot">,
  context: Context,
): Promise<boolean> => {
  const live = await api.snapshot(LiveDoc, api.conversationId, context);
  return (
    live?.run !== undefined &&
    live.run.turns <= WORKSPACE_READ_EXECUTION_BUDGET.toolResponseRounds
  );
};

/**
 * Shared post-tool budget hook for workspace extensions: invalid-argument
 * and failed calls still consume their reservation, and every recognized
 * operation name is fensed by authorize + the tool-response-round bound.
 * Used by the read extension (all twelve read operations) and by the P2.0-D3
 * mutation extension (`propose_workspace_update`).
 */
export function createBudgetAfterToolHook(
  control: WorkspaceReadControl,
  operationNames: readonly WorkspaceLedgerOperation[],
) {
  return hook(ToolTask, {
    async afterTool(call, result, api, context) {
      const operation = operationNames.find((name) => name === call.name);
      if (!operation) return result;
      if (!(await control.authorize())) {
        return {
          isError: true,
          output: [{ type: "text", text: unauthorized }],
          diagnostics: [],
        } satisfies ToolExecutionResult;
      }
      if (!(await withinToolResponseRounds(api, context))) {
        return result;
      }
      if (
        result.diagnostics?.some(({ code }) => code === "invalid_arguments")
      ) {
        const identity = String(api.taskId);
        if (!(await control.reserveCall(identity, operation))) {
          return {
            isError: true,
            output: [{ type: "text", text: budgetExhausted }],
            diagnostics: [],
          } satisfies ToolExecutionResult;
        }
        const text = JSON.stringify({
          ok: false,
          error: agentReadErrorSchema.parse({
            code: "INVALID_INPUT",
            message: "Invalid input.",
          }),
        });
        if (
          !(await control.recordResult(
            identity,
            operation,
            Buffer.byteLength(text, "utf8"),
          ))
        ) {
          return {
            isError: true,
            output: [{ type: "text", text: budgetExhausted }],
            diagnostics: [],
          } satisfies ToolExecutionResult;
        }
        return {
          isError: true,
          output: [{ type: "text", text }],
          diagnostics: [],
        } satisfies ToolExecutionResult;
      }
      if (result.isError) {
        if (!(await control.reserveCall(String(api.taskId), operation))) {
          return {
            isError: true,
            output: [{ type: "text", text: budgetExhausted }],
            diagnostics: [],
          } satisfies ToolExecutionResult;
        }
      }
      return result;
    },
  });
}

export function createWorkspaceReadExtension({
  handlers,
  control,
}: WorkspaceReadExtensionInput) {
  const tools = operations.map(([name, schema, resultSchema]) => {
    const description = agentReadOperationDescriptions[name];
    const parameters = schema.toJSONSchema({ io: "input" });
    const handler = handlers[
      (
        {
          list_domains: "listDomains",
          search_graph: "searchGraph",
          get_graph_entity: "getGraphEntity",
          get_graph_neighbors: "getGraphNeighbors",
          get_mastery: "getMastery",
          list_evidence: "listEvidence",
          get_personal_memory: "getPersonalMemory",
          list_memory_revisions: "listMemoryRevisions",
          search_library: "searchLibrary",
          read_document: "readDocument",
          list_conversations: "listConversations",
          read_conversation: "readConversation",
        } satisfies Record<
          AgentReadOperationName,
          keyof ReturnType<typeof createAgentReadHandlers>
        >
      )[name]
    ] as (input: unknown) => Promise<unknown>;
    return defineTool({
      name,
      description,
      parameters,
      replay: "safe",
      outputLimits: { maxBytes: MAX_AGENT_READ_RESULT_BYTES },
      prepareArguments(args: unknown) {
        return schema.parse(args);
      },
      async execute(args, api, context) {
        if (!(await control.authorize())) {
          throw new WorkspaceReadAuthorizationError();
        }
        if (!(await withinToolResponseRounds(api, context))) {
          return {
            output: [{ type: "text", text: budgetExhausted }],
            isError: true,
          };
        }
        if (!(await control.reserveCall(String(api.taskId), name))) {
          return {
            output: [{ type: "text", text: budgetExhausted }],
            isError: true,
          };
        }
        const raw = await handler(args);
        let response: unknown;
        if (
          typeof raw === "object" &&
          raw !== null &&
          "ok" in raw &&
          raw.ok === true &&
          "data" in raw
        ) {
          response = { ok: true, data: resultSchema.parse(raw.data) };
        } else if (
          typeof raw === "object" &&
          raw !== null &&
          "ok" in raw &&
          raw.ok === false &&
          "error" in raw
        ) {
          response = {
            ok: false,
            error: agentReadErrorSchema.parse(raw.error),
          };
        } else {
          throw new Error(
            `Workspace read handler ${name} returned an invalid response shape.`,
          );
        }
        let text = JSON.stringify(response);
        if (text === undefined) {
          throw new Error(
            `Workspace read handler ${name} produced unserializable output.`,
          );
        }
        const bytes = Buffer.byteLength(text, "utf8");
        const recorded =
          bytes <= MAX_AGENT_READ_RESULT_BYTES &&
          (await control.recordResult(String(api.taskId), name, bytes));
        if (!recorded) text = budgetExhausted;
        return { output: [{ type: "text", text }], isError: !recorded };
      },
    });
  });

  return defineExtension({
    name: "lemma_workspace_read",
    tools,
    hooks: [createBudgetAfterToolHook(control, agentReadOperationNames)],
  });
}
