import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
  agentProposeWorkspaceUpdateInputSchema,
  WORKSPACE_MUTATION_OPERATION,
  type AgentMutationReceipt,
} from "@lemma/contracts";
import { expect, it } from "vitest";
import {
  createWorkspaceMutationExtension,
  mutationPlanSha256,
  workspaceMutationCapabilitySha256,
  type WorkspaceMutationControl,
} from "./workspace-mutation.js";
import { diagnosticModel } from "../llm/pi.js";

const SKILL_ID = "00000000-0000-4000-8000-000000000001";

const validPlan = {
  graphAddition: {
    domains: [{ ref: "optics", name: "Optics" }],
    concepts: [
      {
        ref: "psf",
        name: "Point spread function",
        definition: "Response of an optical system to a point source.",
      },
    ],
    skills: [
      {
        ref: "derive-psf",
        capability: "Derive the point spread function",
        criterion: "Correct derivation",
        depth: "advanced",
      },
    ],
    relations: [
      { kind: "domain_concept", domainRef: "optics", conceptRef: "psf" },
      { kind: "concept_skill", conceptRef: "psf", skillRef: "derive-psf" },
    ],
  },
  observations: [
    {
      kind: "inferred",
      skillRef: "derive-psf",
      estimate: "not_acquired",
      rationale: "No prior optics background recorded.",
      expectedRevision: 0,
    },
  ],
  memoryUpdate: {
    content: "# USER.md\n\nCurrently exploring optics.",
    expectedRevision: 0,
    rationale: "Learner asked about PSFs.",
  },
} as const;

it("runs propose_workspace_update through native Pi with staged, already_staged and rejected receipts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lemma-workspace-mutation-"));
  const database = join(dir, "native.sqlite");
  const requests: {
    tools?: { function: { name: string } }[];
    messages: { role: string; content?: unknown; tool_call_id?: string }[];
  }[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body) as (typeof requests)[number]);
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (delta: object, finish: string | null) => {
      res.write(
        `data: ${JSON.stringify({
          id: "mutation-native",
          object: "chat.completion.chunk",
          model: "mutation-model",
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`,
      );
    };
    if (requests.length === 1) {
      chunk(
        {
          tool_calls: [
            {
              id: "propose-1",
              index: 0,
              type: "function",
              function: {
                name: WORKSPACE_MUTATION_OPERATION,
                arguments: JSON.stringify({ plan: validPlan }),
              },
            },
          ],
        },
        null,
      );
      chunk({}, "tool_calls");
    } else if (requests.length === 2) {
      chunk(
        { content: "Staged your plan; it will publish if this run succeeds." },
        null,
      );
      chunk({}, "stop");
    } else if (requests.length === 3) {
      // Second proposal attempt in a later turn of the same conversation.
      chunk(
        {
          tool_calls: [
            {
              id: "propose-2",
              index: 0,
              type: "function",
              function: {
                name: WORKSPACE_MUTATION_OPERATION,
                arguments: JSON.stringify({
                  plan: { memoryUpdate: validPlan.memoryUpdate },
                }),
              },
            },
          ],
        },
        null,
      );
      chunk({}, "tool_calls");
    } else if (requests.length === 4) {
      chunk({ content: "One plan per run." }, null);
      chunk({}, "stop");
    } else if (requests.length === 5) {
      // Invalid arguments: a foreign skill id plus a forged owner field.
      chunk(
        {
          tool_calls: [
            {
              id: "propose-bad",
              index: 0,
              type: "function",
              function: {
                name: WORKSPACE_MUTATION_OPERATION,
                arguments: JSON.stringify({
                  plan: {
                    observations: [
                      {
                        kind: "inferred",
                        skillId: SKILL_ID,
                        estimate: "acquired",
                        rationale: "forged",
                        expectedRevision: 0,
                        ownerId: "forged-owner",
                      },
                    ],
                  },
                }),
              },
            },
          ],
        },
        null,
      );
      chunk({}, "tool_calls");
    } else {
      chunk({ content: "Rejected." }, null);
      chunk({}, "stop");
    }
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  const { models, model } = diagnosticModel({
    protocol: "openai_compatible",
    providerName: "fake",
    modelId: "mutation-model",
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    allowPrivateNetwork: true,
    apiKey: null,
    timeoutMs: 2_000,
    maxOutputTokens: 256,
    vision: false,
  });

  // In-memory staging control with the same identity semantics as the
  // PostgreSQL control: one staged plan per run, deterministic per task.
  const stagedByTask = new Map<string, AgentMutationReceipt>();
  const stagedByRun = new Set<string>();
  const reservations: string[] = [];
  const receiptText = (receipt: AgentMutationReceipt) =>
    JSON.stringify({ ok: true, data: receipt });
  const control: WorkspaceMutationControl = {
    authorize: async () => true,
    reserveCall: async (taskId, operation) => {
      reservations.push(`${taskId}:${operation}`);
      return true;
    },
    recordResult: async () => true,
    admitProposal: async (taskId, plan) => {
      // The production control reserves the ledger call inside the same
      // transaction as staging; mirror that here.
      reservations.push(`${taskId}:${WORKSPACE_MUTATION_OPERATION}`);
      const existing = stagedByTask.get(taskId);
      if (existing) {
        const receipt: AgentMutationReceipt =
          existing.status === "staged"
            ? { ...existing, status: "already_staged" }
            : existing;
        return { kind: "admitted", receipt, text: receiptText(receipt) };
      }
      if (stagedByRun.size > 0) {
        const receipt: AgentMutationReceipt = {
          status: "rejected",
          reason: "PLAN_ALREADY_STAGED",
        };
        stagedByTask.set(taskId, receipt);
        return { kind: "admitted", receipt, text: receiptText(receipt) };
      }
      const receipt: AgentMutationReceipt = {
        status: "staged",
        proposalId: `run-1:${taskId}`,
        contentSha256: mutationPlanSha256(plan),
      };
      stagedByTask.set(taskId, receipt);
      stagedByRun.add(taskId);
      return { kind: "admitted", receipt, text: receiptText(receipt) };
    },
  };

  const registry = createRegistry();
  const extension = createWorkspaceMutationExtension({ control });
  registry.install(extension);
  const storage = await openNodeSqliteStorage(database);
  const harness = await Harness.open(
    storage,
    {
      models,
      registry,
      settings: { afterFailedRun: "withdraw", toolExecution: "parallel" },
    },
    context,
  );
  try {
    const root = await harness.root(context, {
      agent: {
        model: { provider: model.provider, modelId: model.id },
        extensions: [extension],
        maxTurns: 9,
      },
    });
    const first = await root
      .submit(
        {
          type: "input",
          requestId: "mutation-run-1",
          content: "Map what I learned.",
        },
        context,
      )
      .then((submission) => submission.wait(context));
    expect(first).toMatchObject({ status: "done", type: "input" });
    // The tool was offered to the provider exactly once and ran.
    expect(requests[0]?.tools?.map((t) => t.function.name)).toEqual([
      WORKSPACE_MUTATION_OPERATION,
    ]);
    const stagedResult = requests[1]?.messages.find(
      ({ role, tool_call_id }) =>
        role === "tool" && tool_call_id === "propose-1",
    );
    const stagedReceipt = JSON.parse(String(stagedResult?.content)) as {
      ok: boolean;
      data: AgentMutationReceipt;
    };
    expect(stagedReceipt.ok).toBe(true);
    expect(stagedReceipt.data.status).toBe("staged");
    if (stagedReceipt.data.status === "staged") {
      expect(stagedReceipt.data.proposalId).toMatch(/^run-1:.+/);
      expect(stagedReceipt.data.contentSha256).toBe(
        mutationPlanSha256(
          agentProposeWorkspaceUpdateInputSchema.parse({ plan: validPlan })
            .plan,
        ),
      );
    }
    // The receipt is durably recorded as a native tool result.
    const view = await root.context(context);
    const toolTexts = view.messages
      .filter(({ role }) => role === "toolResult")
      .map(({ content }) => {
        const items = Array.isArray(content)
          ? content
          : [{ type: "text" as const, text: String(content) }];
        return items
          .filter((item) => item.type === "text")
          .map((item) => item.text)
          .join("\n");
      });
    expect(
      toolTexts.some((text) => {
        try {
          const envelope = JSON.parse(text) as {
            ok?: boolean;
            data?: { status?: string };
          };
          return envelope.ok === true && envelope.data?.status === "staged";
        } catch {
          return false;
        }
      }),
    ).toBe(true);

    // Replay of the same request id does not re-execute the tool.
    const replay = await root
      .submit(
        {
          type: "input",
          requestId: "mutation-run-1",
          content: "Map what I learned.",
        },
        context,
      )
      .then((submission) => submission.wait(context));
    expect(replay).toMatchObject({ status: "done", type: "input" });
    expect(requests).toHaveLength(2);

    // A second proposal attempt in a new turn is rejected: one plan per run.
    const second = await root
      .submit(
        {
          type: "input",
          requestId: "mutation-run-2",
          content: "Also update my profile.",
        },
        context,
      )
      .then((submission) => submission.wait(context));
    expect(second).toMatchObject({ status: "done", type: "input" });
    const rejectedResult = requests[3]?.messages.find(
      ({ role, tool_call_id }) =>
        role === "tool" && tool_call_id === "propose-2",
    );
    expect(JSON.parse(String(rejectedResult?.content))).toEqual({
      ok: true,
      data: { status: "rejected", reason: "PLAN_ALREADY_STAGED" },
    });

    // Invalid arguments never reach the handler and answer INVALID_INPUT.
    const third = await root
      .submit(
        {
          type: "input",
          requestId: "mutation-run-3",
          content: "Try forged fields.",
        },
        context,
      )
      .then((submission) => submission.wait(context));
    expect(third).toMatchObject({ status: "done", type: "input" });
    const invalidResult = requests[5]?.messages.find(
      ({ role, tool_call_id }) =>
        role === "tool" && tool_call_id === "propose-bad",
    );
    expect(String(invalidResult?.content)).toContain('"code":"INVALID_INPUT"');
    // Every proposal attempt consumed its budget reservation, including the
    // invalid one (reserved by the afterTool hook).
    expect(
      reservations.filter((r) =>
        r.endsWith(`:${WORKSPACE_MUTATION_OPERATION}`),
      ),
    ).toHaveLength(3);
    // The capability fingerprint is a stable 64-hex string.
    expect(workspaceMutationCapabilitySha256).toMatch(/^[0-9a-f]{64}$/);
  } finally {
    await harness.close(context);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

it("throws explicit errors from propose_workspace_update when admitProposal or recordResult fails instead of fabricating an INTERNAL_ERROR receipt", async () => {
  const api = {
    taskId: "task-1",
    conversationId: "conv-1",
    snapshot: async () => ({ run: { turns: 1 } }),
  } as never;
  const ctx = {} as never;
  const failingAdmit = createWorkspaceMutationExtension({
    control: {
      authorize: async () => true,
      reserveCall: async () => true,
      recordResult: async () => true,
      admitProposal: async () => {
        throw new Error("staging db failed");
      },
    },
  });
  const admitTool = failingAdmit.tools!.find(
    (t) => t.name === WORKSPACE_MUTATION_OPERATION,
  )!;
  await expect(
    admitTool.execute({ plan: validPlan }, api, ctx),
  ).rejects.toThrow("staging db failed");

  const failingRecord = createWorkspaceMutationExtension({
    control: {
      authorize: async () => true,
      reserveCall: async () => true,
      recordResult: async () => {
        throw new Error("ledger write failed");
      },
      admitProposal: async () => ({
        kind: "admitted",
        receipt: {
          status: "staged",
          proposalId: "p1",
          contentSha256: "a".repeat(64),
        },
        text: JSON.stringify({
          ok: true,
          data: {
            status: "staged",
            proposalId: "p1",
            contentSha256: "a".repeat(64),
          },
        }),
      }),
    },
  });
  const recordHook = failingRecord.hooks![0]!.handlers as {
    afterTool: (
      call: never,
      result: never,
      api: never,
      context: never,
    ) => Promise<unknown>;
  };
  await expect(
    recordHook.afterTool(
      { name: WORKSPACE_MUTATION_OPERATION } as never,
      {
        output: [],
        isError: true,
        diagnostics: [{ code: "invalid_arguments", message: "bad" }],
      } as never,
      api,
      ctx,
    ),
  ).rejects.toThrow("ledger write failed");
});
