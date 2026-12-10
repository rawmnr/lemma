import { createHash } from "node:crypto";

/**
 * Deterministic JSON: object keys sorted, so two structurally equal requests
 * always produce the same bytes. Used for the operation fingerprint the server
 * stores and re-checks, never for storage of the payload itself.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * Fingerprint of one immutable operation request. A reused operation id whose
 * bytes differ from the recorded ones is a client bug or a corrupted retry, and
 * must never be applied twice or acknowledged as the earlier operation.
 */
export function operationFingerprint(op: unknown): string {
  return createHash("sha256").update(canonicalJson(op), "utf8").digest("hex");
}
