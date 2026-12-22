/* global self, caches, fetch, URL */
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
const SHELL_CACHE = "lemma-shell-v2";
const READER_ASSETS = /* build:reader-assets */ [];
const isImmutableAsset = (pathname) =>
  pathname.startsWith("/assets/") &&
  /(?:^|[-.])[A-Za-z0-9_-]{8,}\.[^/.]+$/.test(pathname);
const isScriptOrStyle = (pathname) => /\.(?:m?js|css)$/i.test(pathname);
const isHtmlResponse = (response) =>
  /^(?:text\/html|application\/xhtml\+xml)(?:;|$)/i.test(
    response.headers.get("content-type") ?? "",
  );

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      // Activate only after the shell and the Reader's static dependencies
      // are cached, even if the Reader has not been opened with this build.
      const index = await fetch("/", { cache: "no-cache" });
      if (!index.ok || index.type !== "basic" || index.redirected) {
        throw new Error("Could not install the LEMMA shell.");
      }
      const html = await index.clone().text();
      const urls = new Set(
        READER_ASSETS.map((path) => new URL(path, self.location.origin).href),
      );
      for (const match of html.matchAll(/(?:src|href)="(\/[^/"][^"]*)"/g)) {
        const url = new URL(match[1], self.location.origin);
        if (
          url.origin === self.location.origin &&
          !url.pathname.startsWith("/api/") &&
          !url.pathname.startsWith("/__lemma_offline__/")
        )
          urls.add(url.href);
      }
      const cache = await caches.open(SHELL_CACHE);
      await cache.addAll([...urls]);
      await cache.put("/", index);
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
  if (
    url.pathname === "/api" ||
    url.pathname.startsWith("/api/") ||
    url.pathname.startsWith("/__lemma_offline__/")
  )
    return;

  // Immutable build assets are cache-first; other public requests are
  // network-first, then cache, then cached index for navigations.
  event.respondWith(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      const isCodeAsset = isScriptOrStyle(url.pathname);
      const cachedResponse = async () => {
        const cached = await cache.match(event.request, { ignoreVary: true });
        return cached?.ok && (!isCodeAsset || !isHtmlResponse(cached))
          ? cached
          : undefined;
      };

      if (isImmutableAsset(url.pathname)) {
        const cached = await cachedResponse();
        if (cached) return cached;
      }

      try {
        const fresh = await fetch(event.request);
        if (isCodeAsset && isHtmlResponse(fresh)) {
          throw new Error(
            "Received HTML instead of a JavaScript or CSS asset.",
          );
        }
        if (fresh.ok && fresh.type === "basic") {
          cache.put(event.request, fresh.clone());
        }
        return fresh;
      } catch (err) {
        const cached = await cachedResponse();
        if (cached) return cached;
        if (!isCodeAsset && event.request.mode === "navigate") {
          const index = await cache.match("/", { ignoreVary: true });
          if (index) return index;
        }
        throw err;
      }
    })(),
  );
});
