/**
 * P1.3-A push-to-talk recording for the Ask panel. Native browser APIs only
 * (getUserMedia + MediaRecorder). One cancellable capture lifecycle per
 * recorder instance: start() returns a promise that settles exactly once —
 * with the Recording on manual stop or auto-stop at the cap (both finalize
 * through the same path), or with an error on cancel/failure. A generation
 * counter fences asynchronous continuations so a permission grant or stop
 * that lands after cancel() can never start an orphan microphone or settle
 * a stale capture. All microphone tracks and audio buffers are released on
 * every path — raw audio is never stored.
 */

/** Hard recording cap; the server independently bounds size and duration. */
export const MAX_RECORDING_MS = 120_000;

/** MIME types offered to MediaRecorder, in preference order. */
export const MIME_CANDIDATES: readonly string[] = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/ogg;codecs=opus",
  "audio/ogg",
  "audio/mp4",
  "audio/wav",
];

export type RecorderState = "idle" | "pending" | "recording" | "stopping";

export type VoiceErrorCode =
  "denied" | "no_device" | "unsupported" | "cancelled" | "failed";

export class VoiceRecorderError extends Error {
  readonly code: VoiceErrorCode;
  constructor(code: VoiceErrorCode, message: string) {
    super(message);
    this.name = "VoiceRecorderError";
    this.code = code;
  }
}

/** Picks the first MIME type the current browser/WebView can record, or null. */
export function supportedMimeType(): string | null {
  if (
    typeof MediaRecorder === "undefined" ||
    typeof MediaRecorder.isTypeSupported !== "function"
  ) {
    return null;
  }
  for (const candidate of MIME_CANDIDATES) {
    try {
      if (MediaRecorder.isTypeSupported(candidate)) return candidate;
    } catch {
      // Some WebViews throw instead of returning false; keep looking.
    }
  }
  return null;
}

export interface Recording {
  blob: Blob;
  mimeType: string;
  durationMs: number;
  /** "manual" stop button or "auto" stop at the recording cap. */
  reason: "manual" | "auto";
}

/**
 * One push-to-talk capture, whatever produces it: the browser MediaRecorder
 * ([PushToTalkRecorder]) or, inside the Android shell, native capture
 * (nativeAudio.ts). The Ask panel only sees this surface.
 */
export interface VoiceRecorder {
  /** Resolves once the microphone is live and recording. */
  start(): Promise<void>;
  /** Manual stop; no-op unless a capture is live. */
  requestStop(): void;
  /** Cancels the capture and discards any audio. */
  cancel(): void;
  /** Settles exactly once when the capture ends or is cancelled. */
  readonly resultPromise: Promise<Recording>;
}

function releaseStream(stream: MediaStream | null): void {
  if (!stream) return;
  for (const track of stream.getTracks()) track.stop();
}

/**
 * One push-to-talk capture. Lifecycle: idle -> pending (permission +
 * recorder setup) -> recording -> stopping -> idle, with the start() promise
 * settling exactly once. `stopping` covers the window after stop() was
 * requested but before the recorder's asynchronous stop event fired, so a
 * second stop request can never call MediaRecorder.stop() on an inactive
 * recorder. cancel() invalidates the in-flight operation and releases all
 * resources; a late permission grant is discarded, never started.
 */
export class PushToTalkRecorder implements VoiceRecorder {
  state: RecorderState = "idle";
  private generation = 0;
  private stream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private startedAt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopReason: "manual" | "auto" | null = null;
  private readonly result: Promise<Recording>;
  private settle!: (recording: Recording) => void;
  private reject!: (err: Error) => void;

  constructor() {
    this.result = new Promise<Recording>((resolve, reject) => {
      this.settle = resolve;
      this.reject = reject;
    });
    // A recorder that is never started or is cancelled must not leave an
    // unhandled rejection behind.
    this.result.catch(() => undefined);
  }

  /**
   * Starts capture; resolves once the microphone is live and recording, and
   * rejects on permission/recorder failure. The separate `result` promise
   * settles when the capture ends (requestStop() or the auto-stop cap) with
   * the Recording, or rejects on cancel/error.
   */
  async start(): Promise<void> {
    if (this.state !== "idle") {
      throw new VoiceRecorderError(
        "failed",
        "A recording is already in progress.",
      );
    }
    const generation = ++this.generation;
    this.state = "pending";
    await this.capture(generation);
  }

  /** Settles exactly once when the capture ends or is cancelled. */
  get resultPromise(): Promise<Recording> {
    return this.result;
  }

  /**
   * Manual stop. Genuinely idempotent: only a live recording transitions to
   * `stopping`; further requests while the asynchronous stop event is still
   * pending are no-ops and never call MediaRecorder.stop() twice.
   */
  requestStop(): void {
    if (this.state === "recording") this.finish("manual");
  }

  /**
   * Cancels the capture and discards any audio. Pending permission grants are
   * fenced by the generation counter and released when they land.
   */
  cancel(): void {
    this.generation += 1;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.chunks = [];
    const recorder = this.recorder;
    if (recorder && recorder.state !== "inactive") {
      recorder.onstop = null;
      recorder.onerror = null;
      recorder.ondataavailable = null;
      try {
        recorder.stop();
      } catch {
        // Already stopped; tracks are released in teardown regardless.
      }
    }
    const wasActive = this.state !== "idle";
    this.teardown();
    if (wasActive) {
      this.reject(new VoiceRecorderError("cancelled", "Recording cancelled."));
    }
  }

  private async capture(generation: number): Promise<void> {
    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== "function"
    ) {
      throw this.fail(
        generation,
        new VoiceRecorderError(
          "unsupported",
          "This browser or WebView does not support microphone capture.",
        ),
      );
    }
    const mimeType = supportedMimeType();
    if (!mimeType) {
      throw this.fail(
        generation,
        new VoiceRecorderError(
          "unsupported",
          "This browser or WebView cannot record audio in a supported format.",
        ),
      );
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      throw this.fail(generation, mapGetUserMediaError(err));
    }
    // Cancelled (or switched) while the permission prompt was pending: never
    // start an orphan microphone.
    if (generation !== this.generation || this.state !== "pending") {
      releaseStream(stream);
      return;
    }
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(stream, { mimeType });
    } catch {
      releaseStream(stream);
      throw this.fail(
        generation,
        new VoiceRecorderError("failed", "The recorder could not be started."),
      );
    }
    this.stream = stream;
    this.recorder = recorder;
    this.chunks = [];
    recorder.ondataavailable = (event: BlobEvent) => {
      if (event.data.size > 0) this.chunks.push(event.data);
    };
    recorder.onerror = () => {
      this.fail(
        generation,
        new VoiceRecorderError("failed", "Recording failed."),
      );
    };
    // Installed BEFORE start() so a spontaneous termination (e.g. the input
    // track ends and the recorder stops on its own) is handled too, instead
    // of leaving the capture promise pending forever.
    recorder.onstop = () => this.handleStop(generation);
    try {
      recorder.start(250);
    } catch {
      throw this.fail(
        generation,
        new VoiceRecorderError("failed", "Recording could not be started."),
      );
    }
    this.startedAt = Date.now();
    this.state = "recording";
    // Auto-stop at the cap; finalizes through the same path as a manual stop.
    this.timer = setTimeout(() => this.finish("auto"), MAX_RECORDING_MS);
  }

  /**
   * Ends the capture, resolving the result promise with the recording. Only a
   * live recording can be stopped: the synchronous transition to `stopping`
   * makes repeated stop requests (manual button, auto-stop cap) no-ops while
   * the recorder's asynchronous dataavailable/stop events are still pending.
   */
  private finish(reason: "manual" | "auto"): void {
    if (this.state !== "recording") return;
    this.state = "stopping";
    this.stopReason = reason;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const recorder = this.recorder;
    if (!recorder) return;
    try {
      recorder.stop();
    } catch {
      // stop() only throws when the recorder is already inactive, i.e. a
      // spontaneous termination already fired (or is about to fire) onstop;
      // handleStop finalizes the capture in that case.
    }
  }

  /**
   * Finalizes the capture when the recorder's stop event arrives — whether we
   * requested the stop (manual/auto) or the recording terminated
   * spontaneously (e.g. the microphone track ended). Settles the result
   * promise exactly once and releases all resources.
   */
  private handleStop(generation: number): void {
    if (generation !== this.generation) return; // cancelled meanwhile
    if (this.state !== "recording" && this.state !== "stopping") return;
    const mimeType = this.recorder?.mimeType || "audio/webm";
    const recording: Recording = {
      blob: new Blob(this.chunks, { type: mimeType }),
      mimeType,
      durationMs: Date.now() - this.startedAt,
      reason: this.stopReason ?? "manual",
    };
    this.chunks = [];
    this.stopReason = null;
    this.teardown();
    this.settle(recording);
  }

  private fail(
    generation: number,
    err: VoiceRecorderError,
  ): VoiceRecorderError {
    if (generation !== this.generation) return err; // fenced by a newer operation
    this.chunks = [];
    this.teardown();
    this.reject(err);
    return err;
  }

  private teardown(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.recorder = null;
    this.stopReason = null;
    releaseStream(this.stream);
    this.stream = null;
    this.state = "idle";
  }
}

function mapGetUserMediaError(err: unknown): VoiceRecorderError {
  const name = err instanceof Error ? err.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return new VoiceRecorderError(
      "denied",
      "Microphone access was denied. Allow microphone access for this site and try again.",
    );
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") {
    return new VoiceRecorderError(
      "no_device",
      "No microphone is available on this device.",
    );
  }
  return new VoiceRecorderError(
    "failed",
    "The microphone could not be started.",
  );
}
