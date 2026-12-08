import { expect, test } from "@playwright/test";
import { scientificLesson } from "./fixtures/scientific-lesson";

const documentId = scientificLesson.id;

const meLearner = {
  id: "offline-user",
  name: "Learner",
  email: "offline@lemma.test",
  role: "learner",
};

function mockApi(context: import("@playwright/test").BrowserContext) {
  void context.route("**/api/me", (route) =>
    route.fulfill({ json: meLearner }),
  );
  void context.route(`**/api/documents/${documentId}`, (route) =>
    route.fulfill({ json: scientificLesson }),
  );
  void context.route("**/api/documents", (route) =>
    route.fulfill({ json: [scientificLesson] }),
  );
  void context.route("**/api/auth/sign-out", (route) =>
    route.fulfill({ json: { success: true } }),
  );
  void context.route("**/api/auth/sign-in/email", (route) =>
    route.fulfill({ json: { success: true } }),
  );
}

// Playwright route mocks fulfill even while the context is offline, so a
// realistic disconnect also unrouts the API mocks: requests then fail at the
// emulated network layer, as they would on a real disconnected device.
async function disconnect(context: import("@playwright/test").BrowserContext) {
  await context.setOffline(true);
  await context.unroute("**/api/me");
  await context.unroute(`**/api/documents/${documentId}`);
  await context.unroute("**/api/documents");
  await context.unroute("**/api/auth/sign-out");
  await context.unroute("**/api/auth/sign-in/email");
}

async function storageState(page: import("@playwright/test").Page) {
  return page.evaluate(async () => ({
    caches: (await caches.keys()).filter((key) =>
      key.startsWith("lemma-offline"),
    ),
    manifest: window.localStorage.getItem("lemma-offline:manifest:v1"),
    account: window.localStorage.getItem("lemma:last-account:v1"),
    localLogout: window.localStorage.getItem("lemma:local-logout:v1"),
  }));
}

test("downloaded lesson reopens offline and private cache clears on sign-out", async ({
  page,
  context,
}) => {
  mockApi(context);
  await page.goto(`/#/documents/${documentId}`);
  // Wait for the offline service worker to control the origin.
  await page.evaluate(() => navigator.serviceWorker.ready);

  const download = page.getByRole("button", { name: "Download for offline" });
  await expect(download).toBeEnabled();
  await download.click();
  await expect(
    page.getByRole("button", { name: "Downloaded for offline" }),
  ).toBeVisible();

  const cached = await page.evaluate(async (id) => {
    const cache = await caches.open("lemma-offline-v1");
    const keys = await cache.keys();
    return keys.some(
      (key) =>
        key.url.includes("/__lemma_offline__/offline-user/") &&
        key.url.endsWith(`/api/documents/${id}`),
    );
  }, documentId);
  expect(cached).toBe(true);

  // Disconnect, force-reload: the shell, the lesson and the math renderer
  // assets must all come from browser storage.
  await disconnect(context);
  await page.reload();
  await expect(
    page.getByRole("status").filter({ hasText: "Offline" }).first(),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "La conservation de l'énergie" }),
  ).toBeVisible();
  await expect(page.locator(".reader-page .math-display .katex")).toBeVisible();
  // The lesson came from the owner-scoped offline cache, not the network.
  await expect(
    page.getByRole("status").filter({ hasText: "downloaded copy" }).first(),
  ).toBeVisible();
  const counter = page
    .getByRole("navigation", { name: "Page navigation" })
    .locator("span");
  await expect(counter).toHaveText(/^Page 1 of \d+$/);
  await page.getByRole("button", { name: "Next page" }).click();
  await expect(counter).toHaveText(/^Page 2 of \d+$/);

  // Reconnect: re-register API mocks before going back online so the
  // revalidation request does not hit the real (unauthenticated) server,
  // then sign out: private cache and manifest must be cleared.
  mockApi(context);
  await context.setOffline(false);
  await expect(page.locator(".offline-flag")).toHaveCount(0);
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
  const remaining = await storageState(page);
  expect(remaining.caches).toEqual([]);
  expect(remaining.manifest).toBeNull();
  expect(remaining.account).toBeNull();
});

test("cold offline launch at / with Android UA reaches downloaded lessons", async ({
  browser,
}) => {
  const androidContext = await browser.newContext({
    userAgent: "Mozilla/5.0 (Linux; Android 12; BOOX Go 10.3) LEMMAApp/1.0",
    viewport: { width: 1404, height: 1872 },
  });
  mockApi(androidContext);
  const page = await androidContext.newPage();

  // Online cold launch at the root, then download the lesson.
  await page.goto("/");
  await page.evaluate(() => navigator.serviceWorker.ready);
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
  // The Android shell keeps compact navigation but drops header/footer.
  await expect(page.locator("html")).toHaveAttribute(
    "data-lemma-shell",
    "android",
  );
  await expect(page.getByRole("button", { name: "Library" })).toBeVisible();
  await page.goto(`/#/documents/${documentId}`);
  await page.getByRole("button", { name: "Download for offline" }).click();
  await expect(
    page.getByRole("button", { name: "Downloaded for offline" }),
  ).toBeVisible();

  // Cold offline launch from the root, as the Android app does.
  await disconnect(androidContext);
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "Downloaded lessons" }),
  ).toBeVisible();
  await expect(
    page.getByRole("status").filter({ hasText: "Offline" }).first(),
  ).toBeVisible();
  await page
    .getByRole("button", { name: /La conservation de l'énergie/ })
    .click();
  await expect(
    page.getByRole("heading", { name: "La conservation de l'énergie" }),
  ).toBeVisible();
  await expect(page.locator(".reader-page .math-display .katex")).toBeVisible();
  await expect(
    page.getByRole("status").filter({ hasText: "downloaded copy" }).first(),
  ).toBeVisible();
  await androidContext.close();
});

test("revoked session on reconnect clears private cache and shows sign-in", async ({
  page,
  context,
}) => {
  mockApi(context);
  await page.goto(`/#/documents/${documentId}`);
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.getByRole("button", { name: "Download for offline" }).click();
  await expect(
    page.getByRole("button", { name: "Downloaded for offline" }),
  ).toBeVisible();

  // Server-side revocation: /api/me now answers 401.
  await context.unroute("**/api/me");
  await context.route("**/api/me", (route) =>
    route.fulfill({ status: 401, json: { message: "revoked" } }),
  );
  // Reconnect/resume triggers revalidation.
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
  const state = await storageState(page);
  expect(state.caches).toEqual([]);
  expect(state.manifest).toBeNull();
  expect(state.account).toBeNull();
});

test("failed-network logout does not resurrect the account on cold offline start", async ({
  page,
  context,
}) => {
  mockApi(context);
  await page.goto("/");
  await page.evaluate(() => navigator.serviceWorker.ready);
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();

  // Go offline, then sign out: the server call fails, local cleanup must run.
  await disconnect(context);
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
  let state = await storageState(page);
  expect(state.account).toBeNull();
  expect(state.manifest).toBeNull();
  expect(state.localLogout).toBe("1");

  // Cold offline restart: the account must stay signed out.
  await page.reload();
  await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
  state = await storageState(page);
  expect(state.account).toBeNull();
  expect(state.caches).toEqual([]);
});

test("offline logout persists across online reconnect with a still-valid server cookie until voluntary sign-in", async ({
  page,
  context,
}) => {
  mockApi(context);
  await page.goto("/");
  await page.evaluate(() => navigator.serviceWorker.ready);
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();

  // Offline logout: server call fails, local logout marker is persisted.
  await disconnect(context);
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
  expect((await storageState(page)).localLogout).toBe("1");

  // Reconnect while the server session cookie is still valid: the explicit
  // local logout must win — no session resurrection.
  mockApi(context);
  await context.setOffline(false);
  await page.waitForTimeout(500);
  await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign out" })).toHaveCount(0);
  expect((await storageState(page)).account).toBeNull();

  // Voluntary sign-in lifts the local logout and restores the shell.
  await page.getByLabel("Email").fill("offline@lemma.test");
  await page.getByLabel("Password").fill("correct horse battery staple");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
  expect((await storageState(page)).localLogout).toBeNull();
  expect((await storageState(page)).account).toContain("offline-user");
});
