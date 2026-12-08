import { afterEach, describe, expect, it, vi } from "vitest";

import {
  clearOfflineData,
  collectRendererAssetUrls,
  downloadLesson,
  isDownloaded,
  lessonStorageKey,
  listDownloads,
  OFFLINE_CACHE,
  readCachedLesson,
} from "./offline";

const ORIGIN = "https://lemma.example.org";

class FakeCache {
  readonly store = new Map<string, Response>();
  async put(request: Request | string, response: Response): Promise<void> {
    this.store.set(
      typeof request === "string" ? request : request.url,
      response,
    );
  }
  async match(request: Request | string): Promise<Response | undefined> {
    return this.store.get(typeof request === "string" ? request : request.url);
  }
  async keys(): Promise<Request[]> {
    return [...this.store.keys()].map((url) => new Request(url));
  }
}

class FakeCacheStorage {
  readonly caches = new Map<string, FakeCache>();
  async open(name: string): Promise<FakeCache> {
    let cache = this.caches.get(name);
    if (!cache) {
      cache = new FakeCache();
      this.caches.set(name, cache);
    }
    return cache;
  }
  async delete(name: string): Promise<boolean> {
    return this.caches.delete(name);
  }
  async keys(): Promise<string[]> {
    return [...this.caches.keys()];
  }
}

function installGlobals(): {
  cacheStorage: FakeCacheStorage;
  local: Map<string, string>;
} {
  const cacheStorage = new FakeCacheStorage();
  const local = new Map<string, string>();
  vi.stubGlobal("caches", cacheStorage);
  vi.stubGlobal("window", {
    location: { origin: ORIGIN, href: `${ORIGIN}/` },
    localStorage: {
      getItem: (key: string) => (local.has(key) ? local.get(key)! : null),
      setItem: (key: string, value: string) => void local.set(key, value),
      removeItem: (key: string) => void local.delete(key),
    },
  });
  return { cacheStorage, local };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const doc = {
  id: "20000000-0000-4000-8000-000000000001",
  revisionId: "30000000-0000-4000-8000-000000000001",
  publishedAt: "2026-12-01T10:00:00.000Z",
  ast: {
    version: 1 as const,
    title: "La conservation de l'énergie",
    summary: "Résumé",
    blocks: [
      {
        id: "10000000-0000-4000-8000-000000000001",
        type: "paragraph" as const,
        text: "La relation $E = mc^2$.",
      },
    ],
  },
};

describe("lessonStorageKey", () => {
  it("partitions keys by server origin and account", () => {
    const key = lessonStorageKey(ORIGIN, "user-a", doc.id);
    expect(key).toContain(ORIGIN);
    expect(key).toContain("user-a");
    expect(key).toContain(doc.id);
    expect(lessonStorageKey(ORIGIN, "user-b", doc.id)).not.toBe(key);
    expect(
      lessonStorageKey("https://other.example.org", "user-a", doc.id),
    ).not.toBe(key);
  });
});

describe("offline lesson download and cache", () => {
  it("stores the lesson under an account-scoped key and reads it back", async () => {
    installGlobals();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(doc), { status: 200 })),
    );
    await downloadLesson("user-a", doc.id, doc.ast.title, doc.revisionId, [
      `${ORIGIN}/assets/KaTeX_Main-Regular.woff2`,
    ]);
    expect(await isDownloaded("user-a", doc.id)).toBe(true);
    expect(await isDownloaded("user-b", doc.id)).toBe(false);
    const cached = await readCachedLesson("user-a", doc.id);
    expect(cached?.revisionId).toBe(doc.revisionId);
    expect(await readCachedLesson("user-b", doc.id)).toBeNull();
    expect((await listDownloads("user-a")).map((entry) => entry.docId)).toEqual(
      [doc.id],
    );
  });

  it("caches renderer assets under their real URLs", async () => {
    const { cacheStorage } = installGlobals();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/api/documents/")) {
          return new Response(JSON.stringify(doc), { status: 200 });
        }
        return new Response("font-bytes", { status: 200 });
      }),
    );
    const asset = `${ORIGIN}/assets/KaTeX_Main-Regular.woff2`;
    await downloadLesson("user-a", doc.id, doc.ast.title, doc.revisionId, [
      asset,
    ]);
    const cache = await cacheStorage.open(OFFLINE_CACHE);
    expect(await cache.match(asset)).toBeTruthy();
  });

  it("fails the download when the server rejects the request", async () => {
    installGlobals();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("no", { status: 401 })),
    );
    await expect(
      downloadLesson("user-a", doc.id, doc.ast.title, doc.revisionId, []),
    ).rejects.toThrow("401");
    expect(await isDownloaded("user-a", doc.id)).toBe(false);
  });

  it("clearOfflineData removes the cache and the manifest", async () => {
    const { cacheStorage, local } = installGlobals();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(doc), { status: 200 })),
    );
    await downloadLesson("user-a", doc.id, doc.ast.title, doc.revisionId, []);
    expect(local.size).toBe(1);
    await clearOfflineData();
    expect(await cacheStorage.keys()).not.toContain(OFFLINE_CACHE);
    expect(local.size).toBe(0);
    expect(await readCachedLesson("user-a", doc.id)).toBeNull();
  });
});

describe("collectRendererAssetUrls", () => {
  it("extracts same-origin url() references from inline styles", () => {
    installGlobals();
    const style = {
      textContent:
        "@font-face { src: url(/assets/KaTeX_Main-Regular.woff2) format('woff2'); }" +
        '.x { background: url("https://evil.example.org/x.png"); }',
    };
    const link = { getAttribute: () => "/assets/index-abc.css" };
    const fakeDoc = {
      querySelectorAll: (selector: string) => {
        if (selector === "style") return [style];
        if (selector === 'link[rel="stylesheet"][href]') return [link];
        return [];
      },
    } as unknown as Document;
    const urls = collectRendererAssetUrls(fakeDoc);
    expect(urls).toContain(`${ORIGIN}/assets/KaTeX_Main-Regular.woff2`);
    expect(urls).toContain(`${ORIGIN}/assets/index-abc.css`);
    expect(urls.some((url) => url.includes("evil.example.org"))).toBe(false);
  });
});
