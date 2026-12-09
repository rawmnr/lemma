import type { SttStatus, TranscriptionResult } from "@lemma/contracts";
import type { AppDb } from "../db/pool.js";
import type { Principal } from "../db/principal.js";
import type { Envelope } from "../crypto/envelope.js";
import { ApiError } from "../http/errors.js";
import { resolveAuthorizedBlock, type AskRepo } from "../ask/ask-service.js";
import {
  providerSecretContext,
  resolveRoutedModel,
} from "../providers/secrets.js";
import {
  transcribeAudio,
  TranscriptionError,
  type SttAudio,
  type SttModelRef,
} from "./transcribe.js";

/**
 * P1.3-A speech-to-text service. Transcription is independent of Pi Durable
 * and the reasoning model: it resolves the `speech_to_text` capability route
 * (same admin routing table as every other role), authorizes the semantic
 * anchor against the immutable revision under the caller's principal, and
 * performs one bounded provider call. Raw audio is never persisted; only the
 * resulting text is returned to the caller.
 */

export interface SttServiceDeps {
  db: AppDb;
  envelope: Envelope | null;
}

const OPENAI_WHISPER_BASE_URL = "https://api.openai.com/v1";

/**
 * Whether the instance has a usable speech_to_text route (read-only). A route
 * counts as configured only when the model and provider are enabled AND the
 * provider can actually authenticate (an explicit keyless flag or a stored
 * credential) — otherwise the first dictation would fail after upload.
 */
export async function getSttStatus(deps: SttServiceDeps): Promise<SttStatus> {
  const resolution = await resolveRoutedModel(deps.db, "speech_to_text");
  if (resolution.kind !== "ok") {
    return {
      implemented: true,
      configured: false,
      providerName: null,
      modelName: null,
    };
  }
  const { model, provider, secret } = resolution.config;
  const hasCredential = provider.keyless === true || secret !== null;
  const configured = model.enabled && provider.enabled && hasCredential;
  return {
    implemented: true,
    configured,
    providerName: provider.name,
    modelName: model.displayName,
  };
}

/**
 * Builds the provider reference for the routed speech_to_text model, opening
 * the stored credential with the shared envelope context. Fails closed with
 * explicit codes — no ambient credentials and no silent fallback provider.
 */
async function sttModelRef(deps: SttServiceDeps): Promise<SttModelRef> {
  const resolution = await resolveRoutedModel(deps.db, "speech_to_text");
  if (resolution.kind === "missing") {
    throw new ApiError(
      503,
      "STT_NOT_CONFIGURED",
      "Speech-to-text is not configured; an administrator must route the speech_to_text capability to a model.",
    );
  }
  const { model, provider, secret } = resolution.config;
  if (!model.enabled) {
    throw new ApiError(
      503,
      "STT_MODEL_DISABLED",
      "The routed speech-to-text model is disabled.",
    );
  }
  if (!provider.enabled) {
    throw new ApiError(
      503,
      "STT_PROVIDER_DISABLED",
      "The speech-to-text provider is disabled.",
    );
  }
  let apiKey: string | null = null;
  if (provider.keyless !== true) {
    if (!secret) {
      throw new ApiError(
        503,
        "STT_MISSING_CREDENTIAL",
        "No API key is configured for the speech-to-text provider.",
      );
    }
    if (!deps.envelope) {
      throw new ApiError(
        500,
        "MISSING_ENCRYPTION_KEY",
        "Encryption key is not configured.",
      );
    }
    if (secret.keyIdentifier !== deps.envelope.keyId) {
      throw new ApiError(
        500,
        "SECRET_KEY_ROTATED",
        "Secret was sealed with a different master key; re-enter the API key.",
      );
    }
    apiKey = deps.envelope.open(
      secret.payload,
      providerSecretContext(provider.id),
    );
  }
  if (provider.protocol === "pi_native") {
    // pi_native has no configurable base URL: use the standard OpenAI
    // Whisper-compatible endpoint.
    return {
      providerName: provider.name,
      modelId: model.modelId,
      baseUrl: OPENAI_WHISPER_BASE_URL,
      allowPrivateNetwork: false,
      apiKey,
      timeoutMs: provider.timeoutMs,
    };
  }
  if (!provider.baseUrl) {
    throw new ApiError(
      503,
      "STT_MISSING_BASE_URL",
      "The speech-to-text provider has no base URL.",
    );
  }
  return {
    providerName: provider.name,
    modelId: model.modelId,
    baseUrl: provider.baseUrl,
    allowPrivateNetwork: provider.allowPrivateNetwork,
    apiKey,
    timeoutMs: provider.timeoutMs,
  };
}

export interface TranscribeInput {
  anchor: { documentId: string; revisionId: string; blockId: string };
  audio: SttAudio;
  signal: AbortSignal;
}

/**
 * Transcribes one recording for an authenticated learner. The anchor is
 * authorized against the immutable revision first (ownership), then the
 * routed provider is called with a hard execution timeout. Returns the raw
 * transcription only — submission of any question remains an explicit
 * learner action through the Ask flow.
 */
export async function transcribeForAnchor(
  deps: SttServiceDeps,
  principal: Principal,
  input: TranscribeInput,
): Promise<TranscriptionResult> {
  const repo: AskRepo = { db: deps.db };
  const resolved = await resolveAuthorizedBlock(
    repo,
    principal,
    input.anchor.documentId,
    input.anchor.revisionId,
    input.anchor.blockId,
  );
  if (resolved.kind === "missing") {
    throw new ApiError(
      404,
      "DOCUMENT_NOT_FOUND",
      "Document or revision not found.",
    );
  }
  if (resolved.kind === "block_missing") {
    throw new ApiError(
      404,
      "BLOCK_NOT_FOUND",
      "Block not found in this document revision.",
    );
  }
  const ref = await sttModelRef(deps);
  try {
    const outcome = await transcribeAudio(ref, input.audio, {
      signal: input.signal,
    });
    return {
      text: outcome.text,
      model: ref.modelId,
      latencyMs: outcome.latencyMs,
    };
  } catch (err) {
    if (err instanceof TranscriptionError) {
      if (err.code === "TRANSCRIPTION_TIMEOUT") {
        throw new ApiError(
          504,
          err.code,
          "The transcription request timed out.",
        );
      }
      if (err.code === "NETWORK_POLICY") {
        throw new ApiError(
          502,
          err.code,
          "The transcription destination was denied by the network policy.",
        );
      }
      throw new ApiError(502, err.code, "The transcription provider failed.");
    }
    throw err;
  }
}
