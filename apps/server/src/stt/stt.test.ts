import { describe, expect, it } from "vitest";
import { BodyReadError, readBoundedBody } from "./stt.js";
import { SttAdmission } from "./admission.js";

function streamOf(chunks: number[][], opts: { hangAfter?: number } = {}) {
  let index = 0;
  let closed = false;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (closed) return;
      if (opts.hangAfter !== undefined && index >= opts.hangAfter) return; // never enqueues again
      try {
        if (index >= chunks.length) {
          closed = true;
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(chunks[index]!));
        index += 1;
      } catch {
        // Cancelled by the reader; stop producing.
        closed = true;
      }
    },
  });
}

describe("readBoundedBody", () => {
  it("reads a complete body under the cap", async () => {
    const body = await readBoundedBody(
      streamOf([
        [1, 2],
        [3, 4],
      ]),
      100,
      5_000,
      new AbortController().signal,
    );
    expect(Array.from(body)).toEqual([1, 2, 3, 4]);
  });

  it("rejects a streamed body that exceeds the cap (no Content-Length involved)", async () => {
    const chunks = Array.from({ length: 10 }, () => new Array(100).fill(7));
    await expect(
      readBoundedBody(
        streamOf(chunks),
        500,
        5_000,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ name: "BodyReadError", reason: "too_large" });
  });

  it("rejects a hanging body when the upload deadline expires", async () => {
    await expect(
      readBoundedBody(
        streamOf([[1]], { hangAfter: 1 }),
        1_000,
        50,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ name: "BodyReadError", reason: "timeout" });
  });

  it("rejects when the client aborts mid-upload", async () => {
    const controller = new AbortController();
    const promise = readBoundedBody(
      streamOf([[1]], { hangAfter: 1 }),
      1_000,
      5_000,
      controller.signal,
    );
    controller.abort();
    await expect(promise).rejects.toBeInstanceOf(BodyReadError);
    await expect(promise).rejects.toMatchObject({ reason: "aborted" });
  });
});

describe("SttAdmission", () => {
  it("enforces per-owner and global in-flight limits and releases slots", () => {
    const admission = new SttAdmission({
      maxInflightPerOwner: 2,
      maxInflightGlobal: 3,
      maxSubmissionsPerWindow: 100,
      windowMs: 60_000,
    });
    expect(admission.tryAcquire("a")).toEqual({ ok: true });
    expect(admission.tryAcquire("a")).toEqual({ ok: true });
    // Per-owner cap hit.
    expect(admission.tryAcquire("a")).toEqual({
      ok: false,
      reason: "inflight",
    });
    // Global cap hit with another owner.
    expect(admission.tryAcquire("b")).toEqual({ ok: true });
    expect(admission.tryAcquire("c")).toEqual({
      ok: false,
      reason: "inflight",
    });
    expect(admission.inflight()).toBe(3);
    admission.release("a");
    admission.release("a");
    expect(admission.inflight()).toBe(1);
    // Slots are free again.
    expect(admission.tryAcquire("a")).toEqual({ ok: true });
    expect(admission.tryAcquire("c")).toEqual({ ok: true });
  });

  it("enforces the rolling per-owner submission rate", () => {
    const admission = new SttAdmission({
      maxInflightPerOwner: 100,
      maxInflightGlobal: 100,
      maxSubmissionsPerWindow: 2,
      windowMs: 60_000,
    });
    const now = 1_000_000;
    expect(admission.tryAcquire("a", now)).toEqual({ ok: true });
    expect(admission.tryAcquire("a", now + 1)).toEqual({ ok: true });
    expect(admission.tryAcquire("a", now + 2)).toEqual({
      ok: false,
      reason: "rate",
    });
    // Window rolls forward.
    expect(admission.tryAcquire("a", now + 61_000)).toEqual({ ok: true });
  });
});
