import { describe, expect, it } from "vitest";
import {
  transcribeAudio,
  transcriptionEndpoint,
  TranscriptionError,
  type SttModelRef,
} from "./transcribe.js";
import type { ProviderFetch } from "../providers/secure-fetch.js";

const REF: SttModelRef = {
  providerName: "fake-stt",
  modelId: "whisper-fake",
  baseUrl: "http://stt.local/v1",
  allowPrivateNetwork: true,
  apiKey: "test-key",
  timeoutMs: 5_000,
};

const AUDIO = {
  bytes: new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3]),
  format: "webm" as const,
};

function fetchReturning(
  response: Response | (() => Promise<Response>),
  captured: { url: string | null; init: RequestInit | null } = {
    url: null,
    init: null,
  },
): ProviderFetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    captured.url = String(url);
    captured.init = init ?? null;
    return typeof response === "function" ? response() : response;
  }) as ProviderFetch;
}

describe("transcription endpoint URL", () => {
  it("appends /audio/transcriptions to the configured base path", () => {
    expect(transcriptionEndpoint("http://stt.local/v1")).toEqual({
      origin: "http://stt.local",
      path: "/v1/audio/transcriptions",
    });
    expect(transcriptionEndpoint("http://stt.local")).toEqual({
      origin: "http://stt.local",
      path: "/audio/transcriptions",
    });
  });
});

describe("transcribeAudio", () => {
  it("posts multipart audio with the stored key and model", async () => {
    const captured: { url: string | null; init: RequestInit | null } = {
      url: null,
      init: null,
    };
    const fetchFn = fetchReturning(
      new Response(JSON.stringify({ text: "why is the sky blue" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
      captured,
    );
    const result = await transcribeAudio(REF, AUDIO, {
      signal: new AbortController().signal,
      fetchFn,
    });
    expect(result.text).toBe("why is the sky blue");
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(captured.url).toBe("/v1/audio/transcriptions");
    const headers = new Headers(captured.init?.headers);
    expect(headers.get("authorization")).toBe("Bearer test-key");
    expect(headers.get("content-type")).toMatch(
      /^multipart\/form-data; boundary=/,
    );
    const body = Buffer.from(captured.init?.body as Buffer).toString("latin1");
    expect(body).toContain('name="model"');
    expect(body).toContain("whisper-fake");
    expect(body).toContain('name="response_format"');
    expect(body).toContain('name="file"; filename="recording.webm"');
    expect(body).toContain("Content-Type: audio/webm");
    // The raw audio bytes are embedded verbatim in the file part.
    expect(body).toContain(String.fromCharCode(...AUDIO.bytes));
  });

  it("sends no Authorization header for a keyless provider", async () => {
    const captured: { url: string | null; init: RequestInit | null } = {
      url: null,
      init: null,
    };
    const fetchFn = fetchReturning(
      new Response(JSON.stringify({ text: "hi" }), { status: 200 }),
      captured,
    );
    await transcribeAudio({ ...REF, apiKey: null }, AUDIO, {
      signal: new AbortController().signal,
      fetchFn,
    });
    expect(new Headers(captured.init?.headers).get("authorization")).toBeNull();
  });

  it("maps a provider HTTP error to PROVIDER_ERROR", async () => {
    const fetchFn = fetchReturning(new Response("nope", { status: 500 }));
    await expect(
      transcribeAudio(REF, AUDIO, {
        signal: new AbortController().signal,
        fetchFn,
      }),
    ).rejects.toMatchObject({
      name: "TranscriptionError",
      code: "PROVIDER_ERROR",
    });
  });

  it("maps an abort to TRANSCRIPTION_TIMEOUT", async () => {
    const fetchFn: ProviderFetch = ((_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        });
      })) as ProviderFetch;
    const controller = new AbortController();
    const promise = transcribeAudio(REF, AUDIO, {
      signal: controller.signal,
      fetchFn,
    });
    controller.abort();
    await expect(promise).rejects.toBeInstanceOf(TranscriptionError);
    await expect(promise).rejects.toMatchObject({
      code: "TRANSCRIPTION_TIMEOUT",
    });
  });

  it("rejects unreadable or oversized provider responses", async () => {
    const badJson = fetchReturning(new Response("not json", { status: 200 }));
    await expect(
      transcribeAudio(REF, AUDIO, {
        signal: new AbortController().signal,
        fetchFn: badJson,
      }),
    ).rejects.toMatchObject({ code: "INVALID_PROVIDER_RESPONSE" });
    const tooLong = fetchReturning(
      new Response(JSON.stringify({ text: "x".repeat(4_001) }), {
        status: 200,
      }),
    );
    await expect(
      transcribeAudio(REF, AUDIO, {
        signal: new AbortController().signal,
        fetchFn: tooLong,
      }),
    ).rejects.toMatchObject({ code: "INVALID_PROVIDER_RESPONSE" });
  });

  it("accepts an empty transcription (silence)", async () => {
    const fetchFn = fetchReturning(
      new Response(JSON.stringify({ text: "" }), { status: 200 }),
    );
    const result = await transcribeAudio(REF, AUDIO, {
      signal: new AbortController().signal,
      fetchFn,
    });
    expect(result.text).toBe("");
  });

  it("rejects an oversized provider response even with a short text field", async () => {
    // ~300 KB of padding around a valid-looking JSON body: the byte cap must
    // trip during the streamed read, before Zod ever sees the text.
    const padding = "x".repeat(300 * 1024);
    const bigBody = `{"text": "hi", "padding": "${padding}"}`;
    const fetchFn = fetchReturning(
      new Response(bigBody, {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(
      transcribeAudio(REF, AUDIO, {
        signal: new AbortController().signal,
        fetchFn,
      }),
    ).rejects.toMatchObject({
      name: "TranscriptionError",
      code: "PROVIDER_RESPONSE_TOO_LARGE",
    });
  });

  it("forwards only the canonical MIME type, not client-supplied parameters", async () => {
    const captured: { url: string | null; init: RequestInit | null } = {
      url: null,
      init: null,
    };
    const fetchFn = fetchReturning(
      new Response(JSON.stringify({ text: "ok" }), { status: 200 }),
      captured,
    );
    await transcribeAudio(
      REF,
      { bytes: AUDIO.bytes, format: "webm" },
      {
        signal: new AbortController().signal,
        fetchFn,
      },
    );
    const body = Buffer.from(captured.init?.body as Uint8Array).toString(
      "latin1",
    );
    expect(body).toContain("Content-Type: audio/webm\r\n");
    expect(body).not.toContain("codecs");
  });

  it("maps mid-body stream failures to PROVIDER_UNREACHABLE instead of INVALID_PROVIDER_RESPONSE", async () => {
    const brokenStream = new ReadableStream<Uint8Array>({
      pull() {
        throw new Error("socket reset mid-body");
      },
    });
    const fetchFn = fetchReturning(
      new Response(brokenStream, {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(
      transcribeAudio(REF, AUDIO, {
        signal: new AbortController().signal,
        fetchFn,
      }),
    ).rejects.toMatchObject({
      name: "TranscriptionError",
      code: "PROVIDER_UNREACHABLE",
    });
  });
});
