import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { AppConfig } from "../config.js";

/**
 * Externally keyed authenticated encryption for provider credentials.
 *
 * The AES-256-GCM master key NEVER touches the database: it is supplied via
 * LEMMA_SECRET_KEY (base64) or LEMMA_SECRET_KEY_FILE (base64 content, e.g. a
 * mounted secret) and identified by LEMMA_SECRET_KEY_ID. Each sealed value is
 * an envelope [version(1) | nonce(12) | tag(16) | ciphertext] bound to a
 * caller-supplied context string (AAD) so ciphertexts cannot be replayed
 * across providers or fields.
 */
export const ENVELOPE_VERSION = 0x01;
export const NONCE_LENGTH = 12;
export const TAG_LENGTH = 16;
const KEY_LENGTH = 32;

export class MissingSecretKeyError extends Error {
  constructor() {
    super(
      "Encryption master key is not configured (LEMMA_SECRET_KEY or LEMMA_SECRET_KEY_FILE).",
    );
    this.name = "MissingSecretKeyError";
  }
}

export class EnvelopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EnvelopeError";
  }
}

export interface Envelope {
  readonly keyId: string;
  seal(plaintext: string, context: string): Buffer;
  open(payload: Buffer, context: string): string;
}

export function loadEnvelopeKey(
  config: AppConfig,
): { key: Buffer; keyId: string } | null {
  let encoded: string | null = config.secretKey;
  if (!encoded && config.secretKeyFile) {
    encoded = readFileSync(config.secretKeyFile, "utf8").trim();
  }
  if (!encoded) return null;
  const key = Buffer.from(encoded, "base64");
  if (key.length !== KEY_LENGTH) {
    throw new EnvelopeError(
      `Encryption key must decode to ${KEY_LENGTH} bytes, got ${key.length} (base64 of a 32-byte key expected).`,
    );
  }
  return { key, keyId: config.secretKeyId };
}

export function createEnvelope(key: Buffer, keyId: string): Envelope {
  return {
    keyId,
    seal(plaintext: string, context: string): Buffer {
      const nonce = randomBytes(NONCE_LENGTH);
      const cipher = createCipheriv("aes-256-gcm", key, nonce);
      cipher.setAAD(Buffer.from(context, "utf8"));
      const ct = Buffer.concat([
        cipher.update(plaintext, "utf8"),
        cipher.final(),
      ]);
      const tag = cipher.getAuthTag();
      return Buffer.concat([Buffer.from([ENVELOPE_VERSION]), nonce, tag, ct]);
    },
    open(payload: Buffer, context: string): string {
      if (payload.length < 1 + NONCE_LENGTH + TAG_LENGTH) {
        throw new EnvelopeError("Sealed payload is truncated.");
      }
      if (payload[0] !== ENVELOPE_VERSION) {
        throw new EnvelopeError(`Unsupported envelope version ${payload[0]}.`);
      }
      const nonce = payload.subarray(1, 1 + NONCE_LENGTH);
      const tag = payload.subarray(
        1 + NONCE_LENGTH,
        1 + NONCE_LENGTH + TAG_LENGTH,
      );
      const ct = payload.subarray(1 + NONCE_LENGTH + TAG_LENGTH);
      const decipher = createDecipheriv("aes-256-gcm", key, nonce);
      decipher.setAAD(Buffer.from(context, "utf8"));
      decipher.setAuthTag(tag);
      try {
        return Buffer.concat([decipher.update(ct), decipher.final()]).toString(
          "utf8",
        );
      } catch {
        throw new EnvelopeError(
          "Authentication failed: payload, key or context mismatch.",
        );
      }
    },
  };
}
