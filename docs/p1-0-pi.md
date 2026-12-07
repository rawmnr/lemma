# P1.0 — `@earendil-works/pi-ai` qualification (lowest-level Pi layer)

Date: 2026-12-07 · Scope: backend/web only · Method: pinned npm package source (`dist/` of the published tarball), official docs at the pinned tag, and local deterministic synthetic HTTP experiments (Node `v24.13.0`, `127.0.0.1` only, no root/repo configuration touched, no adapter implemented).

**Headline:** pin `1.8.0` (MIT, Node ≥ 22.19.0, exact-pinned deps). Everything needed for a per-call credential and per-call transport guard is exposed on every call — but **pi-ai itself does not pin DNS or deny redirects**; a destination guard MUST be supplied by the caller via `options.fetch`.

## 1. Pin, engines, license

| | |
|---|---|
| Package | `@earendil-works/pi-ai` |
| **Pin** | **`1.8.0`** (latest; npm modified 2026-12-03; Git tag `v1.8.0` = commit `867444aa64f64a5dd69efe74a620530fa5fd37ea`) |
| License | MIT — repo `LICENSE`, "Copyright (c) 2026 Earendil Inc." |
| Engines | `node >= 22.19.0`; LEMMA Node 24.13.0 ✓. `"type": "module"` (ESM only). `legacy-node20` dist-tag exists at `0.74.2` (not needed) |
| Deps (all exactly pinned, no ranges) | `openai` 7.59.0, `@anthropic-ai/sdk` 0.129.0, `@google/genai` 3.6.1, `@aws-sdk/client-bedrock-runtime` 3.1127.0, `@aws-sdk/credential-provider-node` 3.972.82, `@smithy/node-http-handler` 4.12.1, `http-proxy-agent`/`https-proxy-agent` 9.1.0, `partial-json` 0.1.7, `@earendil-works/pi-schema` 1.8.0, `@earendil-works/pi-telemetry` 1.8.0 |
| Size | 4.72 MB unpacked (`dist` + README only) |

Official: [npm](https://www.npmjs.com/package/@earendil-works/pi-ai) · [repo](https://github.com/earendil-works/pi) (`packages/ai`) · [tag v1.8.0](https://github.com/earendil-works/pi/tree/v1.8.0) · [README@v1.8.0](https://github.com/earendil-works/pi/blob/v1.8.0/packages/ai/README.md) · [LICENSE](https://github.com/earendil-works/pi/blob/v1.8.0/LICENSE).

## 2. Architecture

`createModels()` → `Models` collection of `createProvider()` providers. Each provider declares auth, a model list, and an API implementation module; all request options are passed **per call** from `Models.stream/complete(model, context, options)` down to the adapter. `options` type: `ApiStreamOptions` = `StreamOptions` + provider-specific fields.

## 3. Native protocols and custom OpenAI-compatible support

Adapters (`dist/api/*.js`) hand the wire protocol to official SDKs:

| API id (`model.api`) | Wire protocol / SDK |
|---|---|
| `openai-completions` | OpenAI Chat Completions via `openai` SDK, per-call client, `maxRetries: 0` + pi retry wrapper |
| `openai-responses` | OpenAI Responses (native) via `openai` SDK — same per-call client/retry pattern |
| `azure-openai-responses`, `openai-codex-responses` | Azure Responses; Codex (WebSocket transport, not fetch-overridable) |
| `anthropic-messages` | Anthropic Messages via `@anthropic-ai/sdk` (client cached per apiKey+federation+fetch) |
| `google-generative-ai`, `google-vertex` | Google GenAI SDK / Vertex |
| `mistral-conversations`, `bedrock-converse-stream` | Mistral Conversations; AWS Bedrock Converse (Smithy, SigV4) |
| `pi-messages` | Pi's own protocol for pi backends (pi-gateway style JSON+SSE) |
| `openai-decisions`, `pi-decision`, `typesafe-system-one`, `cloudflare-workers-ai-system-one`, `llama-cpp-classify` | Classifier/structured APIs |
| `openrouter-chat-images`, `openrouter-images`, `pi-image` | Image generation |

**Custom OpenAI-compatible** endpoints (Ollama, vLLM, LM Studio, LiteLLM, self-hosted…): `createProvider({ id, auth, models, api: { stream, streamSimple } })` with per-model `baseUrl`, exactly as in the [Custom Providers](https://github.com/earendil-works/pi/blob/v1.8.0/packages/ai/README.md#custom-providers) section. Compatibility flags auto-detect from `baseUrl` for known hosts (`api.openai.com`, `openrouter.ai`, `deepseek.com`, `cerebras.ai`, `api.together.ai`, `api.z.ai`, `integrate.api.nvidia.com`, Cloudflare…), or are set explicitly via model `compat` ([OpenAI Compatibility Settings](https://github.com/earendil-works/pi/blob/v1.8.0/packages/ai/README.md#openai-compatibility-settings)): `supportsStore`, `supportsDeveloperRole` (system→`developer` only for `api.openai.com` by default), `supportsReasoningEffort`, `supportsUsageInStreaming`, `supportsStrictMode`, `supportsOpenAIGrammarTools`, `maxTokensField` (`max_completion_tokens`|`max_tokens`), `thinkingFormat` (10 formats incl. openai/openrouter/deepseek/qwen/chat-template), `cacheControlFormat: "anthropic"`, session-affinity headers, etc.

## 4. Per-call credentials

Resolution order (per call, source: `dist/auth/resolve.js` + `Models.applyAuth`):
1. `options.apiKey` (when the provider declares `apiKey` auth) — wins over everything;
2. stored credential in the injectable `CredentialStore` (`createModels({ credentials })`, keyed by provider id, serialized writes);
3. ambient env vars (candidate names from `auth.apiKey.name`/`envApiKeyAuth(name, envVars)`); `options.env` overlays process env per call;
4. OAuth stored credentials refresh under a lock with a 5-minute validity window.

Per-call shaping continues after auth: `auth.baseUrl`/`auth.headers` overrides, then `options.headers` (caller wins), then awaited `options.transformHeaders` as the last header pass; `options.identity` sets User-Agent/client attribution. **Experiment T1/T2:** `Bearer test-key-alpha` (per-call `apiKey`) and `Bearer env-key-777` (per-call `env`, no process.env) both observed verbatim in the `Authorization` header of the actual HTTP request.

## 5. Per-call transport & destination enforcement — critical

- Default transport is `globalThis.fetch` (`FetchFunction`). The per-call `options.fetch` is honored by the adapters (`openai-completions` constructs a fresh SDK client with `fetch` per call; `openai-responses` same; Anthropic client keyed by fetch). `json-request.js` (pi-messages/pi-image/pi-decision/classifier JSON paths) also uses `options.fetch`. (WebSocket transports — OpenAI Codex — are not fetch-overridable; documented in the types.)
- **No built-in DNS pin and no redirect denial.** There is no `redirect: "manual"` anywhere in `dist/`; provider requests adopt the platform fetch default (follow).
- **Experiment T3 — redirect followed by default:** server responded `302 → http://127.0.0.1:8102/…` to a completion request; pi-ai followed it, fetch downgraded POST→GET, the second (unrelated) destination answered, and its response was accepted as the valid completion. The cross-origin redirect also caused the platform to strip `Authorization` (no credential leaked *to* the redirect target — that is fetch behavior, not pi policy). Bottom line: **pi-ai will happily complete through any destination a server points at.**
- **Experiment T4 — the enforcement seam exists:** a caller-supplied `fetch` wrapper (`redirect: "manual"`, allowlist the provider `baseUrl`, reject `3xx/location`) pinned the destination and denied the redirect; the denial surfaced as a stream `error` event (`Connection error.: REDIRECT-BLOCKED 302 -> http://127.0.0.1:8102/v1/chat/completions`, `stopReason: "error"`), and only the pinned URL was ever fetched.

**Integration consequence for LEMMA:** destination control must be layered per call at `options.fetch` (one wrapper around the LLM's fetch that (a) allowlists `model.baseUrl` host/port, (b) uses `redirect: "manual"` and rejects 3xx, (c) optionally pins DNS by resolving the hostname itself and talking to the resolved address). Same for credential hygiene: pass `options.apiKey`/`options.env` per call rather than ambient env.

## 6. Stream, abort, usage, errors

- **Event protocol** (one `AssistantMessageEventStream` per call, `s.result()` never throws): `start` → `text_start/delta/end`, `thinking_start/delta/end`, `toolcall_start/delta/end` (partial JSON argument streaming built on `partial-json`), then `done` (`reason: stop|length|toolUse|deferred`) or `error` (`reason: error|aborted`). `partial` is a live response-so-far snapshot on every event. **Experiment T1:** exact order `start, text_start, text_delta×4, text_end, done`.
- **Abort:** `options.signal` (AbortSignal); per-attempt timing — SDK-backed adapters pass `timeoutMs` to the SDK (fresh each retried request), JSON adapters compose `options.signal` with `AbortSignal.timeout` via `AbortSignal.any` — and sleep between retries is abort-interruptible. Abort → `error` event with `reason: "aborted"`, final message `stopReason: "aborted"`, partial content/usage preserved. **Experiment T5** confirmed.
- **Usage:** provider token splits (`input/output/cacheRead/cacheWrite`, optional `reasoning`/`imageOutput`) parsed into `Usage`; cost computed from catalog rates (per-1M-token `ModelCost`) unless the provider reports cost (`totalFromProvider`, e.g. OpenRouter); `durationMs` on the final message. **Experiment T1:** `{input:12, output:8, cacheRead:0, cacheWrite:0, reasoning:0, totalTokens:20, cost.total:0.00018}` computed from catalog rates exactly.
- **Errors/retries:** streaming failures never throw (error event carries stringified provider body in `errorMessage`); auth setup failures may emit `error` without `start`; direct `streamSimple` throws synchronously on missing auth. Retry policy mirrors the OpenAI/Anthropic SDK policy (`408/409/429/5xx` retryable, `x-should-retry` header override, `Retry-After`/`retry-after-ms` honored with a 60 s default cap via `maxRetryDelayMs`), executed by pi's own wrapper because the SDKs are called with `maxRetries: 0`. **Verified:** 401 → no retry (1 hit); 429 + `Retry-After: 0` + `maxRetries: 1` → exactly one retry, second attempt succeeded (2 hits); **default `maxRetries` on SDK-backed adapters is 0** (429 surfaced immediately, 1 hit) — the `json-request` JSON/pi-messages path defaults to 2. Operational caveat observed: a `429` without `Content-Type: application/json` on a streaming request is streamed back as raw characters by the SDK (error detection then falls to pi's "stream ended without finish_reason"); providers behind LEMMA should be configured to send proper JSON error responses.

## 7. Images, tools, structured

- **Image input:** `ImageContent` blocks in user messages, gated by `model.input` modality (`"image"`); OpenRouter/Copilot vision handled (dynamic Copilot headers).
- **Image generation:** distinct `ImageModel` type + `generateImages()` (`openrouter-chat-images`, `openrouter-images`, `pi-image` APIs), image+text output blocks, usage/cost.
- **Tools:** tool declarations are JSON Schema (`pi-schema` builders, TypeBox, or plain JSON); strict JSON-schema constrained sampling (`supportsStrictMode`, OpenAI grammar tools on capable built-ins); partial-JSON argument streaming via `toolcall_delta`; arguments validated; `toolUse` stop reason. **Experiment T7 (in-process, shipped `fauxProvider`):** full loop verified — `toolcall_start/delta/end` events with parsed `{text:"hi"}`, `stopReason: "toolUse"`, tool-result message accepted, follow-up completion succeeded.
- **Structured:** classifier model type returns typed answers with probabilities/confidence (`typesafe-system-one`, `cloudflare-workers-ai-system-one`, `llama-cpp-classify`, `openai-decisions`, `pi-decision`).

## 8. Experiment record (synthetic, deterministic)

Local fake OpenAI Chat Completions SSE servers on `127.0.0.1:8101`/`8102` (real OpenAI chunk format incl. `finish_reason` + `include_usage` chunk). pi-ai `1.8.0` via npm, driver against `openAICompletionsApi` adapter. 23/23 HTTP checks + 6/6 faux checks passed:

| Check | Result |
|---|---|
| T1 per-call apiKey / event order / usage / cost / stop / content / duration | PASS (Bearer `test-key-alpha` seen in-trace; exact event order; usage; catalog cost) |
| T2 per-call env credential (no `process.env`) | PASS (Bearer `env-key-777`) |
| T3 redirect followed by default / POST→GET downgrade / auth stripped cross-origin | PASS (302 followed to 2nd destination; completion accepted from it) |
| T4 `options.fetch` DNS-pin allowlist + `redirect:"manual"` denial | PASS (only pinned URL touched; `REDIRECT-BLOCKED 302` → error event) |
| T5 abort mid-stream → `error`/`aborted`, partial content kept | PASS |
| T6 401 no-retry · 429 retried once with `maxRetries:1` · default 0 retries | PASS (1 / 2 / 1 hits respectively) |
| T7 faux tool-call loop incl. partial-JSON streaming | PASS |

## 9. LEMMA integration surface at a glance

Per-call options on `Models.stream/complete(model, context, options)` (provider-agnostic core): `apiKey`, `env`, `fetch` ← **transport guard seam**, `signal`, `timeoutMs`, `maxRetries`, `maxRetryDelayMs`, `headers`, `transformHeaders` (awaited post-merge), `identity`, `onPayload` (inspect/replace payload pre-send), `onResponse` (per response incl. retried attempts), `telemetry` (span), `sessionId`+`cacheRetention` (session affinity), `reasoning`/`thinkingBudgets`, `samplingParams`, `toolChoice`. Subpath entry points: `@earendil-works/pi-ai` (core), `/api/*` (adapters), `/providers/*` (factories incl. `providers/all` `builtinModels()`), `/compat` (deprecated global API), `/models`, `/oauth`.

Follow-ups not done here (documented only): browser bundling/tree-shaking behavior, OAuth loopback login on Windows, WebSocket Codex transport, AWS credential chaining. All experiment artifacts live outside the repo; no commit made.