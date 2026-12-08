/**
 * P1.3-A speech-to-text audio validation. Guards the transcription endpoint:
 * content type must be one of the formats a Whisper-compatible provider
 * accepts, the leading magic bytes must match the declared type (a renamed
 * or mislabeled payload is rejected), the payload is size-capped, and the
 * recording duration is bounded when it can be determined from the container
 * (exact for WAV, best-effort for Matroska/WebM). Raw audio is never
 * persisted — validation works on the in-memory request body only.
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

/**
 * Best-effort duration of a Matroska/WebM stream from the Segment Info
 * Duration element. Chrome's MediaRecorder writes it when the blob is
 * finalized; when absent, null means "unknown" (still bounded by payload
 * size and the execution timeout).
 */
export function webmDurationSeconds(bytes: Uint8Array): number | null {
  // EBML header, then the Segment element (0x18538067).
  let offset = 0;
  for (let depth = 0; depth < 2; depth++) {
    const id = readVint(bytes, offset, false);
    if (!id) return null;
    const size = readVint(bytes, offset + id.length);
    if (!size) return null;
    const idValue = id.value;
    if (depth === 0 && idValue !== 0x1a45dfa3) return null; // not EBML
    if (idValue === 0x18538067) {
      // Segment: scan its children for SegmentInfo (0x1549A966).
      let inner = offset + id.length + size.length;
      const end = Math.min(bytes.length, inner + size.value);
      while (inner < end) {
        const childId = readVint(bytes, inner, false);
        if (!childId) return null;
        const childSize = readVint(bytes, inner + childId.length);
        if (!childSize) return null;
        const childStart = inner + childId.length + childSize.length;
        if (childId.value === 0x1549a966) {
          // SegmentInfo: scan for Duration (0x4489).
          let info = childStart;
          const infoEnd = Math.min(bytes.length, childStart + childSize.value);
          while (info < infoEnd) {
            const elId = readVint(bytes, info, false);
            if (!elId) return null;
            const elSize = readVint(bytes, info + elId.length);
            if (!elSize) return null;
            const elStart = info + elId.length + elSize.length;
            if (elId.value === 0x4489) {
              const seconds = readFloat(bytes, elStart, elSize.value);
              return Number.isFinite(seconds) ? seconds : null;
            }
            info = elStart + elSize.value;
          }
          return null;
        }
        inner = childStart + childSize.value;
      }
      return null;
    }
    offset = offset + id.length + size.length + size.value;
  }
  return null;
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

/** Duration in seconds when determinable from the container, else null. */
export function audioDurationSeconds(
  bytes: Uint8Array,
  format: SttAudioFormat,
): number | null {
  if (format === "wav") return wavDurationSeconds(bytes);
  if (format === "webm") return webmDurationSeconds(bytes);
  return null;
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
