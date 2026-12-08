import { expect, test } from "@playwright/test";
import { scientificLesson } from "./fixtures/scientific-lesson";

const documentId = scientificLesson.id;

test("downloaded lesson reopens offline and private cache clears on sign-out", async ({
  page,
  context,
}) => {
  await context.route("**/api/me", (route) =>
    route.fulfill({
      json: {
        id: "offline-user",
        name: "Learner",
        email: "offline@lemma.test",
        role: "learner",
      },
    }),
  );
  await context.route(`**/api/documents/${documentId}`, (route) =>
    route.fulfill({ json: scientificLesson }),
  );
  await context.route("**/api/documents", (route) =>
    route.fulfill({ json: [scientificLesson] }),
  );
  await context.route("**/api/auth/sign-out", (route) =>
    route.fulfill({ json: { success: true } }),
  );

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
  await context.setOffline(true);
  await page.reload();
  await expect(
    page.getByRole("status").filter({ hasText: "Offline" }).first(),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "La conservation de l'énergie" }),
  ).toBeVisible();
  await expect(page.locator(".reader-page .math-display .katex")).toBeVisible();
  const counter = page
    .getByRole("navigation", { name: "Page navigation" })
    .locator("span");
  await expect(counter).toHaveText(/^Page 1 of \d+$/);
  await page.getByRole("button", { name: "Next page" }).click();
  await expect(counter).toHaveText(/^Page 2 of \d+$/);

  // Reconnect: sign-out must clear the private offline cache and manifest.
  await context.setOffline(false);
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
  const remaining = await page.evaluate(async () => {
    const keys = await caches.keys();
    return {
      caches: keys.filter((key) => key.startsWith("lemma-offline")),
      manifest: window.localStorage.getItem("lemma-offline:manifest:v1"),
      account: window.localStorage.getItem("lemma:last-account:v1"),
    };
  });
  expect(remaining.caches).toEqual([]);
  expect(remaining.manifest).toBeNull();
  expect(remaining.account).toBeNull();
});
