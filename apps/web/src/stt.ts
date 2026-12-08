/**
 * P1.3-A push-to-talk recording for the Ask panel. Native browser APIs only
 * (getUserMedia + MediaRecorder): explicit start, stop, cancel, then a bounded
 * server-side transcription. The recorder releases its microphone tracks and
 * discards audio buffers on stop/cancel — raw audio is never stored. The
 * resulting text is only ever placed into the editable question input; it is
 * never submitted automatically.
 */

export type VoiceState = "idle" | "recording" | "transcribing";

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

export type VoiceErrorCode = "denied" | "no_device" | "unsupported" | "failed";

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
}

/**
 * One push-to-talk session. States: idle -> recording -> (stop) idle with a
 * Recording, or (cancel) idle with nothing. All microphone resources are
 * released as soon as recording ends, in every path.
 */
export class PushToTalkRecorder {
  private stream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private startedAt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  state: "idle" | "recording" = "idle";

  async start(): Promise<void> {
    if (this.state === "recording") return;
    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== "function"
    ) {
      throw new VoiceRecorderError(
        "unsupported",
        "This browser or WebView does not support microphone capture.",
      );
    }
    const mimeType = supportedMimeType();
    if (!mimeType) {
      throw new VoiceRecorderError(
        "unsupported",
        "This browser or WebView cannot record audio in a supported format.",
      );
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      const name = err instanceof Error ? err.name : "";
      if (name === "NotAllowedError" || name === "SecurityError") {
        throw new VoiceRecorderError(
          "denied",
          "Microphone access was denied. Allow microphone access for this site and try again.",
        );
      }
      if (name === "NotFoundError" || name === "OverconstrainedError") {
        throw new VoiceRecorderError(
          "no_device",
          "No microphone is available on this device.",
        );
      }
      throw new VoiceRecorderError(
        "failed",
        "The microphone could not be started.",
      );
    }
    const recorder = new MediaRecorder(stream, { mimeType });
    this.stream = stream;
    this.recorder = recorder;
    this.chunks = [];
    recorder.ondataavailable = (event: BlobEvent) => {
      if (event.data.size > 0) this.chunks.push(event.data);
    };
    recorder.start(250);
    this.startedAt = Date.now();
    this.state = "recording";
    // Auto-stop at the cap so a forgotten recording cannot grow unbounded.
    this.timer = setTimeout(() => {
      void this.stop().catch(() => undefined);
    }, MAX_RECORDING_MS);
  }

  /** Stops recording and resolves with the captured audio (then releases the mic). */
  stop(): Promise<Recording> {
    return new Promise((resolve, reject) => {
      const recorder = this.recorder;
      if (!recorder || this.state !== "recording") {
        reject(new VoiceRecorderError("failed", "No recording is active."));
        return;
      }
      if (this.timer !== null) {
        clearTimeout(this.timer);
        this.timer = null;
      }
      recorder.onstop = () => {
        const mimeType = recorder.mimeType || "audio/webm";
        const blob = new Blob(this.chunks, { type: mimeType });
        const durationMs = Date.now() - this.startedAt;
        this.chunks = [];
        this.recorder = null;
        this.state = "idle";
        this.releaseStream();
        resolve({ blob, mimeType, durationMs });
      };
      recorder.onerror = () => {
        this.chunks = [];
        this.recorder = null;
        this.state = "idle";
        this.releaseStream();
        reject(new VoiceRecorderError("failed", "Recording failed."));
      };
      try {
        recorder.stop();
      } catch {
        this.chunks = [];
        this.recorder = null;
        this.state = "idle";
        this.releaseStream();
        reject(
          new VoiceRecorderError("failed", "Recording could not be stopped."),
        );
      }
    });
  }

  /** Cancels recording and discards the audio without producing a result. */
  cancel(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.chunks = [];
    const recorder = this.recorder;
    this.recorder = null;
    this.state = "idle";
    if (recorder && recorder.state !== "inactive") {
      recorder.onstop = null;
      recorder.onerror = null;
      recorder.ondataavailable = null;
      try {
        recorder.stop();
      } catch {
        // Already stopped; tracks are released below regardless.
      }
    }
    this.releaseStream();
  }

  private releaseStream(): void {
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.stop();
      this.stream = null;
    }
  }
}
