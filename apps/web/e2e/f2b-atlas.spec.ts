import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  C,
  D,
  EVIDENCE,
  FANOUT,
  S,
  estimate,
  ids,
  installAtlasApi,
  ok,
  rejected,
} from "./fixtures/f2b-atlas";

const BOOX = { width: 992, height: 1225 };
const DESKTOP = { width: 1440, height: 1000 };
const root = "/#/atlas";
const domain = (id: string) => `${root}/domains/${id}`;
const concept = (id: string) => `${root}/concepts/${id}`;
const skill = (id: string) => `${root}/skills/${id}`;
const heading = (page: Page, name: string) =>
  page.getByRole("heading", { name, exact: true });
const breadcrumbs = (page: Page) =>
  page.getByRole("navigation", { name: "Breadcrumb" });
const lookup = (page: Page, name: string | RegExp) =>
  page.getByRole("main").getByRole("link", { name });
const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
const batchPath = "/api/mastery/skills";
const graphReads = (reads: URL[]) =>
  reads.filter(
    ({ pathname }) =>
      pathname.startsWith("/api/graph/") || pathname.startsWith(batchPath),
  );
const badge = (page: Page, capability: RegExp) =>
  lookup(page, capability).getByTestId("mastery-state");
const current = (page: Page) =>
  page.getByRole("region", { name: "Current estimate" });
const history = (page: Page) =>
  page.getByRole("region", { name: "Evidence history" });
async function capture(page: Page, name: string) {
  const dir = process.env["LEMMA_F2B_CAPTURE_DIR"];
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  await page.screenshot({ path: join(dir, `${name}.png`) });
}
async function search(page: Page, text: string) {
  await page.getByRole("searchbox", { name: "Search Atlas" }).fill(text);
  await button(page, "Search").click();
}

for (const [profile, viewport] of [
  ["boox", BOOX],
  ["desktop", DESKTOP],
] as const) {
  test(`editorial Atlas · ${profile}`, async ({ page, context, baseURL }) => {
    const api = await installAtlasApi(context);
    const orig = api.roots;
    api.roots = [];
    const external: string[] = [];
    page.on("request", (req) => {
      if (
        /^https?:/.test(req.url()) &&
        new URL(req.url()).origin !== new URL(baseURL!).origin
      )
        external.push(req.url());
    });
    await page.setViewportSize(viewport);
    await page.goto(root);
    await expect(page.getByText(/^No domains yet/)).toBeVisible();
    await capture(page, `empty-${profile}`);
    api.roots = orig;
    await button(page, "Refresh page").click();
    await expect(lookup(page, /^Physics/)).toBeVisible();
    for (const name of [
      /^Ancient Rome/,
      /^Linguistics & languages/,
      /^Music & visual arts/,
    ])
      await expect(lookup(page, name)).toBeVisible();
    await capture(page, `index-${profile}`);
    await lookup(page, /^近代日本文学/).click();
    await lookup(page, /^俳句と短歌/).click();
    await expect(
      breadcrumbs(page).getByRole("link", {
        name: "近代日本文学",
        exact: true,
      }),
    ).toBeVisible();
    await expect(lookup(page, /^季語/)).toBeVisible();
    await capture(page, `domain-${profile}`);
    await lookup(page, /^季語/).click();
    await expect(
      breadcrumbs(page).getByRole("link", { name: "俳句と短歌", exact: true }),
    ).toBeVisible();
    await expect(badge(page, /^Identify a kigo/)).toContainText(
      "Acquired · demonstrated",
    );
    await expect(lookup(page, /^Music & visual arts/)).toHaveCount(0);
    await expect(lookup(page, /^余白/)).toBeVisible();
    await capture(page, `concept-${profile}`);
    await lookup(page, /^Identify a kigo/).click();
    await expect(
      breadcrumbs(page).getByRole("link", { name: "季語", exact: true }),
    ).toBeVisible();
    await expect(current(page).getByText(EVIDENCE)).toBeVisible();
    await button(page, "Show observation history").click();
    await expect(
      history(page).getByText(/rationale shown above/i),
    ).toBeVisible();
    await capture(page, `skill-${profile}`);
    await page.goto(root);
    await search(page, "season");
    await expect(lookup(page, /^季語/)).toBeVisible();
    await expect(lookup(page, /^Identify a kigo/)).toBeVisible();
    await capture(page, `search-${profile}`);
    await lookup(page, /^Identify a kigo/).click();
    await expect(page).toHaveURL(new RegExp(`/skills/${S.identify}$`));
    await page.goto(domain(D.physics));
    await lookup(page, /^Refraction/).click();
    await lookup(page, /^Explain why a pencil/).click();
    await expect(
      page.getByText(/^Distinguish the path of light/),
    ).toBeVisible();
    await expect(current(page).getByTestId("mastery-state")).toContainText(
      "Partial · inferred",
    );
    await capture(page, `skill-stem-${profile}`);
    expect(external).toEqual([]);
    expect(
      api.reads.every(({ pathname }) => !pathname.startsWith("/api/providers")),
    ).toBe(true);
    expect(api.writes).toEqual([]);
  });
}

test("root continuation deduplicates an overlapping cursor page and retries only that page", async ({
  page,
  context,
}) => {
  const api = await installAtlasApi(context);
  await page.setViewportSize(BOOX);
  const extra = Array.from({ length: 18 }, (_, i) => ({
    ...api.roots[0]!,
    id: ids(1, 1000 + i),
    name: `Notebook ${i + 1}`,
  }));
  api.roots.push(...extra);
  await page.goto(root);
  const section = page.getByRole("region", { name: "Domains" });
  await expect(section.getByRole("link")).toHaveCount(20);
  let attempts = 0;
  const cursors: string[] = [];
  const fail = Promise.withResolvers<void>();
  api.intercept = async (url, next) => {
    if (url.pathname !== "/api/graph/domains" || !url.searchParams.has("after"))
      return next();
    cursors.push(url.searchParams.get("after")!);
    if (++attempts === 1) {
      await fail.promise;
      return rejected(503, "UNAVAILABLE");
    }
    return ok({ domains: [api.roots[0], ...extra.slice(15)], nextAfter: null });
  };
  await button(page, "Load more domains").click();
  await expect(section.getByRole("link")).toHaveCount(20);
  const pending = page.getByText("Loading more domains…", { exact: true });
  await pending.scrollIntoViewIfNeeded();
  await capture(page, "continuation-loading-boox");
  fail.resolve();
  await button(page, "Retry domains").scrollIntoViewIfNeeded();
  await capture(page, "continuation-retry-boox");
  await button(page, "Retry domains").click();
  await expect(section.getByRole("link")).toHaveCount(23);
  await expect(lookup(page, /^近代日本文学/)).toHaveCount(1);
  expect(cursors).toEqual([extra[14]!.id, extra[14]!.id]);
  expect(graphReads(api.reads)).toHaveLength(3);
});

test("high fanout traverses the full 205-skill relation, still only one batch per page", async ({
  page,
  context,
}) => {
  const api = await installAtlasApi(context);
  await page.setViewportSize(DESKTOP);
  await page.goto(domain(D.language));
  const links = lookup(page, /^Lexicon note/);
  await expect(links).toHaveCount(20);
  const moreConcepts = button(page, "Load more concepts");
  await moreConcepts.scrollIntoViewIfNeeded();
  await capture(page, "high-fanout-domain-desktop");
  await moreConcepts.click();
  await expect(links).toHaveCount(40);
  api.reads.length = 0;
  await page.goto(concept(C.verbs));
  const depths = page.locator("details.atlas-depth > summary");
  await expect(depths).toHaveCount(3);
  for (const summary of await depths.all()) await summary.click();
  const skills = lookup(page, /^Conjugate 動詞/);
  await expect(skills).toHaveCount(20);
  await expect(badge(page, /^Conjugate 動詞 020/)).toContainText("Unknown");
  expect(graphReads(api.reads)).toHaveLength(5);
  const more = button(page, "Load more skills");
  for (let loaded = 20; loaded < FANOUT; loaded += 20) {
    await more.click();
    await expect(skills).toHaveCount(Math.min(loaded + 20, FANOUT));
  }
  await expect(more).toHaveCount(0);
  await expect(lookup(page, /^Conjugate 動詞 205/)).toHaveCount(1);
  await expect(badge(page, /^Conjugate 動詞 205/)).toContainText("Unknown");
  const batches = api.reads.filter(({ pathname }) => pathname === batchPath);
  expect(
    batches.map((url) => url.searchParams.get("ids")!.split(",").length),
  ).toEqual([...Array(10).fill(20), 5]);
  expect(
    api.reads.filter(({ pathname }) => pathname.startsWith(`${batchPath}/`)),
  ).toHaveLength(0);
});

test("all direct relation controls and search use scoped continuations", async ({
  page,
  context,
}) => {
  const api = await installAtlasApi(context, { limit: 1 });
  for (const [href, label, relation] of [
    [domain(D.literature), "subdomains", "domain_children"],
    [domain(D.literature), "concepts", "domain_concepts"],
    [concept(C.kigo), "domains", "concept_domains"],
    [concept(C.kigo), "skills", "concept_skills"],
    [concept(C.kigo), "associations", "concept_associations"],
    [skill(S.translate), "concepts", "skill_concepts"],
    [skill(S.identify), "prerequisites", "skill_prerequisites"],
    [skill(S.identify), "dependents", "skill_dependents"],
  ] as const) {
    await page.goto(href);
    const request = page.waitForRequest(
      (req) =>
        req.url().includes(`/neighbors/${relation}/`) &&
        new URL(req.url()).searchParams.has("after"),
    );
    await button(page, `Load more ${label}`).click();
    await request;
  }
  await page.goto(root);
  const initial = graphReads(api.reads).length;
  await search(page, "a");
  for (const kind of ["skill", "concept", "domain"]) {
    const request = page.waitForRequest((req) => {
      const u = new URL(req.url());
      return (
        u.pathname === "/api/graph/search" &&
        u.searchParams.get("kind") === kind &&
        u.searchParams.has("after")
      );
    });
    await button(page, `Load more ${kind}s`).click();
    await request;
  }
  expect(
    graphReads(api.reads)
      .slice(initial)
      .filter(({ pathname }) => pathname === "/api/graph/search"),
  ).toHaveLength(6);
});

test("search retry recovers only the failed kind without dropping other results", async ({
  page,
  context,
}) => {
  const api = await installAtlasApi(context);
  let unavailable = true;
  api.intercept = (url, next) =>
    url.pathname === "/api/graph/search" &&
    url.searchParams.get("kind") === "skill" &&
    unavailable
      ? rejected(503, "UNAVAILABLE")
      : next();
  await page.goto(root);
  await search(page, "season");
  await expect(lookup(page, /^季語/)).toBeVisible();
  await expect(button(page, "Retry skills")).toBeVisible();
  await expect(page.getByText(/No skills match/)).toHaveCount(0);
  unavailable = false;
  await button(page, "Retry skills").click();
  await expect(lookup(page, /^Identify a kigo/)).toBeVisible();
  await expect(lookup(page, /^季語/)).toHaveCount(1);
  expect(
    api.reads
      .filter((url) => url.pathname === "/api/graph/search")
      .map((url) => url.searchParams.get("kind"))
      .sort(),
  ).toEqual(["concept", "domain", "skill", "skill"]);
});

test("canonical skill survives shared contexts and breadcrumb probes beyond legacy truncation", async ({
  page,
  context,
}) => {
  const api = await installAtlasApi(context);
  await page.setViewportSize(BOOX);
  const skillHref = skill(S.translate);
  await page.goto(`${concept(C.kigo)}?domain=${D.verse}`);
  await expect(
    breadcrumbs(page).getByRole("link", { name: "俳句と短歌", exact: true }),
  ).toBeVisible();
  await lookup(page, /^Translate a kigo/).click();
  await expect(page).toHaveURL(
    new RegExp(`${S.translate}\\?concept=${C.kigo}&domain=${D.verse}$`),
  );
  await expect(current(page).getByTestId("mastery-state")).toContainText(
    "Acquired · declared",
  );
  await page.goBack();
  await expect(heading(page, "季語")).toBeVisible();
  await page.goForward();
  await expect(
    breadcrumbs(page).getByRole("link", { name: "季語", exact: true }),
  ).toBeVisible();
  await page.goto(`${concept(C.space)}?domain=${D.arts}`);
  await expect(
    breadcrumbs(page).getByRole("link", {
      name: "Music & visual arts",
      exact: true,
    }),
  ).toBeVisible();
  await lookup(page, /^Translate a kigo/).click();
  await expect(page).toHaveURL(
    new RegExp(`${S.translate}\\?concept=${C.space}&domain=${D.arts}$`),
  );
  await expect(current(page).getByTestId("mastery-state")).toContainText(
    "Acquired · declared",
  );
  await expect(
    breadcrumbs(page).getByRole("link", { name: "余白", exact: true }),
  ).toBeVisible();
  await capture(page, "shared-skill-context-boox");
  await page.reload();
  await expect(
    breadcrumbs(page).getByRole("link", { name: "余白", exact: true }),
  ).toBeVisible();
  const entries = await page.evaluate(() => window.history.length);
  await page.goto(`${skillHref}?concept=${C.optics}&domain=${D.physics}`);
  await expect(page).toHaveURL(new RegExp(`${S.translate}$`));
  await expect(heading(page, "Translate a kigo into English")).toBeVisible();
  await expect(breadcrumbs(page).getByRole("link")).toHaveCount(1);
  expect(await page.evaluate(() => window.history.length)).toBe(entries + 1);
  const largeDomain = ids(1, 100 + FANOUT - 1);
  const largeSkill = ids(3, 100 + FANOUT - 1);
  await page.goto(
    `${skill(largeSkill)}?concept=${C.verbs}&domain=${largeDomain}`,
  );
  await expect(
    breadcrumbs(page).getByRole("link", {
      name: "Mapped context 205",
      exact: true,
    }),
  ).toBeVisible();
  await expect(heading(page, "Conjugate 動詞 205")).toBeVisible();
  expect(
    api.reads.some(
      (url) =>
        url.pathname === "/api/graph/membership" &&
        url.searchParams.get("domainId") === largeDomain,
    ),
  ).toBe(true);
  await page.goto(`${concept(C.verbs)}?domain=${ids(1, 999999)}`);
  await expect(page).toHaveURL(new RegExp(`${C.verbs}$`));
  await expect(heading(page, "動詞の活用")).toBeVisible();
});

test("fixed depths and all mastery/provenance combinations are independent", async ({
  page,
  context,
}) => {
  const api = await installAtlasApi(context);
  const states = ["acquired", "partial", "not_acquired"] as const;
  const labels = ["Acquired", "Partial", "Not acquired"];
  const provenances = ["inferred", "declared", "demonstrated"] as const;
  for (let i = 0; i < 9; i++)
    api.projections.set(
      ids(3, 100 + i),
      estimate(
        ids(3, 100 + i),
        states[Math.floor(i / 3)]!,
        provenances[i % 3]!,
        1,
      ),
    );
  await page.goto(concept(C.verbs));
  const depths = page.locator("details.atlas-depth > summary");
  await expect(depths).toHaveText(["Foundational", "Intermediate", "Advanced"]);
  for (const summary of await depths.all()) await summary.click();
  for (let i = 0; i < 9; i++) {
    const title = new RegExp(`^Conjugate 動詞 00${i + 1}`);
    await expect(badge(page, title)).toContainText(
      `${labels[Math.floor(i / 3)]} · ${provenances[i % 3]}`,
    );
    await expect(
      lookup(page, title).locator(":scope > svg.atlas-mastery-circle"),
    ).toBeVisible();
  }
  await expect(badge(page, /^Conjugate 動詞 010/)).toHaveText("Unknown");
});

test("failed and partial mastery reads keep skills usable and only retry missing estimates", async ({
  page,
  context,
}) => {
  const api = await installAtlasApi(context);
  await page.setViewportSize(BOOX);
  let phase = 0;
  api.intercept = (url, next) => {
    if (url.pathname !== batchPath) return next();
    if (phase === 0) return rejected(503, "UNAVAILABLE");
    if (phase === 2) return next();
    const ids = url.searchParams.get("ids")!.split(",");
    return ok({
      entries: ids
        .filter((id) => id !== S.identify)
        .map((id) => ({
          mastery: api.projections.get(id) ?? estimate(id),
        })),
    });
  };
  await page.goto(concept(C.kigo));
  const unavailable = page.getByText("Mastery unavailable", { exact: true });
  await expect(unavailable).toHaveCount(5);
  await expect(lookup(page, /^Identify a kigo/)).toBeVisible();
  phase = 1;
  await button(page, "Retry mastery").click();
  await expect(unavailable).toHaveCount(1);
  await expect(badge(page, /^Explain the relationship/)).toContainText(
    "Unknown",
  );
  await expect(badge(page, /^Identify a kigo/)).toHaveCount(0);
  await capture(page, "partial-mastery-boox");
  phase = 2;
  await button(page, "Retry mastery").click();
  await expect(badge(page, /^Identify a kigo/)).toContainText(
    "Acquired · demonstrated",
  );
  expect(
    api.reads
      .filter((u) => u.pathname === batchPath)
      .map((u) => u.searchParams.get("ids")!.split(",").length),
  ).toEqual([5, 5, 1]);
});

test("criteria and paginated evidence explain an estimate without per-observation reads", async ({
  page,
  context,
}) => {
  const api = await installAtlasApi(context, { evidence: 22 });
  await page.goto(skill(S.identify));
  await expect(page.getByText(/Point to the season word/)).toBeVisible();
  await expect(page.getByText(/Prerequisites never block/)).toBeVisible();
  await expect(button(page, "Edit estimate")).toBeEnabled();
  await expect(button(page, "Find supporting evidence")).toBeVisible();
  await expect(history(page).getByText(EVIDENCE)).toHaveCount(0);
  await button(page, "Show observation history").click();
  await expect(history(page).getByRole("listitem")).toHaveCount(5);
  await expect(history(page).getByText(EVIDENCE)).toHaveCount(0);
  await expect(current(page).getByText(EVIDENCE)).toHaveCount(0);
  await button(page, "Load more observations").click();
  await expect(history(page).getByRole("listitem")).toHaveCount(22);
  await expect(history(page).getByText(EVIDENCE)).toHaveCount(0);
  await expect(history(page).getByText(/rationale shown above/i)).toBeVisible();
  await expect(current(page).getByText(EVIDENCE)).toBeVisible();
  expect(
    api.reads
      .filter((u) => u.pathname.startsWith(`${batchPath}/`))
      .map((u) => u.pathname),
  ).toEqual([
    `${batchPath}/${S.identify}`,
    `${batchPath}/${S.identify}/observations`,
    `${batchPath}/${S.identify}/observations`,
  ]);
});

test("correction and withdrawal refresh authority and retain demonstration history", async ({
  page,
  context,
}) => {
  const api = await installAtlasApi(context);
  await page.setViewportSize(BOOX);
  await page.goto(skill(S.identify));
  const estimateLabel = current(page).getByTestId("mastery-state");
  await expect(estimateLabel).toContainText("Acquired · demonstrated");
  await button(page, "Edit estimate").click();
  await expect(
    page.getByRole("combobox", { name: "Estimate", exact: true }),
  ).toHaveValue("");
  await page
    .getByRole("combobox", { name: "Estimate", exact: true })
    .selectOption({ label: "Partial" });
  await page
    .getByLabel("Correction note")
    .fill("I can identify it but cannot yet explain its effect.");
  await button(page, "Save").click();
  await expect(
    page.getByRole("combobox", { name: "Estimate", exact: true }),
  ).toHaveCount(0);
  await expect(estimateLabel).toContainText("Partial · declared");
  await button(page, "Show observation history").click();
  await expect(history(page).getByText(EVIDENCE)).toBeVisible();
  await capture(page, "correction-boox");
  await button(page, "Edit estimate").click();
  await button(page, "Withdraw estimate").click();
  await button(page, "Confirm withdrawal").click();
  await expect(
    page.getByRole("combobox", { name: "Estimate", exact: true }),
  ).toHaveCount(0);
  await expect(estimateLabel).toHaveText("Unknown");
  await expect(history(page).getByText(EVIDENCE)).toBeVisible();
  await expect(
    page.getByText("Estimate withdrawn. Evidence remains in the history."),
  ).toBeVisible();
  expect(
    api.writes.map(({ estimate, expectedRevision }) => [
      estimate,
      expectedRevision,
    ]),
  ).toEqual([
    ["partial", 3],
    ["unknown", 4],
  ]);
  await capture(page, "withdrawal-boox");
});

test("stale revision asks again; malformed receipt is replayed with the same operation", async ({
  page,
  context,
}) => {
  const api = await installAtlasApi(context);
  await page.goto(skill(S.identify));
  const estimateLabel = current(page).getByTestId("mastery-state");
  await expect(estimateLabel).toContainText("Acquired · demonstrated");
  api.projections.set(
    S.identify,
    estimate(S.identify, "partial", "inferred", 4),
  );
  await button(page, "Edit estimate").click();
  await page
    .getByRole("combobox", { name: "Estimate", exact: true })
    .selectOption({ label: "Not acquired" });
  await button(page, "Save").click();
  await expect(page.getByText(/review the refreshed estimate/i)).toBeVisible();
  await expect(
    page.getByRole("combobox", { name: "Estimate", exact: true }),
  ).toHaveCount(0);
  await expect(estimateLabel).toContainText("Partial · inferred");
  expect(api.writes).toHaveLength(1);
  const { promise: gate, resolve: release } = Promise.withResolvers<void>();
  let intercepted = false;
  api.intercept = async (url, next, method) => {
    if (
      method !== "POST" ||
      !url.pathname.endsWith("/corrections") ||
      intercepted
    )
      return next();
    intercepted = true;
    next(); // The server committed; the transport response does not prove it.
    await gate;
    return ok({ mastery: { state: "unknown-from-proxy" } });
  };
  await button(page, "Edit estimate").click();
  await page
    .getByRole("combobox", { name: "Estimate", exact: true })
    .selectOption({ label: "Not acquired" });
  await page.getByLabel("Correction note").fill("確信がありません");
  await button(page, "Save").click();
  await expect(
    page.getByText("Saving correction…", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("combobox", { name: "Estimate", exact: true }),
  ).toHaveCount(0);
  await expect(estimateLabel).toContainText("Partial · inferred");
  release();
  await expect(page.getByTestId("correction-ambiguous")).toBeVisible();
  await expect(button(page, "Retry correction")).toBeVisible();
  await button(page, "Retry correction").click();
  await expect(estimateLabel).toContainText("Not acquired · declared");
  expect(api.writes).toHaveLength(3);
  expect(api.writes[1]).toMatchObject({
    expectedRevision: 4,
    note: "確信がありません",
  });
  expect(api.writes[1]!.idempotencyKey).not.toBe(api.writes[0]!.idempotencyKey);
  expect(api.writes[2]).toEqual(api.writes[1]);
  expect(
    api.ledger.get(S.identify)?.filter((item) => item.seq === 5),
  ).toHaveLength(1);
});

test("loading, stale, unauthorized and offline are distinct", async ({
  page,
  context,
}) => {
  const api = await installAtlasApi(context);
  await page.setViewportSize(BOOX);
  const wait = Promise.withResolvers<void>();
  api.intercept = async (url, next) => {
    if (url.pathname === "/api/graph/domains") await wait.promise;
    return next();
  };
  await page.goto(root);
  await expect(page.getByText("Loading domains…")).toBeVisible();
  await expect(page.getByText(/^No domains yet/)).toHaveCount(0);
  await capture(page, "loading-boox");
  wait.resolve();
  await expect(lookup(page, /^Physics/)).toBeVisible();
  api.intercept = (url, next) =>
    url.pathname === "/api/graph/domains"
      ? rejected(503, "UNAVAILABLE")
      : next();
  await button(page, "Refresh page").click();
  await expect(page.getByText(/last loaded data \(stale\)/)).toBeVisible();
  await expect(lookup(page, /^Physics/)).toBeVisible();
  await capture(page, "stale-boox");
  api.intercept = (url, next) =>
    url.pathname === "/api/graph/domains"
      ? rejected(401, "UNAUTHENTICATED")
      : next();
  await button(page, "Retry domains").click();
  await expect(
    page.getByText(/sign-in could not be verified for domains/i),
  ).toBeVisible();
  await capture(page, "unauthorized-boox");
  await page.goto(concept(ids(2, 999999)));
  await expect(page.getByText("Not available: concept.")).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`${ids(2, 999999)}$`));
  const reads = graphReads(api.reads).length;
  await context.setOffline(true);
  await expect(heading(page, "Unavailable offline")).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Open Library", exact: true }),
  ).toBeVisible();
  await expect(lookup(page, /^Physics/)).toHaveCount(0);
  expect(graphReads(api.reads)).toHaveLength(reads);
  await capture(page, "offline-boox");
});

test("going back to the Atlas shows cached domains while fresh domains load", async ({
  page,
  context,
}) => {
  const api = await installAtlasApi(context);
  await page.goto(root);
  await lookup(page, /^Physics/).click();
  await expect(heading(page, "Physics")).toBeVisible();

  api.roots = api.roots.map((entry) =>
    entry.id === D.physics ? { ...entry, name: "Updated physics" } : entry,
  );
  const update = Promise.withResolvers<void>();
  api.intercept = async (url, next) => {
    if (url.pathname === "/api/graph/domains") await update.promise;
    return next();
  };

  try {
    const requested = page.waitForRequest(
      (request) => new URL(request.url()).pathname === "/api/graph/domains",
    );
    await page.goBack();
    await requested;
    await expect(lookup(page, /^Physics/)).toBeVisible();
    await expect(page.getByText("Loading domains…")).toHaveCount(0);
  } finally {
    update.resolve();
  }
  await expect(lookup(page, /^Updated physics/)).toBeVisible();
  await expect(lookup(page, /^Physics/)).toHaveCount(0);
});

test("Atlas Back shows cached rows while loading, then replaces the stale tail", async ({
  page,
  context,
}) => {
  const api = await installAtlasApi(context, { rootCount: 25 });
  await page.goto(root);
  await expect(lookup(page, /^Physics/)).toBeVisible();
  await button(page, "Load more domains").click();
  await expect(lookup(page, /^Mapped context 020/)).toBeVisible();
  const continuationsBefore = api.reads.filter(
    (url) =>
      url.pathname === "/api/graph/domains" && url.searchParams.has("after"),
  ).length;
  expect(continuationsBefore).toBe(1);

  await lookup(page, /^Physics/).click();
  await expect(heading(page, "Physics")).toBeVisible();
  api.roots = api.roots.map((entry) =>
    entry.id === D.physics ? { ...entry, name: "Updated physics" } : entry,
  );
  const rootGate = Promise.withResolvers<void>();
  const rootStarted = Promise.withResolvers<void>();
  api.intercept = async (url, next) => {
    if (
      url.pathname === "/api/graph/domains" &&
      !url.searchParams.has("after")
    ) {
      rootStarted.resolve();
      await rootGate.promise;
    }
    return next();
  };

  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement)
      document.activeElement.blur();
  });
  try {
    const requested = page.waitForRequest((request) => {
      const url = new URL(request.url());
      return (
        url.pathname === "/api/graph/domains" && !url.searchParams.has("after")
      );
    });
    await page.goBack();
    await requested;
    await rootStarted.promise;
    await expect(lookup(page, /^Mapped context 020/)).toBeVisible();
    await expect(
      page.getByText("Refreshing domains…", { exact: true }),
    ).toHaveCount(0);
    expect(
      api.reads.filter(
        (url) =>
          url.pathname === "/api/graph/domains" &&
          url.searchParams.has("after"),
      ),
    ).toHaveLength(continuationsBefore);
  } finally {
    rootGate.resolve();
  }

  await expect(lookup(page, /^Updated physics/)).toBeVisible();
  await expect(lookup(page, /^Physics/)).toHaveCount(0);
  await expect(lookup(page, /^Mapped context 020/)).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.tagName ?? ""))
    .toBe("H2");
  expect(
    api.reads.filter(
      (url) =>
        url.pathname === "/api/graph/domains" && url.searchParams.has("after"),
    ),
  ).toHaveLength(continuationsBefore);
});

test("cross-tab logout purges warmed account data before delayed verification of the next account", async ({
  page,
  context,
}) => {
  const api = await installAtlasApi(context);
  await page.goto(root);
  await expect(lookup(page, /^Physics/)).toBeVisible();

  const logoutTab = await context.newPage();
  await logoutTab.goto(root);
  await expect(button(logoutTab, "Sign out")).toBeVisible();
  api.intercept = (url, next) =>
    url.pathname === "/api/auth/sign-out" ? ok({ success: true }) : next();
  await button(logoutTab, "Sign out").click();
  await expect(button(logoutTab, "Sign in")).toBeVisible();
  await expect(button(page, "Sign in")).toBeVisible();
  await expect(lookup(page, /^Physics/)).toHaveCount(0);
  expect(
    await page.evaluate(() =>
      window.localStorage.getItem("lemma:local-logout:v1"),
    ),
  ).toBe("1");

  api.owner = "avery";
  const verification = Promise.withResolvers<void>();
  const releaseVerification = Promise.withResolvers<void>();
  api.intercept = async (url, next) => {
    if (url.pathname !== "/api/me") return next();
    const response = next();
    verification.resolve();
    await releaseVerification.promise;
    return response;
  };
  const domainReadsBeforeVerification = api.reads.filter(
    (url) => url.pathname === "/api/graph/domains",
  ).length;
  try {
    await logoutTab.evaluate(() =>
      window.localStorage.removeItem("lemma:local-logout:v1"),
    );
    await verification.promise;
    await expect(button(page, "Sign in")).toBeVisible();
    await expect(lookup(page, /^Physics/)).toHaveCount(0);
    expect(
      api.reads.filter((url) => url.pathname === "/api/graph/domains"),
    ).toHaveLength(domainReadsBeforeVerification);
  } finally {
    releaseVerification.resolve();
  }

  await expect(page.getByText("Avery", { exact: true })).toBeVisible();
  await expect(lookup(page, /^Avery’s geometry notebook/)).toBeVisible();
  await expect(lookup(page, /^Physics/)).toHaveCount(0);
  await logoutTab.close();
});

test("automatic Atlas revalidation keeps cached rows quiet", async ({
  page,
  context,
}) => {
  const api = await installAtlasApi(context);
  await page.goto(root);
  await expect(lookup(page, /^Physics/)).toBeVisible();
  await expect(button(page, "Refresh page")).toHaveAttribute(
    "aria-disabled",
    "false",
  );

  api.roots = api.roots.map((entry) =>
    entry.id === D.physics ? { ...entry, name: "Updated physics" } : entry,
  );
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  api.intercept = async (url, next) => {
    if (
      url.pathname === "/api/graph/domains" &&
      !url.searchParams.has("after")
    ) {
      started.resolve();
      await gate.promise;
    }
    return next();
  };

  try {
    await page.evaluate(() => window.dispatchEvent(new Event("pageshow")));
    await started.promise;
    await expect(lookup(page, /^Physics/)).toBeVisible();
    await expect(
      page.getByText("Refreshing domains…", { exact: true }),
    ).toHaveCount(0);
  } finally {
    gate.resolve();
  }
  await expect(lookup(page, /^Updated physics/)).toBeVisible();
});

test("automatic cached detail revalidation stays quiet and keeps named retry", async ({
  page,
  context,
}) => {
  const api = await installAtlasApi(context);
  await page.goto(domain(D.physics));
  await expect(heading(page, "Physics")).toBeVisible();
  await expect(button(page, "Refresh page")).toHaveAttribute(
    "aria-disabled",
    "false",
  );

  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  api.intercept = async (url, next) => {
    if (url.pathname === `/api/graph/domains/${D.physics}`) {
      started.resolve();
      await gate.promise;
    }
    return next();
  };

  try {
    await page.evaluate(() => window.dispatchEvent(new Event("pageshow")));
    await started.promise;
    await expect(heading(page, "Physics")).toBeVisible();
    await expect(
      page.getByText("Refreshing domain…", { exact: true }),
    ).toHaveCount(0);
  } finally {
    gate.resolve();
  }

  await expect(button(page, "Refresh page")).toHaveAttribute(
    "aria-disabled",
    "false",
  );
  api.intercept = (url, next) =>
    url.pathname === `/api/graph/domains/${D.physics}`
      ? rejected(503, "UNAVAILABLE")
      : next();
  await button(page, "Refresh page").click();
  await expect(
    page.getByText(
      "Could not load domain. Showing the last loaded data (stale).",
      { exact: true },
    ),
  ).toBeVisible();
  await expect(button(page, "Retry domain")).toBeVisible();

  api.intercept = undefined;
  await button(page, "Retry domain").click();
  await expect(button(page, "Retry domain")).toHaveCount(0);
  await expect(heading(page, "Physics")).toBeVisible();
});

test("cached immutable lazy chunk wins over an HTML SPA fallback", async ({
  page,
  context,
}) => {
  await installAtlasApi(context);
  await page.goto("/#/diagnose");
  await expect(heading(page, "New diagnostic")).toBeVisible();
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload();
  await expect(heading(page, "New diagnostic")).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const shell = await caches.open("lemma-shell-v2");
        return (await shell.keys()).some((request) =>
          /\/assets\/DiagnosticPage-.+\.js$/.test(
            new URL(request.url).pathname,
          ),
        );
      }),
    )
    .toBe(true);

  await expect
    .poll(() =>
      page.evaluate(() => Boolean(navigator.serviceWorker.controller)),
    )
    .toBe(true);

  let fallbackRequests = 0;
  await context.route("**/assets/DiagnosticPage-*.js", async (route) => {
    fallbackRequests += 1;
    await route.fulfill({
      status: 200,
      contentType: "text/html",
      body: "<!doctype html><html><body>SPA fallback</body></html>",
    });
  });
  const oldTab = await context.newPage();
  await oldTab.goto("/");
  await oldTab.evaluate(() => navigator.serviceWorker.ready);
  await oldTab.reload();
  await expect
    .poll(() =>
      oldTab.evaluate(() => Boolean(navigator.serviceWorker.controller)),
    )
    .toBe(true);

  await oldTab.goto("/#/diagnose");
  await expect(heading(oldTab, "New diagnostic")).toBeVisible();
  expect(fallbackRequests).toBe(0);
  await oldTab.close();
});

test("failed lazy route chunk offers a reload path and loads after the asset returns", async ({
  browser,
  baseURL,
}) => {
  const context = await browser.newContext({
    baseURL: baseURL!,
    serviceWorkers: "block",
  });
  const page = await context.newPage();
  try {
    await installAtlasApi(context);
    let failedRequests = 0;
    let recoveredRequests = 0;
    let assetAvailable = false;
    await context.route("**/assets/DiagnosticPage-*.js", async (route) => {
      if (!assetAvailable) {
        failedRequests += 1;
        await route.fulfill({
          status: 200,
          contentType: "text/html",
          body: "<!doctype html><html><body>SPA fallback</body></html>",
        });
        return;
      }
      recoveredRequests += 1;
      await route.continue();
    });

    await page.goto("/#/diagnose");
    await expect(button(page, "Reload app")).toBeVisible();
    expect(failedRequests).toBe(1);
    assetAvailable = true;
    await button(page, "Reload app").click();
    await expect(heading(page, "New diagnostic")).toBeVisible();
    expect(recoveredRequests).toBe(1);
  } finally {
    await context.close();
  }
});

test("rapid route and search changes discard delayed responses", async ({
  page,
  context,
}) => {
  const api = await installAtlasApi(context);
  const stale = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const settled = Promise.withResolvers<void>();
  let first = true;
  api.intercept = async (u, next) => {
    if (u.pathname !== `/api/graph/concepts/${C.kigo}` || !first) return next();
    first = false;
    const reply = next();
    started.resolve();
    await stale.promise;
    settled.resolve();
    const detail = reply.json;
    if (
      !detail ||
      typeof detail !== "object" ||
      !("concept" in detail) ||
      !detail.concept ||
      typeof detail.concept !== "object"
    ) {
      throw new Error("Missing synthetic concept detail");
    }
    return ok({
      ...detail,
      concept: { ...detail.concept, name: "A stale concept name" },
    });
  };
  await page.goto(concept(C.kigo));
  await started.promise;
  await page.goto(concept(C.space));
  await expect(heading(page, "余白")).toBeVisible();
  await page.goto(concept(C.kigo));
  await expect(heading(page, "季語")).toBeVisible();
  const received = page.waitForResponse((response) =>
    response.url().endsWith(`/concepts/${C.kigo}`),
  );
  stale.resolve();
  await settled.promise;
  await received;
  await expect(heading(page, "季語")).toBeVisible();
  await expect(heading(page, "A stale concept name")).toHaveCount(0);
  const searchGate = Promise.withResolvers<void>();
  api.intercept = async (u, next) => {
    if (u.searchParams.get("q") === "conjugate") await searchGate.promise;
    return next();
  };
  await page.goto(root);
  const old = page.waitForRequest(
    (req) => new URL(req.url()).searchParams.get("q") === "conjugate",
  );
  await search(page, "conjugate");
  await old;
  await search(page, "season");
  await expect(lookup(page, /^季語/)).toBeVisible();
  searchGate.resolve();
  await expect(lookup(page, /^Conjugate 動詞/)).toHaveCount(0);
});

test("account switch and revocation fence deferred private data in the same page", async ({
  page,
  context,
}) => {
  const api = await installAtlasApi(context);
  const stale = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let first = true;
  api.intercept = async (url, next) => {
    if (url.pathname !== "/api/graph/domains" || !first) return next();
    first = false;
    const prior = next();
    started.resolve();
    await stale.promise;
    return prior;
  };
  await page.goto(root);
  await started.promise;
  await expect(page.getByText("Sam", { exact: true })).toBeVisible();
  api.owner = "avery";
  await page.evaluate(() => window.dispatchEvent(new Event("pageshow")));
  await expect(page.getByText("Avery", { exact: true })).toBeVisible();
  await expect(lookup(page, /^Avery’s geometry notebook/)).toBeVisible();
  const old = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/graph/domains",
  );
  stale.resolve();
  await old;
  await expect(lookup(page, /^近代日本文学/)).toHaveCount(0);
  api.revoked = true;
  await page.evaluate(() => window.dispatchEvent(new Event("pageshow")));
  await expect(button(page, "Sign in")).toBeVisible();
  await expect(lookup(page, /^Avery’s geometry notebook/)).toHaveCount(0);
  await expect(page).toHaveURL(/#\/atlas$/);
});

test("initial request budgets hold across small and high-fanout concepts", async ({
  browser,
  baseURL,
}) => {
  for (const size of [5, FANOUT]) {
    const context = await browser.newContext({ baseURL: baseURL! });
    try {
      const api = await installAtlasApi(context, { size });
      const page = await context.newPage();
      await page.goto(concept(C.verbs));
      if (size === FANOUT) {
        await page
          .locator("details.atlas-depth summary")
          .filter({ hasText: /^Foundational$/ })
          .click();
      }
      await expect(badge(page, /^Conjugate 動詞 001/)).toHaveText("Unknown");
      const reads = graphReads(api.reads);
      expect(reads.map((u) => u.pathname).sort()).toEqual(
        [
          `/api/graph/concepts/${C.verbs}`,
          `/api/graph/neighbors/concept_associations/${C.verbs}`,
          `/api/graph/neighbors/concept_domains/${C.verbs}`,
          `/api/graph/neighbors/concept_skills/${C.verbs}`,
          batchPath,
        ].sort(),
      );
      expect(
        reads
          .find((u) => u.pathname === batchPath)
          ?.searchParams.get("ids")
          ?.split(","),
      ).toHaveLength(Math.min(size, 20));
      expect(
        reads
          .filter((u) => u.pathname.includes("/neighbors/"))
          .map((u) => u.searchParams.get("limit")),
      ).toEqual(["20", "20", "20"]);
    } finally {
      await context.close();
    }
  }
});

test("narrow and reduced-height viewports keep long labels and controls reachable", async ({
  page,
  context,
}) => {
  const api = await installAtlasApi(context, { evidence: 25 });
  api.projections.set(
    S.synthesize,
    estimate(S.synthesize, "partial", "declared", 1),
  );
  await page.setViewportSize({ width: 320, height: 510 });
  await page.goto(`${skill(S.synthesize)}?concept=${C.space}&domain=${D.arts}`);
  await expect(
    breadcrumbs(page).getByRole("link", {
      name: "Music & visual arts",
      exact: true,
    }),
  ).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    320,
  );
  await capture(page, "skill-narrow");
  await button(page, "Edit estimate").click();
  const withdraw = button(page, "Withdraw estimate");
  await expect(withdraw).toBeEnabled();
  await withdraw.focus();
  await expect(withdraw).toBeInViewport();
  await withdraw.press("Enter");
  const confirm = button(page, "Confirm withdrawal");
  await confirm.focus();
  await expect(confirm).toBeInViewport();
  await capture(page, "correction-narrow");
  await button(page, "Cancel").click();
  expect(api.writes).toHaveLength(0);
  await page.setViewportSize({ width: 992, height: 510 });
  await page.goto(skill(S.identify));
  await button(page, "Show observation history").click();
  const more = button(page, "Load more observations");
  await more.focus();
  await expect(more).toBeInViewport();
  await capture(page, "history-short");
});
test("section jump keeps URLs; Back restores focus to the section heading without continuing", async ({
  page,
  context,
}) => {
  const api = await installAtlasApi(context);
  const resumed = Promise.withResolvers<void>();
  const domainsPath = `/api/graph/neighbors/concept_domains/${C.verbs}`;
  let returning = false;
  api.intercept = async (url, next) => {
    if (returning && url.pathname === domainsPath) {
      await resumed.promise;
    }
    return next();
  };
  await page.setViewportSize(DESKTOP);
  await page.goto(concept(C.verbs));
  await expect(heading(page, "動詞の活用")).toBeVisible();
  const onThisPage = page.getByRole("navigation", { name: "On this page" });
  await onThisPage.getByRole("button", { name: "Skills" }).click();
  await expect(heading(page, "Skills")).toBeFocused();
  await expect(page).toHaveURL(new RegExp(`${C.verbs}$`));
  await onThisPage.getByRole("button", { name: "Domains" }).click();
  await expect(heading(page, "Domains")).toBeFocused();
  const cursorsBefore = api.reads.filter((url) =>
    url.searchParams.has("after"),
  ).length;
  const domainsReadsBefore = api.reads.filter(
    ({ pathname }) => pathname === domainsPath,
  ).length;
  async function visitDomain() {
    await lookup(page, /^Linguistics & languages/).click();
    await expect(page).toHaveURL(new RegExp(`/domains/${D.language}$`));
    // A changed hash does not mean React has observed the new route yet.
    await expect(heading(page, "Linguistics & languages")).toBeVisible();
  }
  await visitDomain();
  returning = true;
  await page.goBack();
  try {
    await expect
      .poll(
        () =>
          api.reads.filter(({ pathname }) => pathname === domainsPath).length,
      )
      .toBe(domainsReadsBefore + 1);
    await expect(page.getByText("Loading domains…")).not.toBeVisible();
    await expect(heading(page, "Domains")).not.toBeFocused();
    await expect(lookup(page, /^Linguistics & languages/)).toBeVisible();
    await expect(
      page.getByRole("region", { name: "Domains" }).getByRole("link"),
    ).toHaveCount(20);
    expect(
      api.reads.filter((url) => url.searchParams.has("after")),
    ).toHaveLength(cursorsBefore);
  } finally {
    resumed.resolve();
  }
  await expect(heading(page, "Domains")).toBeFocused();
  await expect(heading(page, "Domains")).toBeInViewport();
  await expect(
    page.getByRole("region", { name: "Domains" }).getByRole("link"),
  ).toHaveCount(20);
  returning = false;
  await visitDomain();
  await page.goBack();
  await expect(heading(page, "Domains")).toBeFocused();
  await expect(heading(page, "Domains")).toBeInViewport();
  expect(api.reads.filter((url) => url.searchParams.has("after"))).toHaveLength(
    cursorsBefore,
  );
  await page.goto(skill(S.identify));
  await page
    .getByRole("navigation", { name: "On this page" })
    .getByRole("button", { name: "Evidence history" })
    .click();
  await expect(heading(page, "Evidence history")).toBeFocused();
  await expect(page).toHaveURL(new RegExp(`${S.identify}$`));
});

test("high-fanout depth groups disclose natively without counts; small concepts stay open", async ({
  page,
  context,
}) => {
  const api = await installAtlasApi(context);
  await page.goto(concept(C.verbs));
  const groups = page.locator("details.atlas-depth");
  await expect(groups).toHaveCount(3);
  await expect(groups.locator("summary")).toHaveText([
    "Foundational",
    "Intermediate",
    "Advanced",
  ]);
  await expect(
    page.getByText("More skills available.", { exact: true }),
  ).toBeVisible();
  await expect(page.locator("details.atlas-depth[open]")).toHaveCount(0);
  const reads = graphReads(api.reads).length;
  const openGroup = async (name: string, links: number) => {
    await groups.filter({ hasText: name }).locator("summary").click();
    await expect(groups.filter({ hasText: name })).toHaveAttribute("open", "");
    await expect(
      groups.filter({ hasText: name }).getByRole("link"),
    ).toHaveCount(links);
  };
  await openGroup("Intermediate", 7);
  await openGroup("Advanced", 6);
  await openGroup("Foundational", 7);
  expect(graphReads(api.reads)).toHaveLength(reads);
  await page.goto(concept(C.kigo));
  await expect(page.locator("details.atlas-depth")).toHaveCount(3);
  await expect(page.locator("details.atlas-depth[open]")).toHaveCount(3);
  await expect(page.locator("details.atlas-depth summary")).toHaveText([
    "Foundational",
    "Intermediate",
    "Advanced",
  ]);
});

test("search drafts stay local; submitted searches show descriptions and one read per kind", async ({
  page,
  context,
}) => {
  const api = await installAtlasApi(context);
  await page.goto(root);
  await expect(lookup(page, /^Physics/)).toBeVisible();
  const initialReads = api.reads.length;
  const searchReads = () =>
    api.reads.filter(({ pathname }) => pathname === "/api/graph/search");
  const box = page.getByRole("searchbox", { name: "Search Atlas" });
  await box.fill("light");
  await expect.poll(() => searchReads().length, { timeout: 1_500 }).toBe(0);
  await button(page, "Search").click();
  const submitted = page.getByText(/^Results for/);
  await expect(submitted).toHaveText("Results for “light”");
  await expect(lookup(page, /^Physics/)).toBeVisible();
  await expect(
    page.getByText(/^Light, waves and the material world\.$/),
  ).toBeVisible();
  await expect(lookup(page, /^Refraction/)).toBeVisible();
  await expect(
    page.getByText(
      /^A change in direction when light enters a different medium\.$/,
    ),
  ).toBeVisible();
  await expect(lookup(page, /^Explain why a pencil/)).toBeVisible();
  await expect(
    page.getByText(/^Foundational · Criterion: Distinguish the path of light/),
  ).toBeVisible();
  expect(searchReads()).toHaveLength(3);
  expect(searchReads().map((url) => url.searchParams.get("kind"))).toEqual(
    expect.arrayContaining(["domain", "concept", "skill"]),
  );
  await box.fill("season");
  await expect(submitted).toHaveText("Results for “light”");
  expect(searchReads()).toHaveLength(3);
  await button(page, "Search").click();
  await expect(submitted).toHaveText("Results for “season”");
  await expect(lookup(page, /^季語/)).toBeVisible();
  await expect(
    lookup(page, /^Identify a kigo/).getByText(
      /^Foundational · Criterion: Point to the season word/,
    ),
  ).toBeVisible();
  await expect(
    lookup(page, /^Compare season words/).getByText(
      /^Intermediate · Criterion: Explain one difference/,
    ),
  ).toBeVisible();
  await expect(
    lookup(page, /^Compose a haiku/).getByText(
      /^Advanced · Criterion: Write a haiku/,
    ),
  ).toBeVisible();
  expect(searchReads()).toHaveLength(6);
  expect(
    graphReads(api.reads.slice(initialReads)).every(
      ({ pathname }) => pathname === "/api/graph/search",
    ),
  ).toBe(true);

  await page.setViewportSize({ width: 320, height: 510 });
  const longCriterion =
    "Demonstrate full command of the technique across varied unseen contexts without hints, explaining each step and boundary condition clearly in your own words. ".repeat(
      2,
    );
  api.intercept = (url, next) => {
    if (
      url.pathname === "/api/graph/search" &&
      url.searchParams.get("kind") === "skill" &&
      url.searchParams.get("q") === "long"
    ) {
      return ok({
        candidates: [
          {
            kind: "skill",
            match: "contains",
            skill: {
              id: S.refract,
              capability: "Long criterion skill",
              criterion: longCriterion,
              depth: "advanced",
              lifecycle: "active",
              createdAt: "2026-12-10T10:00:00.000Z",
              updatedAt: "2026-12-10T10:00:00.000Z",
            },
          },
        ],
        nextAfter: null,
      });
    }
    return next();
  };
  await search(page, "long");
  await expect(
    lookup(page, /^Long criterion skill/).getByText(/^Advanced · Criterion: /),
  ).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    320,
  );
  const clamped = await lookup(page, /^Long criterion skill/)
    .locator("small")
    .evaluate((el) => {
      const style = getComputedStyle(el);
      return {
        lineClamp: style.webkitLineClamp,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      };
    });
  expect(clamped.lineClamp).toBe("2");
  expect(clamped.scrollHeight).toBeGreaterThan(clamped.clientHeight);
  expect(searchReads()).toHaveLength(9);
});

test("one Refresh page restarts the page; failed sections retry only themselves", async ({
  page,
  context,
}) => {
  const api = await installAtlasApi(context);
  let failed = false;
  api.intercept = (url, next) => {
    if (
      url.pathname ===
        `/api/graph/neighbors/skill_prerequisites/${S.synthesize}` &&
      !failed
    ) {
      failed = true;
      return rejected(503, "UNAVAILABLE");
    }
    return next();
  };
  await page.goto(skill(S.synthesize));
  await expect(page.getByRole("button", { name: "Refresh page" })).toHaveCount(
    1,
  );
  await expect(page.getByText(/Could not load prerequisites/)).toBeVisible();
  await expect(button(page, "Retry prerequisites")).toBeVisible();
  await expect(lookup(page, /^余白/)).toBeVisible();
  const prereqs = () =>
    api.reads.filter((url) =>
      url.pathname.endsWith(`/neighbors/skill_prerequisites/${S.synthesize}`),
    );
  const related = () =>
    api.reads.filter((url) =>
      url.pathname.endsWith(`/neighbors/skill_concepts/${S.synthesize}`),
    );
  await button(page, "Retry prerequisites").click();
  await expect(prereqs()).toHaveLength(2);
  expect(related()).toHaveLength(1);
  await button(page, "Refresh page").click();
  await expect.poll(prereqs).toHaveLength(3);
  await expect.poll(related).toHaveLength(2);
  await expect(lookup(page, /^余白/)).toBeVisible();
});

test("Refresh page revalidates breadcrumbs for removed membership, renamed parent, and transient failure", async ({
  page,
  context,
}) => {
  const api = await installAtlasApi(context);
  let literatureName = "近代日本文学";
  let kigoName = "季語";
  let hasDomainConcept = true;
  let hasConceptSkill = true;
  let failMembership = false;

  api.intercept = (url, next) => {
    if (url.pathname === "/api/graph/membership") {
      if (failMembership) return rejected(503, "UNAVAILABLE");
      const kind = url.searchParams.get("kind");
      if (kind === "domain_concept")
        return ok({ kind, exists: hasDomainConcept });
      if (kind === "concept_skill")
        return ok({ kind, exists: hasConceptSkill });
    }
    const reply = next();
    if (
      url.pathname === `/api/graph/domains/${D.verse}` &&
      reply.status === 200 &&
      reply.json &&
      typeof reply.json === "object"
    ) {
      const detail = reply.json as { parent: { name: string } | null };
      if (detail.parent) {
        return ok({
          ...detail,
          parent: { ...detail.parent, name: literatureName },
        });
      }
    }
    if (
      url.pathname === `/api/graph/domains/${D.literature}` &&
      reply.status === 200 &&
      reply.json &&
      typeof reply.json === "object"
    ) {
      const detail = reply.json as { domain: { name: string } };
      return ok({
        ...detail,
        domain: { ...detail.domain, name: literatureName },
      });
    }
    if (
      url.pathname === `/api/graph/concepts/${C.kigo}` &&
      reply.status === 200 &&
      reply.json &&
      typeof reply.json === "object"
    ) {
      const detail = reply.json as { concept: { name: string } };
      return ok({
        ...detail,
        concept: { ...detail.concept, name: kigoName },
      });
    }
    return reply;
  };

  // Domain parent rename revalidates via Refresh page.
  await page.goto(`${domain(D.verse)}?domain=${D.literature}`);
  await expect(
    breadcrumbs(page).getByRole("link", { name: "近代日本文学", exact: true }),
  ).toBeVisible();
  literatureName = "Modern Japanese Literature";
  await button(page, "Refresh page").click();
  await expect(
    breadcrumbs(page).getByRole("link", {
      name: "Modern Japanese Literature",
      exact: true,
    }),
  ).toBeVisible();

  // Skill context: transient failure preserves context and retries breadcrumbs only.
  literatureName = "近代日本文学";
  await page.goto(`${skill(S.translate)}?concept=${C.kigo}&domain=${D.verse}`);
  await expect(
    breadcrumbs(page).getByRole("link", { name: "俳句と短歌", exact: true }),
  ).toBeVisible();
  await expect(
    breadcrumbs(page).getByRole("link", { name: "季語", exact: true }),
  ).toBeVisible();

  const entriesBefore = await page.evaluate(() => window.history.length);
  failMembership = true;
  await button(page, "Refresh page").click();
  await expect(
    page.getByText(
      /Could not load breadcrumb context\. Showing the last loaded data \(stale\)\./,
    ),
  ).toBeVisible();
  await expect(page).toHaveURL(
    new RegExp(`${S.translate}\\?concept=${C.kigo}&domain=${D.verse}$`),
  );
  await expect(
    breadcrumbs(page).getByRole("link", { name: "季語", exact: true }),
  ).toBeVisible();

  failMembership = false;
  kigoName = "Season words (季語)";
  const skillReadsBeforeRetry = api.reads.filter(
    (u) => u.pathname === `/api/graph/skills/${S.translate}`,
  ).length;
  await button(page, "Retry breadcrumb context").click();
  await expect(
    breadcrumbs(page).getByRole("link", {
      name: "Season words (季語)",
      exact: true,
    }),
  ).toBeVisible();
  expect(
    api.reads.filter((u) => u.pathname === `/api/graph/skills/${S.translate}`),
  ).toHaveLength(skillReadsBeforeRetry);

  // Removed domain_concept strips only domain via replace-only normalization.
  hasDomainConcept = false;
  await button(page, "Refresh page").click();
  await expect(page).toHaveURL(
    new RegExp(`${S.translate}\\?concept=${C.kigo}$`),
  );
  expect(await page.evaluate(() => window.history.length)).toBe(entriesBefore);
  await expect(
    breadcrumbs(page).getByRole("link", { name: "俳句と短歌", exact: true }),
  ).toHaveCount(0);
  await expect(
    breadcrumbs(page).getByRole("link", {
      name: "Season words (季語)",
      exact: true,
    }),
  ).toBeVisible();
  expect(
    api.reads.filter((u) => u.pathname === `/api/graph/skills/${S.translate}`),
  ).toHaveLength(skillReadsBeforeRetry + 1);

  // Removed concept_skill strips concept without reading domain or concept labels.
  hasConceptSkill = false;
  const readsBeforeDrop = api.reads.length;
  await button(page, "Refresh page").click();
  await expect(page).toHaveURL(new RegExp(`${S.translate}$`));
  expect(await page.evaluate(() => window.history.length)).toBe(entriesBefore);
  await expect(breadcrumbs(page).getByRole("link")).toHaveCount(1);
  expect(
    api.reads
      .slice(readsBeforeDrop)
      .filter((u) => u.pathname === "/api/graph/membership"),
  ).toHaveLength(1);
  expect(
    api.reads
      .slice(readsBeforeDrop)
      .filter((u) => u.pathname === `/api/graph/concepts/${C.kigo}`),
  ).toHaveLength(0);
});

test("rapid Refresh page activations coalesce with pending status while independent retries stay scoped", async ({
  page,
  context,
}) => {
  const api = await installAtlasApi(context);
  await page.goto(skill(S.synthesize));
  await expect(
    heading(
      page,
      "Explain the relationship between 余白 and silence in a poem, a painting and a score",
    ),
  ).toBeVisible();
  await expect(button(page, "Refresh page")).toBeEnabled();

  const skillGate = Promise.withResolvers<void>();
  const depGate = Promise.withResolvers<void>();
  const prereqGate = Promise.withResolvers<void>();
  let holdNext = true;
  let failPrereqs = true;
  api.intercept = async (url, next) => {
    if (!holdNext) return next();
    if (url.pathname === `/api/graph/skills/${S.synthesize}`) {
      await skillGate.promise;
    } else if (
      url.pathname === `/api/graph/neighbors/skill_dependents/${S.synthesize}`
    ) {
      await depGate.promise;
    } else if (
      url.pathname ===
      `/api/graph/neighbors/skill_prerequisites/${S.synthesize}`
    ) {
      if (failPrereqs) return rejected(503, "UNAVAILABLE");
      await prereqGate.promise;
    }
    return next();
  };

  const refresh = button(page, "Refresh page");
  const skillReads = () =>
    api.reads.filter((u) => u.pathname === `/api/graph/skills/${S.synthesize}`)
      .length;
  const prereqReads = () =>
    api.reads.filter((u) =>
      u.pathname.endsWith(`/neighbors/skill_prerequisites/${S.synthesize}`),
    ).length;
  const beforeSkill = skillReads();
  const beforePrereq = prereqReads();

  // Synchronous double activation followed by forced/keyboard activations while held.
  await refresh.evaluate((el) => {
    (el as HTMLButtonElement).click();
    (el as HTMLButtonElement).click();
  });
  await expect(refresh).toBeDisabled();
  await expect(page.getByText("Refreshing skill…")).toBeVisible();
  await refresh.click({ force: true });
  await refresh.focus();
  await page.keyboard.press("Enter");

  await expect.poll(skillReads).toBe(beforeSkill + 1);
  await expect.poll(prereqReads).toBe(beforePrereq + 1);

  // Independent retry works while the rest of the refresh is still pending.
  await expect(button(page, "Retry prerequisites")).toBeVisible();
  failPrereqs = false;
  await button(page, "Retry prerequisites").click();
  await expect.poll(prereqReads).toBe(beforePrereq + 2);
  expect(skillReads()).toBe(beforeSkill + 1);
  await expect(refresh).toBeDisabled();

  skillGate.resolve();
  prereqGate.resolve();
  depGate.resolve();
  await expect(refresh).toBeEnabled();

  holdNext = false;
  await refresh.click();
  await expect.poll(skillReads).toBe(beforeSkill + 2);
});

test("degraded states link Home, Agent and the Library without horizontal overflow", async ({
  page,
  context,
}) => {
  const api = await installAtlasApi(context);
  api.roots = [];
  await page.setViewportSize({ width: 320, height: 510 });
  await page.goto(root);
  await expect(page.getByText(/^No domains yet/)).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Start on Home" }),
  ).toHaveAttribute("href", "#/");
  await expect(page.getByRole("link", { name: "Open Agent" })).toHaveAttribute(
    "href",
    "#/agent",
  );
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    320,
  );
  await page.goto(skill(S.identify));
  await expect(heading(page, "Identify a kigo in a haiku")).toBeVisible();
  await context.setOffline(true);
  await expect(heading(page, "Unavailable offline")).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Open Library", exact: true }),
  ).toHaveAttribute("href", "#/documents");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    320,
  );
});
