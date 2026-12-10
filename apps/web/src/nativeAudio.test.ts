import { afterEach, describe, expect, it, vi } from "vitest";

import {
  MAX_NATIVE_AUDIO_BYTES,
  MAX_NATIVE_RECORDING_MS,
  NativeAudioRecorder,
  START_DEADLINE_MS,
  decodeNativeOut,
  nativeAudioAvailable,
} from "./nativeAudio";
import { VoiceRecorderError } from "./stt";
import { createVoiceRecorder } from "./voice";

/** Test double for the shell's `window.lemmaAudio` WebMessageListener port. */
class FakeAudioPort {
  readonly sent: Array<Record<string, unknown>> = [];
  throwOnPost = false;
  private readonly listeners = new Set<(event: MessageEvent) => void>();
  postMessage(message: string) {
    if (this.throwOnPost) throw new Error("channel closed");
    this.sent.push(JSON.parse(message) as Record<string, unknown>);
  }
  addEventListener(_type: "message", listener: (event: MessageEvent) => void) {
    this.listeners.add(listener);
  }
  removeEventListener(
    _type: "message",
    listener: (event: MessageEvent) => void,
  ) {
    this.listeners.delete(listener);
  }
  get listenerCount() {
    return this.listeners.size;
  }
  /** Delivers one native→web envelope. */
  emit(message: Record<string, unknown>) {
    for (const listener of [...this.listeners]) {
      listener({ data: JSON.stringify(message) } as MessageEvent);
    }
  }
}

function port(): FakeAudioPort {
  const fake = new FakeAudioPort();
  vi.stubGlobal("window", { lemmaAudio: fake });
  return fake;
}

function base64(bytes: number[]): string {
  return btoa(String.fromCharCode(...bytes));
}

const requestIdOf = (fake: FakeAudioPort, index = 0) =>
  fake.sent[index]!["requestId"] as string;

async function blobBytes(recording: { blob: Blob }): Promise<number[]> {
  return [...new Uint8Array(await recording.blob.arrayBuffer())];
}

/** Starts a capture and drives it into the recording state. */
async function recording(fake: FakeAudioPort) {
  const recorder = new NativeAudioRecorder();
  const started = recorder.start();
  const id = requestIdOf(fake);
  fake.emit({ v: 1, type: "started", requestId: id });
  await started;
  return { recorder, id };
}

/** A complete, valid terminal sequence for `bytes`. */
function ended(
  id: string,
  bytes: number[],
  overrides: Record<string, unknown> = {},
) {
  return {
    v: 1,
    type: "ended",
    requestId: id,
    mimeType: "audio/mp4",
    durationMs: 1_500,
    bytes: bytes.length,
    reason: "manual",
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("native audio availability", () => {
  it("is available only when the shell published the port", () => {
    expect(nativeAudioAvailable()).toBe(false);
    vi.stubGlobal("window", {});
    expect(nativeAudioAvailable()).toBe(false);
    port();
    expect(nativeAudioAvailable()).toBe(true);
  });

  it("picks the native recorder inside the shell and the browser one outside", () => {
    expect(createVoiceRecorder()).not.toBeInstanceOf(NativeAudioRecorder);
    port();
    expect(createVoiceRecorder()).toBeInstanceOf(NativeAudioRecorder);
  });
});

describe("native capture lifecycle", () => {
  it("starts, accumulates ordered chunks and settles with the recording", async () => {
    const fake = port();
    const recorder = new NativeAudioRecorder();
    const started = recorder.start();
    const id = requestIdOf(fake);
    expect(fake.sent).toEqual([{ v: 1, type: "start", requestId: id }]);

    fake.emit({ v: 1, type: "started", requestId: id });
    await started;
    expect(recorder.state).toBe("recording");

    const bytes = [1, 2, 3, 4, 5];
    fake.emit({
      v: 1,
      type: "chunk",
      requestId: id,
      seq: 0,
      data: base64([1, 2, 3]),
    });
    fake.emit({
      v: 1,
      type: "chunk",
      requestId: id,
      seq: 1,
      data: base64([4, 5]),
    });
    fake.emit(ended(id, bytes, { durationMs: 1_500.4 }));

    const result = await recorder.resultPromise;
    expect(await blobBytes(result)).toEqual(bytes);
    expect(result.mimeType).toBe("audio/mp4");
    expect(result.durationMs).toBe(1500);
    expect(result.reason).toBe("manual");
    expect(recorder.state).toBe("idle");
    expect(fake.listenerCount).toBe(0);
  });

  it("stops on request and reports the shell's automatic duration cap", async () => {
    const fake = port();
    const { recorder, id } = await recording(fake);

    recorder.requestStop();
    expect(fake.sent.at(-1)).toEqual({ v: 1, type: "stop", requestId: id });
    const bytes = [7, 7, 7];
    fake.emit({
      v: 1,
      type: "chunk",
      requestId: id,
      seq: 0,
      data: base64(bytes),
    });
    fake.emit(
      ended(id, bytes, { reason: "auto", durationMs: MAX_NATIVE_RECORDING_MS }),
    );

    const result = await recorder.resultPromise;
    expect(result.reason).toBe("auto");
    expect(await blobBytes(result)).toEqual(bytes);
  });

  it("ignores envelopes for another capture token", async () => {
    const fake = port();
    const recorder = new NativeAudioRecorder();
    const started = recorder.start();
    const id = requestIdOf(fake);
    fake.emit({ v: 1, type: "started", requestId: "someone-else" });
    fake.emit({
      v: 1,
      type: "failed",
      requestId: "someone-else",
      code: "denied",
    });
    expect(recorder.state).toBe("starting");
    fake.emit({ v: 1, type: "started", requestId: id });
    await started;
    expect(recorder.state).toBe("recording");
  });
});

describe("native capture failure paths", () => {
  it("rejects start and discards the capture when permission is denied", async () => {
    const fake = port();
    const recorder = new NativeAudioRecorder();
    const started = recorder.start();
    const id = requestIdOf(fake);
    fake.emit({ v: 1, type: "failed", requestId: id, code: "denied" });

    await expect(started).rejects.toBeInstanceOf(VoiceRecorderError);
    await expect(recorder.resultPromise).rejects.toMatchObject({
      code: "denied",
    });
    expect(recorder.state).toBe("idle");
    expect(fake.listenerCount).toBe(0);
  });

  it("reports a capture requested while the reader is not in the foreground", async () => {
    const fake = port();
    const recorder = new NativeAudioRecorder();
    const started = recorder.start();
    fake.emit({
      v: 1,
      type: "failed",
      requestId: requestIdOf(fake),
      code: "inactive",
    });
    await expect(started).rejects.toMatchObject({ code: "failed" });
    await expect(recorder.resultPromise).rejects.toMatchObject({
      message: expect.stringContaining("foreground") as unknown as string,
    });
  });

  it("cancels an in-flight capture, tells the shell and drops late audio", async () => {
    const fake = port();
    const recorder = new NativeAudioRecorder();
    const started = recorder.start();
    const id = requestIdOf(fake);

    recorder.cancel();
    expect(fake.sent.at(-1)).toEqual({ v: 1, type: "cancel", requestId: id });
    await expect(recorder.resultPromise).rejects.toMatchObject({
      code: "cancelled",
    });
    await expect(started).rejects.toMatchObject({ code: "cancelled" });

    // Late native events are ignored: no listener is attached any more.
    fake.emit({ v: 1, type: "started", requestId: id });
    expect(recorder.state).toBe("idle");
  });

  it("cancels a live capture, clearing the buffers it already received", async () => {
    const fake = port();
    const { recorder, id } = await recording(fake);
    fake.emit({
      v: 1,
      type: "chunk",
      requestId: id,
      seq: 0,
      data: base64([1, 2]),
    });

    recorder.cancel();
    // A terminal envelope after the cancel cannot turn the dropped chunks into
    // a recording.
    fake.emit(ended(id, [1, 2]));
    await expect(recorder.resultPromise).rejects.toMatchObject({
      code: "cancelled",
    });
  });

  it("refuses an out-of-order chunk and releases the microphone", async () => {
    const fake = port();
    const { recorder, id } = await recording(fake);

    fake.emit({
      v: 1,
      type: "chunk",
      requestId: id,
      seq: 2,
      data: base64([9]),
    });
    expect(fake.sent.at(-1)).toEqual({ v: 1, type: "cancel", requestId: id });
    await expect(recorder.resultPromise).rejects.toMatchObject({
      code: "failed",
    });
  });

  it("drops a capture that exceeds the transport byte cap", async () => {
    const fake = port();
    const { recorder, id } = await recording(fake);

    // Each chunk carries ~48 KiB decoded; enough of them exceed the cap.
    const chunk = "A".repeat(64 * 1024);
    const decoded = Math.floor((chunk.length * 3) / 4);
    let seq = 0;
    while (recorder.state !== "idle" && seq < 200) {
      fake.emit({ v: 1, type: "chunk", requestId: id, seq, data: chunk });
      seq += 1;
    }
    await expect(recorder.resultPromise).rejects.toMatchObject({
      code: "failed",
    });
    expect(seq * decoded).toBeGreaterThan(MAX_NATIVE_AUDIO_BYTES);
    expect(fake.sent.at(-1)).toEqual({ v: 1, type: "cancel", requestId: id });
    expect(recorder.state).toBe("idle");
    expect(fake.listenerCount).toBe(0);
  });

  it("fails a stop that could not be posted instead of waiting for ever", async () => {
    const fake = port();
    const { recorder } = await recording(fake);
    fake.throwOnPost = true;

    recorder.requestStop();

    await expect(recorder.resultPromise).rejects.toMatchObject({
      message: expect.stringContaining(
        "could not be stopped",
      ) as unknown as string,
    });
    expect(recorder.state).toBe("idle");
  });

  it("rejects a capture whose start never arrives", async () => {
    vi.useFakeTimers();
    const fake = port();
    const recorder = new NativeAudioRecorder();
    const started = recorder.start();
    started.catch(() => undefined);

    await vi.advanceTimersByTimeAsync(START_DEADLINE_MS + 1);

    await expect(started).rejects.toMatchObject({
      message: expect.stringContaining("did not start") as unknown as string,
    });
    await expect(recorder.resultPromise).rejects.toBeInstanceOf(
      VoiceRecorderError,
    );
    expect(fake.sent.at(-1)).toEqual({
      v: 1,
      type: "cancel",
      requestId: requestIdOf(fake),
    });
  });

  it("rejects a capture whose terminal envelope never arrives", async () => {
    vi.useFakeTimers();
    const fake = port();
    const recorder = new NativeAudioRecorder();
    const started = recorder.start();
    const id = requestIdOf(fake);
    fake.emit({ v: 1, type: "started", requestId: id });
    await started;

    await vi.advanceTimersByTimeAsync(MAX_NATIVE_RECORDING_MS + 21_000);

    await expect(recorder.resultPromise).rejects.toMatchObject({
      message: expect.stringContaining("did not finish") as unknown as string,
    });
    expect(recorder.state).toBe("idle");
    expect(fake.listenerCount).toBe(0);
  });

  it("reports native capture as unsupported when the port is missing", async () => {
    vi.stubGlobal("window", {});
    const recorder = new NativeAudioRecorder();
    await expect(recorder.start()).rejects.toMatchObject({
      code: "unsupported",
    });
  });
});

describe("native terminal validation", () => {
  it.each([
    ["an empty payload", () => ended("id", [], { bytes: 0 }), "empty"],
    [
      "a declared size that does not match the decoded bytes",
      () => ended("id", [1, 2, 3], { bytes: 99 }),
      "mismatch",
    ],
    [
      "an unexpected container type",
      () => ended("id", [1, 2, 3], { mimeType: "audio/webm" }),
      "mime",
    ],
    [
      "a non-positive duration",
      () => ended("id", [1, 2, 3], { durationMs: 0 }),
      "duration",
    ],
    [
      "an absurd duration",
      () => ended("id", [1, 2, 3], { durationMs: 10_000_000 }),
      "duration",
    ],
  ])("rejects %s", async (_label, build) => {
    const fake = port();
    const { recorder, id } = await recording(fake);
    fake.emit({
      v: 1,
      type: "chunk",
      requestId: id,
      seq: 0,
      data: base64([1, 2, 3]),
    });
    const message = build();
    fake.emit({ ...message, requestId: id, bytes: message["bytes"] as number });

    await expect(recorder.resultPromise).rejects.toMatchObject({
      code: "failed",
    });
    expect(recorder.state).toBe("idle");
    expect(fake.listenerCount).toBe(0);
  });

  it("rejects a recording that is missing its last chunk", async () => {
    const fake = port();
    const { recorder, id } = await recording(fake);
    fake.emit({
      v: 1,
      type: "chunk",
      requestId: id,
      seq: 0,
      data: base64([1, 2, 3]),
    });
    // The shell declared six bytes but only three arrived.
    fake.emit(ended(id, [1, 2, 3, 4, 5, 6]));

    await expect(recorder.resultPromise).rejects.toMatchObject({
      code: "failed",
    });
  });
});

describe("native envelope decoding", () => {
  it("rejects malformed envelopes and unknown versions", () => {
    expect(decodeNativeOut("not json")).toBeNull();
    expect(
      decodeNativeOut('{"v":2,"type":"started","requestId":"a"}'),
    ).toBeNull();
    expect(
      decodeNativeOut('{"v":1,"type":"chunk","requestId":"a","seq":0}'),
    ).toBeNull();
    expect(
      decodeNativeOut(
        '{"v":1,"type":"ended","requestId":"a","mimeType":"audio/mp4","durationMs":1,"bytes":1}',
      ),
    ).toMatchObject({ type: "ended", reason: "manual" });
  });
});
