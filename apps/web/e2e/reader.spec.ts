import { expect, test } from "@playwright/test";
import { scientificLesson } from "./fixtures/scientific-lesson";

const documentId = scientificLesson.id;

test("published lessons paginate, safely render math, navigate, and resume", async ({
  page,
  context,
}, testInfo) => {
  const blockedRequests: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("attacker.invalid"))
      blockedRequests.push(request.url());
  });
  await context.route("**/api/me", (route) =>
    route.fulfill({
      json: {
        id: "reader",
        name: "Learner",
        email: "reader@lemma.test",
        role: "learner",
      },
    }),
  );
  await context.route(`**/api/documents/${documentId}`, (route) =>
    route.fulfill({ json: scientificLesson }),
  );
  await page.goto(`/#/documents/${documentId}`);

  const controls = page.getByRole("navigation", { name: "Page navigation" });
  const reader = page.locator(".reader-page");
  const counter = controls.locator("span");
  await expect(controls).toHaveAttribute("aria-busy", "false");
  const totalPages = Number(
    (await counter.innerText()).match(/^Page 1 of (\d+)$/)?.[1],
  );
  expect(totalPages).toBeGreaterThan(1);
  await expect(
    controls.getByRole("button", { name: "Previous page" }),
  ).toBeDisabled();
  await expect(
    page.getByRole("heading", { name: "La conservation de l'énergie" }),
  ).toBeVisible();
  await expect(
    reader.getByText(/AI-generated lesson · published/),
  ).toBeVisible();
  await expect(reader.locator(".math-display .katex")).toBeVisible();
  await expect(reader.locator(".math-inline .katex").first()).toBeVisible();
  expect(
    await page
      .locator(".reader-measure .math-error, .reader-measure .katex-error")
      .count(),
  ).toBeGreaterThan(0);
  const mathFallback = page
    .locator(".reader-measure .math-error, .reader-measure .katex-error")
    .first();
  await expect(mathFallback).toHaveCSS("color", "rgb(119, 116, 107)");
  await expect(page.locator(".reader-measure a[href]")).toHaveCount(0);
  expect(blockedRequests).toEqual([]);
  await page.screenshot({
    path: testInfo.outputPath("scientific-reader-first-page.png"),
    fullPage: true,
  });

  const seen = new Map<string, { pageId: string; geometry: string }>();
  let pageCount = 0;
  let oversizedPage = "";
  let layoutIdentity = "";
  while (true) {
    const pageId = await reader.getAttribute("data-page-id");
    const layoutId = await reader.getAttribute("data-layout-id");
    expect(pageId).toBeTruthy();
    expect(layoutId).toContain(scientificLesson.revisionId);
    expect(layoutId).toContain("scientific-v1/boox-go103-v1/676x962+45");
    if (pageCount === 0) layoutIdentity = layoutId!;
    expect(layoutId).toBe(layoutIdentity);
    pageCount += 1;
    await expect(reader.locator("a[href]")).toHaveCount(0);
    if (
      !(await reader.evaluate((element) =>
        element.classList.contains("is-oversized"),
      ))
    ) {
      expect(
        await reader.evaluate(
          (element) => element.scrollHeight - element.clientHeight,
        ),
      ).toBeLessThanOrEqual(1);
    }
    for (const block of await reader
      .locator(".reader-page-block[data-block-id]")
      .all()) {
      const id = await block.getAttribute("data-block-id");
      const geometry = await block.getAttribute("data-geometry");
      expect(id).toBeTruthy();
      expect(seen.has(id!)).toBe(false);
      if (geometry === "null") {
        oversizedPage = pageId!;
      } else {
        expect(geometry).toBeTruthy();
        const box = JSON.parse(geometry!) as {
          left: number;
          top: number;
          right: number;
          bottom: number;
        };
        expect(box.left).toBeGreaterThanOrEqual(0);
        expect(box.top).toBeGreaterThanOrEqual(0);
        expect(box.right).toBeLessThanOrEqual(1);
        expect(box.bottom).toBeLessThanOrEqual(1);
        expect(box.right).toBeGreaterThan(box.left);
        expect(box.bottom).toBeGreaterThan(box.top);
        const actual = await block.evaluate((element) => {
          const page = element.closest(".reader-page")!;
          const rect = element.getBoundingClientRect();
          const pageRect = page.getBoundingClientRect();
          return {
            left: (rect.left - pageRect.left) / pageRect.width,
            top: (rect.top - pageRect.top) / pageRect.height,
            right: (rect.right - pageRect.left) / pageRect.width,
            bottom: (rect.bottom - pageRect.top) / pageRect.height,
          };
        });
        for (const key of ["left", "top", "right", "bottom"] as const) {
          expect(Math.abs(actual[key] - box[key])).toBeLessThanOrEqual(0.001);
        }
      }
      seen.set(id!, { pageId: pageId!, geometry: geometry! });
    }
    const next = controls.getByRole("button", { name: "Next page" });
    if (await next.isDisabled()) break;
    await next.click();
    await expect(counter).toHaveText(`Page ${pageCount + 1} of ${totalPages}`);
  }
  expect([...seen.keys()].sort()).toEqual(
    scientificLesson.ast.blocks.map(({ id }) => id).sort(),
  );
  const nearCapacityBlocks = scientificLesson.ast.blocks.filter(
    (block) => block.type === "code" && block.code.startsWith("near-capacity"),
  );
  expect(nearCapacityBlocks).toHaveLength(2);
  expect(seen.get(nearCapacityBlocks[0].id)!.pageId).not.toBe(
    seen.get(nearCapacityBlocks[1].id)!.pageId,
  );
  const unbrokenBlock = scientificLesson.ast.blocks.find(
    (block) =>
      block.type === "paragraph" &&
      block.text.startsWith("antidisestablishmentarianism"),
  )!;
  expect(seen.get(unbrokenBlock.id)!.geometry).toBe("null");
  expect(oversizedPage).toBeTruthy();
  await expect(
    controls.getByRole("button", { name: "Next page" }),
  ).toBeDisabled();
  await expect(reader).toHaveAttribute("data-page-id", oversizedPage);
  await expect(reader).toHaveClass(/is-oversized/);
  await expect(reader).toContainText(
    "ligne 78 : décrire précisément le raisonnement physique et l'observation",
  );
  expect(
    await reader.evaluate(
      (element) => element.scrollHeight > element.clientHeight,
    ),
  ).toBe(true);
  await page.screenshot({
    path: testInfo.outputPath("scientific-reader-oversized-page.png"),
    fullPage: true,
  });

  const lastPage = await reader.getAttribute("data-page-id");
  await page.reload();
  await expect(reader).toHaveAttribute("data-page-id", lastPage!);
  await expect(counter).toHaveText(`Page ${pageCount} of ${pageCount}`);
  while (
    !(await controls
      .getByRole("button", { name: "Previous page" })
      .isDisabled())
  ) {
    await controls.getByRole("button", { name: "Previous page" }).click();
  }
  const repeated = new Map<string, { pageId: string; geometry: string }>();
  while (true) {
    const pageId = await reader.getAttribute("data-page-id");
    for (const block of await reader
      .locator(".reader-page-block[data-block-id]")
      .all()) {
      const id = (await block.getAttribute("data-block-id"))!;
      const geometry = (await block.getAttribute("data-geometry"))!;
      const first = seen.get(id)!;
      expect(pageId).toBe(first.pageId);
      if (geometry !== "null") {
        const current = JSON.parse(geometry) as {
          left: number;
          top: number;
          right: number;
          bottom: number;
        };
        const original = JSON.parse(first.geometry) as typeof current;
        for (const key of ["left", "top", "right", "bottom"] as const) {
          expect(Math.abs(current[key] - original[key])).toBeLessThanOrEqual(
            0.001,
          );
        }
      } else {
        expect(geometry).toBe(first.geometry);
      }
      repeated.set(id, { pageId: pageId!, geometry });
    }
    const next = controls.getByRole("button", { name: "Next page" });
    if (await next.isDisabled()) break;
    await next.click();
  }
  expect(repeated.size).toBe(seen.size);
  while (!(await counter.innerText()).startsWith("Page 2 of ")) {
    await controls.getByRole("button", { name: "Previous page" }).click();
  }
  const recoveredPage = await reader.getAttribute("data-page-id");
  const firstParagraphId = "10000000-0000-4000-8000-000000000002";
  const originalGeometry = seen.get(firstParagraphId)!.geometry;
  await page.addInitScript(() => {
    if (localStorage.getItem("reader-test-font-size") !== "large") return;
    const installStyle = () => {
      if (!document.head) return false;
      const style = document.createElement("style");
      style.textContent =
        ".reader-page, .reader-flow { font-size: 22px !important; }";
      document.head.append(style);
      return true;
    };
    if (!installStyle()) {
      const observer = new MutationObserver(() => {
        if (installStyle()) observer.disconnect();
      });
      observer.observe(document, { childList: true, subtree: true });
    }
  });
  await page.evaluate(() =>
    localStorage.setItem("reader-test-font-size", "large"),
  );
  await page.reload();
  await expect(reader).toHaveAttribute("data-layout-id", /.+/);
  const changedLayoutIdentity = await reader.getAttribute("data-layout-id");
  expect(changedLayoutIdentity).not.toBe(layoutIdentity);
  let changedGeometry: string | null = null;
  while (changedGeometry === null) {
    changedGeometry = await reader
      .locator(`[data-block-id="${firstParagraphId}"]`)
      .getAttribute("data-geometry");
    if (changedGeometry !== null) break;
    const next = controls.getByRole("button", { name: "Next page" });
    if (await next.isDisabled()) break;
    await next.click();
  }
  expect(changedGeometry).toBeTruthy();
  expect(changedGeometry).not.toBe(originalGeometry);
  await page.evaluate(() => localStorage.removeItem("reader-test-font-size"));
  await page.reload();
  await expect(reader).toHaveAttribute("data-layout-id", layoutIdentity);
  await expect(reader).toHaveAttribute("data-page-id", recoveredPage!);
  await expect(counter).toHaveText(`Page 2 of ${pageCount}`);

  const missingId = "40000000-0000-4000-8000-000000000001";
  let releaseMissingRequest!: () => void;
  const missingRequest = new Promise<void>((resolve) => {
    releaseMissingRequest = resolve;
  });
  await context.route(`**/api/documents/${missingId}`, async (route) => {
    await missingRequest;
    await route.fulfill({
      status: 404,
      contentType: "application/json",
      body: JSON.stringify({ message: "Missing lesson" }),
    });
  });
  await page.evaluate((id) => {
    window.location.hash = `#/documents/${id}`;
  }, missingId);
  await expect(page.getByText("Loading lesson…")).toBeVisible();
  await expect(reader).toHaveCount(0);
  releaseMissingRequest();
  await expect(page.getByRole("alert")).toHaveText("Missing lesson");
  await expect(reader).toHaveCount(0);
  expect(blockedRequests).toEqual([]);
});
