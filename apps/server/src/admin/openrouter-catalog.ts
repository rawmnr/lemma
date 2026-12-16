import {
  providerModelCatalogOptionSchema,
  providerModelCatalogSchema,
  type ProviderModelCatalogOption,
} from "@lemma/contracts";
import { z } from "zod";
import {
  createProviderFetch,
  type ProviderFetch,
} from "../providers/secure-fetch.js";

const OPENROUTER_HOST = "openrouter.ai";
const OPENROUTER_BASE_PATH = "/api/v1";
const CHAT_COMPLETIONS_PATH = "/api/v1/chat/completions";
const AUDIO_TRANSCRIPTIONS_PATH = "/api/v1/audio/transcriptions";
const PAGE_LIMIT = 1_000;
const MAX_CATALOG_MODELS = 5_000;
const MAX_PAGE_BYTES = 2 * 1024 * 1024;

const catalogModelSchema = z.object({
  id: z.string().min(1).max(200),
  name: z.string().nullable().optional(),
  context_length: z.number().int().positive().nullable().optional(),
  architecture: z
    .object({
      input_modalities: z.array(z.string()).optional(),
      output_modalities: z.array(z.string()).optional(),
    })
    .nullable()
    .optional(),
  supported_parameters: z.array(z.string()).optional(),
  endpoints: z.array(z.string()).optional(),
  top_provider: z
    .object({
      max_completion_tokens: z.number().int().positive().nullable().optional(),
    })
    .nullable()
    .optional(),
});

const catalogPageSchema = z.object({
  data: z.array(catalogModelSchema).max(PAGE_LIMIT),
  total_count: z.number().int().nonnegative(),
});

export class OpenRouterCatalogError extends Error {
  constructor(
    readonly code: "UPSTREAM_REJECTED" | "INVALID_RESPONSE" | "TOO_LARGE",
    readonly upstreamStatus: number | null,
    message: string,
  ) {
    super(message);
    this.name = "OpenRouterCatalogError";
  }
}

export function isOpenRouterBaseUrl(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl);
    return (
      url.protocol === "https:" &&
      url.hostname === OPENROUTER_HOST &&
      url.port === "" &&
      url.username === "" &&
      url.password === "" &&
      url.pathname.replace(/\/+$/, "") === OPENROUTER_BASE_PATH &&
      url.search === "" &&
      url.hash === ""
    );
  } catch {
    return false;
  }
}

async function readBoundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) {
    throw new OpenRouterCatalogError(
      "INVALID_RESPONSE",
      null,
      "OpenRouter returned an empty model catalog response.",
    );
  }
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      byteLength += value.byteLength;
      if (byteLength > MAX_PAGE_BYTES) {
        await reader.cancel();
        throw new OpenRouterCatalogError(
          "TOO_LARGE",
          null,
          "OpenRouter model catalog page exceeded the response limit.",
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new OpenRouterCatalogError(
      "INVALID_RESPONSE",
      null,
      "OpenRouter returned an invalid model catalog response.",
    );
  }
}

function toOption(
  model: z.infer<typeof catalogModelSchema>,
): ProviderModelCatalogOption | null {
  if (model.endpoints && !model.endpoints.includes(CHAT_COMPLETIONS_PATH)) {
    return null;
  }
  const inputModalities = model.architecture?.input_modalities ?? [];
  const outputModalities = model.architecture?.output_modalities ?? [];
  if (!inputModalities.includes("text") || !outputModalities.includes("text")) {
    return null;
  }
  const supported = new Set(model.supported_parameters ?? []);
  return providerModelCatalogOptionSchema.parse({
    modelId: model.id,
    displayName: (model.name?.trim() || model.id).slice(0, 100),
    capabilities: {
      text: true,
      image: inputModalities.includes("image"),
      tools: supported.has("tools"),
      structured:
        supported.has("structured_outputs") || supported.has("response_format"),
      audio:
        inputModalities.includes("audio") &&
        (model.endpoints?.includes(AUDIO_TRANSCRIPTIONS_PATH) ?? false),
    },
    contextLimit: model.context_length ?? null,
    outputLimit: model.top_provider?.max_completion_tokens ?? null,
  });
}

export interface FetchOpenRouterCatalogOptions {
  baseUrl: string;
  apiKey: string;
  timeoutMs: number;
  /** Test seam; production callers use the SSRF-hardened pinned fetch. */
  fetch?: ProviderFetch;
}

/**
 * Fetches every text-output model exposed by OpenRouter's chat-completions API.
 * Credentials stay server-side; redirects, non-OpenRouter origins, oversized
 * pages and unbounded pagination are rejected.
 */
export async function fetchOpenRouterModelCatalog(
  options: FetchOpenRouterCatalogOptions,
): Promise<ProviderModelCatalogOption[]> {
  if (!isOpenRouterBaseUrl(options.baseUrl)) {
    throw new OpenRouterCatalogError(
      "INVALID_RESPONSE",
      null,
      "The provider is not configured with the OpenRouter API base URL.",
    );
  }
  const base = new URL(options.baseUrl);
  const modelsUrl = new URL(`${OPENROUTER_BASE_PATH}/models/user`, base.origin);
  const fetchProvider =
    options.fetch ??
    createProviderFetch({ origin: base.origin, allowPrivateOrigin: false });
  const signal = AbortSignal.timeout(options.timeoutMs);
  const models: ProviderModelCatalogOption[] = [];
  let offset = 0;
  let totalCount = 0;

  do {
    const pageUrl = new URL(modelsUrl);
    pageUrl.search = new URLSearchParams({
      limit: String(PAGE_LIMIT),
      offset: String(offset),
      output_modalities: "text",
    }).toString();
    const response = await fetchProvider(pageUrl, {
      method: "GET",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${options.apiKey}`,
      },
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new OpenRouterCatalogError(
        "UPSTREAM_REJECTED",
        response.status,
        `OpenRouter rejected the model catalog request (HTTP ${response.status}).`,
      );
    }
    const parsed = catalogPageSchema.safeParse(await readBoundedJson(response));
    if (!parsed.success) {
      throw new OpenRouterCatalogError(
        "INVALID_RESPONSE",
        null,
        "OpenRouter returned an invalid model catalog response.",
      );
    }
    if (offset === 0) {
      totalCount = parsed.data.total_count;
      if (totalCount > MAX_CATALOG_MODELS) {
        throw new OpenRouterCatalogError(
          "TOO_LARGE",
          null,
          "OpenRouter returned more models than the supported catalog limit.",
        );
      }
    } else if (parsed.data.total_count !== totalCount) {
      throw new OpenRouterCatalogError(
        "INVALID_RESPONSE",
        null,
        "OpenRouter model catalog changed during pagination; refresh and retry.",
      );
    }
    if (offset + parsed.data.data.length > totalCount) {
      throw new OpenRouterCatalogError(
        "INVALID_RESPONSE",
        null,
        "OpenRouter returned inconsistent model catalog pagination.",
      );
    }
    if (parsed.data.data.length === 0 && offset < totalCount) {
      throw new OpenRouterCatalogError(
        "INVALID_RESPONSE",
        null,
        "OpenRouter returned an incomplete model catalog page.",
      );
    }
    for (const model of parsed.data.data) {
      const option = toOption(model);
      if (option) models.push(option);
    }
    offset += parsed.data.data.length;
  } while (offset < totalCount);

  return providerModelCatalogSchema.parse(models);
}
