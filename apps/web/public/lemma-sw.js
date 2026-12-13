/* global self, caches, fetch, URL, console */
/* LEMMA offline service worker.
 *
 * Scope is the server origin and it is responsible for PUBLIC shell and
 * static assets only (index.html, JS/CSS, fonts). It never intercepts /api/
 * requests and never serves private offline content: downloaded lessons are
 * read exclusively through the owner-scoped readCachedLesson() in
 * src/offline.ts under a confirmed offline identity, so account isolation
 * cannot be bypassed by a network failure.
 *
 * Only same-origin GET requests with basic (same-origin) responses are
 * cached; redirects and cross-origin responses are passed through untouched.
 */
const SHELL_CACHE = "lemma-shell-v1";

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
              cache.add(url).catch((err) => {
                console.warn("[sw] asset precache failed:", url, err);
              }),
            ),
          );
        }
      } catch (err) {
        console.warn("[sw] install precache aborted:", err);
      }
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      // Only manage this worker's own shell caches; the private offline
      // cache (lemma-offline-v1) is owned by src/offline.ts and cleared only
      // on logout, account switch or revoked sessions.
      await Promise.all(
        keys
          .filter(
            (key) => key.startsWith("lemma-shell-") && key !== SHELL_CACHE,
          )
          .map((key) => caches.delete(key)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  // Private API traffic and cross-origin requests are never intercepted.
  if (event.request.method !== "GET") return;
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) return;

  // Public shell/assets: network first, then cache, then cached index for
  // navigations.
  event.respondWith(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      try {
        const fresh = await fetch(event.request);
        if (fresh.ok && fresh.type === "basic") {
          cache.put(event.request, fresh.clone());
        }
        return fresh;
      } catch (err) {
        const cached = await cache.match(event.request, { ignoreVary: true });
        if (cached) return cached;
        if (event.request.mode === "navigate") {
          const index = await cache.match("/", { ignoreVary: true });
          if (index) return index;
        }
        throw err;
      }
    })(),
  );
});
