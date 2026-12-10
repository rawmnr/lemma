/**
 * Bounded request-body reading shared by the upload (STT) and JSON (ink) routes.
 *
 * Only the first `maxBytes` bytes are ever buffered; beyond the cap the stream is
 * cancelled immediately rather than drained, so a missing or lying Content-Length
 * (or a chunked upload) can neither make the server hold an unbounded body nor
 * keep a rejected connection lingering.
 */
/** Default deadline for one bounded body read. */
export const DEFAULT_BODY_DEADLINE_MS = 30_000;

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
 * Reads a request body incrementally with a hard byte cap and deadline. The
 * stream is cancelled when the cap is exceeded, the deadline expires or the
 * client aborts, and the reader lock is released on every path.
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
  deadlineMs = DEFAULT_BODY_DEADLINE_MS,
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
