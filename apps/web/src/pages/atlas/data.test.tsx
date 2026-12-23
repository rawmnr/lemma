// @vitest-environment jsdom
//
// R1 and R6 regressions for coordinated Atlas reads: preservation replay is
// bounded and fenced, and reads discarded during identity verification resume
// at the same generation only after identity is confirmed.
import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../api";
import {
  readMemorySWR,
  purgeMemorySWR,
  writeMemorySWR,
} from "../../cache/queryCache";
import {
  ATLAS_PAGE_SIZE,
  AtlasRefresh,
  useAtlasPage,
  useAtlasRead,
  type PagedCollection,
} from "./data";
import { CollectionTitle } from "./ui";

(globalThis as Record<string, unknown>)["IS_REACT_ACT_ENVIRONMENT"] = true;

const authState = vi.hoisted(() => ({
  epoch: 0,
  verifyingIdentity: false,
  identityConfirmed: true,
  notify: null as null | (() => void),
}));

vi.mock("../../auth", () => ({
  useAuth: () => ({
    sessionEpoch: authState.epoch,
    identityConfirmed: authState.identityConfirmed,
    isCurrentSession: (epoch: number) => epoch === authState.epoch,
    canMutateSession: (epoch: number) =>
      epoch === authState.epoch &&
      authState.identityConfirmed &&
      !authState.verifyingIdentity,
    revalidateLostSession: () => {
      authState.identityConfirmed = false;
      authState.verifyingIdentity = true;
      authState.notify?.();
    },
  }),
}));

type Item = { id: string };
type Page = { items: Item[]; nextAfter: string | null };
type Load = (after: string | null) => Promise<Page>;

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let container: HTMLDivElement;
let root: Root;
let load: Load;
let afterCalls: (string | null)[] = [];
let deferreds: Deferred<Page>[] = [];
let detailLoad: () => Promise<string>;
let detailCalls: Deferred<string>[] = [];
let pageRef: { current: PagedCollection<Item> | null } = { current: null };

function RecoveryProbe() {
  const detail = useAtlasRead(detailLoad);
  const page = useAtlasPage(load, (item: Item) => item.id);
  return (
    <div>
      <output data-testid="detail">
        {detail.value ?? (detail.pending ? "loading" : "failed")}
      </output>
      <output data-testid="page">
        {page.items?.map(({ id }) => id).join(",") ??
          (page.pending ? "loading" : "failed")}
      </output>
    </div>
  );
}

function Probe() {
  const page = useAtlasPage(load, (item: Item) => item.id);
  pageRef.current = page;
  return <output>{page.items?.length ?? 0}</output>;
}

function CachedProbe({
  cacheKey = "test:cached-atlas",
}: {
  cacheKey?: string;
} = {}) {
  const page = useAtlasPage(load, (item: Item) => item.id, cacheKey);
  pageRef.current = page;
  return (
    <>
      <CollectionTitle
        id="cached-section"
        title="Cached"
        label="items"
        page={page}
      />
      <output>
        {page.items?.map((item) => item.id).join(",") ?? "loading"}
      </output>
    </>
  );
}

function Harness({
  generation,
  preserve,
  children = <Probe />,
}: {
  generation: number;
  preserve: boolean;
  children?: ReactNode;
}) {
  const [, rerender] = useState(0);
  authState.notify = () => rerender((value) => value + 1);
  return (
    <AtlasRefresh
      value={{
        generation,
        pending: false,
        preservePages: preserve,
        refresh: () => {},
      }}
    >
      {children}
    </AtlasRefresh>
  );
}

function page(ids: string[], nextAfter: string | null): Page {
  return { items: ids.map((id) => ({ id })), nextAfter };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function render(
  generation: number,
  preserve: boolean,
  children: ReactNode = <Probe />,
) {
  await act(async () => {
    root.render(
      <Harness generation={generation} preserve={preserve}>
        {children}
      </Harness>,
    );
  });
  await flush();
}

async function setGeneration(generation: number, preserve: boolean) {
  await act(async () => {
    root.render(<Harness generation={generation} preserve={preserve} />);
  });
  await flush();
}

async function loadMore() {
  await act(async () => {
    pageRef.current?.more();
  });
  await flush();
}

async function resolveCall(index: number, value: Page) {
  // The mock records one deferred per call in order, so the handle for
  // every awaited fixture index is present.
  deferreds[index]!.resolve(value);
  await flush();
}

/** Load two full pages so a preserved refresh has a budget of 2 pages. */
async function primeTwoPages() {
  await render(0, true);
  expect(afterCalls).toEqual([null]);
  await resolveCall(0, page(["a01", "a02"], "C1"));
  await loadMore();
  expect(afterCalls).toEqual([null, "C1"]);
  await resolveCall(1, page(["a21", "a22"], null));
  expect(pageRef.current?.items?.length).toBe(4);
}

beforeEach(() => {
  purgeMemorySWR(0);
  authState.epoch = 0;
  authState.verifyingIdentity = false;
  authState.identityConfirmed = true;
  authState.notify = null;
  window.location.hash = "#/atlas";
  afterCalls = [];
  deferreds = [];
  detailCalls = [];
  detailLoad = vi.fn(() => {
    const handle = deferred<string>();
    detailCalls.push(handle);
    return handle.promise;
  });
  load = vi.fn(async (after: string | null): Promise<Page> => {
    afterCalls.push(after);
    const handle = deferred<Page>();
    deferreds.push(handle);
    return handle.promise;
  });
  pageRef = { current: null };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("Atlas stale cache", () => {
  it("renders cached pages while revalidating and drops them when denied", async () => {
    writeMemorySWR(0, "test:cached-atlas", {
      items: [{ id: "cached" }],
      nextAfter: null,
      pagesLoaded: 1,
      generation: 1,
    });

    await render(0, false, <CachedProbe />);

    expect(container.textContent).toContain("cached");
    expect(container.textContent).not.toContain("Refreshing");
    expect(afterCalls).toEqual([null]);

    await act(async () => {
      deferreds[0]!.reject(new ApiError(404, "Not found"));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(pageRef.current?.items).toBeUndefined();
    expect(readMemorySWR(0, "test:cached-atlas")).toBeUndefined();
  });

  it("keeps cached pages visible on remount without replaying their cursors", async () => {
    await render(0, false, <CachedProbe />);
    expect(afterCalls).toEqual([null]);

    await resolveCall(0, page(["cached-1", "cached-2"], "C1"));
    await loadMore();
    await resolveCall(1, page(["cached-3", "cached-4"], "C2"));
    expect(pageRef.current?.items).toHaveLength(4);

    await act(async () => {
      root.render(
        <Harness generation={0} preserve={false}>
          <span>away</span>
        </Harness>,
      );
    });
    await render(0, false, <CachedProbe />);

    expect(afterCalls).toEqual([null, "C1", null]);
    expect(container.textContent).toContain(
      "cached-1,cached-2,cached-3,cached-4",
    );
    expect(container.textContent).not.toContain("Refreshing");

    await resolveCall(2, page(["fresh"], null));
    expect(pageRef.current?.items?.map((item) => item.id)).toEqual(["fresh"]);
    expect(pageRef.current?.nextAfter).toBeNull();
  });

  it("replaces a cached tail and continues from the fresh first-page cursor", async () => {
    await render(0, false, <CachedProbe />);
    await resolveCall(0, page(["cached-1", "cached-2"], "C1"));
    await loadMore();
    await resolveCall(1, page(["cached-3", "cached-4"], "C2"));

    await act(async () => {
      root.render(
        <Harness generation={0} preserve={false}>
          <span>away</span>
        </Harness>,
      );
    });
    await render(0, false, <CachedProbe />);
    expect(container.textContent).toContain(
      "cached-1,cached-2,cached-3,cached-4",
    );

    await resolveCall(2, page(["fresh-1", "fresh-2"], "N1"));
    expect(pageRef.current?.items?.map((item) => item.id)).toEqual([
      "fresh-1",
      "fresh-2",
    ]);
    expect(pageRef.current?.nextAfter).toBe("N1");

    await loadMore();
    expect(afterCalls).toEqual([null, "C1", null, "N1"]);
    await resolveCall(3, page(["fresh-3"], null));
    expect(pageRef.current?.items?.map((item) => item.id)).toEqual([
      "fresh-1",
      "fresh-2",
      "fresh-3",
    ]);
  });

  it("bounds cached search pages while live pagination keeps loading", async () => {
    const cacheKey = "atlas:search:skill:arbitrary-term";
    const pageItems = (pageNumber: number) =>
      Array.from(
        { length: ATLAS_PAGE_SIZE },
        (_, itemNumber) => `page-${pageNumber}-${itemNumber}`,
      );

    await render(0, false, <CachedProbe cacheKey={cacheKey} />);
    await resolveCall(0, page(pageItems(1), "cursor-1"));

    for (let pageNumber = 2; pageNumber <= 6; pageNumber += 1) {
      await loadMore();
      expect(afterCalls.at(-1)).toBe(`cursor-${pageNumber - 1}`);
      await resolveCall(
        pageNumber - 1,
        page(pageItems(pageNumber), `cursor-${pageNumber}`),
      );
    }

    const cached = readMemorySWR<{
      items: Item[];
      nextAfter: string | null;
      pagesLoaded: number;
    }>(0, cacheKey);
    expect(cached?.items).toHaveLength(ATLAS_PAGE_SIZE * 5);
    expect(cached?.nextAfter).toBe("cursor-5");
    expect(cached?.pagesLoaded).toBe(5);
    expect(pageRef.current?.items).toHaveLength(ATLAS_PAGE_SIZE * 6);
    expect(pageRef.current?.nextAfter).toBe("cursor-6");
  });
});

describe("Atlas identity recovery (R6)", () => {
  it("restarts discarded reads after same-owner verification at the same generation", async () => {
    await render(0, false, <RecoveryProbe />);
    expect(detailCalls).toHaveLength(1);
    expect(afterCalls).toEqual([null]);

    await act(async () => {
      detailCalls[0]!.reject(new ApiError(401, "Unauthorized"));
      await Promise.resolve();
    });
    expect(authState.verifyingIdentity).toBe(true);

    // This response must be discarded while /api/me is still held.
    await resolveCall(0, page(["stale"], null));
    expect(container.textContent).toContain("loading");
    expect(container.textContent).not.toContain("stale");

    // Same owner, same session epoch and same Atlas generation.
    await act(async () => {
      authState.identityConfirmed = true;
      authState.verifyingIdentity = false;
      authState.notify?.();
      await Promise.resolve();
    });
    expect(detailCalls).toHaveLength(2);
    expect(afterCalls).toEqual([null, null]);

    await act(async () => {
      detailCalls[1]!.resolve("fresh-detail");
      deferreds[1]!.resolve(page(["fresh-page"], null));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain("fresh-detail");
    expect(container.textContent).toContain("fresh-page");
    expect(container.textContent).not.toContain("stale");
  });
});

describe("Atlas preservation replay (R1)", () => {
  it("does not start private reads until identity is confirmed", async () => {
    authState.identityConfirmed = false;
    await render(0, true);
    expect(afterCalls).toEqual([]);

    authState.identityConfirmed = true;
    await render(0, true);
    expect(afterCalls).toEqual([null]);
  });

  it("stops a continuation when verification becomes inconclusive", async () => {
    await primeTwoPages();
    await setGeneration(1, true);
    authState.identityConfirmed = false;

    await resolveCall(2, page(["b01"], "R1"));

    expect(afterCalls).not.toContain("R1");
    expect(pageRef.current?.items?.map((item) => item.id)).toEqual([
      "a01",
      "a02",
      "a21",
      "a22",
    ]);
  });

  it("stops a preservation replay when the route changes mid-refresh", async () => {
    await primeTwoPages();

    await setGeneration(1, true); // preserved refresh starts
    expect(afterCalls).toEqual([null, "C1", null]);

    // Leaving Atlas while the refreshed first page is held must prevent the
    // first continuation from being dispatched when that page arrives.
    window.location.hash = "#/atlas/elsewhere";
    await resolveCall(2, page(["b01"], "R1"));

    expect(afterCalls).not.toContain("R1");
    expect(pageRef.current?.items?.length).toBe(4);
    expect(pageRef.current?.items?.[0]?.id).toBe("a01");
  });

  it("stops a preservation replay when the session changes mid-refresh", async () => {
    await primeTwoPages();

    await setGeneration(1, true);

    // Account/session switch invalidates the epoch the hook was mounted in
    // while the first refreshed page is held.
    authState.epoch = 1;
    await resolveCall(2, page(["b01"], "R1"));

    expect(afterCalls).not.toContain("R1");
    expect(pageRef.current?.items?.length).toBe(4);
    expect(pageRef.current?.items?.[0]?.id).toBe("a01");
  });

  it("stops a superseded refresh replay when a newer refresh takes over", async () => {
    await primeTwoPages();

    await setGeneration(1, true);
    await resolveCall(2, page(["b01"], "R1")); // refresh 1 starts replaying

    await setGeneration(2, true); // refresh 2 supersedes it
    expect(afterCalls).toEqual([null, "C1", null, "R1", null]);

    // Refresh 1's pending replay page arrives after it was superseded.
    await resolveCall(3, page(["b02"], "R2"));
    expect(afterCalls).not.toContain("R2");

    // Refresh 2 completes and owns the applied result.
    await resolveCall(4, page(["c02", "c03"], null));
    expect(pageRef.current?.items?.map((item) => item.id)).toEqual([
      "c02",
      "c03",
    ]);
  });

  it("replays at most the number of pages already loaded", async () => {
    await primeTwoPages(); // 2 pages loaded -> total replay budget of 2

    await setGeneration(1, true);
    await resolveCall(2, page(["b01"], "B1")); // never reaches prior count
    await resolveCall(3, page(["b02"], "B2"));

    // The refreshed first page counts toward the old page budget. A shrinking
    // source cannot add a page to the budget on each successive refresh.
    expect(afterCalls).toEqual([null, "C1", null, "B1"]);
    expect(pageRef.current?.items?.map((item) => item.id)).toEqual([
      "b01",
      "b02",
    ]);
  });

  it("detects a multi-cursor cycle and terminates without applying results", async () => {
    // Three pages loaded -> total replay budget of 3. Two continuations
    // expose the CA -> CB -> CA cycle.
    await render(0, true);
    await resolveCall(0, page(["a01", "a02"], "C1"));
    await loadMore();
    await resolveCall(1, page(["a21", "a22"], "C2"));
    await loadMore();
    await resolveCall(2, page(["a41", "a42"], null));
    expect(pageRef.current?.items?.length).toBe(6);

    await setGeneration(1, true);
    await resolveCall(3, page(["b01"], "CA"));
    await resolveCall(4, page(["b02"], "CB"));
    await resolveCall(5, page(["b03"], "CA")); // cycle back to a used cursor

    expect(afterCalls).toEqual([null, "C1", "C2", null, "CA", "CB"]);
    expect(pageRef.current?.error).toBeInstanceOf(Error);
    expect(pageRef.current?.failedContinuation).toBe(false);
    expect(pageRef.current?.items?.length).toBe(6);
    expect(pageRef.current?.items?.[0]?.id).toBe("a01");
  });
});
