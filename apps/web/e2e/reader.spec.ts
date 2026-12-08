import { expect, test } from "@playwright/test";
import { scientificLesson } from "./fixtures/scientific-lesson";

const documentId = scientificLesson.id;

test("published lessons paginate, safely render math, navigate, and resume", async ({
  page,
}, testInfo) => {
  const blockedRequests: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("attacker.invalid"))
      blockedRequests.push(request.url());
  });
  await page.route("**/api/me", (route) =>
    route.fulfill({
      json: {
        id: "reader",
        name: "Learner",
        email: "reader@lemma.test",
        role: "learner",
      },
    }),
  );
  await page.route(`**/api/documents/${documentId}`, (route) =>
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
  expect(blockedRequests).toEqual([]);
});
