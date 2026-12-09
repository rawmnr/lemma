import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_RECORDING_MS,
  PushToTalkRecorder,
  supportedMimeType,
  VoiceRecorderError,
} from "./stt";

class FakeTrack {
  stopped = false;
  stop() {
    this.stopped = true;
  }
}

class FakeMediaStream {
  readonly tracks = [new FakeTrack()];
  getTracks() {
    return this.tracks;
  }
}

let recorderConstructorCalls = 0;
let constructorThrows = false;

class FakeMediaRecorder {
  static supported: string[] = ["audio/webm;codecs=opus", "audio/webm"];
  static isTypeSupported(type: string): boolean {
    return FakeMediaRecorder.supported.includes(type);
  }
  state: "inactive" | "recording" = "inactive";
  mimeType: string;
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(
    public stream: unknown,
    opts: { mimeType: string },
  ) {
    recorderConstructorCalls += 1;
    if (constructorThrows) throw new Error("constructor boom");
    this.mimeType = opts.mimeType;
  }
  start() {
    this.state = "recording";
  }
  stop() {
    this.state = "inactive";
    this.ondataavailable?.({
      data: new Blob(["fake-audio-bytes"], { type: this.mimeType }),
    });
    this.onstop?.();
  }
}

function stubMedia(
  opts: { error?: Error; getUserMedia?: () => Promise<unknown> } = {},
) {
  const stream = new FakeMediaStream();
  recorderConstructorCalls = 0;
  constructorThrows = false;
  vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
  vi.stubGlobal("navigator", {
    mediaDevices: {
      getUserMedia:
        opts.getUserMedia ??
        (async () => {
          if (opts.error) throw opts.error;
          return stream;
        }),
    },
  });
  return stream;
}

/**
 * Asynchronous fake matching real MediaRecorder semantics: stop() flips the
 * state to "inactive" immediately, but dataavailable/onstop are delivered
 * later (microtask), so a second stop() in that window hits an inactive
 * recorder. `terminate()` simulates spontaneous termination (e.g. the input
 * track ended) without stop() being called.
 */
class AsyncFakeMediaRecorder {
  static supported: string[] = ["audio/webm;codecs=opus", "audio/webm"];
  static instances: AsyncFakeMediaRecorder[] = [];
  static isTypeSupported(type: string): boolean {
    return AsyncFakeMediaRecorder.supported.includes(type);
  }
  state: "inactive" | "recording" = "inactive";
  mimeType: string;
  stopCalls = 0;
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(
    public stream: unknown,
    opts: { mimeType: string },
  ) {
    this.mimeType = opts.mimeType;
    AsyncFakeMediaRecorder.instances.push(this);
  }
  start() {
    this.state = "recording";
  }
  private emitStopEvents() {
    queueMicrotask(() => {
      this.ondataavailable?.({
        data: new Blob(["fake-audio-bytes"], { type: this.mimeType }),
      });
      this.onstop?.();
    });
  }
  stop() {
    if (this.state === "inactive") {
      throw new DOMException(
        "The MediaRecorder is not active.",
        "InvalidStateError",
      );
    }
    this.stopCalls += 1;
    this.state = "inactive";
    this.emitStopEvents();
  }
  /** Spontaneous termination: the recorder stops without stop() being called. */
  terminate() {
    if (this.state === "inactive") return;
    this.state = "inactive";
    this.emitStopEvents();
  }
}

function stubAsyncMedia() {
  const stream = new FakeMediaStream();
  AsyncFakeMediaRecorder.instances = [];
  vi.stubGlobal("MediaRecorder", AsyncFakeMediaRecorder);
  vi.stubGlobal("navigator", {
    mediaDevices: {
      getUserMedia: async () => stream,
    },
  });
  return stream;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("supportedMimeType", () => {
  it("picks the first supported candidate", () => {
    stubMedia();
    expect(supportedMimeType()).toBe("audio/webm;codecs=opus");
  });

  it("returns null when MediaRecorder is unavailable", () => {
    vi.stubGlobal("MediaRecorder", undefined);
    expect(supportedMimeType()).toBeNull();
  });

  it("returns null when no candidate is supported", () => {
    FakeMediaRecorder.supported = [];
    stubMedia();
    expect(supportedMimeType()).toBeNull();
    FakeMediaRecorder.supported = ["audio/webm;codecs=opus", "audio/webm"];
  });
});

describe("PushToTalkRecorder lifecycle", () => {
  it("records, stops manually and releases the microphone", async () => {
    const stream = stubMedia();
    const recorder = new PushToTalkRecorder();
    await recorder.start();
    expect(recorder.state).toBe("recording");
    recorder.requestStop();
    const recording = await recorder.resultPromise;
    expect(recording.reason).toBe("manual");
    expect(recorder.state).toBe("idle");
    expect(recording.mimeType).toBe("audio/webm;codecs=opus");
    expect(await recording.blob.text()).toBe("fake-audio-bytes");
    expect(recording.durationMs).toBeGreaterThanOrEqual(0);
    expect(stream.tracks[0]!.stopped).toBe(true);
  });

  it("auto-stop at the cap finalizes with reason auto through the same path", async () => {
    vi.useFakeTimers();
    stubMedia();
    const recorder = new PushToTalkRecorder();
    const result = recorder.resultPromise;
    await recorder.start();
    expect(recorder.state).toBe("recording");
    await vi.advanceTimersByTimeAsync(MAX_RECORDING_MS + 1);
    const recording = await result;
    expect(recording.reason).toBe("auto");
    expect(recorder.state).toBe("idle");
    expect(await recording.blob.text()).toBe("fake-audio-bytes");
  });

  it("cancel during recording discards audio and releases the microphone", async () => {
    const stream = stubMedia();
    const recorder = new PushToTalkRecorder();
    const result = recorder.resultPromise;
    await recorder.start();
    expect(recorder.state).toBe("recording");
    recorder.cancel();
    await expect(result).rejects.toMatchObject({
      name: "VoiceRecorderError",
      code: "cancelled",
    });
    expect(recorder.state).toBe("idle");
    expect(stream.tracks[0]!.stopped).toBe(true);
  });

  it("a permission grant landing after cancel never starts an orphan mic", async () => {
    let grantPermission!: (stream: unknown) => void;
    const gate = new Promise<unknown>((resolve) => {
      grantPermission = resolve;
    });
    const stream = stubMedia({ getUserMedia: () => gate });
    const recorder = new PushToTalkRecorder();
    const started = recorder.start();
    const result = recorder.resultPromise;
    expect(recorder.state).toBe("pending");
    recorder.cancel();
    await expect(result).rejects.toMatchObject({ code: "cancelled" });
    // The permission prompt resolves AFTER cancel: the stream must be
    // released and no MediaRecorder constructed.
    grantPermission(stream);
    await expect(started).resolves.toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(recorderConstructorCalls).toBe(0);
    expect(recorder.state).toBe("idle");
    expect(stream.tracks[0]!.stopped).toBe(true);
  });

  it("releases tracks when the recorder constructor fails after stream acquisition", async () => {
    const stream = stubMedia();
    constructorThrows = true;
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
    const recorder = new PushToTalkRecorder();
    const result = recorder.resultPromise;
    await expect(recorder.start()).rejects.toMatchObject({
      name: "VoiceRecorderError",
      code: "failed",
    });
    await expect(result).rejects.toMatchObject({ code: "failed" });
    expect(recorder.state).toBe("idle");
    expect(stream.tracks[0]!.stopped).toBe(true);
  });

  it("rejects a double start and ignores a stop while idle", async () => {
    stubMedia();
    const recorder = new PushToTalkRecorder();
    const result = recorder.resultPromise;
    await recorder.start();
    await expect(recorder.start()).rejects.toBeInstanceOf(VoiceRecorderError);
    expect(recorder.state).toBe("recording");
    recorder.requestStop();
    const recording = await result;
    expect(recording.reason).toBe("manual");
    recorder.requestStop(); // already idle: no-op, must not throw
    expect(recorder.state).toBe("idle");
  });

  it("maps microphone denial to an explicit error", async () => {
    stubMedia({
      error: Object.assign(new Error("denied"), { name: "NotAllowedError" }),
    });
    const recorder = new PushToTalkRecorder();
    await expect(recorder.start()).rejects.toMatchObject({
      name: "VoiceRecorderError",
      code: "denied",
    });
    expect(recorder.state).toBe("idle");
  });

  it("maps a missing microphone to an explicit error", async () => {
    stubMedia({
      error: Object.assign(new Error("none"), { name: "NotFoundError" }),
    });
    const recorder = new PushToTalkRecorder();
    await expect(recorder.start()).rejects.toMatchObject({ code: "no_device" });
  });

  it("fails explicitly when recording is unsupported", async () => {
    vi.stubGlobal("MediaRecorder", undefined);
    vi.stubGlobal("navigator", {
      mediaDevices: { getUserMedia: async () => new FakeMediaStream() },
    });
    const recorder = new PushToTalkRecorder();
    await expect(recorder.start()).rejects.toMatchObject({
      code: "unsupported",
    });
  });

  it("fails explicitly when getUserMedia is unavailable", async () => {
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
    vi.stubGlobal("navigator", {});
    const recorder = new PushToTalkRecorder();
    await expect(recorder.start()).rejects.toMatchObject({
      code: "unsupported",
    });
  });
});

describe("PushToTalkRecorder with asynchronous recorder events", () => {
  it("stop is idempotent while the async stop event is still pending", async () => {
    stubAsyncMedia();
    const recorder = new PushToTalkRecorder();
    await recorder.start();
    expect(recorder.state).toBe("recording");
    recorder.requestStop();
    // stop() flipped the fake to inactive immediately, but onstop has not
    // fired yet: the recorder is in the stopping state.
    expect(recorder.state).toBe("stopping");
    const fake = AsyncFakeMediaRecorder.instances[0]!;
    expect(fake.state).toBe("inactive");
    // A second (and third) stop request must not call stop() again on the
    // inactive recorder — that would throw and reject a valid result.
    recorder.requestStop();
    recorder.requestStop();
    expect(fake.stopCalls).toBe(1);
    const recording = await recorder.resultPromise;
    expect(recording.reason).toBe("manual");
    expect(recorder.state).toBe("idle");
    expect(await recording.blob.text()).toBe("fake-audio-bytes");
  });

  it("a manual stop wins over the auto-stop cap without a double stop", async () => {
    vi.useFakeTimers();
    stubAsyncMedia();
    const recorder = new PushToTalkRecorder();
    await recorder.start();
    recorder.requestStop();
    expect(recorder.state).toBe("stopping");
    // The auto-stop timer fires (or would have fired) while the async stop
    // event is pending: it must be a no-op.
    await vi.advanceTimersByTimeAsync(MAX_RECORDING_MS + 1);
    const fake = AsyncFakeMediaRecorder.instances[0]!;
    expect(fake.stopCalls).toBe(1);
    const recording = await recorder.resultPromise;
    expect(recording.reason).toBe("manual");
    expect(recorder.state).toBe("idle");
  });

  it("auto-stop at the cap finalizes through the same async path", async () => {
    vi.useFakeTimers();
    const stream = stubAsyncMedia();
    const recorder = new PushToTalkRecorder();
    const result = recorder.resultPromise;
    await recorder.start();
    await vi.advanceTimersByTimeAsync(MAX_RECORDING_MS + 1);
    const recording = await result;
    expect(recording.reason).toBe("auto");
    expect(recorder.state).toBe("idle");
    expect(AsyncFakeMediaRecorder.instances[0]!.stopCalls).toBe(1);
    expect(stream.tracks[0]!.stopped).toBe(true);
  });

  it("handles spontaneous recording termination (track ended) without stop()", async () => {
    const stream = stubAsyncMedia();
    const recorder = new PushToTalkRecorder();
    await recorder.start();
    expect(recorder.state).toBe("recording");
    // The recorder stops on its own (e.g. the microphone track ended):
    // onstop fires without any requestStop().
    AsyncFakeMediaRecorder.instances[0]!.terminate();
    const recording = await recorder.resultPromise;
    expect(await recording.blob.text()).toBe("fake-audio-bytes");
    expect(recorder.state).toBe("idle");
    expect(stream.tracks[0]!.stopped).toBe(true);
    // A late manual stop request is a no-op.
    recorder.requestStop();
    expect(AsyncFakeMediaRecorder.instances[0]!.stopCalls).toBe(0);
  });

  it("cancel while the async stop event is pending rejects as cancelled", async () => {
    const stream = stubAsyncMedia();
    const recorder = new PushToTalkRecorder();
    const result = recorder.resultPromise;
    await recorder.start();
    recorder.requestStop();
    expect(recorder.state).toBe("stopping");
    recorder.cancel();
    await expect(result).rejects.toMatchObject({
      name: "VoiceRecorderError",
      code: "cancelled",
    });
    expect(recorder.state).toBe("idle");
    expect(stream.tracks[0]!.stopped).toBe(true);
  });
});
