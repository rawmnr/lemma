import { createProviderFetch } from "../providers/secure-fetch.js";

/**
 * Provider transport guard (per-call `fetch` for pi-ai).
 *
 * This is a thin reconciliation adapter over the qualified secure-fetch
 * provider module (apps/server/src/providers/secure-fetch.ts): exact-origin
 * binding, DNS resolution + validation with connection pinning, redirect
 * rejection, and a private-network policy gated on explicit admin approval
 * (`allowPrivateOrigin`). The policy is derived server-side from the stored
 * provider connection, never from a client or model.
 */
export interface DestinationPolicy {
  /** Exact bare origin (scheme://host[:port]) the provider may reach. */
  allowedOrigins: readonly string[];
  /** Explicit admin approval (`allowPrivateNetwork` on openai_compatible). */
  allowPrivateNetwork: boolean;
}

export type PinnedFetch = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

export function createPinnedFetch(policy: DestinationPolicy): PinnedFetch {
  const origin = policy.allowedOrigins[0];
  if (origin === undefined) {
    throw new Error("createPinnedFetch requires exactly one allowed origin");
  }
  const providerFetch = createProviderFetch({
    origin,
    allowPrivateOrigin: policy.allowPrivateNetwork,
  });
  return async (input, init) =>
    // Redirects are never followed; normalize any caller request to 'manual'.
    providerFetch(input, { ...(init ?? {}), redirect: "manual" as const });
}
