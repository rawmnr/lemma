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
  /**
   * Explicit keyless mode: strip every credential header (Authorization and
   * common SDK alternates) before the request goes out. The provider SDK
   * still attaches a dummy client key, so this is the only place a keyless
   * wire guarantee can be enforced; DNS/origin/redirect/private checks are
   * unaffected (they live in secure-fetch below).
   */
  keyless?: boolean;
}

export type PinnedFetch = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

/** Credential headers never sent for explicit keyless provider calls. */
const CREDENTIAL_HEADERS = [
  "authorization",
  "proxy-authorization",
  "cf-aig-authorization",
  "api-key",
  "x-api-key",
];

export function createPinnedFetch(policy: DestinationPolicy): PinnedFetch {
  const origin = policy.allowedOrigins[0];
  if (origin === undefined) {
    throw new Error("createPinnedFetch requires exactly one allowed origin");
  }
  const providerFetch = createProviderFetch({
    origin,
    allowPrivateOrigin: policy.allowPrivateNetwork,
  });
  return async (input, init) => {
    let headers = init?.headers;
    if (policy.keyless === true && headers !== undefined) {
      const stripped = new Headers(headers);
      for (const name of CREDENTIAL_HEADERS) stripped.delete(name);
      headers = stripped;
    }
    return providerFetch(input, {
      ...(init ?? {}),
      ...(headers === undefined ? {} : { headers }),
      // Redirects are never followed; normalize any caller request to 'manual'.
      redirect: "manual" as const,
    });
  };
}
