/**
 * Secure provider fetch: an SSRF-hardened HTTP(S) client for admin-configured
 * provider endpoints (MVP-003 "Provider administration", MVP-014 "Contextual
 * Ask").
 *
 * Threat model: provider base URLs are administrator-managed and intentionally
 * may target private LAN services, but no model or client input may ever steer
 * a request to a destination other than the configured endpoint, and hostile
 * DNS answers, redirects or rebinding must never reach metadata or internal
 * addresses.
 *
 * Guarantees:
 *  - Only the exact configured origin (scheme + host + port) is reachable.
 *  - Every request host is resolved and every answer validated before the
 *    connection is attempted.
 *  - Only globally routable public addresses are reachable unless
 *    `allowPrivateOrigin` explicitly approves loopback / RFC1918 / IPv6 ULA.
 *  - Link-local (including cloud metadata 169.254.169.254), multicast,
 *    unspecified, broadcast, CGNAT, reserved and transition ranges are never
 *    reachable, even with approval.
 *  - The connection is pinned to the validated addresses while the hostname is
 *    preserved for TLS SNI and the Host header (via a custom DNS lookup).
 *  - Redirects are never followed: undici's `request` has no redirect logic,
 *    and any 3xx response is rejected.
 *
 * No keys, secrets or response bodies are ever logged.
 */

import { lookup as systemLookup } from "node:dns/promises";
import type { IncomingHttpHeaders } from "node:http";
import { isIP } from "node:net";
import type { LookupFunction } from "node:net";
import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import ipaddr from "ipaddr.js";
import { Agent, request as undiciRequest } from "undici";
import type { Dispatcher } from "undici";

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type ProviderSecurityErrorCode =
  | "invalid-origin"
  | "scheme-forbidden"
  | "userinfo-forbidden"
  | "origin-change"
  | "host-header-forbidden"
  | "redirect-rejected"
  | "dns-error"
  | "dns-empty"
  | "dns-invalid"
  | "unsafe-destination"
  | "unapproved-private"
  | "mixed-addresses"
  | "insecure-public-http";

export class ProviderSecurityError extends Error {
  readonly code: ProviderSecurityErrorCode;

  constructor(code: ProviderSecurityErrorCode, message: string) {
    super(message);
    this.name = "ProviderSecurityError";
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Address classification
// ---------------------------------------------------------------------------

export type AddressClass = "public" | "approved-private" | "unsafe";

export interface ClassifiedAddress {
  address: string;
  family: 4 | 6;
  class: AddressClass;
}

/** Ranges ipaddr.js reports that are globally routable unicast. */
const PUBLIC_RANGES: Record<string, true> = { unicast: true };
/**
 * Ranges that are only reachable with an explicit private-origin approval:
 * RFC1918, IPv4 loopback, IPv6 loopback and IPv6 unique-local (ULA).
 */
const APPROVED_PRIVATE_RANGES: Record<string, true> = {
  private: true,
  loopback: true,
  uniqueLocal: true,
};

function classifyRange(range: string): AddressClass {
  if (PUBLIC_RANGES[range]) return "public";
  if (APPROVED_PRIVATE_RANGES[range]) return "approved-private";
  return "unsafe";
}

/**
 * Classify a single IP literal. IPv4-mapped IPv6 addresses are classified by
 * their embedded IPv4 address (the connection would reach that host), while
 * remaining an IPv6 address for connection purposes.
 *
 * @throws ProviderSecurityError('dns-invalid') when the literal cannot be parsed.
 */
export function classifyAddress(address: string): ClassifiedAddress {
  let parsed: ipaddr.IPv4 | ipaddr.IPv6;
  try {
    parsed = ipaddr.parse(address);
  } catch {
    throw new ProviderSecurityError(
      "dns-invalid",
      `Provider hostname resolved to an invalid address "${address}".`,
    );
  }

  if (parsed.kind() === "ipv6") {
    const v6 = parsed as ipaddr.IPv6;
    if (v6.range() === "ipv4Mapped") {
      const embedded = v6.toIPv4Address();
      return { address, family: 6, class: classifyRange(embedded.range()) };
    }
  }
  return {
    address,
    family: parsed.kind() === "ipv4" ? 4 : 6,
    class: classifyRange(parsed.range()),
  };
}

// ---------------------------------------------------------------------------
// Resolution and validation
// ---------------------------------------------------------------------------

export interface ProviderAddress {
  address: string;
  family: 4 | 6;
}

/** Test seam: resolves a hostname to IP literals. Defaults to system DNS. */
export type AddressResolver = (hostname: string) => Promise<readonly string[]>;

export const defaultResolver: AddressResolver = async (hostname) => {
  const records = await systemLookup(hostname, { all: true, verbatim: true });
  return records.map((record) => record.address);
};

/**
 * Validate a set of resolved addresses against the destination policy.
 *
 * Rejects: empty results, unparseable answers, any unsafe destination
 * (link-local/metadata, multicast, unspecified, broadcast, CGNAT, reserved or
 * transition ranges), private destinations without approval, and any mix of
 * public and private answers (defends against rebinding through a public
 * address paired with a private one).
 *
 * @throws ProviderSecurityError with a specific code.
 */
export function validateResolvedAddresses(
  addresses: readonly string[],
  allowPrivateOrigin: boolean,
): readonly ProviderAddress[] {
  if (addresses.length === 0) {
    throw new ProviderSecurityError(
      "dns-empty",
      "Provider hostname resolved to no addresses.",
    );
  }

  const classified: ClassifiedAddress[] = [];
  for (const address of addresses) {
    classified.push(classifyAddress(address));
  }

  if (classified.some((entry) => entry.class === "unsafe")) {
    throw new ProviderSecurityError(
      "unsafe-destination",
      "Provider hostname resolved to a link-local, multicast, reserved, metadata or otherwise unsafe destination; blocked.",
    );
  }

  const hasPrivate = classified.some(
    (entry) => entry.class === "approved-private",
  );
  const hasPublic = classified.some((entry) => entry.class === "public");

  if (hasPrivate && !allowPrivateOrigin) {
    throw new ProviderSecurityError(
      "unapproved-private",
      "Provider hostname resolved to a private destination (loopback/RFC1918/ULA) but private origin access is not approved for this connection.",
    );
  }
  if (hasPrivate && hasPublic) {
    throw new ProviderSecurityError(
      "mixed-addresses",
      "Provider hostname resolved to a mix of public and private addresses; blocked to prevent DNS rebinding.",
    );
  }

  return classified.map(({ address, family }) => ({ address, family }));
}

/**
 * Resolve one request host and validate the result. IP literals are validated
 * directly and never sent to the resolver (so a hostile resolver cannot
 * rewrite them).
 *
 * @throws ProviderSecurityError('dns-error') on resolver failure.
 */
export async function resolveAndValidate(
  hostname: string,
  resolver: AddressResolver,
  allowPrivateOrigin: boolean,
): Promise<readonly ProviderAddress[]> {
  const unbracketed =
    hostname.startsWith("[") && hostname.endsWith("]")
      ? hostname.slice(1, -1)
      : hostname;
  if (isIP(unbracketed) !== 0) {
    return validateResolvedAddresses([unbracketed], allowPrivateOrigin);
  }
  let addresses: readonly string[];
  try {
    addresses = await resolver(unbracketed);
  } catch {
    throw new ProviderSecurityError(
      "dns-error",
      `DNS resolution failed for provider host "${hostname}".`,
    );
  }
  return validateResolvedAddresses(addresses, allowPrivateOrigin);
}

// ---------------------------------------------------------------------------
// Connection pinning
// ---------------------------------------------------------------------------

export type PinnedLookup = (
  hostname: string,
  options: {
    family?: number | "IPv4" | "IPv6" | undefined;
    hints?: number | undefined;
    all?: boolean | undefined;
    verbatim?: boolean | undefined;
  },
  callback: (
    err: NodeJS.ErrnoException | null,
    address?: string | Array<{ address: string; family: number }>,
    family?: number,
  ) => void,
) => void;

/**
 * A `dns.lookup`-compatible function that only ever returns the validated
 * addresses for the current request. The hostname argument is ignored: the
 * connection is pinned to this set, so a later DNS change (rebinding) cannot
 * redirect the connection. Handles both the single and `all: true` callback
 * forms used by `net.connect` (autoSelectFamily) and `tls.connect`.
 */
export function createPinnedLookup(
  addresses: readonly ProviderAddress[],
): PinnedLookup {
  const ipv4 = addresses.filter((entry) => entry.family === 4);
  const ipv6 = addresses.filter((entry) => entry.family === 6);
  let cursor = 0;

  return (hostname, options, callback) => {
    const familyOption = options?.family;
    const family =
      familyOption === "IPv4"
        ? 4
        : familyOption === "IPv6"
          ? 6
          : ((familyOption as number | undefined) ?? 0);
    const pool = family === 4 ? ipv4 : family === 6 ? ipv6 : [...ipv4, ...ipv6];
    if (pool.length === 0) {
      const error = new Error(
        `No validated ${family === 4 ? "IPv4" : family === 6 ? "IPv6" : "IP"} address available for "${hostname}".`,
      ) as NodeJS.ErrnoException;
      error.code = "ENOTFOUND";
      callback(error);
      return;
    }
    const chosen = pool[cursor % pool.length]!;
    cursor += 1;
    if (options?.all) {
      callback(null, [{ address: chosen.address, family: chosen.family }]);
    } else {
      callback(null, chosen.address, chosen.family);
    }
  };
}

// ---------------------------------------------------------------------------
// Fetch plumbing
// ---------------------------------------------------------------------------

/** Minimal dispatcher contract; real undici Agents satisfy it. */
export interface ProviderDispatcher {
  close?: () => Promise<void> | void;
}

/** Seam: builds the connection dispatcher for one pinned request. */
export type ProviderAgentFactory = (
  pin: readonly ProviderAddress[],
) => ProviderDispatcher;

/**
 * Seam: performs the actual HTTP request and returns a fetch-style Response.
 * The default implementation uses undici's `request`, which has no redirect
 * logic at all.
 */
export type ProviderFetchImpl = (
  url: string,
  init: Omit<RequestInit, "redirect"> & {
    redirect: "manual";
    dispatcher?: unknown;
  },
) => Promise<Response>;

export interface CreateProviderFetchOptions {
  /** Prevalidated exact provider origin, e.g. `https://api.openai.com`. */
  origin: string | URL;
  /**
   * Explicit per-connection private-origin approval. When `true`, loopback,
   * RFC1918 and IPv6 ULA destinations are reachable for this connection only;
   * link-local/metadata and other unsafe ranges never are. Defaults to
   * `false`; enable only for origins the administrator explicitly approved as
   * private LAN destinations.
   */
  allowPrivateOrigin?: boolean;
  /** Test seam. Defaults to system DNS. */
  resolver?: AddressResolver;
  /** Test seam. Defaults to undici `request` + `Response` construction. */
  fetchImpl?: ProviderFetchImpl;
  /** Test seam. Defaults to a per-request undici Agent pinned via lookup. */
  agentFactory?: ProviderAgentFactory;
}

export type ProviderFetchInit = Omit<RequestInit, "redirect"> & {
  /** Redirects are always rejected; only `'manual'` may be requested explicitly. */
  redirect?: "manual";
};

export type ProviderFetch = (
  pathOrUrl: string | URL | Request,
  init?: ProviderFetchInit,
) => Promise<Response>;

// --- origin handling --------------------------------------------------------

function parseProviderOrigin(origin: string | URL): URL {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    throw new ProviderSecurityError(
      "invalid-origin",
      "Provider origin is not a valid URL.",
    );
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ProviderSecurityError(
      "scheme-forbidden",
      "Provider origin must use http: or https:.",
    );
  }
  if (url.username !== "" || url.password !== "") {
    throw new ProviderSecurityError(
      "userinfo-forbidden",
      "Provider origin must not contain credentials.",
    );
  }
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") {
    throw new ProviderSecurityError(
      "invalid-origin",
      "Provider origin must be a bare scheme://host[:port] without path, query or fragment.",
    );
  }
  return url;
}

function buildRequestUrl(origin: URL, pathOrUrl: string | URL | Request): URL {
  let target: URL;
  if (typeof pathOrUrl === "string") {
    // Relative paths resolve against the origin; absolute strings (e.g. the
    // full URLs provider SDKs build from a base URL) are allowed only when
    // their origin matches exactly — enforced below.
    target = new URL(pathOrUrl, origin);
  } else if (pathOrUrl instanceof Request) {
    target = new URL(pathOrUrl.url);
  } else {
    target = new URL(pathOrUrl.href);
  }

  if (target.username !== "" || target.password !== "") {
    throw new ProviderSecurityError(
      "userinfo-forbidden",
      "Request URLs must not contain credentials.",
    );
  }
  if (target.origin !== origin.origin) {
    throw new ProviderSecurityError(
      "origin-change",
      "Request URL does not match the configured provider origin.",
    );
  }
  return target;
}

// --- dispatcher lifecycle ---------------------------------------------------

function closeDispatcher(dispatcher: ProviderDispatcher): Promise<void> {
  const close = dispatcher.close;
  if (typeof close !== "function") return Promise.resolve();
  try {
    return Promise.resolve(close.call(dispatcher)).then(
      () => undefined,
      () => undefined,
    );
  } catch {
    return Promise.resolve();
  }
}

function defaultAgentFactory(
  pin: readonly ProviderAddress[],
): ProviderDispatcher {
  return new Agent({
    // createPinnedLookup implements both dns.lookup callback forms (single and
    // `all: true`); net's LookupFunction type models only the single form.
    connect: { lookup: createPinnedLookup(pin) as unknown as LookupFunction },
    // Each request gets its own agent (the pin is per request) and agents are
    // never reused, so keep the idle socket window minimal.
    keepAliveTimeout: 1,
  });
}

function toPlainHeaders(headers: IncomingHttpHeaders): Record<string, string> {
  const plain: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    plain[name] = Array.isArray(value) ? value.join(", ") : String(value);
  }
  return plain;
}

async function toUndiciBody(
  body: BodyInit | null | undefined,
): Promise<
  string | Buffer | Uint8Array | Readable | FormData | null | undefined
> {
  if (body === null || body === undefined || typeof body === "string")
    return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof FormData) return body;
  if (body instanceof Blob) return Buffer.from(await body.arrayBuffer());
  if (body instanceof ReadableStream) {
    return Readable.fromWeb(body as unknown as WebReadableStream<Uint8Array>);
  }
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body))
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  return body;
}

/**
 * Adapts a Node response Readable to a web ReadableStream without the
 * `Readable.toWeb` adapter's enqueue-after-close crash: when a request is
 * aborted mid-response, the adapter can still receive data after the
 * controller closed, which throws an uncaught ERR_INVALID_STATE.
 *
 * The adapter is pull-driven: each `pull` reads exactly one chunk from the
 * source, so a slow or non-consuming reader never makes Node buffer the whole
 * response in the stream queue — backpressure propagates to the socket. The
 * race between an in-flight pull and cancel/abort is tolerated and always
 * terminates the stream. `cancel` destroys the source, releasing the
 * connection instead of draining it.
 */
export function guardedWebStream(source: Readable): ReadableStream<Uint8Array> {
  const iterator = source[Symbol.asyncIterator]();
  let finished = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (finished) return;
      try {
        const { done, value } = await iterator.next();
        if (done) {
          finished = true;
          controller.close();
          return;
        }
        controller.enqueue(
          value instanceof Uint8Array ? value : new Uint8Array(value),
        );
      } catch (err) {
        finished = true;
        try {
          controller.error(err);
        } catch {
          // Controller already closed (abort race); nothing more to do.
        }
      }
    },
    async cancel() {
      finished = true;
      // Destroy first so an in-flight pull settles immediately, then release
      // the async iterator.
      source.destroy();
      try {
        await iterator.return?.();
      } catch {
        // Iterator already settled; the source is destroyed regardless.
      }
    },
  });
}

const defaultFetchImpl: ProviderFetchImpl = async (url, init) => {
  const dispatcher = init.dispatcher as ProviderDispatcher | undefined;
  const { statusCode, headers, body } = await undiciRequest(url, {
    method: init.method ?? "GET",
    headers: init.headers,
    body: await toUndiciBody(init.body),
    signal: init.signal,
    dispatcher: init.dispatcher as Dispatcher | undefined,
  } as Parameters<typeof undiciRequest>[1]);
  // Never let a destroyed response body surface as an unhandled 'error' event.
  body.on("error", () => undefined);

  // undici's `request` never follows redirects: a 3xx is delivered as-is.
  if (statusCode >= 300 && statusCode <= 399) {
    body.destroy();
    throw new ProviderSecurityError(
      "redirect-rejected",
      `Provider endpoint responded with HTTP ${statusCode} (redirect); redirects are never followed.`,
    );
  }

  // Close the per-request agent once the response body is fully settled.
  if (dispatcher !== undefined) {
    body.once("close", () => {
      void closeDispatcher(dispatcher);
    });
  }

  const noBodyStatus =
    statusCode === 204 || statusCode === 205 || statusCode === 304;
  const responseBody: BodyInit | null = noBodyStatus
    ? null
    : (guardedWebStream(body) as unknown as BodyInit);
  return new Response(responseBody, {
    status: statusCode,
    headers: toPlainHeaders(headers),
  });
};

// --- abort propagation ------------------------------------------------------

/** Standard AbortError, matching what undici/undici-raised signals produce. */
function abortError(signal: AbortSignal): Error {
  if (signal.reason !== undefined && signal.reason instanceof Error) {
    return signal.reason;
  }
  return new DOMException("The operation was aborted.", "AbortError");
}

/**
 * Races a promise against a caller AbortSignal. Used around DNS resolution so
 * an early shutdown/cancellation aborts even while the hostname is being
 * resolved, before any connection exists. The underlying request itself keeps
 * undici's own signal handling (the signal is passed through in `init`).
 */
function raceSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | null | undefined,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError(signal));
  // Executor form: the workspace target lib (ES2023) has no
  // Promise.withResolvers typing, and Node 24 emits the primitive resolve
  // pair this helper needs to race one promise against an external signal.
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });
}

// --- entry point ------------------------------------------------------------

export function createProviderFetch(
  options: CreateProviderFetchOptions,
): ProviderFetch {
  const origin = parseProviderOrigin(options.origin);
  const allowPrivateOrigin = options.allowPrivateOrigin ?? false;
  const resolver = options.resolver ?? defaultResolver;
  const fetchImpl = options.fetchImpl ?? defaultFetchImpl;
  const agentFactory = options.agentFactory ?? defaultAgentFactory;

  return async function providerFetch(pathOrUrl, init) {
    const url = buildRequestUrl(origin, pathOrUrl);

    let headers: Record<string, string> | undefined;
    if (init !== undefined) {
      const headerSet = new Headers(init.headers);
      if (headerSet.has("host")) {
        throw new ProviderSecurityError(
          "host-header-forbidden",
          "The Host header is derived from the configured provider origin and cannot be overridden.",
        );
      }
      if (init.redirect !== undefined && init.redirect !== "manual") {
        throw new ProviderSecurityError(
          "redirect-rejected",
          "Redirects are always rejected; only manual redirect mode may be requested.",
        );
      }
      if (init.headers !== undefined) {
        const normalized: Record<string, string> = {};
        headerSet.forEach((value, name) => {
          normalized[name] = value;
        });
        headers = normalized;
      }
    }

    // DNS resolution is cancellable: an early shutdown/cancellation aborts
    // while the hostname is still being resolved, before any connection.
    if (init?.signal?.aborted) throw abortError(init.signal);
    const addresses = await raceSignal(
      resolveAndValidate(url.hostname, resolver, allowPrivateOrigin),
      init?.signal,
    );
    if (
      url.protocol === "http:" &&
      addresses.some(
        ({ address }) => classifyAddress(address).class !== "approved-private",
      )
    ) {
      throw new ProviderSecurityError(
        "insecure-public-http",
        "Cleartext HTTP is permitted only for an explicitly approved private provider destination.",
      );
    }
    const dispatcher = agentFactory(addresses);

    const requestInit = {
      ...init,
      redirect: "manual" as const,
      dispatcher,
    };
    if (headers !== undefined) {
      requestInit.headers = headers;
    }

    let response: Response;
    try {
      response = await fetchImpl(url.href, requestInit);
    } catch (error) {
      await closeDispatcher(dispatcher);
      throw error;
    }

    // Defense in depth: an injected fetch implementation could still surface a
    // 3xx; the default implementation already rejects redirects itself.
    if (response.status >= 300 && response.status <= 399) {
      const body = response.body;
      if (body !== null) {
        try {
          await body.cancel();
        } catch {
          // Already consumed or destroyed.
        }
      }
      await closeDispatcher(dispatcher);
      throw new ProviderSecurityError(
        "redirect-rejected",
        `Provider endpoint responded with HTTP ${response.status} (redirect); redirects are never followed.`,
      );
    }

    return response;
  };
}
