import { expect, it } from "vitest";
import {
  agentReadOperationNames,
  MAX_AGENT_READ_RESULT_BYTES,
} from "@lemma/contracts";
import {
  WORKSPACE_READ_CAPABILITY_VERSION,
  WORKSPACE_READ_EXECUTION_BUDGET,
  createWorkspaceReadExtension,
  isCurrentWorkspaceReadSha256,
  workspaceReadCapability,
  workspaceReadCapabilitySha256,
} from "./workspace-read.js";

/**
 * The exact pre-P2.0-E capability fingerprint (block-only conversation reads).
 * Pinned as a data literal, not as an executable value: the run that admitted
 * it must fail closed rather than execute the current capability, because this
 * process can only install one version of the read contract.
 */
const PRE_P2_0_E_FINGERPRINT =
  "d589bdbc9555503053ea02c4d22ebd79843404e32963f8696f1565493815941a";

/**
 * The exact pre-P2.0-F2a capability fingerprint, computed from merged main
 * (origin/main @ a444f72, PR #47) before F2a changed any shared contract.
 * P2.0-F2a R1: F2a adds HTTP-only Atlas schemas and a separate scoped cursor
 * bound, so the native agent read input/result JSON schemas — and therefore
 * this fingerprint — must be byte-identical to pre-F2a main. Pinned as a data
 * literal so any accidental change to the admitted native contract fails here.
 */
const PRE_F2A_FINGERPRINT =
  "6f52cdb2e40f800dadff393e431d8585f836553001afe2e19e822765f919c63b";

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

it("P2.0-E R1b: only the current read fingerprint is executable — a superseded one is rejected, not upgraded", () => {
  // The pre-P2.0-E fingerprint (block-only conversation reads) stays pinned so
  // the rejection is provably about that exact historical value, but it is
  // NOT executable: this process installs the current capability only, so
  // accepting it would silently run a contract the run never admitted.
  expect(workspaceReadCapabilitySha256).not.toBe(PRE_P2_0_E_FINGERPRINT);
  expect(workspaceReadCapabilitySha256).toMatch(/^[0-9a-f]{64}$/);
  expect(isCurrentWorkspaceReadSha256(workspaceReadCapabilitySha256)).toBe(
    true,
  );
  expect(isCurrentWorkspaceReadSha256(PRE_P2_0_E_FINGERPRINT)).toBe(false);
  expect(isCurrentWorkspaceReadSha256("0".repeat(64))).toBe(false);
});

it("P2.0-F2a R1: the admitted native read capability fingerprint is unchanged from pre-F2a main", () => {
  // F2a scopes cursors only on the learner-facing HTTP Atlas surface with a
  // separate MAX_GRAPH_SCOPED_CURSOR_LENGTH; the native agent input/result
  // schemas keep MAX_GRAPH_CURSOR_LENGTH = 4088, so the fingerprint pinned
  // from merged main must still be the executable one. Any drift fails closed
  // here, exactly like a superseded fingerprint at the run gate.
  expect(workspaceReadCapabilitySha256).toBe(PRE_F2A_FINGERPRINT);
  expect(isCurrentWorkspaceReadSha256(PRE_F2A_FINGERPRINT)).toBe(true);
});
