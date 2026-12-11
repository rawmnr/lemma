import { createHash } from "node:crypto";

import { canonicalJson } from "@lemma/contracts";

/**
 * Deterministic JSON re-exported from the shared browser-safe contract module,
 * so the web client and the server compute identical fingerprints. Used for
 * the operation fingerprint the server stores and re-checks, never for
 * storage of the payload itself.
 */
export { canonicalJson };

/**
 * Fingerprint of one immutable operation request. A reused operation id whose
 * bytes differ from the recorded ones is a client bug or a corrupted retry, and
 * must never be applied twice or acknowledged as the earlier operation.
 */
export function operationFingerprint(op: unknown): string {
  return createHash("sha256").update(canonicalJson(op), "utf8").digest("hex");
}
