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

import {
  BodyReadError,
  discardRequestBody,
  readBoundedBody,
} from "../http/body.js";

export { BodyReadError, readBoundedBody, discardRequestBody };
export type { BodyReadFailure } from "../http/body.js";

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
