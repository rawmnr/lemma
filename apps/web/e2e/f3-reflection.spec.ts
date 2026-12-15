import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import type { ReflectionOutcome, RunDetail, RunStatus } from "@lemma/contracts";
import {
  D,
  ids,
  installAtlasApi,
  ok,
  rejected,
  STAMP,
} from "./fixtures/f2b-atlas";

const runId = ids(7, 1);
const active = ["queued", "running", "cancellation_requested"] as const;
const notice = "Updating your Atlas…";
const atlas = "/#/atlas";
const refresh = (page: Page) =>
  page.getByRole("button", { name: "Refresh page" });

function summary(status: RunStatus) {
  return {
    id: runId,
    runType: "reflection",
    status,
    createdAt: STAMP,
    providerName: null,
    modelName: null,
  } as const;
}

function detail(
  status: RunStatus,
  mutationOutcome: ReflectionOutcome | null = null,
): RunDetail {
  return {
    ...summary(status),
    startedAt: STAMP,
    completedAt: null,
    result: null,
    errorCode: status === "failed" ? "RUN_TIMEOUT" : null,
    usage: null,
    reflection: {
      kind: "automatic",
      rootRunId: runId,
      sourceRunIds: [ids(8, 1)],
      mutationOutcome,
    },
  };
}

function hold() {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { until: promise, release: resolve };
}

async function installReflection(context: BrowserContext) {
  const api = await installAtlasApi(context, { size: 0 });
  const runs = {
    discover: [] as string[],
    detailReads: 0,
    active: [] as RunStatus[],
    unavailable: undefined as RunStatus | undefined,
    read: async () => detail("running"),
    roots: [] as string[],
    rootStarts: [] as string[],
    readRoots: async () => {},
  };
  api.intercept = async (url, next) => {
    if (
      url.pathname === "/api/runs" &&
      url.searchParams.get("type") === "reflection"
    ) {
      const status = active.find(
        (value) => value === url.searchParams.get("status"),
      );
      expect(url.searchParams.get("type")).toBe("reflection");
      if (!status) throw new Error(`Unexpected reflection list: ${url.search}`);
      runs.discover.push(status);
      if (runs.unavailable === status) return rejected(503, "UNAVAILABLE");
      const reply = ok(runs.active.includes(status) ? [summary(status)] : []);
      if (
        runs.discover.length === 1 &&
        status === "queued" &&
        runs.active.includes("queued")
      )
        runs.active = ["running"];
      return reply;
    }
    if (url.pathname === `/api/runs/${runId}`) {
      runs.detailReads++;
      return ok(await runs.read());
    }
    if (url.pathname === "/api/graph/domains") {
      runs.roots.push(api.owner);
      if (!url.searchParams.has("after")) runs.rootStarts.push(api.owner);
      const result = next();
      await runs.readRoots();
      return result;
    }
    return next();
  };
  return { api, runs };
}

async function openAtlas(page: Page) {
  const start = Date.parse(STAMP);
  await page.clock.install({ time: start });
  await page.clock.pauseAt(start + 1_000);
  await page.goto(atlas);
  await expect(
    page.getByRole("heading", { name: "Atlas", exact: true }),
  ).toBeVisible();
  await expect(refresh(page)).toBeEnabled();
}

async function capture(page: Page, name: string) {
  const dir = process.env["LEMMA_F3_CAPTURE_DIR"];
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  await page.screenshot({ path: join(dir, `${name}.png`) });
}

test("a reflection that changes from queued to running during discovery is retained once", async ({
  page,
  context,
}) => {
  const { runs } = await installReflection(context);
  runs.active = ["queued"];
  await openAtlas(page);
  await expect(page.getByText(notice)).toBeVisible();
  expect(runs.discover.slice(0, 3)).toEqual([...active]);
  await page.clock.runFor(5_000);
  await expect.poll(() => runs.detailReads).toBe(1);
});

test("reflection observation is fenced while /api/me verifies an account change", async ({
  page,
  context,
}) => {
  const { api, runs } = await installReflection(context);
  runs.active = ["queued"];
  await openAtlas(page);
  await expect(page.getByText(notice)).toBeVisible();

  const original = api.intercept!;
  const release = hold();
  const entered = Promise.withResolvers<void>();
  let block = true;
  api.intercept = async (url, next, method) => {
    if (url.pathname === "/api/me" && block) {
      entered.resolve();
      await release.until;
      block = false;
      api.owner = "avery";
      runs.active = [];
    }
    return original(url, next, method);
  };
  await page.evaluate(() =>
    document.dispatchEvent(new Event("visibilitychange")),
  );
  await entered.promise;
  await page.clock.runFor(5_000);
  expect(runs.detailReads).toBe(0);

  release.release();
  await expect(page.getByText("Avery", { exact: true })).toBeVisible();
  await page.clock.runFor(5_000);
  expect(runs.detailReads).toBe(0);
  await expect(page.getByText(notice)).toHaveCount(0);
});

test("later reflection is discovered on recheck and publication queues exactly one fresh Atlas read", async ({
  page,
  context,
}) => {
  const { api, runs } = await installReflection(context);
  await page.setViewportSize({ width: 992, height: 1225 });
  api.roots.push(
    ...Array.from({ length: 28 }, (_, index) => ({
      ...api.roots[0]!,
      id: ids(1, 2000 + index),
      name: `Roman notebook ${index + 1}`,
    })),
  );
  await openAtlas(page);
  await expect.poll(() => runs.discover.slice(0, 3)).toEqual([...active]);
  await expect(
    page.getByRole("region", { name: "Domains" }).getByRole("link"),
  ).toHaveCount(20);
  await page.getByRole("button", { name: "Load more domains" }).click();
  await expect(
    page.getByRole("region", { name: "Domains" }).getByRole("link"),
  ).toHaveCount(33);
  await page.clock.runFor(60_000);
  expect(runs.detailReads).toBe(0);
  expect(runs.discover).toHaveLength(3);
  await expect(page.getByText(notice)).toHaveCount(0);

  const beforeRecheck = runs.rootStarts.length;
  const meReadsBefore = api.reads.filter(
    (url) => url.pathname === "/api/me",
  ).length;
  const stale = hold();
  const terminal = hold();
  runs.active = ["queued", "running"];
  runs.unavailable = "cancellation_requested";
  runs.readRoots = () => stale.until;
  runs.read = async () => {
    await terminal.until;
    return detail("succeeded", "published");
  };
  await page.evaluate(() => {
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
  });
  await expect(page.getByText(notice)).toBeVisible();
  await expect
    .poll(() => api.reads.filter((url) => url.pathname === "/api/me").length)
    .toBe(meReadsBefore + 1);
  await expect.poll(() => runs.discover.length).toBe(6);
  await expect.poll(() => runs.rootStarts.length).toBe(beforeRecheck + 1);
  await expect(page.getByRole("link", { name: /^Ancient Rome/ })).toBeVisible();
  await capture(page, "reflection-active-boox");
  await page.clock.runFor(4_999);
  expect(runs.detailReads).toBe(0);
  await page.clock.runFor(1);
  await expect.poll(() => runs.detailReads).toBe(1);
  await page.clock.runFor(10_000);
  expect(runs.detailReads).toBe(1);

  const beforeStaleRead = runs.rootStarts.length;
  api.roots.unshift({ ...api.roots[0]!, id: ids(1, 999), name: "Roman roads" });
  await expect(page.getByRole("link", { name: /^Roman roads/ })).toHaveCount(0);
  runs.active = [];
  runs.readRoots = async () => {};
  terminal.release();
  await expect(page.getByText("Atlas update published.")).toBeVisible();
  expect(runs.rootStarts).toHaveLength(beforeStaleRead);
  stale.release();
  await expect(page.getByRole("link", { name: /^Roman roads/ })).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Domains" }).getByRole("link"),
  ).toHaveCount(34);
  await expect.poll(() => runs.rootStarts.length).toBe(beforeStaleRead + 1);
  await expect(page).toHaveURL(/#\/atlas$/);
  await page.clock.runFor(10_000);
  expect(runs.detailReads).toBe(1);
  await capture(page, "reflection-published-boox");
});

for (const [status, outcome, text] of [
  ["succeeded", "no_change", "Atlas update finished with no changes."],
  [
    "succeeded",
    "rejected",
    "Atlas update rejected. No changes were published.",
  ],
  ["cancelled", null, "Atlas update cancelled."],
  ["failed", null, "Atlas update failed."],
] as const) {
  test(`observed reflection reports ${outcome ?? status} and revalidates without claiming publication`, async ({
    page,
    context,
  }) => {
    const { runs } = await installReflection(context);
    runs.active = ["cancellation_requested"];
    runs.read = async () => detail(status, outcome);
    await openAtlas(page);
    await expect(page.getByText(notice)).toBeVisible();
    await page.clock.runFor(5_000);
    await expect(page.getByText(text, { exact: true })).toBeVisible();
    await expect(page.getByText(notice)).toHaveCount(0);
    await expect(page.getByText("Atlas update published.")).toHaveCount(0);
    await expect.poll(() => runs.roots.length).toBe(2);
    await page.clock.runFor(60_000);
    expect(runs.detailReads).toBe(1);
  });
}

test("the 60 second deadline drops a late terminal response and explicit refresh can recheck", async ({
  page,
  context,
}) => {
  const { runs } = await installReflection(context);
  const terminal = hold();
  runs.active = ["queued"];
  runs.read = async () => {
    await terminal.until;
    return detail("succeeded", "published");
  };
  await openAtlas(page);
  await expect(page.getByText(notice)).toBeVisible();
  await page.clock.runFor(5_000);
  await expect.poll(() => runs.detailReads).toBe(1);
  await page.clock.runFor(54_999);
  await expect(page.getByText(notice)).toBeVisible();
  await page.clock.runFor(1);
  await expect(page.getByText(/Atlas update still unconfirmed/)).toBeVisible();
  terminal.release();
  await page.clock.runFor(60_000);
  await expect(page.getByText("Atlas update published.")).toHaveCount(0);
  expect(runs.roots).toHaveLength(1);
  expect(runs.detailReads).toBe(1);

  runs.read = async () => detail("succeeded", "no_change");
  await refresh(page).click();
  await expect(page.getByText(notice)).toBeVisible();
  await page.clock.runFor(5_000);
  await expect(page.getByText(/finished with no changes/)).toBeVisible();
});

test("hiding, leaving and changing accounts stop observation and discard late terminal state", async ({
  page,
  context,
}) => {
  const { api, runs } = await installReflection(context);
  runs.active = ["running"];
  await openAtlas(page);
  await expect(page.getByText(notice)).toBeVisible();
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(page.getByText(notice)).toHaveCount(0);
  await page.clock.runFor(60_000);
  expect(runs.detailReads).toBe(0);
  await page.evaluate(() => {
    Reflect.deleteProperty(document, "visibilityState");
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(page.getByText(notice)).toBeVisible();
  await page.getByRole("link", { name: /^Ancient Rome/ }).click();
  await expect(page).toHaveURL(new RegExp(`/atlas/domains/${D.history}$`));
  expect(runs.discover).toHaveLength(6);
  await page
    .getByRole("navigation", { name: /primary/i })
    .getByRole("link", { name: "Library" })
    .click();
  await expect(page).toHaveURL(/#\/documents$/);
  await page.clock.runFor(60_000);
  expect(runs.detailReads).toBe(0);

  const terminal = hold();
  runs.read = async () => {
    await terminal.until;
    return detail("succeeded", "published");
  };
  await page
    .getByRole("navigation", { name: /primary/i })
    .getByRole("link", { name: "Atlas" })
    .click();
  await expect(page.getByText(notice)).toBeVisible();
  await page.clock.runFor(5_000);
  await expect.poll(() => runs.detailReads).toBe(1);
  api.owner = "avery";
  runs.active = [];
  await page.evaluate(() => window.dispatchEvent(new Event("pageshow")));
  await expect(page.getByRole("link", { name: /^Avery/ })).toBeVisible();
  terminal.release();
  await page.clock.runFor(60_000);
  await expect(page.getByText(notice)).toHaveCount(0);
  await expect(page.getByText("Atlas update published.")).toHaveCount(0);
  expect(runs.detailReads).toBe(1);
  expect(runs.roots.filter((owner) => owner === "avery")).toHaveLength(1);
});

test("a failed discovery is not inactivity; reconnect rechecks and logout stops tracking", async ({
  page,
  context,
}) => {
  const { runs } = await installReflection(context);
  runs.unavailable = "running";
  await openAtlas(page);
  await expect(
    page.getByText(/Could not check for Atlas updates/),
  ).toBeVisible();
  await expect(page.getByRole("link", { name: /^Ancient Rome/ })).toBeVisible();
  await expect(page.getByText(notice)).toHaveCount(0);
  await page.clock.runFor(60_000);
  expect(runs.detailReads).toBe(0);

  runs.unavailable = undefined;
  runs.active = ["running"];
  await context.setOffline(true);
  await expect(
    page.getByRole("heading", { name: "Unavailable offline" }),
  ).toBeVisible();
  await context.setOffline(false);
  await expect(page.getByText(notice)).toBeVisible();
  const listCount = runs.discover.length;
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
  await page.clock.runFor(60_000);
  expect(runs.detailReads).toBe(0);
  expect(runs.discover).toHaveLength(listCount);
});
