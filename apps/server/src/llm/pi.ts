import {
  createAssistantMessageEventStream,
  createModels,
  createProvider,
  isRetryableAssistantError,
  type AssistantMessage,
  type Model,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { createPinnedFetch } from "./transport.js";

export interface DiagnosticModelRef {
  protocol: "pi_native" | "openai_compatible";
  providerName: string;
  modelId: string;
  baseUrl: string | null;
  allowPrivateNetwork: boolean;
  apiKey: string | null;
  timeoutMs: number;
  maxOutputTokens: number;
  /**
   * P1.2-D2: whether the routed model actually supports image input (from the
   * admin-probed `models.capabilities.image`). When true the constructed
   * pi-ai model advertises `input: ["text", "image"]` so image content blocks
   * are forwarded to the provider instead of being dropped.
   */
  vision?: boolean;
  /**
   * Hard cap on collected stream text, in Unicode code points (shared
   * metric, see MAX_OUTPUT_CHARS). Defaults to MAX_OUTPUT_CHARS (the
   * internal diagnostic/reflection budget); learner-facing durable paths
   * pass MAX_LEARNER_ANSWER_LENGTH. Exceeding the cap aborts the provider
   * stream early and fails the outcome validation closed — the collected
   * text is never silently truncated.
   */
  maxOutputChars?: number;
  beforeProviderSend?: () => Promise<void>;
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
  "You are the LEMMA diagnostic probe. You answer exactly one short, factual sentence per request. If diagnostic_acknowledgement is available, call it exactly once before answering; never use any other tool.";
export const DIAGNOSTIC_USER_PROMPT =
  "Reply with the single word READY and one short sentence stating the model configuration you are running on.";
export const PROBE_USER_PROMPT = "Reply with the single word pong.";
/**
 * P2.0-F (#58): bounded title generation for global conversations. One short
 * plain-text title, at most 80 characters, from the conversation's first
 * question. The prompt and the output budget are strictly bounded; the
 * caller persists the answer fail-soft (any error leaves the title NULL).
 */
export const CONVERSATION_TITLE_SYSTEM_PROMPT =
  "You are the LEMMA conversation-title assistant. From the learner's first question in a conversation, write ONE short plain-text title of at most 80 characters that names the topic. Rules: plain text only — no Markdown, no symbols, no quotes, no emojis, no line breaks, no trailing period. Reply with the title only.";
/**
 * Hard cap on one title-generation output (tokens). Sized so reasoning-capable
 * models can finish their reasoning trace and still emit the title within the
 * budget (#82): at 64 tokens the reasoning consumed the entire cap and the
 * provider returned finish_reason "length" with null content (TITLE_EMPTY).
 * The cap never exceeds the routed model's own output limit (the caller takes
 * the min), and the visible title length stays bounded separately by
 * MAX_CONVERSATION_TITLE_LENGTH at persistence time.
 */
export const MAX_CONVERSATION_TITLE_OUTPUT_TOKENS = 512;
export const MAX_LEARNER_OUTPUT_TOKENS = 16_384;
export const MAX_INTERNAL_OUTPUT_TOKENS = 4_096;
/** Task ceilings; configured output and known native capacity may lower them. */
export type GenerationTaskProfile =
  "learner" | "diagnostic" | "reflection" | "document" | "title";
const GENERATION_OUTPUT_TOKEN_CEILINGS: Record<GenerationTaskProfile, number> =
  {
    learner: MAX_LEARNER_OUTPUT_TOKENS,
    diagnostic: MAX_INTERNAL_OUTPUT_TOKENS,
    reflection: MAX_INTERNAL_OUTPUT_TOKENS,
    document: MAX_INTERNAL_OUTPUT_TOKENS,
    title: MAX_CONVERSATION_TITLE_OUTPUT_TOKENS,
  };
/** Hard cap on the question excerpt sent for title generation (chars). */
export const MAX_CONVERSATION_TITLE_PROMPT_CHARS = 400;
/** Hard cap on one title-generation attempt (wall-clock). */
export const CONVERSATION_TITLE_TIMEOUT_MS = 10_000;

/**
 * Default hard cap on collected stream text, in Unicode code points (the
 * shared metric — see codePointLength in @lemma/contracts): the internal
 * diagnostic/reflection result budget. Callers running a learner-facing
 * path override it through DiagnosticModelRef.maxOutputChars.
 *
 * When a stream exceeds the cap the provider request is aborted early (cost
 * bound), and the terminal message carries stopReason "length", the FULL
 * collected text, and one fixed internal sentinel. Durable learner validation
 * distinguishes this application ceiling from provider finish_reason "length"
 * and rejects both without persisting the partial answer.
 */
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

/** Safe internal metadata for an application character-limit abort. */
export const OUTPUT_LIMIT_EXCEEDED_SENTINEL = "LEMMA_OUTPUT_LIMIT_EXCEEDED";

function baseModel(
  providerName: string,
  modelId: string,
  baseUrl: string,
  api: "openai-completions",
  maxTokens: number,
  vision = false,
): Model<"openai-completions"> {
  return {
    id: modelId,
    name: modelId,
    api,
    provider: providerName,
    baseUrl,
    reasoning: false,
    input: vision ? ["text", "image"] : ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens,
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: false,
      maxTokensField: "max_tokens",
    },
  };
}

function resolveModel(
  ref: DiagnosticModelRef,
  taskProfile: GenerationTaskProfile,
): {
  models: ReturnType<typeof createModels>;
  model: Model<string>;
} {
  const models = createModels();
  const cap = Math.min(
    ref.maxOutputTokens,
    GENERATION_OUTPUT_TOKEN_CEILINGS[taskProfile],
  );
  if (ref.protocol === "openai_compatible") {
    const providerId = `compat-${ref.providerName}`;
    const model = baseModel(
      providerId,
      ref.modelId!,
      ref.baseUrl!,
      "openai-completions",
      cap,
      ref.vision === true,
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
    // P1.2-D2: when the routed model is vision-capable, advertise image input so
    // image content blocks are forwarded instead of omitted by the API adapter.
    return {
      models,
      model: {
        ...catalogued,
        maxTokens: Math.min(catalogued.maxTokens ?? cap, cap),
        input: ref.vision === true ? ["text", "image"] : catalogued.input,
      } as unknown as Model<"openai-completions">,
    };
  }
  const fabricated = baseModel(
    "openai",
    ref.modelId!,
    OPENAI_DEFAULT_BASE_URL,
    "openai-completions",
    cap,
    ref.vision === true,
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

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function isLowSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
}

export function diagnosticModel(
  ref: DiagnosticModelRef,
  taskProfile: GenerationTaskProfile = "diagnostic",
) {
  const { models, model } = resolveModel(ref, taskProfile);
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

  const fetchFn = createPinnedFetch({
    allowedOrigins,
    allowPrivateNetwork: ref.allowPrivateNetwork,
    keyless: ref.apiKey === null,
  });

  const stream = models.streamSimple.bind(models);
  const maxChars = ref.maxOutputChars ?? MAX_OUTPUT_CHARS;
  models.streamSimple = (selected, context, opts) => {
    const output = createAssistantMessageEventStream();
    const limit = new AbortController();
    const signal = AbortSignal.any(
      opts?.signal ? [opts.signal, limit.signal] : [limit.signal],
    );
    const source = stream(selected, context, {
      ...opts,
      apiKey: ref.apiKey ?? KEYLESS_CLIENT_API_KEY,
      fetch: ref.beforeProviderSend
        ? async (input, init) => {
            await ref.beforeProviderSend?.();
            signal.throwIfAborted();
            return fetchFn(input, init);
          }
        : fetchFn,
      signal,
      maxRetries: 0,
      timeoutMs: ref.timeoutMs,
      transport: "sse",
      samplingParams: {
        maxTokens: model.maxTokens,
      },
    });
    void (async () => {
      try {
        let text = "";
        // Code points collected so far (the shared length metric). A
        // surrogate pair split across two deltas is counted once: a delta
        // ending on a high surrogate defers that unit until the next delta.
        let codePoints = 0;
        let pendingHighSurrogate = false;
        for await (const event of source) {
          if (event.type === "text_delta") {
            const delta = event.delta;
            text += delta;
            if (delta.length > 0) {
              let deltaPoints = [...delta].length;
              if (pendingHighSurrogate && isLowSurrogate(delta.charCodeAt(0))) {
                // The pair started in the previous delta: already counted.
                deltaPoints -= 1;
              }
              pendingHighSurrogate = isHighSurrogate(
                delta.charCodeAt(delta.length - 1),
              );
              codePoints += deltaPoints;
            }
          }
          if (codePoints > maxChars) {
            limit.abort();
            break;
          }
        }
        const message = await source.result();
        if (limit.signal.aborted && !opts?.signal?.aborted) {
          // Over the cap: abort bound the cost, and the FULL collected text
          // (never a sliced prefix) is delivered with stopReason "length" so
          // the downstream budget validation rejects the outcome closed.
          output.end(
            safeAssistantMessage(message, {
              content: [{ type: "text", text }],
              stopReason: "length",
              errorMessage: OUTPUT_LIMIT_EXCEEDED_SENTINEL,
            }),
          );
        } else if (
          message.stopReason === "error" ||
          message.stopReason === "aborted"
        ) {
          const code = providerError(message.errorMessage);
          const retryable =
            code === "PROVIDER_ERROR" && isRetryableAssistantError(message);
          output.end(
            safeAssistantMessage(message, {
              content: [],
              stopReason: message.stopReason,
              errorMessage: retryable
                ? "PROVIDER_ERROR (service unavailable)"
                : code,
            }),
          );
        } else {
          output.end(message);
        }
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        output.end({
          role: "assistant",
          content: [],
          api: selected.api,
          provider: selected.provider,
          model: selected.id,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 0,
            },
          },
          stopReason: signal.aborted ? "aborted" : "error",
          errorMessage: providerError(detail),
          timestamp: Date.now(),
        });
      }
    })();
    return output;
  };
  return { models, model };
}

function providerError(detail = "") {
  return /insecure-public-http|unapproved-private|unsafe-destination|origin-change|redirect-rejected|ssl|tls|certificate|dns-error/.test(
    detail,
  )
    ? "NETWORK_POLICY"
    : "PROVIDER_ERROR";
}
function safeAssistantMessage(
  message: AssistantMessage,
  result: Pick<AssistantMessage, "content" | "stopReason"> &
    Partial<Pick<AssistantMessage, "errorMessage">>,
): AssistantMessage {
  return {
    role: "assistant",
    content: result.content,
    api: message.api,
    provider: message.provider,
    model: message.model,
    usage: message.usage,
    stopReason: result.stopReason,
    timestamp: message.timestamp,
    ...(message.durationMs === undefined
      ? {}
      : { durationMs: message.durationMs }),
    ...(result.errorMessage === undefined
      ? {}
      : { errorMessage: result.errorMessage }),
  };
}

export function diagnosticAnswer(message: AssistantMessage): DiagnosticOutcome {
  const { usage } = message;
  const reported =
    usage.input + usage.output + usage.cacheRead + usage.cacheWrite > 0;
  return {
    text: message.content
      .map((block) => (block.type === "text" ? block.text : ""))
      .join(""),
    inputTokens: reported ? usage.input : null,
    outputTokens: reported ? usage.output : null,
    costUsd: reported && usage.cost.total > 0 ? usage.cost.total : null,
    durationMs: message.durationMs ?? 0,
    stopReason: message.stopReason,
    errorMessage: null,
  };
}

/**
 * P2.0-F (#58): one bounded, non-durable title generation over the EXISTING
 * provider route (same model/ref as the turn, capped output, capped timeout).
 * It never creates a run, a job or a durable session. Any provider failure
 * surfaces as a ProviderCallError for the caller's fail-soft handling.
 */
export async function runConversationTitleCompletion(
  ref: DiagnosticModelRef,
  question: string,
  opts: { signal: AbortSignal },
): Promise<{ title: string }> {
  const titleRef: DiagnosticModelRef = {
    protocol: ref.protocol,
    providerName: ref.providerName,
    modelId: ref.modelId,
    baseUrl: ref.baseUrl,
    allowPrivateNetwork: ref.allowPrivateNetwork,
    apiKey: ref.apiKey,
    timeoutMs: ref.timeoutMs,
    maxOutputTokens: ref.maxOutputTokens,
    vision: false,
  };
  const { models, model } = diagnosticModel(titleRef, "title");
  // The user turn states the role of the excerpt explicitly (and stays
  // distinguishable from the conversation turn wire on the same route).
  const prompt = `The learner's first question in the conversation:\n${question
    .slice(0, MAX_CONVERSATION_TITLE_PROMPT_CHARS)
    .trim()}`;
  const message = await models
    .streamSimple(
      model,
      {
        systemPrompt: CONVERSATION_TITLE_SYSTEM_PROMPT,
        messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
      },
      {
        signal: opts.signal,
        identity: {
          attribution: {
            name: "LEMMA",
            url: "https://github.com/rawmnr/lemma",
          },
        },
      },
    )
    .result();
  if (message.stopReason === "aborted") {
    throw new ProviderCallError(
      "REQUEST_ABORTED",
      "The title generation request was aborted.",
    );
  }
  if (message.stopReason === "error") {
    throw new ProviderCallError(
      "PROVIDER_ERROR",
      message.errorMessage === "NETWORK_POLICY"
        ? "The provider request was blocked by the destination network policy."
        : "The provider request failed.",
    );
  }
  const title = diagnosticAnswer(message).text.trim();
  if (title.length === 0) {
    throw new ProviderCallError("TITLE_EMPTY", "No title generated.");
  }
  return { title };
}
export async function runDiagnosticCompletion(
  ref: DiagnosticModelRef,
  opts: { signal: AbortSignal; probeMode?: boolean },
): Promise<DiagnosticOutcome> {
  const { models, model } = diagnosticModel(ref);
  let responseStatus: number | undefined;
  const message = await models
    .streamSimple(
      model,
      {
        ...(opts.probeMode === true
          ? {}
          : { systemPrompt: DIAGNOSTIC_SYSTEM_PROMPT }),
        messages: [
          {
            role: "user",
            content:
              opts.probeMode === true
                ? PROBE_USER_PROMPT
                : DIAGNOSTIC_USER_PROMPT,
            timestamp: Date.now(),
          },
        ],
      },
      {
        signal: opts.signal,
        identity: {
          attribution: {
            name: "LEMMA",
            url: "https://github.com/rawmnr/lemma",
          },
        },
        onResponse: ({ status }) => {
          responseStatus = status;
        },
      },
    )
    .result();
  if (message.stopReason === "aborted") {
    throw new ProviderCallError(
      "REQUEST_ABORTED",
      "The provider request was aborted.",
    );
  }
  if (message.stopReason === "error") {
    if (message.errorMessage === "NETWORK_POLICY") {
      throw new ProviderCallError(
        "NETWORK_POLICY",
        "The provider request was blocked by the destination network policy.",
      );
    }
    throw new ProviderCallError(
      "PROVIDER_ERROR",
      responseStatus === undefined
        ? "The provider request failed."
        : `The provider returned HTTP ${responseStatus}.`,
    );
  }
  return diagnosticAnswer(message);
}
