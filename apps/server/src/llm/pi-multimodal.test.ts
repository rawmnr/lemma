import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { DiagnosticModelRef } from "./pi.js";
import { runDurableAsk, runDurableConversationTurn } from "./pi-durable.js";
import { makePng } from "../testing/png.js";

/**
 * P1.2-D2 Checkpoint A — qualification probe for Pi Durable 1.8.0 multimodal
 * execution against a deterministic fake OpenAI-compatible provider. The fake
 * captures every request body so tests can prove the actual delivered message
 * structure (native image content blocks, not serialized into text) reaches
 * the wire, persists in the per-conversation SQLite session, and continues
 * across turns without duplication. No real provider is involved; this is
 * automated evidence about the durable runtime, not provider qualification.
 */

interface CapturedRequest {
  url: string;
  body: {
    messages?: Array<{ role: string; content?: unknown }>;
    [key: string]: unknown;
  };
}

interface FakeProvider {
  baseUrl: string;
  requests: CapturedRequest[];
  close(): Promise<void>;
}

async function startFakeProvider(
  answer = "Margin answer.",
): Promise<FakeProvider> {
  const requests: CapturedRequest[] = [];
  const server: Server = createServer(
    async (req: IncomingMessage, res: ServerResponse) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      let body: CapturedRequest["body"];
      try {
        body = JSON.parse(raw) as CapturedRequest["body"];
      } catch {
        body = {};
      }
      requests.push({ url: req.url ?? "", body });
      const chunk = (content: string | undefined, finish: string | null) => ({
        id: "chatcmpl-fake",
        object: "chat.completion.chunk",
        model: "lemma-fake-vision",
        choices: [
          {
            index: 0,
            delta: content === undefined ? {} : { content },
            finish_reason: finish,
          },
        ],
        usage: null,
      });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify(chunk("", null))}\n\n`);
      res.write(`data: ${JSON.stringify(chunk(answer, null))}\n\n`);
      res.write(
        `data: ${JSON.stringify({
          ...chunk(undefined, "stop"),
          usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
        })}\n\n`,
      );
      res.end("data: [DONE]\n\n");
    },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function visionRef(baseUrl: string, vision: boolean): DiagnosticModelRef {
  return {
    protocol: "openai_compatible",
    providerName: "fake",
    modelId: "lemma-fake-vision",
    baseUrl,
    allowPrivateNetwork: true,
    apiKey: null,
    timeoutMs: 10_000,
    maxOutputTokens: 64,
    vision,
  };
}

const block = {
  type: "equation" as const,
  id: randomUUID(),
  latex: "E_{total}=constant",
};

const inkSnapshot = {
  pageKey: {
    documentId: randomUUID(),
    revisionId: randomUUID(),
    layoutId: "boox-go103-v1",
    pageId: "page-1",
  },
  blocks: [block.id],
  strokes: [
    {
      id: "stroke-1",
      tool: "pen" as const,
      order: 0,
      samples: [
        [0.1, 0.2, 0, 0.5],
        [0.2, 0.3, 8, null],
      ],
    },
  ],
  signature: "b".repeat(64),
};

const signal = () => new AbortController().signal;

describe("P1.2-D2 Pi Durable multimodal qualification probe", () => {
  let dir: string;
  let fake: FakeProvider;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "lemma-pi-mm-"));
    fake = await startFakeProvider();
  });

  afterEach(async () => {
    await fake.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("delivers a native image content block plus text/ink to the provider", async () => {
    const png = makePng(16, 12);
    const dataBase64 = png.toString("base64");
    const outcome = await runDurableAsk(
      visionRef(fake.baseUrl, true),
      randomUUID(),
      join(dir, "ask.sqlite"),
      {
        question: "Is my derivation correct?",
        documentTitle: "Energy conservation",
        block,
        ink: inkSnapshot,
        image: { dataBase64, mimeType: "image/png" },
      },
      signal(),
    );
    expect(outcome.text).toBe("Margin answer.");
    expect(fake.requests).toHaveLength(1);
    const user = fake.requests[0]!.body.messages?.find(
      (m) => m.role === "user",
    );
    expect(Array.isArray(user?.content)).toBe(true);
    const parts = user?.content as Array<Record<string, unknown>>;
    const textPart = parts.find((p) => p["type"] === "text");
    const imagePart = parts.find((p) => p["type"] === "image_url");
    expect(typeof textPart?.["text"]).toBe("string");
    const text = String(textPart?.["text"]);
    expect(text).toContain("Is my derivation correct?");
    expect(text).toContain("E_{total}=constant");
    expect(text).toContain("stroke-1"); // original vectors travel in the text payload
    expect(imagePart).toMatchObject({
      type: "image_url",
      image_url: { url: `data:image/png;base64,${dataBase64}` },
    });
  });

  it("refuses image input on a text-only model instead of dropping it silently", async () => {
    await expect(
      runDurableAsk(
        visionRef(fake.baseUrl, false),
        randomUUID(),
        join(dir, "ask-text-only.sqlite"),
        {
          question: "q",
          documentTitle: "t",
          block,
          image: {
            dataBase64: makePng(4, 4).toString("base64"),
            mimeType: "image/png",
          },
        },
        signal(),
      ),
    ).rejects.toMatchObject({
      name: "ProviderCallError",
      code: "VISION_NOT_SUPPORTED",
    });
    expect(fake.requests).toHaveLength(0); // no provider call was made
  });

  it("keeps text-only asks working without a vision model", async () => {
    const outcome = await runDurableAsk(
      visionRef(fake.baseUrl, false),
      randomUUID(),
      join(dir, "ask-plain.sqlite"),
      { question: "Why?", documentTitle: "Energy", block },
      signal(),
    );
    expect(outcome.text).toBe("Margin answer.");
    const user = fake.requests[0]!.body.messages?.find(
      (m) => m.role === "user",
    );
    expect(typeof user?.content).toBe("string"); // legacy plain-string content
    expect(String(user?.content)).toContain("Why?");
  });

  it("continues a multimodal conversation without duplicating the image after restart", async () => {
    const conversationId = randomUUID();
    const db = join(dir, `${conversationId}.sqlite`);
    const dataBase64 = makePng(8, 8).toString("base64");

    // First turn: image + ink snapshot, empty session.
    const run1 = randomUUID();
    const first = await runDurableConversationTurn(
      visionRef(fake.baseUrl, true),
      run1,
      db,
      {
        question: "What does this equation say?",
        documentTitle: "Energy conservation",
        block,
        ink: inkSnapshot,
        image: { dataBase64, mimeType: "image/png" },
        committedAnswers: [],
      },
      signal(),
    );
    expect(first.text).toBe("Margin answer.");
    expect(fake.requests).toHaveLength(1);
    const firstUser = fake.requests[0]!.body.messages?.find(
      (m) => m.role === "user",
    );
    expect(Array.isArray(firstUser?.content)).toBe(true);

    // Simulated worker restart: a brand-new harness on the same SQLite file,
    // one committed answer — the follow-up is text-only.
    const run2 = randomUUID();
    const second = await runDurableConversationTurn(
      visionRef(fake.baseUrl, true),
      run2,
      db,
      {
        question: "And why is it constant?",
        documentTitle: "Energy conservation",
        block,
        committedAnswers: [{ runId: run1, text: first.text }],
      },
      signal(),
    );
    expect(second.text).toBe("Margin answer.");
    expect(fake.requests).toHaveLength(2);
    const secondUser = fake.requests[1]!.body.messages?.filter(
      (m) => m.role === "user",
    );
    // The provider sees the full transcript: first user message (with the
    // image) is replayed from the durable session, the new turn is text-only.
    expect(secondUser).toHaveLength(2);
    const last = secondUser![1]!;
    expect(last.content).toBe("And why is it constant?");
    const firstReplayed = secondUser![0]!;
    expect(Array.isArray(firstReplayed.content)).toBe(true);
    const replayedImage = (
      firstReplayed.content as Array<Record<string, unknown>>
    ).find((p) => p["type"] === "image_url");
    expect(replayedImage).toMatchObject({
      image_url: { url: `data:image/png;base64,${dataBase64}` },
    });
    // The image appears exactly once per user message — no duplication.
    const allImages = fake.requests[1]!.body.messages?.flatMap((m) =>
      Array.isArray(m.content) ? m.content : [],
    ).filter((p) => (p as Record<string, unknown>)["type"] === "image_url");
    expect(allImages).toHaveLength(1);
  });

  it("recovers a durably completed multimodal turn by request id after a crash", async () => {
    const conversationId = randomUUID();
    const db = join(dir, `${conversationId}.sqlite`);
    const runId = randomUUID();
    const dataBase64 = makePng(8, 8).toString("base64");
    const input = {
      question: "First turn?",
      documentTitle: "Energy conservation",
      block,
      image: { dataBase64, mimeType: "image/png" },
      committedAnswers: [],
    };
    await runDurableConversationTurn(
      visionRef(fake.baseUrl, true),
      runId,
      db,
      input,
      signal(),
    );
    expect(fake.requests).toHaveLength(1);
    // Replay the exact same request id on a fresh harness (worker crash
    // between Pi commit and the SQL fence): no new provider call.
    const recovered = await runDurableConversationTurn(
      visionRef(fake.baseUrl, true),
      runId,
      db,
      input,
      signal(),
    );
    expect(recovered.text).toBe("Margin answer.");
    expect(fake.requests).toHaveLength(1);
  });
});
