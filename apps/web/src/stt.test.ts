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

function stubMedia(opts: { error?: Error } = {}) {
  const stream = new FakeMediaStream();
  vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
  vi.stubGlobal("navigator", {
    mediaDevices: {
      getUserMedia: async () => {
        if (opts.error) throw opts.error;
        return stream;
      },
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

describe("PushToTalkRecorder", () => {
  it("records, stops and releases the microphone", async () => {
    const stream = stubMedia();
    const recorder = new PushToTalkRecorder();
    await recorder.start();
    expect(recorder.state).toBe("recording");
    const recording = await recorder.stop();
    expect(recorder.state).toBe("idle");
    expect(recording.mimeType).toBe("audio/webm;codecs=opus");
    expect(await recording.blob.text()).toBe("fake-audio-bytes");
    expect(recording.durationMs).toBeGreaterThanOrEqual(0);
    expect(stream.tracks[0]!.stopped).toBe(true);
  });

  it("cancel discards the audio and releases the microphone", async () => {
    const stream = stubMedia();
    const recorder = new PushToTalkRecorder();
    await recorder.start();
    recorder.cancel();
    expect(recorder.state).toBe("idle");
    expect(stream.tracks[0]!.stopped).toBe(true);
    await expect(recorder.stop()).rejects.toBeInstanceOf(VoiceRecorderError);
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

  it("auto-stops at the maximum recording duration", async () => {
    vi.useFakeTimers();
    stubMedia();
    const recorder = new PushToTalkRecorder();
    const started = recorder.start();
    await started;
    expect(recorder.state).toBe("recording");
    await vi.advanceTimersByTimeAsync(MAX_RECORDING_MS + 1);
    expect(recorder.state).toBe("idle");
  });
});
