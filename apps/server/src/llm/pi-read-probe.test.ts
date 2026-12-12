import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  AgentDoc,
  Harness,
  ToolTask,
  createRegistry,
  defineExtension,
  defineTool,
  hook,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { agentListDomainsInputSchema } from "@lemma/contracts";
import { expect, it } from "vitest";
import { diagnosticModel } from "./pi.js";

type Call = { id: string; args: unknown };
type Reply = string | Call[];
type Request = {
  messages: { role: string; content?: unknown }[];
  tools?: { function: { name: string; parameters: object } }[];
};

async function probe(
  replies: Reply[],
  run: (fixture: {
    calls: unknown[];
    nativeErrors: string[];
    requests: Request[];
    open: () => ReturnType<typeof open>;
  }) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "lemma-pi-read-probe-"));
  const database = join(dir, "native.sqlite");
  const calls: unknown[] = [];
  const nativeErrors: string[] = [];
  const requests: Request[] = [];
  const handles: Harness[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const reply = replies[requests.length];
    requests.push(JSON.parse(body) as Request);
    if (reply === undefined) {
      res.writeHead(500).end();
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (delta: object, finish: string | null, usage?: object) => {
      res.write(
        `data: ${JSON.stringify({
          id: "fake-answer",
          object: "chat.completion.chunk",
          model: "fake-read-model",
          choices: [{ index: 0, delta, finish_reason: finish }],
          usage,
        })}\n\n`,
      );
    };
    if (typeof reply === "string") {
      chunk({ content: reply }, null);
    } else {
      chunk({ content: "intermediate; do not publish" }, null);
      chunk(
        {
          tool_calls: reply.map(({ id, args }, index) => ({
            id,
            index,
            type: "function",
            function: {
              name: "list_domains",
              arguments: JSON.stringify(args) ?? "null",
            },
          })),
        },
        null,
      );
    }
    chunk({}, typeof reply === "string" ? "stop" : "tool_calls", {
      prompt_tokens: 10,
      completion_tokens: 3,
      total_tokens: 13,
    });
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  const { models, model } = diagnosticModel({
    protocol: "openai_compatible",
    providerName: "fake",
    modelId: "fake-read-model",
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    allowPrivateNetwork: true,
    apiKey: null,
    timeoutMs: 2_000,
    maxOutputTokens: 256,
    vision: false,
  });
  const parameters = agentListDomainsInputSchema.toJSONSchema({ io: "input" });
  const tool = defineTool({
    name: "list_domains",
    description: "Read owned domains.",
    parameters,
    replay: "safe",
    outputLimits: { maxBytes: 32_768 },
    async execute(args) {
      calls.push(args);
      const text = JSON.stringify({ ok: true, data: "d".repeat(32_747) });
      return { output: [{ type: "text", text }] };
    },
  });
  const extension = defineExtension({
    name: "lemma_workspace_read_probe",
    tools: [tool],
    hooks: [
      hook(ToolTask, {
        afterTool(_call, result) {
          if (!result.isError) return;
          nativeErrors.push(
            ...(result.diagnostics ?? [])
              .map(({ code }) => code)
              .filter((code): code is string => code !== undefined),
          );
          return {
            isError: true,
            output: [
              {
                type: "text",
                text: '{"ok":false,"error":{"code":"INVALID_INPUT"}}',
              },
            ],
          };
        },
      }),
    ],
  });
  async function open() {
    const registry = createRegistry();
    registry.install(extension);
    const storage = await openNodeSqliteStorage(database);
    const harness = await Harness.open(
      storage,
      {
        models,
        registry,
        settings: { afterFailedRun: "withdraw", toolExecution: "parallel" },
      },
      ctx,
    );
    handles.push(harness);
    const root = await harness.root(ctx, {
      agent: {
        model: { provider: model.provider, modelId: model.id },
        extensions: [],
      },
    });
    return { harness, root, storage, extension };
  }
  try {
    await run({ calls, nativeErrors, requests, open });
  } finally {
    for (const handle of handles.reverse()) await handle.close(ctx);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
}

it("activates on an existing conversation, keeps full wire results and settles the terminal answer by entry ID", async () => {
  await probe(
    [
      "original answer",
      [
        { id: "call-a", args: {} },
        { id: "call-b", args: { limit: 2 } },
      ],
      [{ id: "call-c", args: { limit: 3 } }],
      "terminal answer",
    ],
    async ({ calls, requests, open }) => {
      const first = await open();
      const legacy = await first.root.submit(
        { type: "input", requestId: "legacy", content: "legacy question" },
        ctx,
      );
      expect((await legacy.wait(ctx)).status).toBe("done");
      await first.root.configure(
        { extensions: [first.extension], maxTurns: 8 },
        ctx,
      );
      await first.harness.close(ctx);

      const second = await open();
      expect(second.root.id).toBe(first.root.id);
      expect(
        await second.storage.submissionByRequest(second.root.id, "new", ctx),
      ).toBeUndefined();
      const submission = await second.root.submit(
        { type: "input", requestId: "new", content: "workspace question" },
        ctx,
      );
      const settled = await submission.wait(ctx);
      expect(settled.status).toBe("done");
      if (settled.status !== "done" || settled.type !== "input")
        throw new Error("probe did not answer");
      const entry = await second.storage.entry(settled.answer, ctx);
      expect(entry?.entry.model).toEqual([
        expect.objectContaining({
          role: "assistant",
          content: [{ type: "text", text: "terminal answer" }],
        }),
      ]);
      expect(
        (await second.root.context(ctx)).messages
          .map(({ role }) => role)
          .filter((role) => role !== "system"),
      ).toEqual([
        "user",
        "assistant",
        "user",
        "assistant",
        "toolResult",
        "toolResult",
        "assistant",
        "toolResult",
        "assistant",
      ]);
      expect(calls).toHaveLength(3);
      expect(requests[0]?.tools ?? []).toHaveLength(0);
      expect(requests[1]?.tools?.[0]?.function).toMatchObject({
        name: "list_domains",
        parameters: { type: "object", additionalProperties: false },
      });
      for (const result of requests[3]!.messages.filter(
        ({ role }) => role === "tool",
      )) {
        expect(typeof result.content).toBe("string");
        expect(Buffer.byteLength(String(result.content))).toBe(32_768);
        expect(JSON.parse(String(result.content))).toEqual({
          ok: true,
          data: "d".repeat(32_747),
        });
      }
      expect(Object.values((await second.harness.usage(ctx)).models)).toEqual([
        expect.objectContaining({ input: 40, output: 12, totalTokens: 52 }),
      ]);
      await second.harness.close(ctx);
      const third = await open();
      const prior = await third.storage.submissionByRequest(
        third.root.id,
        "new",
        ctx,
      );
      expect(prior).toEqual(settled);
      const retrieved = await third.harness.submission(settled.id, ctx);
      expect(await retrieved?.wait(ctx)).toEqual(settled);
      expect(calls).toHaveLength(3);
      expect(requests).toHaveLength(4);
    },
  );
});

it("exposes invalid native calls to afterTool and terminates at the durable tool round limit", async () => {
  await probe(
    [
      [{ id: "forgery", args: { ownerId: "forged-owner-marker" } }],
      [{ id: "second", args: { limit: "3" } }],
    ],
    async ({ calls, nativeErrors, requests, open }) => {
      const { harness, root, extension } = await open();
      await root.configure({ extensions: [extension], maxTurns: 2 }, ctx);
      const submission = await root.submit(
        { type: "input", requestId: "bound", content: "try invalid input" },
        ctx,
      );
      expect(await submission.wait(ctx)).toMatchObject({
        status: "unanswered",
        reason: "turn_limit",
      });
      expect((await harness.snapshot(AgentDoc, root.id, ctx))?.maxTurns).toBe(
        2,
      );
      expect(requests).toHaveLength(2);
      expect(nativeErrors).toEqual(["invalid_arguments"]);
      expect(
        requests[1]!.messages.find(({ role }) => role === "tool")?.content,
      ).toBe('{"ok":false,"error":{"code":"INVALID_INPUT"}}');
      expect(calls).toEqual([{ limit: 3 }]);
    },
  );
});
