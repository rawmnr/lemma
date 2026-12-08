import type { PublishedDocument } from "@lemma/contracts";

/**
 * Explicit offline downloads for immutable published lessons, kept in browser
 * storage only (Cache API + localStorage manifest; no second persistence
 * stack). Storage is partitioned by server origin (browser storage is
 * origin-scoped) and by account: every lesson cache key embeds the account
 * id, and clearOfflineData() is called on logout and account switch.
 */
export const OFFLINE_CACHE = "lemma-offline-v1";
const MANIFEST_KEY = "lemma-offline:manifest:v1";
const OFFLINE_PREFIX = "/__lemma_offline__/";

export interface OfflineEntry {
  docId: string;
  revisionId: string;
  title: string;
  userId: string;
  downloadedAt: string;
  assets: string[];
}

/** Cache key for a downloaded lesson, partitioned by origin and account. */
export function lessonStorageKey(
  origin: string,
  userId: string,
  docId: string,
): string {
  return `${origin}${OFFLINE_PREFIX}${encodeURIComponent(userId)}/api/documents/${encodeURIComponent(docId)}`;
}

function hasCacheApi(): boolean {
  return typeof caches !== "undefined";
}

function readManifest(): OfflineEntry[] {
  try {
    const raw = window.localStorage.getItem(MANIFEST_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as OfflineEntry[]) : [];
  } catch {
    return [];
  }
}

function writeManifest(entries: OfflineEntry[]): void {
  try {
    window.localStorage.setItem(MANIFEST_KEY, JSON.stringify(entries));
  } catch {
    /* storage full or unavailable; the cache entries remain authoritative */
  }
}

export async function listDownloads(userId: string): Promise<OfflineEntry[]> {
  return readManifest().filter((entry) => entry.userId === userId);
}

export async function isDownloaded(
  userId: string,
  docId: string,
): Promise<boolean> {
  return (await listDownloads(userId)).some((entry) => entry.docId === docId);
}

/**
 * Collects same-origin asset URLs referenced by inlined styles and stylesheets
 * (KaTeX CSS is inlined into the bundle, so its font URLs appear in <style>).
 */
export function collectRendererAssetUrls(
  doc: Pick<Document, "querySelectorAll"> = document,
): string[] {
  const urls = new Set<string>();
  const add = (raw: string) => {
    try {
      const url = new URL(raw, window.location.href);
      if (url.origin === window.location.origin) urls.add(url.href);
    } catch {
      /* ignore malformed references */
    }
  };
  for (const style of Array.from(doc.querySelectorAll("style"))) {
    const text = style.textContent ?? "";
    for (const match of text.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g)) {
      add(match[2] ?? "");
    }
  }
  for (const link of Array.from(
    doc.querySelectorAll('link[rel="stylesheet"][href]'),
  )) {
    add(link.getAttribute("href") ?? "");
  }
  return [...urls];
}

/**
 * Downloads one published lesson plus the renderer assets currently in use
 * into the offline cache. Requires a live authenticated session.
 */
export async function downloadLesson(
  userId: string,
  docId: string,
  title: string,
  revisionId: string,
  assetUrls: string[],
): Promise<void> {
  if (!hasCacheApi()) throw new Error("Offline storage is unavailable");
  const cache = await caches.open(OFFLINE_CACHE);
  const response = await fetch(`/api/documents/${encodeURIComponent(docId)}`, {
    credentials: "include",
  });
  if (!response.ok) {
    throw new Error(
      `Download failed (${response.status} ${response.statusText})`,
    );
  }
  await cache.put(
    lessonStorageKey(window.location.origin, userId, docId),
    response,
  );
  for (const asset of assetUrls) {
    try {
      const assetResponse = await fetch(asset, { credentials: "include" });
      if (assetResponse.ok) await cache.put(asset, assetResponse);
    } catch {
      /* a single missing asset must not fail the whole download */
    }
  }
  const entries = readManifest().filter((entry) => entry.userId !== userId);
  entries.push({
    docId,
    revisionId,
    title,
    userId,
    downloadedAt: new Date().toISOString(),
    assets: assetUrls,
  });
  writeManifest(entries);
}

/** Reads a downloaded lesson from the offline cache; null when absent. */
export async function readCachedLesson(
  userId: string,
  docId: string,
): Promise<PublishedDocument | null> {
  if (!hasCacheApi()) return null;
  try {
    const cache = await caches.open(OFFLINE_CACHE);
    const response = await cache.match(
      lessonStorageKey(window.location.origin, userId, docId),
    );
    if (!response) return null;
    return (await response.json()) as PublishedDocument;
  } catch {
    return null;
  }
}

/** Deletes all private offline content (downloaded lessons and assets). */
export async function clearOfflineData(): Promise<void> {
  try {
    window.localStorage.removeItem(MANIFEST_KEY);
  } catch {
    /* ignore */
  }
  if (hasCacheApi()) {
    try {
      await caches.delete(OFFLINE_CACHE);
    } catch {
      /* ignore */
    }
  }
}
