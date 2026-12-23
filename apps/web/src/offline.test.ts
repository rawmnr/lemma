import { afterEach, describe, expect, it, vi } from "vitest";
import type { PublishedDocument } from "@lemma/contracts";

import {
  clearOfflineData,
  collectRendererAssetUrls,
  downloadLesson,
  lessonStorageKey,
  listDownloads,
  OFFLINE_CACHE,
  offlineCacheName,
  readCachedLesson,
  readLastOpenedLesson,
  saveLastOpenedLesson,
  verifyDownloaded,
} from "./offline";

const ORIGIN = "https://lemma.example.org";

class FakeCache {
  readonly store = new Map<string, Response>();
  async put(request: Request | string, response: Response): Promise<void> {
    this.store.set(
      typeof request === "string" ? request : request.url,
      response.clone(),
    );
  }
  async match(request: Request | string): Promise<Response | undefined> {
    const stored = this.store.get(
      typeof request === "string" ? request : request.url,
    );
    return stored?.clone();
  }
  async delete(request: Request | string): Promise<boolean> {
    return this.store.delete(
      typeof request === "string" ? request : request.url,
    );
  }
  async keys(): Promise<Request[]> {
    return [...this.store.keys()].map((url) => new Request(url));
  }
}

class FakeCacheStorage {
  readonly caches = new Map<string, FakeCache>();
  failOpen = false;
  async open(name: string): Promise<FakeCache> {
    if (this.failOpen) throw new Error("disk full");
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

function makeDoc(
  id: string,
  revisionId: string,
  title: string,
): PublishedDocument {
  return {
    id,
    revisionId,
    publishedAt: "2026-12-01T10:00:00.000Z",
    ast: {
      version: 1,
      title,
      summary: "Résumé",
      blocks: [
        {
          id: "10000000-0000-4000-8000-000000000001",
          type: "paragraph",
          text: "La relation $E = mc^2$.",
        },
      ],
    },
  };
}

const docA = makeDoc(
  "20000000-0000-4000-8000-000000000001",
  "30000000-0000-4000-8000-000000000001",
  "Leçon A",
);
const docB = makeDoc(
  "20000000-0000-4000-8000-000000000002",
  "30000000-0000-4000-8000-000000000002",
  "Leçon B",
);

function stubFetch(
  docs: Record<string, PublishedDocument>,
  assetsFail = false,
) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    for (const [id, doc] of Object.entries(docs)) {
      if (url.includes(`/api/documents/${id}`)) {
        return new Response(JSON.stringify(doc), { status: 200 });
      }
    }
    if (url.includes("/api/")) return new Response("no", { status: 401 });
    if (assetsFail) return new Response("missing", { status: 404 });
    return new Response("asset-bytes", { status: 200 });
  });
}

describe("lessonStorageKey", () => {
  it("partitions keys by server origin and account", () => {
    const key = lessonStorageKey(ORIGIN, "user-a", docA.id);
    expect(key).toContain(ORIGIN);
    expect(key).toContain("user-a");
    expect(key).toContain(docA.id);
    expect(lessonStorageKey(ORIGIN, "user-b", docA.id)).not.toBe(key);
    expect(
      lessonStorageKey("https://other.example.org", "user-a", docA.id),
    ).not.toBe(key);
  });
});

describe("offline lesson download and cache", () => {
  it("stores the lesson under an account-scoped key and reads it back", async () => {
    installGlobals();
    vi.stubGlobal("fetch", stubFetch({ [docA.id]: docA }));
    await downloadLesson("user-a", docA.id, docA.ast.title, docA.revisionId, [
      `${ORIGIN}/assets/KaTeX_Main-Regular.woff2`,
    ]);
    expect(await verifyDownloaded("user-a", docA.id)).toBe(true);
    expect(await verifyDownloaded("user-b", docA.id)).toBe(false);
    const cached = await readCachedLesson("user-a", docA.id);
    expect(cached?.revisionId).toBe(docA.revisionId);
    expect(await readCachedLesson("user-b", docA.id)).toBeNull();
  });

  it("keeps multiple lessons for one account in the manifest (upsert)", async () => {
    installGlobals();
    vi.stubGlobal("fetch", stubFetch({ [docA.id]: docA, [docB.id]: docB }));
    await downloadLesson(
      "user-a",
      docA.id,
      docA.ast.title,
      docA.revisionId,
      [],
    );
    await downloadLesson(
      "user-a",
      docB.id,
      docB.ast.title,
      docB.revisionId,
      [],
    );
    const entries = await listDownloads("user-a");
    expect(entries.map((entry) => entry.docId).sort()).toEqual(
      [docA.id, docB.id].sort(),
    );
    // Re-downloading the same lesson replaces its entry instead of duplicating it.
    await downloadLesson(
      "user-a",
      docA.id,
      docA.ast.title,
      docA.revisionId,
      [],
    );
    const after = await listDownloads("user-a");
    expect(after).toHaveLength(2);
    expect(await readCachedLesson("user-a", docB.id)).toMatchObject({
      revisionId: docB.revisionId,
    });
  });

  it("delayed cleanup for account A preserves B downloads and saved position", async () => {
    const { cacheStorage } = installGlobals();
    vi.stubGlobal("fetch", stubFetch({ [docA.id]: docA, [docB.id]: docB }));
    await downloadLesson(
      "user-a",
      docA.id,
      docA.ast.title,
      docA.revisionId,
      [],
    );
    await downloadLesson(
      "user-b",
      docB.id,
      docB.ast.title,
      docB.revisionId,
      [],
    );
    saveLastOpenedLesson({
      userId: "user-a",
      docId: docA.id,
      title: docA.ast.title,
      revisionId: docA.revisionId,
      openedAt: "2026-12-09T18:00:00.000Z",
    });

    const ownerCacheName = offlineCacheName("user-a", 0);
    const deleteCache = cacheStorage.delete.bind(cacheStorage);
    let release!: () => void;
    let deletionStarted!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      deletionStarted = resolve;
    });
    vi.spyOn(cacheStorage, "delete").mockImplementation(async (name) => {
      if (name === ownerCacheName) {
        deletionStarted();
        await gate;
      }
      return deleteCache(name);
    });

    const clearing = clearOfflineData("user-a");
    await started;
    await downloadLesson(
      "user-b",
      docA.id,
      docA.ast.title,
      docA.revisionId,
      [],
    );
    saveLastOpenedLesson({
      userId: "user-b",
      docId: docB.id,
      title: docB.ast.title,
      revisionId: docB.revisionId,
      openedAt: "2026-12-10T18:00:00.000Z",
    });
    release();
    await clearing;

    expect(await readCachedLesson("user-a", docA.id)).toBeNull();
    expect(await readCachedLesson("user-b", docA.id)).toMatchObject({
      revisionId: docA.revisionId,
    });
    expect(await readCachedLesson("user-b", docB.id)).toMatchObject({
      revisionId: docB.revisionId,
    });
    expect(
      (await listDownloads("user-b")).map(({ docId }) => docId).sort(),
    ).toEqual([docA.id, docB.id].sort());
    expect(readLastOpenedLesson("user-a")).toBeNull();
    expect(readLastOpenedLesson("user-b")?.docId).toBe(docB.id);
  });

  it("keeps other accounts' manifest entries and isolates their content", async () => {
    installGlobals();
    vi.stubGlobal("fetch", stubFetch({ [docA.id]: docA, [docB.id]: docB }));
    await downloadLesson(
      "user-a",
      docA.id,
      docA.ast.title,
      docA.revisionId,
      [],
    );
    await downloadLesson(
      "user-b",
      docB.id,
      docB.ast.title,
      docB.revisionId,
      [],
    );
    expect((await listDownloads("user-a")).map((e) => e.docId)).toEqual([
      docA.id,
    ]);
    expect((await listDownloads("user-b")).map((e) => e.docId)).toEqual([
      docB.id,
    ]);
    expect(await readCachedLesson("user-b", docA.id)).toBeNull();
    expect(await readCachedLesson("user-a", docB.id)).toBeNull();
  });

  it("caches required renderer assets under their real URLs", async () => {
    const { cacheStorage } = installGlobals();
    vi.stubGlobal("fetch", stubFetch({ [docA.id]: docA }));
    const asset = `${ORIGIN}/assets/KaTeX_Main-Regular.woff2`;
    await downloadLesson("user-a", docA.id, docA.ast.title, docA.revisionId, [
      asset,
    ]);
    const cache = await cacheStorage.open(offlineCacheName("user-a", 0));
    expect(await cache.match(asset)).toBeTruthy();
  });

  it("reads downloads from the legacy shared cache after an upgrade", async () => {
    const { cacheStorage } = installGlobals();
    vi.stubGlobal("fetch", stubFetch({ [docA.id]: docA }));
    const asset = `${ORIGIN}/assets/KaTeX_Main-Regular.woff2`;
    await downloadLesson("user-a", docA.id, docA.ast.title, docA.revisionId, [
      asset,
    ]);

    const owner = await cacheStorage.open(offlineCacheName("user-a", 0));
    const legacy = await cacheStorage.open(OFFLINE_CACHE);
    for (const request of await owner.keys()) {
      const response = await owner.match(request);
      if (response) await legacy.put(request, response);
    }
    await cacheStorage.delete(offlineCacheName("user-a", 0));

    expect(await readCachedLesson("user-a", docA.id)).toMatchObject({
      revisionId: docA.revisionId,
    });
    expect(await verifyDownloaded("user-a", docA.id)).toBe(true);
    await clearOfflineData("user-a");
    expect(await readCachedLesson("user-a", docA.id)).toBeNull();
  });

  it("fails the whole download when a required asset is missing", async () => {
    installGlobals();
    vi.stubGlobal("fetch", stubFetch({ [docA.id]: docA }, true));
    await expect(
      downloadLesson("user-a", docA.id, docA.ast.title, docA.revisionId, [
        `${ORIGIN}/assets/KaTeX_Main-Regular.woff2`,
      ]),
    ).rejects.toThrow("Required renderer assets failed");
    expect(await listDownloads("user-a")).toEqual([]);
    expect(await readCachedLesson("user-a", docA.id)).toBeNull();
  });

  it("rejects a download whose payload fails contract validation", async () => {
    installGlobals();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ bogus: true }), { status: 200 }),
      ),
    );
    await expect(
      downloadLesson("user-a", docA.id, docA.ast.title, docA.revisionId, []),
    ).rejects.toThrow("contract validation");
  });

  it("fails the download when the server rejects the request", async () => {
    installGlobals();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("no", { status: 401 })),
    );
    await expect(
      downloadLesson("user-a", docA.id, docA.ast.title, docA.revisionId, []),
    ).rejects.toThrow("401");
    expect(await listDownloads("user-a")).toEqual([]);
  });

  it("reports storage failures explicitly instead of reporting success", async () => {
    const { cacheStorage } = installGlobals();
    cacheStorage.failOpen = true;
    vi.stubGlobal("fetch", stubFetch({ [docA.id]: docA }));
    await expect(
      downloadLesson("user-a", docA.id, docA.ast.title, docA.revisionId, []),
    ).rejects.toThrow("Offline cache could not be opened");
    expect(await listDownloads("user-a")).toEqual([]);
  });

  it("fails closed when the cache is cleared mid-download (logout race)", async () => {
    const { cacheStorage } = installGlobals();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes(`/api/documents/${docA.id}`)) {
          await gate; // simulate a slow download racing a logout
          return new Response(JSON.stringify(docA), { status: 200 });
        }
        return new Response("asset-bytes", { status: 200 });
      }),
    );
    const pending = downloadLesson(
      "user-a",
      docA.id,
      docA.ast.title,
      docA.revisionId,
      [],
    );
    await clearOfflineData("user-a"); // logout during the in-flight download
    release();
    await expect(pending).rejects.toThrow("cleared during the download");
    expect(await cacheStorage.keys()).not.toContain(
      offlineCacheName("user-a", 0),
    );
    expect(await listDownloads("user-a")).toEqual([]);
  });

  it("removes a late private write after logout has advanced the owner generation", async () => {
    const { cacheStorage } = installGlobals();
    const cache = await cacheStorage.open(offlineCacheName("user-a", 0));
    const putEntry = cache.put.bind(cache);
    let release!: () => void;
    let writeStarted!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      writeStarted = resolve;
    });
    vi.spyOn(cache, "put").mockImplementation(async (request, response) => {
      const url = typeof request === "string" ? request : request.url;
      if (url.includes(docA.id)) {
        writeStarted();
        await gate;
      }
      await putEntry(request, response);
    });
    vi.stubGlobal("fetch", stubFetch({ [docA.id]: docA }));

    const pending = downloadLesson(
      "user-a",
      docA.id,
      docA.ast.title,
      docA.revisionId,
      [],
    );
    await started;
    await clearOfflineData("user-a");
    release();

    await expect(pending).rejects.toThrow("cleared during the download");
    expect(
      await cache.match(lessonStorageKey(ORIGIN, "user-a", docA.id)),
    ).toBeUndefined();
    expect(await listDownloads("user-a")).toEqual([]);
  });

  it("rejects invalid cached payloads on read", async () => {
    const { cacheStorage } = installGlobals();
    const cache = await cacheStorage.open(offlineCacheName("user-a", 0));
    await cache.put(
      lessonStorageKey(ORIGIN, "user-a", docA.id),
      new Response(JSON.stringify({ bogus: true }), { status: 200 }),
    );
    expect(await readCachedLesson("user-a", docA.id)).toBeNull();
    expect(await verifyDownloaded("user-a", docA.id)).toBe(false);
  });

  it("clearOfflineData removes only the named account's data", async () => {
    const { cacheStorage, local } = installGlobals();
    const shell = await cacheStorage.open("lemma-shell-v2");
    await shell.put("/", new Response("public shell"));
    vi.stubGlobal("fetch", stubFetch({ [docA.id]: docA, [docB.id]: docB }));
    await downloadLesson(
      "user-a",
      docA.id,
      docA.ast.title,
      docA.revisionId,
      [],
    );
    await downloadLesson(
      "user-b",
      docB.id,
      docB.ast.title,
      docB.revisionId,
      [],
    );
    saveLastOpenedLesson({
      userId: "user-a",
      docId: docA.id,
      title: docA.ast.title,
      revisionId: docA.revisionId,
      openedAt: "2026-12-09T18:00:00.000Z",
    });
    expect(readLastOpenedLesson("user-a")?.docId).toBe(docA.id);
    expect(local.size).toBeGreaterThan(0);
    await clearOfflineData("user-a");
    expect(await cacheStorage.keys()).not.toContain(
      offlineCacheName("user-a", 0),
    );
    expect(await cacheStorage.keys()).toContain(offlineCacheName("user-b", 0));
    expect(await cacheStorage.keys()).toContain("lemma-shell-v2");
    expect(await readCachedLesson("user-a", docA.id)).toBeNull();
    expect(await readCachedLesson("user-b", docB.id)).toMatchObject({
      revisionId: docB.revisionId,
    });
    expect(await listDownloads("user-a")).toEqual([]);
    expect((await listDownloads("user-b")).map(({ docId }) => docId)).toEqual([
      docB.id,
    ]);
    expect(local.get("lemma-offline:manifest:v1")).toContain(docB.id);
    expect(readLastOpenedLesson("user-a")).toBeNull();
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

describe("explicit offline error propagation", () => {
  it("rethrows CacheStorage failures in readCachedLesson instead of returning null", async () => {
    const { cacheStorage } = installGlobals();
    await cacheStorage.open(offlineCacheName("user-a", 0));
    cacheStorage.failOpen = true;
    await expect(readCachedLesson("user-a", docA.id)).rejects.toThrow(
      "disk full",
    );
  });

  it("throws on corrupt manifest JSON instead of overwriting prior downloads", async () => {
    const { local } = installGlobals();
    local.set("lemma-offline:manifest:v1", "{corrupt-json");
    await expect(listDownloads("user-a")).rejects.toThrow();
    vi.stubGlobal("fetch", stubFetch({ [docA.id]: docA }));
    await expect(
      downloadLesson("user-a", docA.id, docA.ast.title, docA.revisionId, []),
    ).rejects.toThrow();
    expect(local.get("lemma-offline:manifest:v1")).toBe("{corrupt-json");
  });

  it("clears localStorage and rejects if caches.delete fails during clearOfflineData", async () => {
    const { cacheStorage, local } = installGlobals();
    vi.stubGlobal("fetch", stubFetch({ [docA.id]: docA }));
    await downloadLesson(
      "user-a",
      docA.id,
      docA.ast.title,
      docA.revisionId,
      [],
    );
    vi.spyOn(cacheStorage, "delete").mockRejectedValueOnce(
      new Error("cache delete blocked"),
    );
    await expect(clearOfflineData("user-a")).rejects.toThrow(
      "cache delete blocked",
    );
    expect(local.get("lemma-offline:manifest:v1")).toBeUndefined();
  });
});
