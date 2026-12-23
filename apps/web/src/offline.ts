import {
  publishedDocumentSchema,
  type PublishedDocument,
} from "@lemma/contracts";

/**
 * Explicit offline downloads for immutable published lessons, kept in browser
 * storage only (Cache API + localStorage manifest; no second persistence
 * stack). Storage is partitioned by server origin (browser storage is
 * origin-scoped) and by account: every lesson cache key and manifest entry
 * embeds the account id, and clearOfflineData(accountId) only removes the
 * explicitly identified outgoing account.
 *
 * Reads are owner-scoped: readCachedLesson() only ever matches the exact
 * origin+account key. A generation counter makes downloads that race a
 * logout/cleanup fail closed instead of repopulating a cleared cache.
 */
export const OFFLINE_CACHE = "lemma-offline-v1";
const MANIFEST_KEY = "lemma-offline:manifest:v1";
const GENERATION_KEY = "lemma-offline:generation:v1";
const LAST_LESSON_KEY = "lemma-reading:last-lesson:v1";
const OFFLINE_PREFIX = "/__lemma_offline__/";

export interface LastOpenedLesson {
  userId: string;
  docId: string;
  title: string;
  revisionId: string;
  openedAt: string;
}

export function saveLastOpenedLesson(lesson: LastOpenedLesson): void {
  window.localStorage.setItem(LAST_LESSON_KEY, JSON.stringify(lesson));
}

export function readLastOpenedLesson(userId: string): LastOpenedLesson | null {
  if (!userId) return null;
  const raw = window.localStorage.getItem(LAST_LESSON_KEY);
  if (!raw) return null;
  const parsed: unknown = JSON.parse(raw);
  if (
    typeof parsed === "object" &&
    parsed !== null &&
    (parsed as LastOpenedLesson).userId === userId &&
    typeof (parsed as LastOpenedLesson).docId === "string" &&
    typeof (parsed as LastOpenedLesson).title === "string" &&
    typeof (parsed as LastOpenedLesson).revisionId === "string" &&
    typeof (parsed as LastOpenedLesson).openedAt === "string"
  ) {
    return parsed as LastOpenedLesson;
  }
  return null;
}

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
  generation = 0,
): string {
  const version = generation === 0 ? "" : `${generation}/`;
  return `${origin}${OFFLINE_PREFIX}${encodeURIComponent(userId)}/${version}api/documents/${encodeURIComponent(docId)}`;
}

function hasCacheApi(): boolean {
  return typeof caches !== "undefined";
}

function generationStorageKey(userId: string): string {
  return `${GENERATION_KEY}:${encodeURIComponent(userId)}`;
}

function currentGeneration(userId: string): number {
  const raw = window.localStorage.getItem(generationStorageKey(userId));
  if (raw === null) return 0;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("Offline storage generation counter is corrupted.");
  }
  return value;
}
function offlineCachePrefix(userId: string): string {
  return `${OFFLINE_CACHE}:${encodeURIComponent(userId)}:`;
}

export function offlineCacheName(
  userId: string,
  generation = currentGeneration(userId),
): string {
  return `${offlineCachePrefix(userId)}${generation}`;
}

function readManifest(): OfflineEntry[] {
  const raw = window.localStorage.getItem(MANIFEST_KEY);
  if (!raw) return [];
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error("Offline downloads manifest is corrupted.");
  }
  return parsed.filter(
    (entry): entry is OfflineEntry =>
      typeof entry === "object" &&
      entry !== null &&
      typeof (entry as OfflineEntry).docId === "string" &&
      typeof (entry as OfflineEntry).userId === "string" &&
      typeof (entry as OfflineEntry).revisionId === "string",
  );
}

function writeManifest(entries: OfflineEntry[]): void {
  try {
    window.localStorage.setItem(MANIFEST_KEY, JSON.stringify(entries));
  } catch (err) {
    throw new Error(
      `Offline manifest could not be stored: ${err instanceof Error ? err.message : "storage unavailable"}`,
      { cause: err },
    );
  }
}

/** Upsert one entry per (account, document); other entries are preserved. */
function upsertManifestEntry(entry: OfflineEntry): void {
  const entries = readManifest().filter(
    (existing) =>
      !(existing.userId === entry.userId && existing.docId === entry.docId),
  );
  entries.push(entry);
  writeManifest(entries);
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
 * Collects same-origin asset URLs referenced by inline styles and stylesheets.
 * The production worker separately precaches the Reader's bundled fonts.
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
 * Downloads one published lesson plus the required renderer assets into the
 * offline cache. Requires a live authenticated session. The stored document
 * is validated against the published-document contract, every required asset
 * must be stored, and the manifest write must succeed before this resolves;
 * any failure rejects with an explicit message. A download that races a
 * logout/cleanup (generation changed) fails closed and stores nothing.
 */
export async function downloadLesson(
  userId: string,
  docId: string,
  title: string,
  revisionId: string,
  assetUrls: string[],
): Promise<void> {
  if (!hasCacheApi()) {
    throw new Error("Offline storage is unavailable in this browser");
  }
  const generation = currentGeneration(userId);
  const response = await fetch(`/api/documents/${encodeURIComponent(docId)}`, {
    credentials: "include",
  });
  if (!response.ok) {
    throw new Error(
      `Download failed (${response.status} ${response.statusText})`,
    );
  }
  let document: PublishedDocument;
  try {
    document = publishedDocumentSchema.parse(await response.clone().json());
  } catch {
    throw new Error("Downloaded lesson failed contract validation");
  }
  if (document.id !== docId || document.revisionId !== revisionId) {
    throw new Error("Downloaded lesson identity does not match the request");
  }

  // Fetch all required assets first so a missing one fails the whole download.
  const stored: { url: string; response: Response }[] = [];
  const failures: string[] = [];
  for (const asset of assetUrls) {
    try {
      const assetResponse = await fetch(asset, { credentials: "include" });
      if (!assetResponse.ok) throw new Error(`${assetResponse.status}`);
      stored.push({ url: asset, response: assetResponse });
    } catch (err) {
      failures.push(
        `${asset} (${err instanceof Error ? err.message : "fetch failed"})`,
      );
    }
  }
  if (failures.length > 0) {
    throw new Error(`Required renderer assets failed: ${failures.join(", ")}`);
  }

  if (currentGeneration(userId) !== generation) {
    throw new Error("Offline storage was cleared during the download");
  }
  const cacheName = offlineCacheName(userId, generation);
  let cache: Cache;
  try {
    cache = await caches.open(cacheName);
  } catch (err) {
    throw new Error(
      `Offline cache could not be opened: ${err instanceof Error ? err.message : "storage unavailable"}`,
      { cause: err },
    );
  }
  try {
    await cache.put(
      lessonStorageKey(window.location.origin, userId, docId, generation),
      response,
    );
    for (const { url, response: assetResponse } of stored) {
      await cache.put(url, assetResponse);
    }
  } catch (err) {
    throw new Error(
      `Offline cache write failed: ${err instanceof Error ? err.message : "storage unavailable"}`,
      { cause: err },
    );
  }
  if (currentGeneration(userId) !== generation) {
    await cache.delete(
      lessonStorageKey(window.location.origin, userId, docId, generation),
    );
    await caches.delete(cacheName);
    throw new Error("Offline storage was cleared during the download");
  }
  upsertManifestEntry({
    docId,
    revisionId,
    title,
    userId,
    downloadedAt: new Date().toISOString(),
    assets: assetUrls,
  });
}

/**
 * Owner-scoped read of a downloaded lesson. Returns the validated document or
 * null when absent or invalid; never falls back to another account's entry.
 */
export async function readCachedLesson(
  userId: string,
  docId: string,
): Promise<PublishedDocument | null> {
  if (!hasCacheApi() || !userId) return null;
  const generation = currentGeneration(userId);
  const key = lessonStorageKey(
    window.location.origin,
    userId,
    docId,
    generation,
  );
  const cacheNames = await caches.keys();
  const ownerCacheName = offlineCacheName(userId, generation);
  const ownerCache = cacheNames.includes(ownerCacheName)
    ? await caches.open(ownerCacheName)
    : null;
  const legacyCache = cacheNames.includes(OFFLINE_CACHE)
    ? await caches.open(OFFLINE_CACHE)
    : null;
  const response =
    (await ownerCache?.match(key)) ?? (await legacyCache?.match(key));
  if (!response) return null;
  const parsed = publishedDocumentSchema.safeParse(await response.json());
  return parsed.success ? parsed.data : null;
}

/**
 * Verifies a download is actually usable: manifest entry plus a valid cached
 * document and every required asset present in the cache.
 */
export async function verifyDownloaded(
  userId: string,
  docId: string,
): Promise<boolean> {
  const entry = (await listDownloads(userId)).find((e) => e.docId === docId);
  if (!entry) return false;
  const document = await readCachedLesson(userId, docId);
  if (!document || document.revisionId !== entry.revisionId) return false;
  if (!hasCacheApi()) return false;
  const cacheNames = await caches.keys();
  const ownerCacheName = offlineCacheName(userId);
  const ownerCache = cacheNames.includes(ownerCacheName)
    ? await caches.open(ownerCacheName)
    : null;
  const legacyCache = cacheNames.includes(OFFLINE_CACHE)
    ? await caches.open(OFFLINE_CACHE)
    : null;
  for (const asset of entry.assets) {
    if (!(await ownerCache?.match(asset)) && !(await legacyCache?.match(asset)))
      return false;
  }
  return true;
}

/**
 * Deletes private offline content for a known outgoing account. Separate
 * account-generation cache names keep delayed deletion away from new owners.
 */
export async function clearOfflineData(accountId: string): Promise<void> {
  if (!accountId.trim()) {
    throw new Error("Cannot clear offline data without a known account.");
  }

  const errors: unknown[] = [];
  let retiredGeneration = -1;
  try {
    retiredGeneration = currentGeneration(accountId);
    window.localStorage.setItem(
      generationStorageKey(accountId),
      String(retiredGeneration + 1),
    );
  } catch (err) {
    errors.push(err);
  }
  try {
    const remaining = readManifest().filter(
      (entry) => entry.userId !== accountId,
    );
    if (remaining.length === 0) window.localStorage.removeItem(MANIFEST_KEY);
    else writeManifest(remaining);
  } catch (err) {
    errors.push(err);
  }
  try {
    if (readLastOpenedLesson(accountId))
      window.localStorage.removeItem(LAST_LESSON_KEY);
  } catch (err) {
    errors.push(err);
  }
  if (hasCacheApi()) {
    try {
      const names = await caches.keys();
      const accountCachePrefix = offlineCachePrefix(accountId);
      for (const name of names) {
        if (
          name.startsWith(accountCachePrefix) &&
          Number(name.slice(accountCachePrefix.length)) <= retiredGeneration
        )
          await caches.delete(name);
      }
      if (names.includes(OFFLINE_CACHE)) {
        const cache = await caches.open(OFFLINE_CACHE);
        const ownerPrefix = `${window.location.origin}${OFFLINE_PREFIX}${encodeURIComponent(accountId)}/`;
        for (const request of await cache.keys()) {
          if (request.url.startsWith(ownerPrefix)) await cache.delete(request);
        }
        if ((await cache.keys()).length === 0)
          await caches.delete(OFFLINE_CACHE);
      }
    } catch (err) {
      errors.push(err);
    }
  }
  if (errors.length > 0) {
    throw new Error(
      `Failed to clear offline data: ${errors.map((e) => (e instanceof Error ? e.message : String(e))).join("; ")}`,
    );
  }
}
