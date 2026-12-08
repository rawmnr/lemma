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
import { validateAudio } from "./audio.js";
import { getSttStatus, transcribeForAnchor } from "./stt-service.js";

function principalOf(user: SessionUser) {
  return { id: user.id, role: user.role };
}

/**
 * P1.3-A speech-to-text HTTP surface. Both endpoints require an authenticated
 * session. The transcription endpoint takes the raw audio bytes as the
 * request body (Content-Type = the MediaRecorder MIME type) plus the semantic
 * anchor as query parameters; the anchor is authorized against the immutable
 * revision before any provider call, and the audio is validated (format,
 * magic bytes, size, duration) and never persisted.
 */
export function sttApi(ctx: AppContext): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const requireUser = makeRequireUser(ctx.auth, ctx.config);
  app.use("*", requireUser);
  const deps = { db: ctx.db, envelope: ctx.envelope };

  // Whether a speech_to_text route is configured, so clients can disable the
  // microphone control explicitly instead of failing on first dictation.
  app.get("/status", async (c) => {
    return c.json(sttStatusSchema.parse(await getSttStatus(deps)));
  });

  app.post("/transcribe", async (c) => {
    const query = {
      documentId: c.req.query("documentId"),
      revisionId: c.req.query("revisionId"),
      blockId: c.req.query("blockId"),
    };
    const anchorParsed = sttAnchorSchema.safeParse({
      documentId: query.documentId ?? "",
      revisionId: query.revisionId ?? "",
      blockId: query.blockId ?? "",
    });
    if (!anchorParsed.success) {
      return httpError(
        c,
        400,
        "VALIDATION_ERROR",
        "Query parameters documentId, revisionId and blockId must be UUIDs.",
      );
    }

    const limits = {
      maxAudioBytes: ctx.config.sttMaxAudioBytes,
      maxDurationSeconds: ctx.config.sttMaxDurationSeconds,
    };
    const contentType = c.req.header("content-type") ?? null;
    // Reject oversized uploads before reading the body into memory.
    const contentLength = Number(c.req.header("content-length") ?? "0");
    if (contentLength > limits.maxAudioBytes) {
      return httpError(
        c,
        413,
        "AUDIO_TOO_LARGE",
        `The recording exceeds the ${limits.maxAudioBytes}-byte limit.`,
      );
    }
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await c.req.arrayBuffer());
    } catch {
      return httpError(
        c,
        400,
        "INVALID_AUDIO",
        "The request body could not be read.",
      );
    }
    const validation = validateAudio(bytes, contentType, limits);
    if (!validation.ok) {
      const status = validation.code === "AUDIO_TOO_LARGE" ? 413 : 400;
      return httpError(c, status, validation.code, validation.message);
    }

    const user = c.get("user");
    const result = await transcribeForAnchor(deps, principalOf(user), {
      anchor: anchorParsed.data,
      audio: {
        bytes,
        format: validation.format,
        contentType: contentType ?? "application/octet-stream",
      },
      signal: c.req.raw.signal,
    });
    return c.json(transcriptionResultSchema.parse(result));
  });

  return app;
}
