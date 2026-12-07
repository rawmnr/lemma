import { describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { EnvelopeError, createEnvelope, loadEnvelopeKey } from "./envelope.js";

describe("envelope (AES-256-GCM, externally keyed)", () => {
  const key = randomBytes(32);
  const envelope = createEnvelope(key, "primary");
  const context = "lemma:v1:provider-secret:abc:api_key";

  it("round-trips a secret sealed under a context", () => {
    const sealed = envelope.seal("sk-test-123", context);
    expect(envelope.open(sealed, context)).toBe("sk-test-123");
  });

  it("produces a different nonce per seal", () => {
    const a = envelope.seal("same", context);
    const b = envelope.seal("same", context);
    expect(a.equals(b)).toBe(false);
  });

  it("fails authentication when tampered with", () => {
    const sealed = envelope.seal("secret", context);
    const tampered = Buffer.from(sealed);
    const lastIndex = tampered.length - 1;
    const lastByte = tampered[lastIndex];
    if (lastByte === undefined) throw new Error("empty payload");
    tampered[lastIndex] = lastByte ^ 0xff;
    expect(() => envelope.open(tampered, context)).toThrow(EnvelopeError);
  });

  it("binds the ciphertext to its context (AAD)", () => {
    const sealed = envelope.seal("secret", context);
    expect(() =>
      envelope.open(sealed, "lemma:v1:provider-secret:other:api_key"),
    ).toThrow(EnvelopeError);
  });

  it("rejects truncated or unknown-version payloads", () => {
    expect(() => envelope.open(Buffer.from([0x01, 0x02]), context)).toThrow(
      EnvelopeError,
    );
    const sealed = envelope.seal("x", context);
    const badVersion = Buffer.from(sealed);
    badVersion[0] = 0x7f;
    expect(() => envelope.open(badVersion, context)).toThrow(EnvelopeError);
  });
});

describe("envelope key loading", () => {
  it("requires exactly a 32-byte base64 key", () => {
    expect(() =>
      loadEnvelopeKey({
        secretKey: "dG9vLXNob3J0",
        secretKeyFile: null,
        secretKeyId: "primary",
      } as never),
    ).toThrow("32 bytes");
    const good = randomBytes(32).toString("base64");
    const loaded = loadEnvelopeKey({
      secretKey: good,
      secretKeyFile: null,
      secretKeyId: "primary",
    } as never);
    expect(loaded).not.toBeNull();
    expect(loaded!.keyId).toBe("primary");
  });

  it("returns null when no key is configured", () => {
    expect(
      loadEnvelopeKey({
        secretKey: null,
        secretKeyFile: null,
        secretKeyId: "primary",
      } as never),
    ).toBeNull();
  });
});
