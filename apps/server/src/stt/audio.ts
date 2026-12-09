/**
 * P1.3-A speech-to-text audio validation. Guards the transcription endpoint:
 * content type must be one of the formats a Whisper-compatible provider
 * accepts, the leading magic bytes must match the declared type (a renamed
 * or mislabeled payload is rejected), and the payload is size-capped. Duration
 * metadata is checked best-effort (exact for WAV, Matroska ticks for WebM)
 * and only enforced when it is actually present and valid; the hard limits are
 * the byte cap, upload deadline, execution timeout, admission limits and the
 * browser-side recording cap. Raw audio is never persisted — validation works
 * on the in-memory request body only.
 */

export type SttAudioFormat = "webm" | "ogg" | "mp4" | "wav" | "mpeg" | "flac";

export const AUDIO_EXTENSION: Record<SttAudioFormat, string> = {
  webm: "webm",
  ogg: "ogg",
  mp4: "mp4",
  wav: "wav",
  mpeg: "mp3",
  flac: "flac",
};

/** Content types (without parameters) we forward to the STT provider. */
const CONTENT_TYPE_FORMATS: Record<string, SttAudioFormat> = {
  "audio/webm": "webm",
  "audio/ogg": "ogg",
  "audio/mp4": "mp4",
  "audio/m4a": "mp4",
  "audio/x-m4a": "mp4",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/mpeg": "mpeg",
  "audio/mp3": "mpeg",
  "audio/flac": "flac",
  "audio/x-flac": "flac",
};

export interface AudioLimits {
  maxAudioBytes: number;
  maxDurationSeconds: number;
}

export type AudioValidation =
  | { ok: true; format: SttAudioFormat; durationSeconds: number | null }
  | { ok: false; code: string; message: string };

function startsWith(bytes: Uint8Array, magic: number[], offset = 0): boolean {
  if (bytes.length < offset + magic.length) return false;
  return magic.every((byte, index) => bytes[offset + index] === byte);
}

/** Magic-byte check matching the declared content type. */
export function hasMatchingMagic(
  bytes: Uint8Array,
  format: SttAudioFormat,
): boolean {
  switch (format) {
    case "webm":
      // EBML header element ID.
      return startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3]);
    case "ogg":
      return startsWith(bytes, [0x4f, 0x67, 0x67, 0x53]); // "OggS"
    case "mp4":
      // ISO base media: bytes 4-7 are "ftyp".
      return startsWith(bytes, [0x66, 0x74, 0x79, 0x70], 4);
    case "wav":
      return (
        startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && // "RIFF"
        startsWith(bytes, [0x57, 0x41, 0x56, 0x45], 8) // "WAVE"
      );
    case "mpeg":
      // ID3v2 tag or an MPEG audio frame sync.
      return (
        startsWith(bytes, [0x49, 0x44, 0x33]) ||
        (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0)
      );
    case "flac":
      return startsWith(bytes, [0x66, 0x4c, 0x61, 0x43]); // "fLaC"
  }
}

/**
 * Reads an EBML variable-length integer. For element IDs (`stripMarker =
 * false`) the marker bit is kept so IDs compare to their canonical values;
 * for sizes it is stripped per the EBML spec.
 */
function readVint(
  bytes: Uint8Array,
  offset: number,
  stripMarker = true,
): { value: number; length: number } | null {
  if (offset >= bytes.length) return null;
  const first = bytes[offset]!;
  if (first === 0) return null;
  let length = 1;
  let mask = 0x80;
  while (length <= 8 && (first & mask) === 0) {
    length += 1;
    mask >>= 1;
  }
  if (length > 8 || offset + length > bytes.length) return null;
  let value = stripMarker ? first & (mask - 1) : first;
  for (let i = 1; i < length; i++) {
    value = value * 256 + bytes[offset + i]!;
  }
  return { value, length };
}

function readFloat(bytes: Uint8Array, offset: number, length: number): number {
  const slice = bytes.subarray(offset, offset + length);
  const view = new DataView(slice.buffer, slice.byteOffset, slice.byteLength);
  if (length === 4) return view.getFloat32(0);
  if (length === 8) return view.getFloat64(0);
  return Number.NaN;
}

/** Reads an EBML unsigned integer (TimestampScale), big-endian, up to 8 bytes. */
function readUint(bytes: Uint8Array, offset: number, length: number): number {
  if (length < 1 || length > 8 || offset + length > bytes.length) {
    return Number.NaN;
  }
  let value = 0;
  for (let i = 0; i < length; i++) {
    value = value * 256 + bytes[offset + i]!;
  }
  return value;
}

/** Default Matroska TimestampScale: 1 tick = 1 ms = 1_000_000 ns. */
export const DEFAULT_TIMESTAMP_SCALE_NS = 1_000_000;

const EBML_ID = 0x1a45dfa3;
const SEGMENT_ID = 0x18538067;
const SEGMENT_INFO_ID = 0x1549a966;
const TIMESTAMP_SCALE_ID = 0x2ad7b1;
const DURATION_ID = 0x4489;

export type WebmDuration =
  { kind: "ok"; seconds: number } | { kind: "unknown" } | { kind: "invalid" };

/**
 * Best-effort duration of a Matroska/WebM stream. Per the Matroska spec,
 * SegmentInfo/Duration is expressed in segment ticks, NOT seconds:
 * seconds = Duration * TimestampScale / 1e9, with TimestampScale defaulting
 * to 1_000_000 ns when absent. Both fields are read regardless of their order
 * inside SegmentInfo. Chrome's MediaRecorder writes them when the blob is
 * finalized; when Duration is absent the duration is genuinely unknown.
 *
 * This is metadata inspection only, not a verified decode. The hard bounds
 * on a recording are the byte cap, upload deadline, execution timeout and
 * admission limits, plus the browser-side recording cap.
 */
export function webmDuration(bytes: Uint8Array): WebmDuration {
  // EBML header, then the Segment element.
  let offset = 0;
  for (let depth = 0; depth < 2; depth++) {
    const id = readVint(bytes, offset, false);
    if (!id) return { kind: "unknown" };
    const size = readVint(bytes, offset + id.length);
    if (!size) return { kind: "unknown" };
    if (depth === 0 && id.value !== EBML_ID) return { kind: "unknown" }; // not EBML
    if (id.value === SEGMENT_ID) {
      // Segment: scan its children for SegmentInfo.
      let inner = offset + id.length + size.length;
      const end = Math.min(bytes.length, inner + size.value);
      while (inner < end) {
        const childId = readVint(bytes, inner, false);
        if (!childId) return { kind: "unknown" };
        const childSize = readVint(bytes, inner + childId.length);
        if (!childSize) return { kind: "unknown" };
        const childStart = inner + childId.length + childSize.length;
        if (childId.value === SEGMENT_INFO_ID) {
          // SegmentInfo: collect TimestampScale and Duration in any order.
          let scaleNs: number | null = null;
          let durationTicks: number | null = null;
          let info = childStart;
          const infoEnd = Math.min(bytes.length, childStart + childSize.value);
          while (info < infoEnd) {
            const elId = readVint(bytes, info, false);
            if (!elId) return { kind: "unknown" };
            const elSize = readVint(bytes, info + elId.length);
            if (!elSize) return { kind: "unknown" };
            const elStart = info + elId.length + elSize.length;
            if (elId.value === TIMESTAMP_SCALE_ID) {
              scaleNs = readUint(bytes, elStart, elSize.value);
            } else if (elId.value === DURATION_ID) {
              durationTicks = readFloat(bytes, elStart, elSize.value);
            }
            info = elStart + elSize.value;
          }
          if (durationTicks === null) return { kind: "unknown" };
          if (!Number.isFinite(durationTicks) || durationTicks < 0) {
            return { kind: "invalid" };
          }
          const scale = scaleNs ?? DEFAULT_TIMESTAMP_SCALE_NS;
          if (!Number.isFinite(scale) || scale <= 0) return { kind: "invalid" };
          return { kind: "ok", seconds: (durationTicks * scale) / 1e9 };
        }
        inner = childStart + childSize.value;
      }
      return { kind: "unknown" };
    }
    offset = offset + id.length + size.length + size.value;
  }
  return { kind: "unknown" };
}

/** Exact duration of a PCM WAV from its fmt + data chunks. */
export function wavDurationSeconds(bytes: Uint8Array): number | null {
  if (!hasMatchingMagic(bytes, "wav") || bytes.length < 12) return null;
  let offset = 12;
  let byteRate: number | null = null;
  let dataSize: number | null = null;
  while (offset + 8 <= bytes.length) {
    const chunkId = String.fromCharCode(
      bytes[offset]!,
      bytes[offset + 1]!,
      bytes[offset + 2]!,
      bytes[offset + 3]!,
    );
    const chunkSize =
      bytes[offset + 4]! +
      bytes[offset + 5]! * 256 +
      bytes[offset + 6]! * 65536 +
      bytes[offset + 7]! * 16777216;
    const dataStart = offset + 8;
    if (chunkId === "fmt ") {
      // fmt payload: audioFormat(2) channels(2) sampleRate(4) byteRate(4).
      if (dataStart + 12 <= bytes.length) {
        byteRate =
          bytes[dataStart + 8]! +
          bytes[dataStart + 9]! * 256 +
          bytes[dataStart + 10]! * 65536 +
          bytes[dataStart + 11]! * 16777216;
      }
    } else if (chunkId === "data") {
      dataSize = Math.min(chunkSize, bytes.length - dataStart);
    }
    offset = dataStart + chunkSize + (chunkSize % 2);
  }
  if (byteRate && dataSize !== null && byteRate > 0) {
    return dataSize / byteRate;
  }
  return null;
}

/**
 * Duration in seconds when verifiable from the container metadata, else null.
 * WAV is exact; WebM/Matroska is best-effort (see webmDuration); other accepted
 * containers carry no metadata we parse, so their duration is unknown and the
 * hard byte/time/admission limits apply instead.
 */
export function audioDurationSeconds(
  bytes: Uint8Array,
  format: SttAudioFormat,
): number | null {
  if (format === "wav") return wavDurationSeconds(bytes);
  if (format === "webm") {
    const duration = webmDuration(bytes);
    return duration.kind === "ok" ? duration.seconds : null;
  }
  return null;
}

/** True when the container carries duration metadata that fails validation. */
export function hasInvalidDurationMetadata(
  bytes: Uint8Array,
  format: SttAudioFormat,
): boolean {
  return format === "webm" && webmDuration(bytes).kind === "invalid";
}

/**
 * Validates one uploaded recording. Returns the canonical format on success;
 * on failure a safe error code plus operator-facing message.
 */
export function validateAudio(
  bytes: Uint8Array,
  contentType: string | null,
  limits: AudioLimits,
): AudioValidation {
  if (bytes.length === 0) {
    return {
      ok: false,
      code: "EMPTY_AUDIO",
      message: "The recording is empty.",
    };
  }
  if (bytes.length > limits.maxAudioBytes) {
    return {
      ok: false,
      code: "AUDIO_TOO_LARGE",
      message: `The recording exceeds the ${limits.maxAudioBytes}-byte limit.`,
    };
  }
  const baseType = (contentType ?? "").split(";")[0]!.trim().toLowerCase();
  const format = CONTENT_TYPE_FORMATS[baseType];
  if (!format) {
    return {
      ok: false,
      code: "UNSUPPORTED_AUDIO_FORMAT",
      message: `Unsupported audio content type '${baseType || "none"}'.`,
    };
  }
  if (!hasMatchingMagic(bytes, format)) {
    return {
      ok: false,
      code: "AUDIO_CONTENT_MISMATCH",
      message: "The audio content does not match its declared format.",
    };
  }
  if (hasInvalidDurationMetadata(bytes, format)) {
    return {
      ok: false,
      code: "AUDIO_INVALID_METADATA",
      message: "The recording carries malformed duration metadata.",
    };
  }
  const durationSeconds = audioDurationSeconds(bytes, format);
  if (durationSeconds !== null && durationSeconds > limits.maxDurationSeconds) {
    return {
      ok: false,
      code: "AUDIO_TOO_LONG",
      message: `The recording exceeds the ${limits.maxDurationSeconds}-second limit.`,
    };
  }
  return { ok: true, format, durationSeconds };
}
