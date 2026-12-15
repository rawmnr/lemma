// @vitest-environment jsdom
//
// R1 regressions for the coordinated Atlas refresh preservation path
// (`useAtlasPage` + `AtlasRefresh`): the replay loop must be bounded by the
// number of pages already loaded, every continuation request must verify the
// originating route/session/request still owns the operation, and cursor
// cycles must terminate without applying results.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AtlasRefresh, useAtlasPage, type PagedCollection } from "./data";

(globalThis as Record<string, unknown>)["IS_REACT_ACT_ENVIRONMENT"] = true;

const authState = vi.hoisted(() => ({
  epoch: 0,
  verifyingIdentity: false,
  identityConfirmed: true,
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
    revalidateLostSession: () => {},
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
let pageRef: { current: PagedCollection<Item> | null } = { current: null };

function Probe() {
  const page = useAtlasPage(load, (item: Item) => item.id);
  pageRef.current = page;
  return <output>{page.items?.length ?? 0}</output>;
}

function Harness({
  generation,
  preserve,
}: {
  generation: number;
  preserve: boolean;
}) {
  return (
    <AtlasRefresh
      value={{
        generation,
        pending: false,
        preservePages: preserve,
        refresh: () => {},
      }}
    >
      <Probe />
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

async function render(generation: number, preserve: boolean) {
  await act(async () => {
    root.render(<Harness generation={generation} preserve={preserve} />);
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
  authState.epoch = 0;
  authState.verifyingIdentity = false;
  authState.identityConfirmed = true;
  window.location.hash = "#/atlas";
  afterCalls = [];
  deferreds = [];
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
