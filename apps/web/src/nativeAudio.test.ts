import { afterEach, describe, expect, it, vi } from "vitest";

import {
  MAX_NATIVE_AUDIO_BYTES,
  NativeAudioRecorder,
  decodeNativeOut,
  nativeAudioAvailable,
} from "./nativeAudio";
import { VoiceRecorderError } from "./stt";
import { createVoiceRecorder } from "./voice";

/** Test double for the shell's `window.lemmaAudio` WebMessageListener port. */
class FakeAudioPort {
  readonly sent: Array<Record<string, unknown>> = [];
  private readonly listeners = new Set<(event: MessageEvent) => void>();
  postMessage(message: string) {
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

afterEach(() => {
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
    expect(fake.sent).toEqual([
      { v: 1, type: "start", requestId: requestIdOf(fake) },
    ]);
    const id = requestIdOf(fake);

    fake.emit({ v: 1, type: "started", requestId: id });
    await started;
    expect(recorder.state).toBe("recording");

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
    fake.emit({
      v: 1,
      type: "ended",
      requestId: id,
      mimeType: "audio/mp4",
      durationMs: 1_500.4,
      bytes: 5,
      reason: "manual",
    });

    const recording = await recorder.resultPromise;
    expect(await blobBytes(recording)).toEqual([1, 2, 3, 4, 5]);
    expect(recording.mimeType).toBe("audio/mp4");
    expect(recording.durationMs).toBe(1500);
    expect(recording.reason).toBe("manual");
    expect(recorder.state).toBe("idle");
    expect(fake.listenerCount).toBe(0);
  });

  it("stops on request and reports the shell's automatic duration cap", async () => {
    const fake = port();
    const recorder = new NativeAudioRecorder();
    const started = recorder.start();
    const id = requestIdOf(fake);
    fake.emit({ v: 1, type: "started", requestId: id });
    await started;

    recorder.requestStop();
    expect(fake.sent.at(-1)).toEqual({ v: 1, type: "stop", requestId: id });
    fake.emit({
      v: 1,
      type: "ended",
      requestId: id,
      mimeType: "audio/mp4",
      durationMs: 120_000,
      bytes: 0,
      reason: "auto",
    });
    const recording = await recorder.resultPromise;
    expect(recording.reason).toBe("auto");
    expect(recording.blob.size).toBe(0);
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

  it("refuses an out-of-order chunk and releases the microphone", async () => {
    const fake = port();
    const recorder = new NativeAudioRecorder();
    const started = recorder.start();
    const id = requestIdOf(fake);
    fake.emit({ v: 1, type: "started", requestId: id });
    await started;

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
    const recorder = new NativeAudioRecorder();
    const started = recorder.start();
    const id = requestIdOf(fake);
    fake.emit({ v: 1, type: "started", requestId: id });
    await started;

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

  it("reports native capture as unsupported when the port is missing", async () => {
    vi.stubGlobal("window", {});
    const recorder = new NativeAudioRecorder();
    await expect(recorder.start()).rejects.toMatchObject({
      code: "unsupported",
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
