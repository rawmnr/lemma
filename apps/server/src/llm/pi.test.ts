import { createServer, type Server } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  CONVERSATION_TITLE_SYSTEM_PROMPT,
  MAX_CONVERSATION_TITLE_OUTPUT_TOKENS,
  MAX_CONVERSATION_TITLE_PROMPT_CHARS,
  MAX_INTERNAL_OUTPUT_TOKENS,
  MAX_LEARNER_OUTPUT_TOKENS,
  MAX_OUTPUT_CHARS,
  diagnosticAnswer,
  diagnosticModel,
  runConversationTitleCompletion,
  runDiagnosticCompletion,
  type DiagnosticModelRef,
} from "./pi.js";

/**
 * Deterministic provider-execution tests: fake OpenAI-compatible SSE servers
 * on 127.0.0.1 only. No real provider, no real credentials — ambient env keys
 * used here are fake values asserted to never reach the wire.
 */

interface FakeServer {
  server: Server;
  baseUrl: string;
  requests: Array<{ authorization: string | undefined }>;
  close(): Promise<void>;
}

async function startSse(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<FakeServer> {
  const fake: FakeServer = {
    server: createServer(handler),
    baseUrl: "",
    requests: [],
    close() {
      return new Promise<void>((resolve) => this.server.close(() => resolve()));
    },
  };
  await new Promise<void>((resolve) =>
    fake.server.listen(0, "127.0.0.1", resolve),
  );
  const address = fake.server.address() as AddressInfo;
  fake.baseUrl = `http://127.0.0.1:${address.port}`;
  return fake;
}

const CHUNK = (
  content: string | undefined,
  finishReason: string | null,
  usage?: unknown,
) => ({
  id: "chatcmpl-test",
  object: "chat.completion.chunk",
  created: 0,
  model: "lemma-fake-model",
  choices: [
    {
      index: 0,
      delta: content === undefined ? {} : { content },
      finish_reason: finishReason,
    },
  ],
  ...(usage === undefined ? {} : { usage }),
});

const REASONING_CHUNK = (reasoning: string) => ({
  id: "chatcmpl-test",
  object: "chat.completion.chunk",
  created: 0,
  model: "lemma-fake-model",
  choices: [
    {
      index: 0,
      delta: { reasoning },
      finish_reason: null,
    },
  ],
});

/** One SSE data frame (no [DONE]); for streams kept open across writes. */
function frame(payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

/** A complete SSE response: frames followed by the [DONE] sentinel. */
function completionStream(...payloads: Array<Record<string, unknown>>): string {
  return payloads.map(frame).join("") + "data: [DONE]\n\n";
}

function beginSse(res: ServerResponse): void {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
  });
}

function ref(baseUrl: string, overrides: Partial<DiagnosticModelRef> = {}) {
  return {
    protocol: "openai_compatible" as const,
    providerName: "fake",
    modelId: "lemma-fake-model",
    baseUrl,
    allowPrivateNetwork: true,
    apiKey: null,
    timeoutMs: 10_000,
    maxOutputTokens: 8,
    ...overrides,
  };
}

const signal = () => new AbortController().signal;

/** One-shot promise gate; tests await the server-side signal, not wall time. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("runDiagnosticCompletion — keyed and keyless wire behavior", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends the configured key on the wire and reports real usage", async () => {
    let requestBody: Record<string, unknown> | undefined;
    const fake = await startSse((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        requestBody = JSON.parse(body) as Record<string, unknown>;
        fake.requests.push({ authorization: req.headers.authorization });
        beginSse(res);
        res.write(
          completionStream(
            CHUNK("", null),
            CHUNK("pong", null),
            CHUNK(undefined, "stop", {
              prompt_tokens: 12,
              completion_tokens: 3,
              total_tokens: 15,
            }),
          ),
        );
        res.end();
      });
    });
    try {
      const outcome = await runDiagnosticCompletion(
        ref(`${fake.baseUrl}/v1`, {
          apiKey: "sk-test-123",
          maxOutputTokens: MAX_LEARNER_OUTPUT_TOKENS,
        }),
        { signal: signal(), probeMode: true },
      );
      expect(outcome.text).toBe("pong");
      expect(outcome.inputTokens).toBe(12);
      expect(outcome.outputTokens).toBe(3);
      // Compat models have no known rates: cost stays unknown, never 0.
      expect(outcome.costUsd).toBeNull();
      expect(fake.requests[0]?.authorization).toBe("Bearer sk-test-123");
      expect(requestBody).toMatchObject({
        stream: true,
        max_tokens: MAX_INTERNAL_OUTPUT_TOKENS,
        messages: [
          {
            role: "user",
            content: "Reply with the single word pong.",
          },
        ],
      });
      expect(requestBody).not.toHaveProperty("store");
    } finally {
      await fake.close();
    }
  });

  it("sends no Authorization and ignores ambient env keys for keyless calls", async () => {
    const previous = process.env["OPENAI_API_KEY"];
    process.env["OPENAI_API_KEY"] = "sk-lemma-ambient-fake";
    try {
      const fake = await startSse((req, res) => {
        fake.requests.push({ authorization: req.headers.authorization });
        beginSse(res);
        res.write(
          completionStream(
            CHUNK("", null),
            CHUNK("pong", null),
            CHUNK(undefined, "stop", {
              prompt_tokens: 12,
              completion_tokens: 3,
              total_tokens: 15,
            }),
          ),
        );
        res.end();
      });
      try {
        const outcome = await runDiagnosticCompletion(
          ref(`${fake.baseUrl}/v1`),
          { signal: signal() },
        );
        expect(outcome.text).toBe("pong");
        // Even with a fake OPENAI_API_KEY in the environment, the keyless
        // call carries no credential header.
        expect(fake.requests[0]?.authorization).toBeUndefined();
      } finally {
        await fake.close();
      }
    } finally {
      if (previous === undefined) {
        delete process.env["OPENAI_API_KEY"];
      } else {
        process.env["OPENAI_API_KEY"] = previous;
      }
    }
  });

  it("reports null tokens and cost when the provider sends no usage", async () => {
    const fake = await startSse((req, res) => {
      beginSse(res);
      res.write(
        completionStream(
          CHUNK("", null),
          CHUNK("ready", null),
          CHUNK(undefined, "stop"),
        ),
      );
      res.end();
    });
    try {
      const outcome = await runDiagnosticCompletion(ref(`${fake.baseUrl}/v1`), {
        signal: signal(),
      });
      expect(outcome.text).toBe("ready");
      // Absent usage must surface as unknown (null), never fabricated zero.
      expect(outcome.inputTokens).toBeNull();
      expect(outcome.outputTokens).toBeNull();
      expect(outcome.costUsd).toBeNull();
    } finally {
      await fake.close();
    }
  });
});

describe("runDiagnosticCompletion — malformed and interrupted providers", () => {
  it("returns an empty outcome for a well-formed empty completion", async () => {
    const fake = await startSse((req, res) => {
      beginSse(res);
      res.end(completionStream(CHUNK(undefined, "stop")));
    });
    try {
      const outcome = await runDiagnosticCompletion(ref(`${fake.baseUrl}/v1`), {
        signal: signal(),
      });
      expect(outcome.text).toBe("");
      expect(outcome.stopReason).toBe("stop");
    } finally {
      await fake.close();
    }
  });

  it("fails with PROVIDER_ERROR when the stream carries no completion at all", async () => {
    const fake = await startSse((req, res) => {
      beginSse(res);
      res.end("data: [DONE]\n\n");
    });
    try {
      await expect(
        runDiagnosticCompletion(ref(`${fake.baseUrl}/v1`), {
          signal: signal(),
        }),
      ).rejects.toMatchObject({
        name: "ProviderCallError",
        code: "PROVIDER_ERROR",
      });
    } finally {
      await fake.close();
    }
  });

  it("reports safe upstream HTTP status without exposing the response body", async () => {
    const fake = await startSse((req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "do-not-expose-this" } }));
    });
    try {
      await expect(
        runDiagnosticCompletion(ref(`${fake.baseUrl}/v1`), {
          signal: signal(),
        }),
      ).rejects.toMatchObject({
        name: "ProviderCallError",
        code: "PROVIDER_ERROR",
        message: "The provider returned HTTP 401.",
      });
    } finally {
      await fake.close();
    }
  });

  it("fails with PROVIDER_ERROR on malformed stream data", async () => {
    const fake = await startSse((req, res) => {
      beginSse(res);
      res.write("data: {this is not json}\n\n");
      res.end("data: [DONE]\n\n");
    });
    try {
      await expect(
        runDiagnosticCompletion(ref(`${fake.baseUrl}/v1`), {
          signal: signal(),
        }),
      ).rejects.toMatchObject({
        name: "ProviderCallError",
        code: "PROVIDER_ERROR",
      });
    } finally {
      await fake.close();
    }
  });

  it("fails when the server drops the connection mid-stream", async () => {
    const fake = await startSse((req, res) => {
      beginSse(res);
      res.write(frame(CHUNK("", null)) + frame(CHUNK("partial", null)));
      // Deliver the buffered bytes, then cut the socket - no timer involved.
      res.socket?.destroy();
    });
    try {
      await expect(
        runDiagnosticCompletion(ref(`${fake.baseUrl}/v1`), {
          signal: signal(),
        }),
      ).rejects.toMatchObject({
        name: "ProviderCallError",
        code: "PROVIDER_ERROR",
      });
    } finally {
      await fake.close();
    }
  });
});

describe("runDiagnosticCompletion — abort and output bounds", () => {
  it("aborts promptly when the caller signal is aborted before the call", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      runDiagnosticCompletion(ref("http://127.0.0.1:1/v1"), {
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({
      name: "ProviderCallError",
      code: "REQUEST_ABORTED",
    });
  });

  it("aborts the stream when the caller signal fires mid-stream", async () => {
    const gate = deferred();
    const fake = await startSse((req, res) => {
      beginSse(res);
      const loop = async () => {
        for (let i = 0; i < 200; i++) {
          if (res.destroyed) return;
          res.write(frame(CHUNK("x", null)));
          if (i === 2) gate.resolve(); // three chunks delivered: mid-stream
          await new Promise((r) => setTimeout(r, 2));
        }
        res.end();
      };
      void loop();
    });
    const controller = new AbortController();
    try {
      const pending = runDiagnosticCompletion(ref(`${fake.baseUrl}/v1`), {
        signal: controller.signal,
      });
      await gate.promise;
      controller.abort();
      await expect(pending).rejects.toMatchObject({
        name: "ProviderCallError",
        code: "REQUEST_ABORTED",
      });
    } finally {
      await fake.close();
    }
  });

  it("aborts the wire over the char cap and delivers the full collected text, never a sliced prefix", async () => {
    const state = { ended: false, closedEarly: false, chunks: 0 };
    const fake = await startSse((req, res) => {
      beginSse(res);
      res.write(frame(CHUNK("", null)));
      res.on("close", () => {
        if (!state.ended) state.closedEarly = true;
      });
      // Real-clock pacing: fake timers cannot drive undici's socket I/O, and
      // the pacing is what lets the client's abort land mid-stream.
      const loop = async () => {
        for (let i = 0; i < 200; i++) {
          await new Promise((r) => setTimeout(r, 1));
          if (res.destroyed) return; // client aborted the wire
          state.chunks += 1;
          res.write(frame(CHUNK("x".repeat(200), null)));
        }
        state.ended = true;
        res.end("data: [DONE]\n\n");
      };
      void loop();
    });
    try {
      const outcome = await runDiagnosticCompletion(ref(`${fake.baseUrl}/v1`), {
        signal: signal(),
      });
      // Fail-closed: the outcome carries the FULL collected text (over the
      // cap) with stopReason "length" so downstream budget validation
      // rejects it — the answer is never silently truncated to the cap.
      expect(outcome.stopReason).toBe("length");
      expect(outcome.text.length).toBeGreaterThan(MAX_OUTPUT_CHARS);
      expect(outcome.text.length).toBe(state.chunks * 200);
      // The wire was aborted: the server saw the socket close before the
      // stream ended and never got to write every planned chunk.
      await vi.waitFor(() => expect(state.closedEarly).toBe(true), {
        timeout: 5_000,
      });
      expect(state.chunks).toBeLessThan(200);
    } finally {
      await fake.close();
    }
  });

  it("counts the stream cap in code points: an exactly-at-cap astral answer finishes normally", async () => {
    // 5 astral emojis = 5 code points but 10 UTF-16 code units. A UTF-16
    // metric would abort this stream; the shared code point metric accepts
    // it exactly at the cap.
    const fake = await startSse((req, res) => {
      beginSse(res);
      res.end(
        completionStream(CHUNK("😀".repeat(5), null), CHUNK(undefined, "stop")),
      );
    });
    try {
      const outcome = await runDiagnosticCompletion(
        ref(`${fake.baseUrl}/v1`, { maxOutputChars: 5 }),
        { signal: signal() },
      );
      expect(outcome.stopReason).toBe("stop");
      expect(outcome.text).toBe("😀".repeat(5));
    } finally {
      await fake.close();
    }
  });

  it("counts the stream cap in code points: one code point over the cap aborts fail-closed", async () => {
    const fake = await startSse((req, res) => {
      beginSse(res);
      res.end(
        completionStream(CHUNK("😀".repeat(6), null), CHUNK(undefined, "stop")),
      );
    });
    try {
      const outcome = await runDiagnosticCompletion(
        ref(`${fake.baseUrl}/v1`, { maxOutputChars: 5 }),
        { signal: signal() },
      );
      expect(outcome.stopReason).toBe("length");
      // Full collected text, not a slice: 6 code points (12 UTF-16 units).
      expect(outcome.text).toBe("😀".repeat(6));
    } finally {
      await fake.close();
    }
  });

  it("counts a surrogate pair split across two deltas as one code point", async () => {
    // "\uD83D" + "\uDE00" is one emoji split across deltas. With a cap of 1
    // code point the pair alone must NOT trip the cap; the following "x"
    // (second code point) does.
    const fake = await startSse((req, res) => {
      beginSse(res);
      res.write(frame(CHUNK("\uD83D", null)));
      res.write(frame(CHUNK("\uDE00", null)));
      res.write(frame(CHUNK("x", null)));
      res.end("data: [DONE]\n\n");
    });
    try {
      const outcome = await runDiagnosticCompletion(
        ref(`${fake.baseUrl}/v1`, { maxOutputChars: 1 }),
        { signal: signal() },
      );
      expect(outcome.stopReason).toBe("length");
      expect(outcome.text).toBe("😀x");
    } finally {
      await fake.close();
    }
  });

  it("counts CJK text in code points at the stream cap", async () => {
    // CJK characters are BMP: one code unit and one code point each. Three
    // characters exactly at a cap of 3 finish normally; four abort.
    const atCap = await startSse((req, res) => {
      beginSse(res);
      res.end(
        completionStream(CHUNK("你好你", null), CHUNK(undefined, "stop")),
      );
    });
    try {
      const outcome = await runDiagnosticCompletion(
        ref(`${atCap.baseUrl}/v1`, { maxOutputChars: 3 }),
        { signal: signal() },
      );
      expect(outcome.stopReason).toBe("stop");
      expect(outcome.text).toBe("你好你");
    } finally {
      await atCap.close();
    }
    const overCap = await startSse((req, res) => {
      beginSse(res);
      res.end(
        completionStream(CHUNK("你好你好", null), CHUNK(undefined, "stop")),
      );
    });
    try {
      const outcome = await runDiagnosticCompletion(
        ref(`${overCap.baseUrl}/v1`, { maxOutputChars: 3 }),
        { signal: signal() },
      );
      expect(outcome.stopReason).toBe("length");
      expect(outcome.text).toBe("你好你好");
    } finally {
      await overCap.close();
    }
  });
});

describe("runDiagnosticCompletion — error mapping", () => {
  it("throws MISSING_BASE_URL without a base URL", async () => {
    await expect(
      runDiagnosticCompletion(
        { ...ref(""), baseUrl: null },
        { signal: signal() },
      ),
    ).rejects.toMatchObject({
      name: "ProviderCallError",
      code: "MISSING_BASE_URL",
    });
  });

  it("throws NETWORK_POLICY when the destination guard blocks a call", async () => {
    // A public IP origin without private approval is denied before the wire:
    // use a loopback origin with allowPrivateNetwork=false.
    const fake = await startSse((req, res) => {
      beginSse(res);
      res.end(completionStream(CHUNK("pong", null), CHUNK(undefined, "stop")));
    });
    try {
      await expect(
        runDiagnosticCompletion(
          ref(`${fake.baseUrl}/v1`, { allowPrivateNetwork: false }),
          { signal: signal() },
        ),
      ).rejects.toMatchObject({
        name: "ProviderCallError",
        code: "NETWORK_POLICY",
      });
    } finally {
      await fake.close();
    }
  });

  it("propagates stream/preflight exceptions as ProviderCallError instead of hanging or leaking rejections", async () => {
    await expect(
      runDiagnosticCompletion(
        ref("http://127.0.0.1:1/v1", {
          beforeProviderSend: async () => {
            throw new Error("preflight exploded");
          },
        }),
        { signal: signal() },
      ),
    ).rejects.toMatchObject({
      name: "ProviderCallError",
      code: "PROVIDER_ERROR",
    });
  });
});

function assistantMessage(
  content: AssistantMessage["content"],
): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "openai-completions",
    provider: "fake",
    model: "lemma-fake",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: 0,
      },
    },
    stopReason: "stop",
    timestamp: 0,
  };
}

describe("diagnosticAnswer — #75 extraction boundary", () => {
  it("excludes dedicated thinking blocks and preserves only final text blocks", () => {
    const outcome = diagnosticAnswer(
      assistantMessage([
        { type: "thinking", thinking: "internal reasoning trace" },
        { type: "text", text: "Voici l'essentiel." },
        { type: "thinking", thinking: "more internal reasoning" },
        { type: "text", text: "\n\n$$E = mc^2$$" },
      ]),
    );

    expect(outcome.text).toBe("Voici l'essentiel.\n\n$$E = mc^2$$");
    expect(outcome.text).not.toContain("internal reasoning");
  });

  it("reproduces the #75 staging-text scenario without heuristic cleanup", () => {
    // The reported failure was prompt-level: text blocks remain learner-facing
    // and are not heuristically cleaned; thinking blocks stay excluded.
    const outcome = diagnosticAnswer(
      assistantMessage([
        { type: "thinking", thinking: "internal reasoning trace" },
        {
          type: "text",
          text: "Staged. Next, I'll answer the question.\n\nVoici l'essentiel.",
        },
      ]),
    );

    expect(outcome.text).toBe(
      "Staged. Next, I'll answer the question.\n\nVoici l'essentiel.",
    );
    expect(outcome.text).not.toContain("internal reasoning trace");
  });
});

describe("runDiagnosticCompletion — provider reasoning separation", () => {
  it("excludes SSE reasoning deltas from learner-facing text", async () => {
    const fake = await startSse((req, res) => {
      beginSse(res);
      res.end(
        completionStream(
          REASONING_CHUNK("Staged. Next, I'll answer internally."),
          CHUNK("Voici l'essentiel.", null),
          CHUNK(undefined, "stop", {
            prompt_tokens: 10,
            completion_tokens: 2,
            total_tokens: 12,
          }),
        ),
      );
    });

    try {
      const outcome = await runDiagnosticCompletion(ref(`${fake.baseUrl}/v1`), {
        signal: signal(),
        probeMode: true,
      });
      expect(outcome.text).toBe("Voici l'essentiel.");
      expect(outcome.text).not.toContain("Staged");
    } finally {
      await fake.close();
    }
  });
});

interface TitleRequestPayload {
  max_tokens?: number;
  messages?: { role: string; content?: unknown }[];
}

/**
 * Starts a fake provider for the bounded title call: captures the request
 * wire shape (max_tokens, messages) and lets each test script the reply.
 */
async function startTitleCall(
  respond: (payload: TitleRequestPayload, res: ServerResponse) => void,
): Promise<
  FakeServer & { lastRequest: () => TitleRequestPayload; calls: () => number }
> {
  const state: { last: TitleRequestPayload | undefined; calls: number } = {
    last: undefined,
    calls: 0,
  };
  const fake = await startSse((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      state.calls += 1;
      const payload = JSON.parse(body) as TitleRequestPayload;
      state.last = payload;
      respond(payload, res);
    });
  });
  return Object.assign(fake, {
    lastRequest: () => {
      if (state.last === undefined) throw new Error("no request captured");
      return state.last;
    },
    calls: () => state.calls,
  });
}

/**
 * Scripts the issue #82 provider contract (OpenRouter reasoning models such
 * as mistralai/mistral-5-flash): the model spends `reasoningTokens` reasoning
 * tokens before emitting any text. When the request's max_tokens budget
 * cannot cover reasoning + title, the provider truncates with
 * finish_reason "length" and no content — the exact TITLE_EMPTY evidence.
 * With a sufficient budget it emits the reasoning trace, then the title,
 * and finishes "stop".
 */
function reasoningTitleReply(reasoningTokens: number, title: string) {
  return (payload: TitleRequestPayload, res: ServerResponse): void => {
    const budget = payload.max_tokens ?? 0;
    beginSse(res);
    res.write(
      frame(REASONING_CHUNK("I need respond title only <=80 chars...")),
    );
    if (budget <= reasoningTokens) {
      res.write(
        frame(
          CHUNK(undefined, "length", {
            prompt_tokens: 20,
            completion_tokens: budget,
            total_tokens: 20 + budget,
            completion_tokens_details: { reasoning_tokens: budget },
          }),
        ),
      );
    } else {
      res.write(frame(CHUNK(title, null)));
      res.write(
        frame(
          CHUNK(undefined, "stop", {
            prompt_tokens: 20,
            completion_tokens: reasoningTokens + 11,
            total_tokens: 31 + reasoningTokens,
            completion_tokens_details: { reasoning_tokens: reasoningTokens },
          }),
        ),
      );
    }
    res.end("data: [DONE]\n\n");
  };
}

describe("diagnosticModel — known native catalog output capacity", () => {
  it("keeps the learner cap at the catalogued native model capacity", () => {
    const { model } = diagnosticModel(
      {
        protocol: "pi_native",
        providerName: "openai",
        modelId: "gpt-4o",
        baseUrl: null,
        allowPrivateNetwork: false,
        apiKey: null,
        timeoutMs: 5_000,
        maxOutputTokens: 1_000_000,
      },
      "learner",
    );
    expect(model.maxTokens).toBe(16_384);
  });
});

describe("runConversationTitleCompletion — #82 reasoning-model output budget", () => {
  const REASONING_TITLE = "One Dimensional Momentum Worked Example";

  it("#82 regression: a reasoning model emits its title once the output budget covers reasoning (TITLE_EMPTY at the old 64-token cap)", async () => {
    const fake = await startTitleCall(
      reasoningTitleReply(137, REASONING_TITLE),
    );
    try {
      const outcome = await runConversationTitleCompletion(
        ref(`${fake.baseUrl}/v1`, { maxOutputTokens: 4096 }),
        "What is one-dimensional momentum?",
        { signal: signal() },
      );
      expect(outcome.title).toBe(REASONING_TITLE);
      expect(fake.lastRequest().max_tokens).toBe(
        MAX_CONVERSATION_TITLE_OUTPUT_TOKENS,
      );
      expect(fake.calls()).toBe(1);
    } finally {
      await fake.close();
    }
  });

  it("keeps non-reasoning title generation unchanged", async () => {
    const fake = await startTitleCall((payload, res) => {
      beginSse(res);
      res.end(
        completionStream(
          CHUNK("Vent solaire", null),
          CHUNK(undefined, "stop", {
            prompt_tokens: 20,
            completion_tokens: 3,
            total_tokens: 23,
          }),
        ),
      );
    });
    try {
      const outcome = await runConversationTitleCompletion(
        ref(`${fake.baseUrl}/v1`, { maxOutputTokens: 4096 }),
        "What is the solar wind?",
        { signal: signal() },
      );
      expect(outcome.title).toBe("Vent solaire");
      expect(fake.lastRequest().max_tokens).toBe(
        Math.min(4096, MAX_CONVERSATION_TITLE_OUTPUT_TOKENS),
      );
    } finally {
      await fake.close();
    }
  });

  it("never exceeds the routed model's own output limit", async () => {
    // Route limit 128 is below the title cap: the wire must carry 128, and
    // a reasoning model needing 100 tokens still finishes within it.
    const fake = await startTitleCall(reasoningTitleReply(100, "Vent solaire"));
    try {
      const outcome = await runConversationTitleCompletion(
        ref(`${fake.baseUrl}/v1`, { maxOutputTokens: 128 }),
        "What is the solar wind?",
        { signal: signal() },
      );
      expect(fake.lastRequest().max_tokens).toBe(128);
      expect(outcome.title).toBe("Vent solaire");
    } finally {
      await fake.close();
    }
  });

  it("raises TITLE_EMPTY when the provider returns no text", async () => {
    const fake = await startTitleCall((payload, res) => {
      beginSse(res);
      res.end(completionStream(CHUNK(undefined, "stop")));
    });
    try {
      await expect(
        runConversationTitleCompletion(
          ref(`${fake.baseUrl}/v1`, { maxOutputTokens: 4096 }),
          "What is the solar wind?",
          { signal: signal() },
        ),
      ).rejects.toMatchObject({
        name: "ProviderCallError",
        code: "TITLE_EMPTY",
      });
      expect(fake.calls()).toBe(1);
    } finally {
      await fake.close();
    }
  });

  it("extracts a partial title from a length-finished stream without retrying", async () => {
    const fake = await startTitleCall((payload, res) => {
      beginSse(res);
      res.end(
        completionStream(
          CHUNK("One Dimensional", null),
          CHUNK(undefined, "length"),
        ),
      );
    });
    try {
      const outcome = await runConversationTitleCompletion(
        ref(`${fake.baseUrl}/v1`, { maxOutputTokens: 4096 }),
        "What is one-dimensional momentum?",
        { signal: signal() },
      );
      expect(outcome.title).toBe("One Dimensional");
      expect(fake.calls()).toBe(1);
    } finally {
      await fake.close();
    }
  });

  it("maps provider HTTP errors to PROVIDER_ERROR", async () => {
    const fake = await startTitleCall((payload, res) => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "do-not-expose-this" } }));
    });
    try {
      await expect(
        runConversationTitleCompletion(
          ref(`${fake.baseUrl}/v1`, { maxOutputTokens: 4096 }),
          "What is the solar wind?",
          { signal: signal() },
        ),
      ).rejects.toMatchObject({
        name: "ProviderCallError",
        code: "PROVIDER_ERROR",
      });
    } finally {
      await fake.close();
    }
  });

  it("raises REQUEST_ABORTED when the caller signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      runConversationTitleCompletion(
        ref("http://127.0.0.1:1/v1", { maxOutputTokens: 4096 }),
        "What is the solar wind?",
        { signal: controller.signal },
      ),
    ).rejects.toMatchObject({
      name: "ProviderCallError",
      code: "REQUEST_ABORTED",
    });
  });

  it("sends the bounded title prompts and caps the question excerpt", async () => {
    const fake = await startTitleCall((payload, res) => {
      beginSse(res);
      res.end(
        completionStream(CHUNK("Vent solaire", null), CHUNK(undefined, "stop")),
      );
    });
    try {
      await runConversationTitleCompletion(
        ref(`${fake.baseUrl}/v1`, { maxOutputTokens: 4096 }),
        "x".repeat(1000),
        { signal: signal() },
      );
      const messages = fake.lastRequest().messages ?? [];
      const system = messages.find((m) => m.role === "system");
      const user = messages.find((m) => m.role === "user");
      expect(system?.content).toBe(CONVERSATION_TITLE_SYSTEM_PROMPT);
      expect(user?.content).toBe(
        `The learner's first question in the conversation:\n${"x".repeat(MAX_CONVERSATION_TITLE_PROMPT_CHARS)}`,
      );
    } finally {
      await fake.close();
    }
  });
});
