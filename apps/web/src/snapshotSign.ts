import { canonicalJson, type InkSelectionSnapshot } from "@lemma/contracts";

import type { SelectionSnapshotMsg } from "./inkBridge";

/**
 * P1.2-D2: computes the ink snapshot signature over the shared canonical JSON
 * (sorted keys, identical on web and server), so the server can recompute and
 * verify it at admission.
 */
export async function signSnapshot(
  snapshot: SelectionSnapshotMsg,
): Promise<InkSelectionSnapshot> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(canonicalJson(snapshot)),
  );
  const signature = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return { ...snapshot, signature };
}
