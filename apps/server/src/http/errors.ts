import type { Context } from "hono";
import type { z } from "zod";
import { apiErrorSchema } from "@lemma/contracts";
import {
  BodyReadError,
  DEFAULT_BODY_DEADLINE_MS,
  MAX_JSON_BODY_BYTES,
  readBoundedBody,
} from "./body.js";

/** Statuses the public API emits (Hono's c.json needs literal status types). */
export type HttpStatus =
  400 | 401 | 403 | 404 | 408 | 409 | 413 | 422 | 429 | 500 | 502 | 503 | 504;

export function isPgUniqueViolation(err: unknown): boolean {
  let current: unknown = err;
  for (
    let depth = 0;
    depth < 4 && current !== null && typeof current === "object";
    depth += 1
  ) {
    if ((current as { code?: unknown }).code === "23505") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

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
  console.error(`[http] unhandled error (${err.name || "Error"})`);
  // Never leak internal details to unauthenticated callers.
  return httpError(c, 500, "INTERNAL_ERROR", "Internal server error.");
}

export type ParseResult<T> =
  { ok: true; value: T } | { ok: false; response: Response };

/**
 * Names the first issue of a failed Zod parse the same way everywhere: the
 * HTTP body parsers and the transport-free service boundary both report
 * "path: message" with the context path as the fallback.
 */
export function firstZodIssueMessage(
  issues: readonly z.ZodIssue[],
  fallbackPath: string,
): string {
  const issue = issues[0];
  return issue
    ? `${issue.path.join(".") || fallbackPath}: ${issue.message}`
    : "invalid request body";
}

/**
 * Parses a required JSON body against a shared Zod schema (strict by default).
 * Request bytes are streamed under a hard cap and deadline before JSON.parse.
 */
export function parseBody<S extends z.ZodTypeAny>(
  c: Context,
  schema: S,
  maxBytes: number = MAX_JSON_BODY_BYTES,
): Promise<ParseResult<z.infer<S>>> {
  return parseJsonBody(c, schema, maxBytes, false);
}

/** Like parseBody, but an absent or zero-byte body is represented as undefined. */
export function parseOptionalBody<S extends z.ZodTypeAny>(
  c: Context,
  schema: S,
  maxBytes: number = MAX_JSON_BODY_BYTES,
): Promise<ParseResult<z.infer<S> | undefined>> {
  return parseJsonBody(c, schema, maxBytes, true);
}

function parseJsonBody<S extends z.ZodTypeAny>(
  c: Context,
  schema: S,
  maxBytes: number,
  optional: false,
): Promise<ParseResult<z.infer<S>>>;
function parseJsonBody<S extends z.ZodTypeAny>(
  c: Context,
  schema: S,
  maxBytes: number,
  optional: true,
): Promise<ParseResult<z.infer<S> | undefined>>;
async function parseJsonBody<S extends z.ZodTypeAny>(
  c: Context,
  schema: S,
  maxBytes: number,
  optional: boolean,
): Promise<ParseResult<z.infer<S> | undefined>> {
  const stream = c.req.raw.body;
  if (!stream) {
    return optional
      ? { ok: true, value: undefined }
      : {
          ok: false,
          response: httpError(
            c,
            400,
            "INVALID_JSON",
            "Request body must be valid JSON.",
          ),
        };
  }
  let bytes: Uint8Array;
  try {
    bytes = await readBoundedBody(
      stream,
      maxBytes,
      DEFAULT_BODY_DEADLINE_MS,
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
            "PAYLOAD_TOO_LARGE",
            `The request body exceeds the ${maxBytes}-byte limit.`,
          ),
        };
      }
      if (err.reason === "timeout") {
        return {
          ok: false,
          response: httpError(
            c,
            408,
            "REQUEST_TIMEOUT",
            "The request body was not received in time.",
          ),
        };
      }
      return {
        ok: false,
        response: httpError(
          c,
          400,
          "REQUEST_ABORTED",
          "The request was aborted.",
        ),
      };
    }
    throw err;
  }
  if (optional && bytes.byteLength === 0) return { ok: true, value: undefined };
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(bytes).toString("utf8")) as unknown;
  } catch (err) {
    if (err instanceof SyntaxError) {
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
    throw err;
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      response: httpError(
        c,
        400,
        "VALIDATION_ERROR",
        firstZodIssueMessage(parsed.error.issues, "body"),
      ),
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
  } catch (err) {
    if (err instanceof SyntaxError) {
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
    throw err;
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      response: httpError(
        c,
        400,
        "VALIDATION_ERROR",
        firstZodIssueMessage(parsed.error.issues, "body"),
      ),
    };
  }
  return { ok: true, value: parsed.data };
}
