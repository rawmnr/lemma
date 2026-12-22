// @vitest-environment node
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const workerSource = readFileSync(
  new URL("../public/lemma-sw.js", import.meta.url),
  "utf8",
);

type WorkerFetchEvent = {
  request: Request;
  respondWith: (response: Promise<Response>) => void;
};

type WorkerFetchHandler = (event: WorkerFetchEvent) => void;

function loadWorker(
  cachedResponse: Response | undefined,
  networkResponse: Response,
) {
  const handlers = new Map<string, WorkerFetchHandler>();
  const cache = {
    match: vi.fn(async () => cachedResponse),
    put: vi.fn(async () => undefined),
  };
  const fetchMock = vi.fn(async () => networkResponse);
  const self = {
    location: { origin: "https://lemma.test" },
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      handlers.set(type, listener as WorkerFetchHandler);
    },
  };

  runInNewContext(workerSource, {
    self,
    caches: { open: vi.fn(async () => cache) },
    fetch: fetchMock,
    URL,
  });

  return {
    cache,
    fetchMock,
    respond(request: Request) {
      let response: Promise<Response> | undefined;
      const handler = handlers.get("fetch");
      if (!handler) throw new Error("Service worker fetch handler missing");
      handler({
        request,
        respondWith(value) {
          response = Promise.resolve(value);
        },
      });
      if (!response) throw new Error("Service worker did not handle request");
      return response;
    },
  };
}

describe("service worker immutable script fallback", () => {
  it("serves a cached hashed Atlas chunk before an HTML SPA fallback", async () => {
    const cached = new Response("export const cached = true", {
      headers: { "content-type": "text/javascript" },
    });
    const worker = loadWorker(
      cached,
      new Response("<!doctype html><html></html>", {
        headers: { "content-type": "text/html" },
      }),
    );

    const response = await worker.respond(
      new Request("https://lemma.test/assets/AtlasPage-abcdef12.js"),
    );

    expect(await response.text()).toBe("export const cached = true");
    expect(worker.cache.match).toHaveBeenCalledTimes(1);
    expect(worker.fetchMock).not.toHaveBeenCalled();
  });

  it("rejects HTML when an immutable script is not cached", async () => {
    const worker = loadWorker(
      undefined,
      new Response("<!doctype html><html></html>", {
        headers: { "content-type": "text/html" },
      }),
    );

    await expect(
      worker.respond(
        new Request("https://lemma.test/assets/AtlasPage-abcdef12.js"),
      ),
    ).rejects.toThrow("Received HTML instead of a JavaScript or CSS asset.");
    expect(worker.fetchMock).toHaveBeenCalledTimes(1);
    expect(worker.cache.match).toHaveBeenCalledTimes(2);
  });
});
