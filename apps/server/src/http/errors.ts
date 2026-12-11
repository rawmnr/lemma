import type { Context } from "hono";
import type { z } from "zod";
import { apiErrorSchema } from "@lemma/contracts";
import { BodyReadError, readBoundedBody } from "./body.js";

/** Statuses the public API emits (Hono's c.json needs literal status types). */
export type HttpStatus =
  400 | 401 | 403 | 404 | 408 | 409 | 413 | 422 | 429 | 500 | 502 | 503 | 504;

export class ApiError extends Error {
  constructor(
    public readonly status: HttpStatus,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** Serializes an error through the shared safe API error shape. */
export function apiErrorBody(
  code: string,
  message: string,
): z.infer<typeof apiErrorSchema> {
  return apiErrorSchema.parse({
    error: code.slice(0, 80),
    message: message.slice(0, 240),
  });
}

export function httpError(
  c: Context,
  status: HttpStatus,
  code: string,
  message: string,
): Response {
  return c.json(apiErrorBody(code, message), status);
}

export function defaultErrorHandler(err: Error, c: Context): Response {
  if (err instanceof ApiError) {
    return httpError(c, err.status, err.code, err.message);
  }
  // Never leak internal details to unauthenticated callers.
  return httpError(c, 500, "INTERNAL_ERROR", "Internal server error.");
}

export type ParseResult<T> =
  { ok: true; value: T } | { ok: false; response: Response };

/** Parses a JSON request body against a shared Zod schema (strict by default). */
export async function parseBody<S extends z.ZodTypeAny>(
  c: Context,
  schema: S,
): Promise<ParseResult<z.infer<S>>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return {
      ok: false,
      response: httpError(
        c,
        400,
        "INVALID_JSON",
        "Request body must be valid JSON.",
      ),
    };
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue
      ? `${issue.path.join(".") || "body"}: ${issue.message}`
      : "invalid request body";
    return {
      ok: false,
      response: httpError(c, 400, "VALIDATION_ERROR", where),
    };
  }
  return { ok: true, value: parsed.data };
}

/**
 * Parses a JSON request body against a shared Zod schema after reading the raw
 * body with a hard byte cap and deadline (a lying or missing Content-Length
 * cannot make the server buffer an unbounded body). Used by routes whose
 * payload can carry bounded binary attachments, e.g. P1.2-D2 contextual Ask.
 */
export async function parseBoundedBody<S extends z.ZodTypeAny>(
  c: Context,
  schema: S,
  maxBytes: number,
  deadlineMs: number,
): Promise<ParseResult<z.infer<S>>> {
  let bytes: Uint8Array;
  try {
    bytes = await readBoundedBody(
      c.req.raw.body ?? new ReadableStream(),
      maxBytes,
      deadlineMs,
      c.req.raw.signal,
    );
  } catch (err) {
    if (err instanceof BodyReadError) {
      if (err.reason === "too_large") {
        return {
          ok: false,
          response: httpError(
            c,
            413,
            "REQUEST_TOO_LARGE",
            `The request exceeds the ${maxBytes}-byte limit.`,
          ),
        };
      }
      return {
        ok: false,
        response: httpError(
          c,
          err.reason === "timeout" ? 408 : 400,
          err.reason === "timeout" ? "UPLOAD_TIMEOUT" : "REQUEST_ABORTED",
          err.message,
        ),
      };
    }
    throw err;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    return {
      ok: false,
      response: httpError(
        c,
        400,
        "INVALID_JSON",
        "Request body must be valid JSON.",
      ),
    };
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue
      ? `${issue.path.join(".") || "body"}: ${issue.message}`
      : "invalid request body";
    return {
      ok: false,
      response: httpError(c, 400, "VALIDATION_ERROR", where),
    };
  }
  return { ok: true, value: parsed.data };
}
