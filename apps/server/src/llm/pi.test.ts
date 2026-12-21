import { createServer, type Server } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  MAX_OUTPUT_CHARS,
  diagnosticAnswer,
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
        ref(`${fake.baseUrl}/v1`, { apiKey: "sk-test-123" }),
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

  it("bounds oversized output at the char cap and aborts the wire", async () => {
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
      expect(outcome.text.length).toBe(MAX_OUTPUT_CHARS);
      expect(outcome.stopReason).toBe("length");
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
