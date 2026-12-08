import { describe, expect, it } from "vitest";
import {
  audioDurationSeconds,
  hasMatchingMagic,
  validateAudio,
  wavDurationSeconds,
  webmDurationSeconds,
} from "./audio.js";

const LIMITS = { maxAudioBytes: 1_000_000, maxDurationSeconds: 120 };

function webmBytes(extra: number[] = []): Uint8Array {
  return new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, ...extra]);
}

/** Builds a minimal PCM WAV with the given byte rate and data size. */
function wavBytes(byteRate: number, dataSize: number): Uint8Array {
  const buffer = new Uint8Array(44 + dataSize);
  const view = new DataView(buffer.buffer);
  buffer.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  view.setUint32(4, 36 + dataSize, true);
  buffer.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
  buffer.set([0x66, 0x6d, 0x74, 0x20], 12); // fmt␣
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, 8000, true); // sample rate
  view.setUint32(28, byteRate, true); // byte rate
  view.setUint16(32, 1, true);
  view.setUint16(34, 8, true);
  buffer.set([0x64, 0x61, 0x74, 0x61], 36); // data
  view.setUint32(40, dataSize, true);
  return buffer;
}

/** Builds a WebM-like EBML stream carrying a SegmentInfo Duration element. */
function webmWithDuration(seconds: number): Uint8Array {
  const duration = new Uint8Array(8);
  new DataView(duration.buffer).setFloat64(0, seconds);
  const durationElement = new Uint8Array([0x44, 0x89, 0x88, ...duration]);
  const info = new Uint8Array([
    0x15,
    0x49,
    0xa9,
    0x66,
    0x80 | durationElement.length,
    ...durationElement,
  ]);
  const segment = new Uint8Array([
    0x18,
    0x53,
    0x80,
    0x67,
    0x80 | info.length,
    ...info,
  ]);
  const ebml = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x81, 0x00]);
  const out = new Uint8Array(ebml.length + segment.length);
  out.set(ebml, 0);
  out.set(segment, ebml.length);
  return out;
}

describe("stt audio validation", () => {
  it("rejects an empty body", () => {
    const result = validateAudio(new Uint8Array(0), "audio/webm", LIMITS);
    expect(result).toMatchObject({ ok: false, code: "EMPTY_AUDIO" });
  });

  it("rejects unsupported content types", () => {
    const result = validateAudio(webmBytes(), "video/mp4", LIMITS);
    expect(result).toMatchObject({
      ok: false,
      code: "UNSUPPORTED_AUDIO_FORMAT",
    });
  });

  it("rejects a missing content type", () => {
    const result = validateAudio(webmBytes(), null, LIMITS);
    expect(result).toMatchObject({
      ok: false,
      code: "UNSUPPORTED_AUDIO_FORMAT",
    });
  });

  it("accepts webm by magic bytes, ignoring codec parameters", () => {
    const result = validateAudio(webmBytes(), "audio/webm;codecs=opus", LIMITS);
    expect(result).toEqual({
      ok: true,
      format: "webm",
      durationSeconds: null,
    });
  });

  it("rejects bytes whose magic does not match the declared type", () => {
    const result = validateAudio(wavBytes(8000, 100), "audio/webm", LIMITS);
    expect(result).toMatchObject({ ok: false, code: "AUDIO_CONTENT_MISMATCH" });
  });

  it("rejects oversized payloads", () => {
    const bytes = webmBytes(new Array(2_000).fill(0));
    const result = validateAudio(bytes, "audio/webm", {
      maxAudioBytes: 1_000,
      maxDurationSeconds: 120,
    });
    expect(result).toMatchObject({ ok: false, code: "AUDIO_TOO_LARGE" });
  });

  it("accepts every supported container magic", () => {
    const mp4 = new Uint8Array(16);
    mp4.set([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70], 0); // ....ftyp
    expect(hasMatchingMagic(mp4, "mp4")).toBe(true);
    expect(
      hasMatchingMagic(new Uint8Array([0x4f, 0x67, 0x67, 0x53]), "ogg"),
    ).toBe(true);
    expect(
      hasMatchingMagic(new Uint8Array([0x66, 0x4c, 0x61, 0x43]), "flac"),
    ).toBe(true);
    expect(
      hasMatchingMagic(new Uint8Array([0xff, 0xfb, 0x90, 0x00]), "mpeg"),
    ).toBe(true);
    expect(
      hasMatchingMagic(new Uint8Array([0x49, 0x44, 0x33, 0x04]), "mpeg"),
    ).toBe(true);
    expect(validateAudio(mp4, "audio/mp4", LIMITS)).toMatchObject({
      ok: true,
      format: "mp4",
    });
  });

  it("computes exact WAV duration and rejects over-limit recordings", () => {
    const oneSecond = wavBytes(8000, 8000);
    expect(wavDurationSeconds(oneSecond)).toBeCloseTo(1);
    expect(validateAudio(oneSecond, "audio/wav", LIMITS)).toMatchObject({
      ok: true,
      format: "wav",
      durationSeconds: 1,
    });
    const long = wavBytes(8000, 8000 * 200);
    const result = validateAudio(long, "audio/wav", {
      maxAudioBytes: 10_000_000,
      maxDurationSeconds: 120,
    });
    expect(result).toMatchObject({ ok: false, code: "AUDIO_TOO_LONG" });
  });

  it("reads WebM duration from the SegmentInfo and enforces the cap", () => {
    expect(webmDurationSeconds(webmWithDuration(5))).toBeCloseTo(5);
    expect(
      validateAudio(webmWithDuration(5), "audio/webm", LIMITS),
    ).toMatchObject({ ok: true, format: "webm", durationSeconds: 5 });
    expect(
      validateAudio(webmWithDuration(200), "audio/webm", LIMITS),
    ).toMatchObject({ ok: false, code: "AUDIO_TOO_LONG" });
  });

  it("treats an undeterminable duration as unknown, not as over-limit", () => {
    expect(audioDurationSeconds(webmBytes(), "webm")).toBeNull();
    expect(validateAudio(webmBytes(), "audio/webm", LIMITS)).toMatchObject({
      ok: true,
    });
  });
});
