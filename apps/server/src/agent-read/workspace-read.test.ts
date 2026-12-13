import { expect, it } from "vitest";
import {
  agentReadOperationNames,
  MAX_AGENT_READ_RESULT_BYTES,
} from "@lemma/contracts";
import {
  WORKSPACE_READ_CAPABILITY_VERSION,
  WORKSPACE_READ_EXECUTION_BUDGET,
  createWorkspaceReadExtension,
  workspaceReadCapability,
  workspaceReadCapabilitySha256,
} from "./workspace-read.js";

function strictObjectSchemas(value: unknown): {
  found: boolean;
  strict: boolean;
} {
  if (typeof value !== "object" || value === null) {
    return { found: false, strict: true };
  }
  const schema = value as Record<string, unknown>;
  let found = schema["type"] === "object";
  let strict =
    schema["type"] !== "object" || schema["additionalProperties"] === false;
  for (const child of Object.values(schema)) {
    const nested = strictObjectSchemas(child);
    found ||= nested.found;
    strict &&= nested.strict;
  }
  return { found, strict };
}

it("binds every strict D2-A operation, result schema, and native execution policy", () => {
  expect(workspaceReadCapability.map(({ name }) => name)).toEqual(
    agentReadOperationNames,
  );
  expect(
    workspaceReadCapability.every(({ parameters }) => {
      const strict = strictObjectSchemas(parameters);
      return strict.found && strict.strict;
    }),
  ).toBe(true);
  expect(
    workspaceReadCapability.every(
      ({ result }) => Object.keys(result).length > 0,
    ),
  ).toBe(true);
  expect(WORKSPACE_READ_CAPABILITY_VERSION).toBe(1);
  expect(WORKSPACE_READ_EXECUTION_BUDGET).toEqual({
    calls: 16,
    resultBytes: 128 * 1024,
    toolResponseRounds: 8,
    replay: "safe",
  });
  expect(MAX_AGENT_READ_RESULT_BYTES).toBe(32_768);
  expect(workspaceReadCapabilitySha256).toMatch(/^[0-9a-f]{64}$/);
});

it("throws explicit errors when a handler fails or returns an invalid shape instead of masking them as ok=false JSON", async () => {
  const ext = createWorkspaceReadExtension({
    handlers: {
      listDomains: async () => {
        throw new Error("database read failed");
      },
      searchGraph: async () => ({ unexpected: true }),
    } as never,
    control: {
      authorize: async () => true,
      reserveCall: async () => true,
      recordResult: async () => true,
    },
  });
  const api = {
    taskId: "task-1",
    conversationId: "conv-1",
    snapshot: async () => ({ run: { turns: 1 } }),
  } as never;
  const ctx = {} as never;
  const listTool = ext.tools!.find((t) => t.name === "list_domains")!;
  await expect(listTool.execute({}, api, ctx)).rejects.toThrow(
    "database read failed",
  );
  const searchTool = ext.tools!.find((t) => t.name === "search_graph")!;
  await expect(searchTool.execute({ query: "q" }, api, ctx)).rejects.toThrow(
    "invalid response shape",
  );
});
