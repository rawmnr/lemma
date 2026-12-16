import { describe, expect, it } from "vitest";
import type { ProviderFetch } from "../providers/secure-fetch.js";
import {
  fetchOpenRouterModelCatalog,
  isOpenRouterBaseUrl,
} from "./openrouter-catalog.js";

function model(id: string) {
  return {
    id,
    name: id === "qwen/qwen3.8-flash-next" ? "Qwen 3.8 Flash Next" : id,
    context_length: 262_144,
    architecture: {
      input_modalities: ["text", "image", "audio"],
      output_modalities: ["text"],
    },
    supported_parameters: ["tools", "structured_outputs"],
    endpoints: ["/api/v1/chat/completions", "/api/v1/audio/transcriptions"],
    top_provider: { max_completion_tokens: 32_768 },
  };
}

describe("OpenRouter model catalog", () => {
  it("recognizes only the HTTPS OpenRouter v1 endpoint", () => {
    expect(isOpenRouterBaseUrl("https://openrouter.ai/api/v1")).toBe(true);
    expect(isOpenRouterBaseUrl("https://openrouter.ai/api/v1/")).toBe(true);
    expect(isOpenRouterBaseUrl("http://openrouter.ai/api/v1")).toBe(false);
    expect(isOpenRouterBaseUrl("https://evil.example/api/v1")).toBe(false);
    expect(isOpenRouterBaseUrl("https://openrouter.ai/v1")).toBe(false);
  });

  it("fetches all pages and maps only bounded chat-model metadata", async () => {
    const requests: Array<{ url: URL; authorization: string | null }> = [];
    const fetchProvider: ProviderFetch = async (target, init) => {
      const url = new URL(String(target));
      requests.push({
        url,
        authorization: new Headers(init?.headers).get("authorization"),
      });
      const offset = Number(url.searchParams.get("offset"));
      const data =
        offset === 0
          ? [model("qwen/qwen3.8-flash-next")]
          : [model("openai/gpt-4")];
      return new Response(
        JSON.stringify({ data, total_count: 2, links: { next: null } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const result = await fetchOpenRouterModelCatalog({
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "sk-test-do-not-return",
      timeoutMs: 5_000,
      fetch: fetchProvider,
    });

    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({
      modelId: "qwen/qwen3.8-flash-next",
      displayName: "Qwen 3.8 Flash Next",
      capabilities: {
        text: true,
        image: true,
        tools: true,
        structured: true,
        audio: true,
      },
      contextLimit: 262_144,
      outputLimit: 32_768,
    });
    expect(requests).toHaveLength(2);
    expect(requests.map(({ url }) => url.searchParams.get("offset"))).toEqual([
      "0",
      "1",
    ]);
    expect(requests[0]?.url.pathname).toBe("/api/v1/models/user");
    expect(requests[0]?.url.searchParams.get("output_modalities")).toBe("text");
    expect(requests[0]?.authorization).toBe("Bearer sk-test-do-not-return");
    expect(JSON.stringify(result)).not.toContain("sk-test-do-not-return");
  });

  it("does not expose the upstream error body on an invalid credential", async () => {
    const fetchProvider: ProviderFetch = async () =>
      new Response(JSON.stringify({ error: "private upstream detail" }), {
        status: 401,
      });

    await expect(
      fetchOpenRouterModelCatalog({
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: "sk-test-do-not-return",
        timeoutMs: 5_000,
        fetch: fetchProvider,
      }),
    ).rejects.toMatchObject({
      code: "UPSTREAM_REJECTED",
      upstreamStatus: 401,
    });
  });
});
