/* global self, caches, fetch, URL */
/* LEMMA offline service worker.
 *
 * Scope is the server origin. Two browser-storage caches:
 *  - lemma-shell-v1: the app shell (index.html + hashed assets), network-first
 *    with cache fallback so the app reopens without a network connection.
 *  - lemma-offline-v1: explicitly downloaded lessons plus renderer assets
 *    (KaTeX fonts), written by src/offline.ts. Lesson entries are keyed by
 *    server origin + account id; the whole cache is deleted on logout or
 *    account switch, so at most one account's private content is present.
 */
const SHELL_CACHE = "lemma-shell-v1";
const OFFLINE_CACHE = "lemma-offline-v1";
const OFFLINE_PREFIX = "/__lemma_offline__/";

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      // Precache the shell so the first offline reopen works: index.html plus
      // the script/style URLs it references.
      try {
        const index = await fetch("/", { cache: "no-cache" });
        if (index.ok) {
          await cache.put("/", index.clone());
          const html = await index.text();
          const urls = new Set(["/"]);
          for (const match of html.matchAll(/(?:src|href)="(\/[^"]+)"/g)) {
            urls.add(match[1]);
          }
          await Promise.all(
            [...urls].map((url) =>
              cache.add(url).catch(() => {
                /* individual asset failures are retried at runtime */
              }),
            ),
          );
        }
      } catch {
        /* offline at install time: runtime caching covers later visits */
      }
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter(
            (key) =>
              key.startsWith("lemma-") &&
              key !== SHELL_CACHE &&
              key !== OFFLINE_CACHE,
          )
          .map((key) => caches.delete(key)),
      );
      await self.clients.claim();
    })(),
  );
});

async function offlineLessonMatch(request) {
  const cache = await caches.open(OFFLINE_CACHE);
  const wanted = new URL(request.url);
  const suffix = wanted.pathname + wanted.search;
  const keys = await cache.keys();
  for (const key of keys) {
    const url = new URL(key.url);
    if (
      url.pathname.startsWith(OFFLINE_PREFIX) &&
      !url.pathname.startsWith(OFFLINE_PREFIX + "assets/")
    ) {
      if (url.pathname.endsWith(suffix) && url.search === wanted.search)
        return cache.match(key);
    }
  }
  return null;
}

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET") return;
  if (url.origin !== self.location.origin) return;

  if (url.pathname.startsWith("/api/")) {
    // API: network first; when offline, serve an explicitly downloaded lesson.
    event.respondWith(
      (async () => {
        try {
          return await fetch(event.request);
        } catch (err) {
          const cached = await offlineLessonMatch(event.request);
          if (cached) return cached;
          throw err;
        }
      })(),
    );
    return;
  }

  // App shell and assets: network first, then caches, then cached index for
  // navigations.
  event.respondWith(
    (async () => {
      const shell = await caches.open(SHELL_CACHE);
      const offline = await caches.open(OFFLINE_CACHE);
      try {
        const fresh = await fetch(event.request);
        if (fresh.ok) shell.put(event.request, fresh.clone());
        return fresh;
      } catch (err) {
        const cached =
          (await shell.match(event.request, { ignoreVary: true })) ??
          (await offline.match(event.request, { ignoreVary: true }));
        if (cached) return cached;
        if (event.request.mode === "navigate") {
          const index = await shell.match("/", { ignoreVary: true });
          if (index) return index;
        }
        throw err;
      }
    })(),
  );
});
