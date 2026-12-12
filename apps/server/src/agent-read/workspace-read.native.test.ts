import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { agentReadOperationNames } from "@lemma/contracts";
import { expect, it } from "vitest";
import { createAgentReadHandlers } from "./agent-read.js";
import {
  createWorkspaceReadExtension,
  type WorkspaceReadControl,
} from "./workspace-read.js";
import { diagnosticModel } from "../llm/pi.js";

it("runs the actual twelve-tool extension through native Pi and persists its tool result", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lemma-workspace-native-"));
  const database = join(dir, "native.sqlite");
  const requests: {
    tools?: { function: { name: string } }[];
    messages: {
      role: string;
      content?: unknown;
      tool_call_id?: string;
    }[];
  }[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body) as (typeof requests)[number]);
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (delta: object, finish: string | null) => {
      res.write(
        `data: ${JSON.stringify({
          id: "workspace-native",
          object: "chat.completion.chunk",
          model: "workspace-native-model",
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`,
      );
    };
    if (requests.length === 1) {
      const id = "00000000-0000-4000-8000-000000000001";
      const args: Record<string, unknown> = {
        list_domains: {},
        search_graph: { kind: "concept", q: "Fourier" },
        get_graph_entity: { kind: "domain", id },
        get_graph_neighbors: { kind: "domain_children", id },
        get_mastery: { skillIds: [id] },
        list_evidence: { skillId: id },
        get_personal_memory: { mode: "current", kind: "user" },
        list_memory_revisions: { kind: "user" },
        search_library: {},
        read_document: { mode: "metadata", documentId: id },
        list_conversations: {},
        read_conversation: { conversationId: id },
      };
      chunk(
        {
          tool_calls: agentReadOperationNames.map((name, index) => ({
            id: `native-${index}`,
            index,
            type: "function",
            function: { name, arguments: JSON.stringify(args[name]) ?? "{}" },
          })),
        },
        null,
      );
      chunk({}, "tool_calls");
    } else if (requests.length === 3) {
      chunk(
        {
          tool_calls: [
            {
              id: "forged-owner",
              index: 0,
              type: "function",
              function: {
                name: "list_domains",
                arguments: '{"ownerId":"not-authority"}',
              },
            },
          ],
        },
        null,
      );
      chunk({}, "tool_calls");
    } else {
      chunk({ content: "I found the owned domain page." }, null);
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
    modelId: "workspace-native-model",
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    allowPrivateNetwork: true,
    apiKey: null,
    timeoutMs: 2_000,
    maxOutputTokens: 256,
    vision: false,
  });
  const calls: string[] = [];
  const readHandlers = createAgentReadHandlers({
    principal: { id: "owner", role: "learner" },
    db: {} as never,
    graph: { db: {} as never },
    mastery: { db: {} as never },
    memory: { db: {} as never },
    documents: { db: {} as never },
    ask: { db: {} as never },
  });
  const missing = () => ({
    ok: false as const,
    error: {
      code: "NOT_FOUND" as const,
      message: "Requested resource was not found.",
    },
  });
  const handlers = {
    ...readHandlers,
    listDomains: async () => {
      calls.push("list_domains");
      return missing();
    },
    searchGraph: async () => {
      calls.push("search_graph");
      return missing();
    },
    getGraphEntity: async () => {
      calls.push("get_graph_entity");
      return missing();
    },
    getGraphNeighbors: async () => {
      calls.push("get_graph_neighbors");
      return missing();
    },
    getMastery: async () => {
      calls.push("get_mastery");
      return missing();
    },
    listEvidence: async () => {
      calls.push("list_evidence");
      return missing();
    },
    getPersonalMemory: async () => {
      calls.push("get_personal_memory");
      return missing();
    },
    listMemoryRevisions: async () => {
      calls.push("list_memory_revisions");
      return missing();
    },
    searchLibrary: async () => {
      calls.push("search_library");
      return missing();
    },
    readDocument: async () => {
      calls.push("read_document");
      return missing();
    },
    listConversations: async () => {
      calls.push("list_conversations");
      return missing();
    },
    readConversation: async () => {
      calls.push("read_conversation");
      return missing();
    },
  };
  const reservations: string[] = [];
  const recordedBytes: number[] = [];
  const control: WorkspaceReadControl = {
    authorize: async () => true,
    reserveCall: async (_taskId, operation) => {
      reservations.push(operation);
      return true;
    },
    recordResult: async (_taskId, operation, bytes) => {
      recordedBytes.push(bytes);
      return !(requests.length === 1 && operation === "list_domains");
    },
  };
  const registry = createRegistry();
  const extension = createWorkspaceReadExtension({ handlers, control });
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
      },
    });
    const settled = await root
      .submit(
        {
          type: "input",
          requestId: "native-workspace-read",
          content: "Inspect the domains.",
        },
        context,
      )
      .then((submission) => submission.wait(context));
    if (settled.status !== "done" || settled.type !== "input") {
      throw new Error("Native tool probe did not settle an answer.");
    }
    const terminal = await storage.entry(settled.answer, context);
    expect(terminal?.entry.model).toEqual([
      expect.objectContaining({
        role: "assistant",
        content: [{ type: "text", text: "I found the owned domain page." }],
      }),
    ]);
    expect(requests[0]?.tools?.map(({ function: tool }) => tool.name)).toEqual(
      agentReadOperationNames,
    );
    expect(
      requests[1]?.messages.filter(({ role }) => role === "tool"),
    ).toHaveLength(12);
    const failedResult = requests[1]?.messages.find(
      ({ role, tool_call_id }) =>
        role === "tool" && tool_call_id === "native-0",
    );
    expect(String(failedResult?.content)).toContain(
      "EXECUTION_BUDGET_EXHAUSTED",
    );
    expect(String(failedResult?.content)).not.toContain(
      "Requested resource was not found.",
    );
    expect(calls).toHaveLength(12);
    expect(new Set(calls)).toEqual(new Set(agentReadOperationNames));
    const transcript = await root.context(context);
    expect(transcript.messages.some(({ role }) => role === "toolResult")).toBe(
      true,
    );
    const second = await root
      .submit(
        {
          type: "input",
          requestId: "native-workspace-read-invalid",
          content: "Try a fabricated authorization field.",
        },
        context,
      )
      .then((submission) => submission.wait(context));
    expect(second).toMatchObject({ status: "done", type: "input" });
    expect(requests[2]?.tools?.map(({ function: tool }) => tool.name)).toEqual(
      agentReadOperationNames,
    );
    expect(
      requests[3]?.messages.some(
        ({ role, content }) =>
          role === "tool" &&
          String(content).includes('{"code":"INVALID_INPUT"'),
      ),
    ).toBe(true);
    expect(reservations.filter((name) => name !== "list_domains")).toEqual(
      agentReadOperationNames.filter((name) => name !== "list_domains"),
    );
    expect(recordedBytes).toHaveLength(13);
    expect(transcript.messages.at(-1)).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "I found the owned domain page." }],
    });
  } finally {
    await harness.close(context);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
