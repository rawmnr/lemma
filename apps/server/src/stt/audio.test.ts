import { describe, expect, it } from "vitest";
import {
  audioDurationSeconds,
  DEFAULT_TIMESTAMP_SCALE_NS,
  hasMatchingMagic,
  validateAudio,
  wavDurationSeconds,
  webmDuration,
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

/**
 * Builds a realistic WebM/Matroska-like EBML stream: EBML header + Segment +
 * SegmentInfo carrying TimestampScale (0x2AD7B1, uint) and Duration (0x4489,
 * float64, in segment ticks). Per the Matroska spec, seconds =
 * ticks * scale / 1e9; the default scale is 1_000_000 ns (1 ms per tick).
 */
function webmWithInfo(opts: {
  ticks: number;
  scale?: number;
  scaleFirst?: boolean;
  omitScale?: boolean;
}): Uint8Array {
  const duration = new Uint8Array(8);
  new DataView(duration.buffer).setFloat64(0, opts.ticks);
  const durationElement = new Uint8Array([0x44, 0x89, 0x88, ...duration]);
  const scaleElement = (() => {
    const scale = opts.scale ?? DEFAULT_TIMESTAMP_SCALE_NS;
    const bytes: number[] = [];
    let value = scale;
    while (value > 0) {
      bytes.unshift(value % 256);
      value = Math.floor(value / 256);
    }
    return new Uint8Array([0x2a, 0xd7, 0xb1, 0x80 | bytes.length, ...bytes]);
  })();
  const scalePart = opts.omitScale ? [] : [...scaleElement];
  const durationPart = [...durationElement];
  const children = opts.scaleFirst
    ? [...durationPart, ...scalePart]
    : [...scalePart, ...durationPart];
  const info = new Uint8Array([
    0x15,
    0x49,
    0xa9,
    0x66,
    0x80 | children.length,
    ...children,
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
    expect(result).toEqual({ ok: true, format: "webm", durationSeconds: null });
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

  it("converts WebM Duration ticks with the default TimestampScale (1 ms)", () => {
    // A realistic 5-second Chrome recording: Duration=5000 ticks at 1 ms/tick.
    const fiveSeconds = webmWithInfo({ ticks: 5000 });
    expect(webmDuration(fiveSeconds)).toEqual({ kind: "ok", seconds: 5 });
    expect(validateAudio(fiveSeconds, "audio/webm", LIMITS)).toMatchObject({
      ok: true,
      format: "webm",
      durationSeconds: 5,
    });
    // 200 s at the default scale is over the cap.
    expect(
      validateAudio(webmWithInfo({ ticks: 200_000 }), "audio/webm", LIMITS),
    ).toMatchObject({ ok: false, code: "AUDIO_TOO_LONG" });
  });

  it("converts WebM Duration with a nondefault TimestampScale", () => {
    // 1 tick = 0.5 ms: 10000 ticks = 5 s.
    expect(
      webmDuration(webmWithInfo({ ticks: 10_000, scale: 500_000 })),
    ).toEqual({
      kind: "ok",
      seconds: 5,
    });
    // 1 tick = 1 s: 5 ticks = 5 s.
    expect(webmDuration(webmWithInfo({ ticks: 5, scale: 1e9 }))).toEqual({
      kind: "ok",
      seconds: 5,
    });
  });

  it("reads TimestampScale and Duration regardless of field order", () => {
    const durationFirst = webmWithInfo({
      ticks: 10_000,
      scale: 500_000,
      scaleFirst: true,
    });
    expect(webmDuration(durationFirst)).toEqual({ kind: "ok", seconds: 5 });
  });

  it("uses the default scale when TimestampScale is absent", () => {
    expect(
      webmDuration(webmWithInfo({ ticks: 5000, omitScale: true })),
    ).toEqual({
      kind: "ok",
      seconds: 5,
    });
  });

  it("rejects malformed, nonfinite or negative duration metadata", () => {
    const negative = webmWithInfo({ ticks: -5 });
    expect(webmDuration(negative)).toEqual({ kind: "invalid" });
    expect(validateAudio(negative, "audio/webm", LIMITS)).toMatchObject({
      ok: false,
      code: "AUDIO_INVALID_METADATA",
    });
  });

  it("treats an absent Duration as unknown, not as over-limit", () => {
    expect(webmDuration(webmBytes())).toEqual({ kind: "unknown" });
    expect(audioDurationSeconds(webmBytes(), "webm")).toBeNull();
    expect(validateAudio(webmBytes(), "audio/webm", LIMITS)).toMatchObject({
      ok: true,
    });
  });
});
