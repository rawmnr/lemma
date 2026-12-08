import { createModels, createProvider } from "@earendil-works/pi-ai";
import type { Model } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { createPinnedFetch } from "./transport.js";

/**
 * Bounded diagnostic completion through pi-ai 1.8.0 (docs/p1-0-pi.md).
 *
 * - Fixed, harmless prompts; no tools, no files, no shell, no learner content.
 * - Per-call credentials (options.apiKey); nothing ambient.
 * - Per-call transport guard (options.fetch): origin allowlist + no redirects
 *   + private-network policy (openai_compatible).
 * - Bounded lifecycle: caller signal, provider timeoutMs, model maxTokens cap,
 *   and a hard output-character cap enforced while collecting the stream.
 *
 * pi_native (openai): the SDK default endpoint (api.openai.com) is fixed by
 * the server; the model id is looked up in the built-in catalog and falls
 * back to a fabricated openai-completions model for uncataloged ids.
 */

export interface DiagnosticModelRef {
  protocol: "pi_native" | "openai_compatible";
  providerName: string;
  modelId: string;
  baseUrl: string | null;
  allowPrivateNetwork: boolean;
  apiKey: string | null;
  timeoutMs: number;
  maxOutputTokens: number;
}

export interface DiagnosticOutcome {
  text: string;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  durationMs: number;
  stopReason: string;
  errorMessage: string | null;
}

/**
 * Typed provider-call failure. `code` is safe to persist/return; `detail` is
 * operator-facing only (server logs) and never stored or exposed — it can
 * contain provider SDK text.
 */
export class ProviderCallError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly detail?: string,
  ) {
    super(message);
    this.name = "ProviderCallError";
  }
}

export const DIAGNOSTIC_SYSTEM_PROMPT =
  "You are the LEMMA diagnostic probe. You answer exactly one short, factual sentence per request. You never use tools.";
export const DIAGNOSTIC_USER_PROMPT =
  "Reply with the single word READY and one short sentence stating the model configuration you are running on.";
export const PROBE_USER_PROMPT = "Reply with the single word pong.";

/** Hard cap on collected text; equals the shared result schema max (12k), so
 * a bounded completion always validates when persisted. */
export const MAX_OUTPUT_CHARS = 12_000;

/**
 * Sentinel client key the OpenAI SDK requires even for keyless calls. It
 * never reaches the wire: the pinned transport strips credential headers
 * whenever a call is keyless.
 */
const KEYLESS_CLIENT_API_KEY = "lemma-keyless";

/**
 * Provider auth that never resolves ambient credentials (env vars, SDK
 * defaults). A per-call `apiKey` still wins (resolve.js checks overrides
 * first); with none, `{ auth: {} }` means "no key" instead of pi-ai's
 * env-key fallback.
 */
const NOOP_API_KEY_AUTH = {
  apiKey: {
    name: "lemma",
    resolve: async () => ({ auth: {} }),
  },
};

const OPENAI_DEFAULT_BASE_URL = "https://api.openai.com/v1";
const OPENAI_ORIGIN = "https://api.openai.com";

interface StreamLike {
  [Symbol.asyncIterator](): AsyncIterator<{
    type: string;
    delta?: string;
    reason?: string;
    error?: { errorMessage?: string };
  }>;
  result(): Promise<{
    stopReason?: string;
    errorMessage?: string;
    durationMs?: number;
    usage?: {
      input?: number;
      output?: number;
      cacheRead?: number;
      cacheWrite?: number;
      totalTokens?: number;
      cost?: { total?: number };
    };
  }>;
}

function baseModel(
  providerName: string,
  modelId: string,
  baseUrl: string,
  api: "openai-completions",
  maxTokens: number,
): Model<"openai-completions"> {
  return {
    id: modelId,
    name: modelId,
    api,
    provider: providerName,
    baseUrl,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens,
    compat: {
      supportsDeveloperRole: false,
      supportsReasoningEffort: false,
      maxTokensField: "max_tokens",
    },
  };
}

function resolveModel(ref: DiagnosticModelRef): {
  models: ReturnType<typeof createModels>;
  model: Model<string>;
} {
  const models = createModels();
  const cap = Math.min(Math.max(ref.maxOutputTokens, 16), 4096);
  if (ref.protocol === "openai_compatible") {
    const providerId = `compat-${ref.providerName}`;
    const model = baseModel(
      providerId,
      ref.modelId!,
      ref.baseUrl!,
      "openai-completions",
      cap,
    );
    models.setProvider(
      createProvider({
        id: providerId,
        name: ref.providerName,
        baseUrl: ref.baseUrl!,
        auth: NOOP_API_KEY_AUTH,
        models: [model],
        api: openAICompletionsApi(),
      }),
    );
    return { models, model };
  }
  // pi_native: openai, SDK default endpoint, catalog-first lookup. The
  // provider's env-key auth is replaced so no ambient credential (e.g.
  // OPENAI_API_KEY) can ever be resolved; per-call apiKey still wins.
  const openai = openaiProvider();
  // The Provider type marks `auth` readonly, but swapping the env-key auth
  // for the noop auth is a deliberate per-call config decision (no ambient
  // credentials), not a read of SDK data.
  const mutableOpenai = openai as unknown as {
    auth: typeof NOOP_API_KEY_AUTH;
  };
  mutableOpenai.auth = NOOP_API_KEY_AUTH;
  models.setProvider(openai);
  const catalogued = models.getModel("openai", ref.modelId!);
  if (catalogued) {
    // The catalog's API union is narrower than its runtime OpenAI-compatible value.
    return {
      models,
      model: {
        ...catalogued,
        maxTokens: Math.min(catalogued.maxTokens ?? cap, cap),
      } as unknown as Model<"openai-completions">,
    };
  }
  const fabricated = baseModel(
    "openai",
    ref.modelId!,
    OPENAI_DEFAULT_BASE_URL,
    "openai-completions",
    cap,
  );
  models.setProvider(
    createProvider({
      id: "openai",
      name: "OpenAI",
      baseUrl: OPENAI_DEFAULT_BASE_URL,
      auth: NOOP_API_KEY_AUTH,
      models: [fabricated],
      api: openAICompletionsApi(),
    }),
  );
  return { models, model: fabricated };
}

export interface RunCompletionOptions {
  signal: AbortSignal;
  /** Probe mode uses the tiny canned prompt; otherwise the fixed diagnostic. */
  probeMode?: boolean;
}

export async function runDiagnosticCompletion(
  ref: DiagnosticModelRef,
  opts: RunCompletionOptions,
): Promise<DiagnosticOutcome> {
  const { models, model } = resolveModel(ref);
  const allowedOrigins =
    ref.protocol === "pi_native"
      ? [OPENAI_ORIGIN]
      : ref.baseUrl
        ? [new URL(ref.baseUrl).origin]
        : [];
  if (allowedOrigins.length === 0) {
    throw new ProviderCallError(
      "MISSING_BASE_URL",
      "openai_compatible provider requires a base URL.",
    );
  }
  // `apiKey: null` is explicit keyless: send no credential header on the wire
  // and never resolve ambient credentials. A stored key is kept verbatim.
  const fetchFn = createPinnedFetch({
    allowedOrigins,
    allowPrivateNetwork: ref.allowPrivateNetwork,
    keyless: ref.apiKey === null,
  });

  const startedAt = Date.now();
  const userPrompt =
    opts.probeMode === true ? PROBE_USER_PROMPT : DIAGNOSTIC_USER_PROMPT;
  const context = {
    systemPrompt: DIAGNOSTIC_SYSTEM_PROMPT,
    messages: [
      { role: "user" as const, content: userPrompt, timestamp: Date.now() },
    ],
  };
  // Bound abort: independent controller so an output-cap overflow closes the
  // wire immediately instead of draining a stream that ignored max_tokens.
  const bound = new AbortController();
  // Option shape per pi-ai 1.8.0 docs (per-call apiKey/fetch/signal/maxRetries/
  // timeoutMs/identity); exact option typing for samplingParams is reconciled
  // with the installed package at first verification.
  const stream = models.stream(model, context, {
    // The SDK requires a truthy client key; keyless calls still carry the
    // sentinel locally and the transport strips it from the wire.
    apiKey: ref.apiKey ?? KEYLESS_CLIENT_API_KEY,
    fetch: fetchFn,
    signal: AbortSignal.any([opts.signal, bound.signal]),
    maxRetries: 1,
    maxRetryDelayMs: 5_000,
    timeoutMs: ref.timeoutMs,
    identity: { attribution: "lemma" },
    samplingParams: {
      maxTokens: Math.min(Math.max(ref.maxOutputTokens, 16), 4096),
    },
  } as never) as unknown as StreamLike;

  let text = "";
  let stopReason = "unknown";
  let errorMessage: string | null = null;
  let truncated = false;
  for await (const event of stream) {
    if (event.type === "text_delta" && typeof event.delta === "string") {
      if (text.length < MAX_OUTPUT_CHARS) {
        text += event.delta;
        if (text.length > MAX_OUTPUT_CHARS) {
          // Truncate to the validated size so the outcome always persists.
          text = text.slice(0, MAX_OUTPUT_CHARS);
        }
      }
      if (text.length >= MAX_OUTPUT_CHARS) {
        // Hard collection cap: abort the wire instead of draining a stream
        // that ignored the token bound; keep the bounded text.
        truncated = true;
        bound.abort();
        break;
      }
    } else if (event.type === "done" && typeof event.reason === "string") {
      stopReason = event.reason;
    } else if (event.type === "error") {
      stopReason = event.reason ?? "error";
      errorMessage = event.error?.errorMessage ?? null;
    }
  }
  const finalMessage = await stream.result();
  if (truncated) {
    // The completion answered and was bounded; the wire abort was ours, not
    // an error: report the truncation like an OpenAI length finish.
    stopReason = "length";
    errorMessage = null;
  } else {
    if (
      !errorMessage &&
      finalMessage.errorMessage &&
      finalMessage.stopReason === "error"
    ) {
      errorMessage = finalMessage.errorMessage;
    }
    if (
      !errorMessage &&
      (finalMessage.stopReason === "aborted" || stopReason === "aborted")
    ) {
      errorMessage = "aborted";
    }
  }
  const usage = finalMessage.usage;
  // Measure token presence, never the SDK's fabricated zero usage: pi-ai
  // initializes usage to all-zero and replaces it only when the provider
  // actually reported a usage chunk.
  const usageReported =
    usage !== undefined &&
    (usage.input ?? 0) +
      (usage.output ?? 0) +
      (usage.cacheRead ?? 0) +
      (usage.cacheWrite ?? 0) >
      0;
  const outcome: DiagnosticOutcome = {
    text,
    inputTokens:
      usageReported && typeof usage?.input === "number" ? usage.input : null,
    outputTokens:
      usageReported && typeof usage?.output === "number" ? usage.output : null,
    // Cost stays unknown (null) unless it came from known rates on measured
    // usage; the SDK's zero-forever cost total is never reported.
    costUsd:
      usageReported &&
      typeof usage?.cost?.total === "number" &&
      usage.cost.total > 0
        ? usage.cost.total
        : null,
    durationMs:
      typeof finalMessage.durationMs === "number"
        ? finalMessage.durationMs
        : Date.now() - startedAt,
    stopReason,
    errorMessage,
  };
  if (!truncated) {
    if (stopReason === "error" || finalMessage.stopReason === "error") {
      const errorDetail = outcome.errorMessage ?? "";
      const isNetworkPolicy =
        /insecure-public-http|unapproved-private|unsafe-destination|origin-change|redirect-rejected|ssl|tls|certificate|dns-error/.test(
          errorDetail,
        );
      throw new ProviderCallError(
        isNetworkPolicy ? "NETWORK_POLICY" : "PROVIDER_ERROR",
        isNetworkPolicy
          ? "The provider request was blocked by the destination network policy."
          : "The provider request failed.",
        errorDetail || undefined,
      );
    }
    if (stopReason === "aborted" || finalMessage.stopReason === "aborted") {
      throw new ProviderCallError(
        "REQUEST_ABORTED",
        "The provider request was aborted.",
      );
    }
  }
  return outcome;
}
