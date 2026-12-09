import { Hono } from "hono";
import {
  sttAnchorSchema,
  sttStatusSchema,
  transcriptionResultSchema,
} from "@lemma/contracts";
import type { AppContext } from "../app.js";
import type { AppEnv, SessionUser } from "../http/env.js";
import { httpError } from "../http/errors.js";
import { makeRequireUser } from "../http/middleware.js";
import { resolveAuthorizedBlock, type AskRepo } from "../ask/ask-service.js";
import { validateAudio } from "./audio.js";
import { SttAdmission } from "./admission.js";
import { getSttStatus, transcribeForAnchor } from "./stt-service.js";

function principalOf(user: SessionUser) {
  return { id: user.id, role: user.role };
}

/** Fixed upload deadline for reading an audio body; not configurable. */
export const STT_UPLOAD_DEADLINE_MS = 30_000;

export type BodyReadFailure = "too_large" | "timeout" | "aborted";

export class BodyReadError extends Error {
  constructor(
    public readonly reason: BodyReadFailure,
    message: string,
  ) {
    super(message);
    this.name = "BodyReadError";
  }
}

function abortWatcher(
  signal: AbortSignal,
  deadlineMs: number,
): { deadline: AbortSignal; aborted: Promise<never> } {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(deadlineMs)]);
  const aborted = new Promise<never>((_resolve, reject) => {
    const onAbort = () => {
      reject(
        new BodyReadError(
          signal.aborted ? "aborted" : "timeout",
          signal.aborted
            ? "The upload was aborted."
            : "The upload deadline expired.",
        ),
      );
    };
    if (deadline.aborted) onAbort();
    else deadline.addEventListener("abort", onAbort, { once: true });
  });
  // Never leave the watcher's rejection unhandled.
  aborted.catch(() => undefined);
  return { deadline, aborted };
}

/**
 * Reads a request body incrementally with a hard byte cap and deadline. Only
 * the first `maxBytes` bytes are ever buffered; beyond the cap the stream is
 * cancelled immediately rather than drained, so a missing or lying
 * Content-Length (or a chunked upload) can neither make the server hold an
 * unbounded body nor keep a rejected connection lingering. The upload stream
 * is also cancelled when the deadline expires or the client aborts. The
 * reader lock is released on every path.
 */
export async function readBoundedBody(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  deadlineMs: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let overflow = false;
  let cancelStream = false;
  const { aborted } = abortWatcher(signal, deadlineMs);
  try {
    while (true) {
      const pending = reader.read();
      // If the race is lost, this read is abandoned; swallow its rejection.
      pending.catch(() => undefined);
      const { done, value } = await Promise.race([pending, aborted]);
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        // Stop reading right away; the stream is cancelled in `finally`.
        overflow = true;
        cancelStream = true;
        chunks.length = 0;
        total = 0;
        break;
      }
      chunks.push(value);
    }
  } catch (err) {
    // Deadline expired or the client aborted: cancel the upload so no more
    // bytes flow on a connection we are already rejecting.
    cancelStream = true;
    throw err;
  } finally {
    if (cancelStream) await reader.cancel().catch(() => undefined);
    try {
      reader.releaseLock();
    } catch {
      // Abandoned reads were already settled by cancel; nothing to release.
    }
  }
  if (overflow) {
    throw new BodyReadError(
      "too_large",
      `The upload exceeds the ${maxBytes}-byte limit.`,
    );
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
}

/**
 * Drains and discards an unread request body so early rejections (before the
 * audio is consumed) never leave a half-read stream behind. Bounded by the
 * same upload deadline; on deadline or client abort the stream is cancelled
 * instead of drained, and the reader lock is released on every path.
 */
export async function discardRequestBody(
  stream: ReadableStream<Uint8Array> | null,
  signal: AbortSignal,
  deadlineMs = STT_UPLOAD_DEADLINE_MS,
): Promise<void> {
  if (!stream) return;
  const reader = stream.getReader();
  let cancelStream = false;
  try {
    const { aborted } = abortWatcher(signal, deadlineMs);
    while (true) {
      const pending = reader.read();
      pending.catch(() => undefined);
      const { done } = await Promise.race([pending, aborted]);
      if (done) break;
    }
  } catch {
    // Deadline expired or the client aborted: cancel so the connection does
    // not linger past the rejection response.
    cancelStream = true;
  } finally {
    // Best effort: the response is already being sent. The lock is released
    // even when the drain failed midway.
    if (cancelStream) await reader.cancel().catch(() => undefined);
    try {
      reader.releaseLock();
    } catch {
      // Abandoned reads were already settled by cancel.
    }
  }
}

/**
 * P1.3-A speech-to-text HTTP surface. Both endpoints require an authenticated,
 * non-disabled session. The transcription endpoint takes the raw audio bytes
 * as the request body (Content-Type = the MediaRecorder MIME type) plus the
 * semantic anchor as query parameters. Order of operations is deliberate:
 * authenticate and reject disabled accounts, validate the anchor, acquire an
 * admission slot, and only then consume the audio — streamed with a byte cap
 * and an upload deadline — and authorize the anchor again inside the service
 * before any provider call. Audio is validated (format, magic bytes, size,
 * best-effort duration) and never persisted.
 */
export function sttApi(ctx: AppContext): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const requireUser = makeRequireUser(ctx.auth, ctx.config);
  app.use("*", requireUser);
  const deps = { db: ctx.db, envelope: ctx.envelope };
  const admission = new SttAdmission();

  // Whether a usable speech_to_text route is configured (including
  // credentials), so clients can disable the microphone control and name the
  // provider before any audio leaves the device.
  app.get("/status", async (c) => {
    return c.json(sttStatusSchema.parse(await getSttStatus(deps)));
  });

  app.post("/transcribe", async (c) => {
    const user = c.get("user");
    if (user.banned) {
      await discardRequestBody(c.req.raw.body, c.req.raw.signal);
      return httpError(c, 403, "ACCOUNT_DISABLED", "This account is disabled.");
    }
    const anchorParsed = sttAnchorSchema.safeParse({
      documentId: c.req.query("documentId") ?? "",
      revisionId: c.req.query("revisionId") ?? "",
      blockId: c.req.query("blockId") ?? "",
    });
    if (!anchorParsed.success) {
      await discardRequestBody(c.req.raw.body, c.req.raw.signal);
      return httpError(
        c,
        400,
        "VALIDATION_ERROR",
        "Query parameters documentId, revisionId and blockId must be UUIDs.",
      );
    }

    const decision = admission.tryAcquire(user.id);
    if (!decision.ok) {
      await discardRequestBody(c.req.raw.body, c.req.raw.signal);
      return httpError(
        c,
        429,
        decision.reason === "rate"
          ? "STT_RATE_LIMITED"
          : "STT_TOO_MANY_INFLIGHT",
        decision.reason === "rate"
          ? "Too many transcription requests — slow down."
          : "Too many transcriptions in progress — try again shortly.",
      );
    }
    try {
      // Authorize the anchor BEFORE consuming any audio bytes.
      const repo: AskRepo = { db: ctx.db };
      const resolved = await resolveAuthorizedBlock(
        repo,
        principalOf(user),
        anchorParsed.data.documentId,
        anchorParsed.data.revisionId,
        anchorParsed.data.blockId,
      );
      if (resolved.kind === "missing") {
        return httpError(
          c,
          404,
          "DOCUMENT_NOT_FOUND",
          "Document or revision not found.",
        );
      }
      if (resolved.kind === "block_missing") {
        return httpError(
          c,
          404,
          "BLOCK_NOT_FOUND",
          "Block not found in this document revision.",
        );
      }

      const limits = {
        maxAudioBytes: ctx.config.sttMaxAudioBytes,
        maxDurationSeconds: ctx.config.sttMaxDurationSeconds,
      };
      const contentType = c.req.header("content-type") ?? null;
      // Cheap early reject on a declared length; the streamed read below is
      // the authoritative bound when the header is absent or wrong.
      const declaredLength = Number(c.req.header("content-length") ?? "0");
      if (declaredLength > limits.maxAudioBytes) {
        await discardRequestBody(c.req.raw.body, c.req.raw.signal);
        return httpError(
          c,
          413,
          "AUDIO_TOO_LARGE",
          `The recording exceeds the ${limits.maxAudioBytes}-byte limit.`,
        );
      }
      if (!c.req.raw.body) {
        return httpError(c, 400, "EMPTY_AUDIO", "The recording is empty.");
      }
      let bytes: Uint8Array;
      try {
        bytes = await readBoundedBody(
          c.req.raw.body,
          limits.maxAudioBytes,
          STT_UPLOAD_DEADLINE_MS,
          c.req.raw.signal,
        );
      } catch (err) {
        if (err instanceof BodyReadError) {
          if (err.reason === "too_large") {
            return httpError(c, 413, "AUDIO_TOO_LARGE", err.message);
          }
          if (err.reason === "timeout") {
            return httpError(c, 408, "UPLOAD_TIMEOUT", err.message);
          }
          return httpError(c, 400, "UPLOAD_ABORTED", err.message);
        }
        throw err;
      }
      const validation = validateAudio(bytes, contentType, limits);
      if (!validation.ok) {
        const status = validation.code === "AUDIO_TOO_LARGE" ? 413 : 400;
        return httpError(c, status, validation.code, validation.message);
      }

      const result = await transcribeForAnchor(deps, principalOf(user), {
        anchor: anchorParsed.data,
        audio: { bytes, format: validation.format },
        signal: c.req.raw.signal,
      });
      return c.json(transcriptionResultSchema.parse(result));
    } finally {
      // The slot is released on every path: success, validation failure,
      // provider failure, timeout and client abort.
      admission.release(user.id);
    }
  });

  return app;
}
