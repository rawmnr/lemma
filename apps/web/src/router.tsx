import { useSyncExternalStore } from "react";

export type AtlasSection = "domains" | "concepts" | "skills";

/**
 * Optional UUID breadcrumb context carried by canonical Atlas detail routes
 * (`?domain=`, `?concept=`). Presence here is purely syntactic: direct-edge
 * membership is validated at the server boundary (F2b). A malformed value is
 * dropped and never changes the canonical entity.
 */
export interface AtlasContext {
  domain?: string;
  concept?: string;
}

export interface CanonicalRoute {
  section: AtlasSection;
  id: string;
  context: AtlasContext;
}

export interface Route {
  /** Decoded path segments, e.g. ['runs', 'abc-123']. */
  segments: string[];
  /** Syntactically guarded canonical Atlas detail, or null outside one. */
  canonical: CanonicalRoute | null;
  /**
   * True only for detail-shaped Atlas routes whose canonical ID is not a
   * UUID. The app shows safe not-found instead of relabeling another entity
   * (F1.2/F2B.3).
   */
  notFound: boolean;
  /**
   * The canonical hash for this route: path kept exactly as typed, query
   * dropped on plain routes, and on canonical details limited to recognized
   * valid-UUID context keys. Drives identical-route no-ops and the
   * replace-only normalization of malformed hashes/context.
   */
  normalizedHash: string;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type ContextKey = keyof AtlasContext;

/** Recognized optional context keys per canonical section. */
const ATLAS_CONTEXT_KEYS: Record<AtlasSection, readonly ContextKey[]> = {
  domains: ["domain"],
  concepts: ["domain"],
  skills: ["concept", "domain"],
};

/**
 * Guarded decode: a malformed percent escape survives as its raw text instead
 * of throwing and taking the whole route down. Encoded separators (`%2F`)
 * are decoded inside one segment and never split the path.
 */
function decodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function normalizePath(rawPath: string): string {
  return rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
}

export function parseRouteHash(hash: string): Route {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  const qIndex = raw.indexOf("?");
  const rawPath = (qIndex >= 0 ? raw.slice(0, qIndex) : raw) || "/";
  const rawQuery = qIndex >= 0 ? raw.slice(qIndex + 1) : "";

  const segments = rawPath.split("/").filter(Boolean).map(decodeSegment);

  let canonical: CanonicalRoute | null = null;
  let notFound = false;
  let normalizedHash = `#${normalizePath(rawPath)}`;

  const section =
    segments[0] === "atlas" &&
    Object.hasOwn(ATLAS_CONTEXT_KEYS, segments[1] ?? "")
      ? (segments[1] as AtlasSection)
      : undefined;

  if (section !== undefined) {
    const id = segments[2];
    if (id === undefined) {
      // `#/atlas` or `#/atlas/<section>`: the Atlas index renders; a query
      // is never part of the index route.
    } else if (segments.length === 3 && UUID_RE.test(id)) {
      const context: AtlasContext = {};
      if (rawQuery) {
        const params = new URLSearchParams(rawQuery);
        for (const key of ATLAS_CONTEXT_KEYS[section]) {
          const value = params.get(key);
          if (value !== null && UUID_RE.test(value)) context[key] = value;
        }
      }
      canonical = { section, id, context };
      const query = new URLSearchParams();
      for (const key of ATLAS_CONTEXT_KEYS[section]) {
        const value = context[key];
        if (value !== undefined) query.set(key, value);
      }
      const suffix = query.toString();
      normalizedHash = `#${normalizePath(rawPath)}${suffix ? `?${suffix}` : ""}`;
    } else {
      // Detail-shaped but with a non-UUID or extra-joined canonical ID:
      // safe not-found, never a relabeled entity.
      notFound = true;
    }
  }

  return { segments, canonical, notFound, normalizedHash };
}

/**
 * Synchronous route-visit fence. Reads the current URL and advances on every
 * observable hash change — `navigate()` (its write is synchronous), anchor
 * links, direct hash edits, reload, and browser/WebView Back/Forward —
 * including when the same route is revisited (A→B→A yields distinct
 * values). Re-observing the same hash (e.g. the `hashchange` event that
 * follows a synchronous write) never double-counts.
 */
export function getRouteVisit(): number {
  return syncVisit();
}

/** Push one history entry for an intentional route change. Navigating to the
 * identical normalized route does nothing. */
export function navigate(path: string): void {
  const target = path.startsWith("#") ? path : `#${path}`;
  const normalized = parseRouteHash(target).normalizedHash;
  if (parseRouteHash(window.location.hash).normalizedHash === normalized) {
    return;
  }
  window.location.hash = path;
}

/** Replace-only navigation: normalizes a malformed hash, removes invalid
 * optional context, or canonicalizes a nonsemantic redirect. Never pushes. */
export function replaceRoute(path: string): void {
  const target = path.startsWith("#") ? path : `#${path}`;
  const next = parseRouteHash(target);
  const normalized = next.normalizedHash;
  if (window.location.hash === normalized) return;
  syncVisit();
  const prior = routeForCurrentHash().canonical;
  window.history.replaceState(null, "", normalized);
  // Dropping unverified crumbs keeps the same canonical visit and reads.
  if (
    prior &&
    prior.section === next.canonical?.section &&
    prior.id === next.canonical.id
  ) {
    observedHash = normalized;
  }
  currentHash = normalized;
  currentRoute = parseRouteHash(normalized);
  for (const listener of listeners) listener();
}

type Listener = () => void;
const listeners = new Set<Listener>();

let currentRoute: Route | null = null;
/** Hash value `currentRoute` was parsed from; null until the first parse. */
let currentHash: string | null = null;
let listening = false;
let visit = 0;
/** Hash value the fence counter already covers; advances on any difference. */
let observedHash = window.location.hash;

function syncVisit(): number {
  const current = window.location.hash;
  if (current !== observedHash) {
    visit += 1;
    observedHash = current;
  }
  return visit;
}

/** Route for the current URL, re-parsed only when the hash actually changed
 * (e.g. a hash set before React mounted, or an event that was missed). Pure:
 * no replace here, so it is safe to call from a store snapshot. */
function routeForCurrentHash(): Route {
  const current = window.location.hash;
  if (currentRoute !== null && currentHash === current) return currentRoute;
  currentHash = current;
  currentRoute = parseRouteHash(current);
  return currentRoute;
}

function onHashChange(): void {
  syncVisit();
  const route = routeForCurrentHash();
  // Replace-only normalization: malformed prefix, invalid optional context
  // or a meaningless query never adds a history entry.
  if (window.location.hash !== route.normalizedHash) {
    window.history.replaceState(null, "", route.normalizedHash);
    observedHash = currentHash = window.location.hash;
  }
  for (const listener of listeners) listener();
}

function subscribe(onStoreChange: () => void): () => void {
  listeners.add(onStoreChange);
  return () => {
    listeners.delete(onStoreChange);
  };
}

function init(): void {
  if (listening) return;
  listening = true;
  window.addEventListener("hashchange", onHashChange);
  // Normalize the initial location once (empty hash, missing leading slash,
  // invalid context): a silent replace that never counts as a visit and
  // never pushes an extra history entry.
  const route = routeForCurrentHash();
  if (window.location.hash !== route.normalizedHash) {
    window.history.replaceState(null, "", route.normalizedHash);
    currentHash = window.location.hash;
  }
}

// The router is the single routing mechanism: attach at module load so the
// initial URL is normalized before first paint and so `getRouteVisit()` and
// hash normalization work even before any React consumer subscribes.
if (typeof window !== "undefined") init();

export function useRoute(): Route {
  return useSyncExternalStore(subscribe, () => routeForCurrentHash());
}
