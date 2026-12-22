import {
  publishedDocumentSchema,
  type PublishedDocument,
} from "@lemma/contracts";

/**
 * Explicit offline downloads for immutable published lessons, kept in browser
 * storage only (Cache API + localStorage manifest; no second persistence
 * stack). Storage is partitioned by server origin (browser storage is
 * origin-scoped) and by account: every lesson cache key and manifest entry
 * embeds the account id, and clearOfflineData() runs on logout, account
 * switch and revoked sessions.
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
): string {
  return `${origin}${OFFLINE_PREFIX}${encodeURIComponent(userId)}/api/documents/${encodeURIComponent(docId)}`;
}

function hasCacheApi(): boolean {
  return typeof caches !== "undefined";
}

function currentGeneration(): number {
  const raw = window.localStorage.getItem(GENERATION_KEY);
  if (raw === null) return 0;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("Offline storage generation counter is corrupted.");
  }
  return value;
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
 * The app shell injects KaTeX's inlined CSS as a <style>, so its font URLs
 * are collected alongside URLs from linked stylesheets.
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
  const generation = currentGeneration();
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

  if (currentGeneration() !== generation) {
    throw new Error("Offline storage was cleared during the download");
  }
  let cache: Cache;
  try {
    cache = await caches.open(OFFLINE_CACHE);
  } catch (err) {
    throw new Error(
      `Offline cache could not be opened: ${err instanceof Error ? err.message : "storage unavailable"}`,
      { cause: err },
    );
  }
  try {
    await cache.put(
      lessonStorageKey(window.location.origin, userId, docId),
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
  if (currentGeneration() !== generation) {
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
  const cache = await caches.open(OFFLINE_CACHE);
  const response = await cache.match(
    lessonStorageKey(window.location.origin, userId, docId),
  );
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
  const cache = await caches.open(OFFLINE_CACHE);
  for (const asset of entry.assets) {
    if (!(await cache.match(asset))) return false;
  }
  return true;
}

/**
 * Deletes all private offline content (downloaded lessons, assets, manifest)
 * and bumps the generation counter so in-flight downloads fail closed.
 */
export async function clearOfflineData(): Promise<void> {
  const errors: unknown[] = [];
  try {
    let nextGen = 1;
    try {
      nextGen = currentGeneration() + 1;
    } catch {
      nextGen = Date.now();
    }
    window.localStorage.setItem(GENERATION_KEY, String(nextGen));
    window.localStorage.removeItem(MANIFEST_KEY);
    window.localStorage.removeItem(LAST_LESSON_KEY);
  } catch (err) {
    errors.push(err);
  }
  if (hasCacheApi()) {
    try {
      await caches.delete(OFFLINE_CACHE);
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
