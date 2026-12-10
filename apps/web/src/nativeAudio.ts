/**
 * P1.3-B native push-to-talk recording for the Android reader shell.
 *
 * On the BOOX Go 10.3 firmware the Chromium WebView cannot open the
 * microphone, so the shell records natively (MediaRecorder, AAC/m4a) and
 * streams the recording to this module over `window.lemmaAudio`, a second
 * origin-restricted WebMessageListener port alongside `window.lemmaInk`. There
 * is no unrestricted bridge: this module can only post the versioned control
 * envelopes below, and the native side parses them through
 * AudioMessages.parseIn
 * (apps/android/reader/src/main/java/org/lemma/app/AudioMessages.kt).
 *
 * The recording arrives as bounded base64 chunks and is reassembled into the
 * same `Recording` shape the browser recorder produces, so the existing
 * transcription upload and editable-transcription flow are reused unchanged.
 * Raw audio is never persisted anywhere: the shell deletes its temporary file
 * before the last chunk is even posted.
 *
 * Everything a capture depends on is validated here, because a shell-side
 * failure must become a visible voice error rather than a silent hang or a
 * truncated upload: the terminal envelope has to arrive within a bounded time,
 * its declaration has to match the decoded bytes exactly, the payload has to be
 * non-empty and inside the transport cap, and the MIME type and duration have
 * to be ones this pipeline can actually transcribe. Buffers are cleared on
 * every terminal path.
 *
 * Outside the Android shell `window.lemmaAudio` is absent and `voice.ts` keeps
 * using the browser MediaRecorder.
 */

import { Fence } from "./fence";
import { VoiceRecorderError, type Recording, type VoiceRecorder } from "./stt";

export interface LemmaAudioPort {
  postMessage(message: string): void;
  addEventListener(
    type: "message",
    listener: (event: MessageEvent) => void,
  ): void;
  removeEventListener(
    type: "message",
    listener: (event: MessageEvent) => void,
  ): void;
}

declare global {
  interface Window {
    lemmaAudio?: LemmaAudioPort;
  }
}

const VERSION = 1;

/** Transport guard mirroring the shell's cap; the server enforces its own. */
export const MAX_NATIVE_AUDIO_BYTES = 4 * 1024 * 1024;

/** Must match the shell's capture cap (AudioLimits.MAX_DURATION_MS). */
export const MAX_NATIVE_RECORDING_MS = 120_000;

/** How long the shell may take to report the microphone live (dialog included). */
export const START_DEADLINE_MS = 60_000;

/** Slack after the cap before a missing terminal envelope counts as a failure. */
export const TERMINAL_DEADLINE_MS = 20_000;

/** Declared content type of the native recording; the server checks the magic bytes. */
export const NATIVE_MIME_TYPE = "audio/mp4";

/** Container types this module will hand to the transcription endpoint. */
const ACCEPTED_MIME = new Set(["audio/mp4", "audio/m4a", "audio/x-m4a"]);

type NativeOutMessage =
  | { v: 1; type: "started"; requestId: string }
  | { v: 1; type: "chunk"; requestId: string; seq: number; data: string }
  | {
      v: 1;
      type: "ended";
      requestId: string;
      mimeType: string;
      durationMs: number;
      bytes: number;
      reason: "manual" | "auto";
    }
  | { v: 1; type: "failed"; requestId: string; code: string };

/** True inside the Android shell, where native capture replaces getUserMedia. */
export function nativeAudioAvailable(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.lemmaAudio?.postMessage === "function"
  );
}

/** Validates a native→web envelope; returns null for anything unexpected. */
export function decodeNativeOut(raw: unknown): NativeOutMessage | null {
  if (typeof raw !== "string" || raw.length > 512 * 1024) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const msg = value as Record<string, unknown>;
  if (msg["v"] !== VERSION || typeof msg["requestId"] !== "string") return null;
  switch (msg["type"]) {
    case "started":
      return { v: 1, type: "started", requestId: msg["requestId"] };
    case "chunk":
      return typeof msg["seq"] === "number" && typeof msg["data"] === "string"
        ? {
            v: 1,
            type: "chunk",
            requestId: msg["requestId"],
            seq: msg["seq"],
            data: msg["data"],
          }
        : null;
    case "ended":
      return typeof msg["mimeType"] === "string" &&
        typeof msg["durationMs"] === "number" &&
        typeof msg["bytes"] === "number"
        ? {
            v: 1,
            type: "ended",
            requestId: msg["requestId"],
            mimeType: msg["mimeType"],
            durationMs: msg["durationMs"],
            bytes: msg["bytes"],
            reason: msg["reason"] === "auto" ? "auto" : "manual",
          }
        : null;
    case "failed":
      return typeof msg["code"] === "string"
        ? {
            v: 1,
            type: "failed",
            requestId: msg["requestId"],
            code: msg["code"],
          }
        : null;
    default:
      return null;
  }
}

function errorForCode(code: string): VoiceRecorderError {
  switch (code) {
    case "denied":
      return new VoiceRecorderError(
        "denied",
        "Microphone access was denied. Allow microphone access for this app and try again.",
      );
    case "unsupported":
      return new VoiceRecorderError(
        "unsupported",
        "This device could not start native audio capture.",
      );
    case "inactive":
      return new VoiceRecorderError(
        "failed",
        "Dictation needs the reader in the foreground.",
      );
    case "cancelled":
      return new VoiceRecorderError("cancelled", "Recording cancelled.");
    case "too_large":
      return new VoiceRecorderError(
        "failed",
        "The recording was too long to transcribe — try a shorter one.",
      );
    case "busy":
      return new VoiceRecorderError(
        "failed",
        "A recording is already in progress.",
      );
    default:
      return new VoiceRecorderError("failed", "Recording failed.");
  }
}

function unusableRecording(): VoiceRecorderError {
  return new VoiceRecorderError(
    "failed",
    "The recording could not be used — try again.",
  );
}

function base64Bytes(data: string): Uint8Array<ArrayBuffer> | null {
  try {
    const binary = atob(data);
    const bytes = new Uint8Array(new ArrayBuffer(binary.length));
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

// One fence for all capture tokens: constructing a new recorder invalidates
// every older capture's token, so a stale envelope from a cancelled capture
// can never settle the current one.
const tokenFence = new Fence();

type NativeState = "idle" | "starting" | "recording" | "stopping";

/**
 * One native push-to-talk capture, exposed with the same surface as the
 * browser `PushToTalkRecorder` so the Ask panel cannot tell them apart.
 *
 * A capture is identified by an operation token; every native envelope is
 * checked against it, so a chunk or result belonging to a cancelled capture is
 * dropped rather than assembled into the next one. Chunks must arrive in order
 * and inside the cap, `start` and the terminal envelope both have deadlines,
 * and a failed control post fails the capture instead of leaving the
 * microphone open. The shell owns the duration cap and ends the capture itself
 * with reason `auto`.
 */
export class NativeAudioRecorder implements VoiceRecorder {
  state: NativeState = "idle";
  private readonly id = tokenFence.begin();
  private chunks: string[] = [];
  private expectedSeq = 0;
  private bytes = 0;
  private readonly port: LemmaAudioPort | undefined;
  private readonly listener: (event: MessageEvent) => void;
  private readonly started: Promise<void>;
  private startedOk!: () => void;
  private startedFailed!: (err: Error) => void;
  private readonly result: Promise<Recording>;
  private settle!: (recording: Recording) => void;
  private reject!: (err: Error) => void;
  private settled = false;
  private startTimer: ReturnType<typeof setTimeout> | null = null;
  private terminalTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    this.started = new Promise<void>((resolve, reject) => {
      this.startedOk = resolve;
      this.startedFailed = reject;
    });
    // A capture that is cancelled or fails before it starts must not leave an
    // unhandled rejection behind.
    this.started.catch(() => undefined);
    this.result = new Promise<Recording>((resolve, reject) => {
      this.settle = resolve;
      this.reject = reject;
    });
    this.result.catch(() => undefined);
    this.port = typeof window !== "undefined" ? window.lemmaAudio : undefined;
    this.listener = (event: MessageEvent) => this.onNative(event.data);
    // Subscribed before any control message is posted: the shell answers
    // through the reply proxy of the envelope it just accepted.
    this.port?.addEventListener("message", this.listener);
  }

  /** Settles exactly once when the capture ends or is cancelled. */
  get resultPromise(): Promise<Recording> {
    return this.result;
  }

  /**
   * Starts capture; resolves once the shell reports the microphone live, and
   * rejects on permission/recorder failure, cancellation or a shell that never
   * answers.
   */
  async start(): Promise<void> {
    if (this.state !== "idle") {
      throw new VoiceRecorderError(
        "failed",
        "A recording is already in progress.",
      );
    }
    if (!this.port) {
      throw new VoiceRecorderError(
        "unsupported",
        "This browser or WebView does not support microphone capture.",
      );
    }
    this.state = "starting";
    if (!this.post({ v: VERSION, type: "start", requestId: this.id })) {
      const error = new VoiceRecorderError(
        "failed",
        "The recorder could not be started.",
      );
      this.fail(error);
      throw error;
    }
    // Without this, a shell that never answers would leave the panel waiting
    // on a microphone it may have opened.
    this.startTimer = setTimeout(() => {
      this.post({ v: VERSION, type: "cancel", requestId: this.id });
      this.fail(
        new VoiceRecorderError(
          "failed",
          "The microphone did not start — try again.",
        ),
      );
    }, START_DEADLINE_MS);
    await this.started;
  }

  /** Manual stop; the shell delivers the recording with reason `manual`. */
  requestStop(): void {
    if (this.state !== "recording") return;
    this.state = "stopping";
    if (!this.post({ v: VERSION, type: "stop", requestId: this.id })) {
      // The stop never reached the shell: end the capture here rather than
      // waiting for a terminal envelope that cannot come.
      this.fail(
        new VoiceRecorderError(
          "failed",
          "The recording could not be stopped — try again.",
        ),
      );
    }
  }

  /** Cancels the capture and discards any audio the shell already sent. */
  cancel(): void {
    const wasActive = this.state !== "idle";
    if (wasActive)
      this.post({ v: VERSION, type: "cancel", requestId: this.id });
    this.clearTimers();
    this.chunks = [];
    this.bytes = 0;
    this.detach();
    this.state = "idle";
    const error = new VoiceRecorderError("cancelled", "Recording cancelled.");
    this.startedFailed(error);
    if (!this.settled) {
      this.settled = true;
      this.reject(error);
    }
  }

  private post(message: Record<string, unknown>): boolean {
    try {
      this.port?.postMessage(JSON.stringify(message));
      return true;
    } catch {
      // Channel closed mid-navigation.
      return false;
    }
  }

  private onNative(raw: unknown): void {
    const message = decodeNativeOut(raw);
    if (!message || !tokenFence.isLive(message.requestId)) return;
    switch (message.type) {
      case "started":
        if (this.state !== "starting") return; // cancelled meanwhile
        this.clearStartTimer();
        this.state = "recording";
        // The shell ends a capped capture itself; a silent shell must not keep
        // the panel in a recording state for ever.
        this.terminalTimer = setTimeout(() => {
          this.post({ v: VERSION, type: "cancel", requestId: this.id });
          this.fail(
            new VoiceRecorderError(
              "failed",
              "The recording did not finish — try again.",
            ),
          );
        }, MAX_NATIVE_RECORDING_MS + TERMINAL_DEADLINE_MS);
        this.startedOk();
        return;
      case "chunk":
        if (this.state !== "recording" && this.state !== "stopping") return;
        if (message.seq !== this.expectedSeq) {
          // Out-of-order or duplicated chunk: the recording is unusable, and
          // the shell is told to release the microphone immediately.
          this.post({ v: VERSION, type: "cancel", requestId: this.id });
          this.fail(
            new VoiceRecorderError(
              "failed",
              "The recording could not be assembled — try again.",
            ),
          );
          return;
        }
        this.expectedSeq += 1;
        this.chunks.push(message.data);
        // 3 decoded bytes per 4 base64 characters, rounded down.
        this.bytes += Math.floor((message.data.length * 3) / 4);
        if (this.bytes > MAX_NATIVE_AUDIO_BYTES) {
          this.post({ v: VERSION, type: "cancel", requestId: this.id });
          this.fail(
            new VoiceRecorderError(
              "failed",
              "The recording was too long to transcribe — try a shorter one.",
            ),
          );
        }
        return;
      case "ended":
        if (this.state !== "recording" && this.state !== "stopping") return;
        this.finish(
          message.mimeType,
          message.durationMs,
          message.bytes,
          message.reason,
        );
        return;
      case "failed":
        // Cancel already settled both promises locally.
        if (this.settled) return;
        this.fail(errorForCode(message.code));
        return;
    }
  }

  /**
   * Reassembles the declared recording. Settles only when the payload is
   * exactly what the shell declared and within every bound; otherwise fails
   * with a voice error and releases the microphone.
   */
  private finish(
    mimeType: string,
    durationMs: number,
    declaredBytes: number,
    reason: "manual" | "auto",
  ): void {
    if (this.settled) return;
    const slices: Uint8Array<ArrayBuffer>[] = [];
    let total = 0;
    for (const chunk of this.chunks) {
      const bytes = base64Bytes(chunk);
      if (!bytes) {
        this.fail(unusableRecording());
        return;
      }
      total += bytes.length;
      slices.push(bytes);
    }
    const type = mimeType.trim().toLowerCase();
    const durationOk =
      Number.isFinite(durationMs) &&
      durationMs > 0 &&
      durationMs <= MAX_NATIVE_RECORDING_MS + TERMINAL_DEADLINE_MS;
    if (
      total === 0 ||
      total > MAX_NATIVE_AUDIO_BYTES ||
      total !== declaredBytes ||
      !ACCEPTED_MIME.has(type) ||
      !durationOk
    ) {
      this.post({ v: VERSION, type: "cancel", requestId: this.id });
      this.fail(unusableRecording());
      return;
    }
    this.settled = true;
    this.clearTimers();
    this.chunks = [];
    this.bytes = 0;
    this.detach();
    this.state = "idle";
    this.settle({
      blob: new Blob(slices, { type }),
      mimeType: type,
      durationMs: Math.round(durationMs),
      reason,
    });
  }

  private fail(error: VoiceRecorderError): void {
    this.clearTimers();
    this.chunks = [];
    this.bytes = 0;
    this.detach();
    this.state = "idle";
    this.startedFailed(error);
    if (this.settled) return;
    this.settled = true;
    this.reject(error);
  }

  private clearStartTimer(): void {
    if (this.startTimer !== null) {
      clearTimeout(this.startTimer);
      this.startTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearStartTimer();
    if (this.terminalTimer !== null) {
      clearTimeout(this.terminalTimer);
      this.terminalTimer = null;
    }
  }

  private detach(): void {
    this.port?.removeEventListener("message", this.listener);
  }
}
