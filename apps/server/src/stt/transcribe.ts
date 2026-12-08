import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AUDIO_EXTENSION, type SttAudioFormat } from "./audio.js";
import {
  createProviderFetch,
  ProviderSecurityError,
  type ProviderFetch,
} from "../providers/secure-fetch.js";

/**
 * P1.3-A speech-to-text provider call. Talks to a configured
 * Whisper-compatible endpoint (OpenAI-style `POST /audio/transcriptions`
 * multipart upload) through the same SSRF-hardened pinned transport as the
 * reasoning providers: only the exact configured origin is reachable, no
 * redirects, no ambient credentials (an explicit stored API key or keyless),
 * and a hard execution timeout. Audio bytes live only for the duration of
 * the request — nothing is written to disk.
 */

export interface SttModelRef {
  providerName: string;
  modelId: string;
  /** Configured provider base URL, optionally with a path prefix (e.g. /v1). */
  baseUrl: string;
  allowPrivateNetwork: boolean;
  /** Decrypted stored API key, or null for an explicit keyless provider. */
  apiKey: string | null;
  timeoutMs: number;
}

export interface SttAudio {
  bytes: Uint8Array;
  format: SttAudioFormat;
  contentType: string;
}

/** Typed transcription failure; `code` is safe to return to the client. */
export class TranscriptionError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "TranscriptionError";
  }
}

const whisperResponseSchema = z.object({
  text: z.string().max(4_000),
});

const CONTENT_TYPES: Record<SttAudioFormat, string> = {
  webm: "audio/webm",
  ogg: "audio/ogg",
  mp4: "audio/mp4",
  wav: "audio/wav",
  mpeg: "audio/mpeg",
  flac: "audio/flac",
};

/** Builds the transcription endpoint URL from the configured base URL. */
export function transcriptionEndpoint(baseUrl: string): {
  origin: string;
  path: string;
} {
  const base = new URL(baseUrl);
  const prefix = base.pathname.replace(/\/+$/, "");
  return {
    origin: base.origin,
    path: `${prefix}/audio/transcriptions`,
  };
}

/**
 * Serializes one multipart/form-data body. Built by hand (rather than via
 * FormData) because undici's `request` only accepts its own FormData class;
 * the pinned transport passes Buffer bodies through unchanged.
 */
export function buildMultipartBody(
  fields: readonly { name: string; value: string }[],
  file: {
    name: string;
    filename: string;
    contentType: string;
    bytes: Uint8Array;
  },
): { body: Buffer; contentType: string } {
  const boundary = `----lemma-stt-${randomUUID()}`;
  const parts: Buffer[] = [];
  for (const field of fields) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${field.name}"\r\n\r\n${field.value}\r\n`,
      ),
    );
  }
  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${file.name}"; filename="${file.filename}"\r\nContent-Type: ${file.contentType}\r\n\r\n`,
    ),
  );
  parts.push(Buffer.from(file.bytes));
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return {
    body: Buffer.concat(parts),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

export interface TranscribeOptions {
  signal: AbortSignal;
  /** Test seam: defaults to a pinned secure fetch against the configured origin. */
  fetchFn?: ProviderFetch;
}

export async function transcribeAudio(
  ref: SttModelRef,
  audio: SttAudio,
  opts: TranscribeOptions,
): Promise<{ text: string; durationMs: number }> {
  const { origin, path } = transcriptionEndpoint(ref.baseUrl);
  const fetchFn =
    opts.fetchFn ??
    createProviderFetch({
      origin,
      allowPrivateOrigin: ref.allowPrivateNetwork,
    });

  const multipart = buildMultipartBody(
    [
      { name: "model", value: ref.modelId },
      { name: "response_format", value: "json" },
    ],
    {
      name: "file",
      filename: `recording.${AUDIO_EXTENSION[audio.format]}`,
      contentType: audio.contentType,
      bytes: audio.bytes,
    },
  );

  const headers: Record<string, string> = {
    "content-type": multipart.contentType,
  };
  if (ref.apiKey !== null) {
    headers["authorization"] = `Bearer ${ref.apiKey}`;
  }

  const startedAt = Date.now();
  let response: Response;
  try {
    response = await fetchFn(path, {
      method: "POST",
      headers,
      body: new Uint8Array(multipart.body),
      signal: AbortSignal.any([
        opts.signal,
        AbortSignal.timeout(ref.timeoutMs + 5_000),
      ]),
    });
  } catch (err) {
    if (err instanceof ProviderSecurityError) {
      throw new TranscriptionError(
        "NETWORK_POLICY",
        "The transcription destination was denied by the network policy.",
      );
    }
    if (
      err instanceof Error &&
      (err.name === "AbortError" ||
        err.name === "TimeoutError" ||
        (err as { code?: string }).code === "UND_ERR_ABORTED" ||
        (err as { code?: string }).code === "UND_ERR_HEADERS_TIMEOUT")
    ) {
      throw new TranscriptionError(
        "TRANSCRIPTION_TIMEOUT",
        "The transcription request timed out.",
      );
    }
    throw new TranscriptionError(
      "PROVIDER_UNREACHABLE",
      "The transcription provider could not be reached.",
    );
  }

  // Always drain or cancel the body so the pinned connection is released.
  let payload: unknown;
  try {
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new TranscriptionError(
        "PROVIDER_ERROR",
        `The transcription provider rejected the request (HTTP ${response.status}).`,
      );
    }
    payload = await response.json();
  } catch (err) {
    if (err instanceof TranscriptionError) throw err;
    throw new TranscriptionError(
      "INVALID_PROVIDER_RESPONSE",
      "The transcription provider returned an unreadable response.",
    );
  }

  const parsed = whisperResponseSchema.safeParse(payload);
  if (!parsed.success) {
    throw new TranscriptionError(
      "INVALID_PROVIDER_RESPONSE",
      "The transcription provider response did not match the expected shape.",
    );
  }
  return { text: parsed.data.text, durationMs: Date.now() - startedAt };
}

export { CONTENT_TYPES as STT_CONTENT_TYPES };
