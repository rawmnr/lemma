import { expect, test } from "@playwright/test";
import { scientificLesson } from "./fixtures/scientific-lesson";

const lastHeading = {
  id: "10000000-0000-4000-8000-000000000022",
  type: "heading",
  level: 2,
  text: "Vérifier le raisonnement",
} as const;

const lesson = {
  ...scientificLesson,
  ast: {
    ...scientificLesson.ast,
    blocks: [...scientificLesson.ast.blocks, lastHeading],
  },
};

test("reader overlays preserve the paper and fit touch controls at 320 px", async ({
  page,
}) => {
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
  await page.route(`**/api/documents/${lesson.id}`, (route) =>
    route.fulfill({ json: lesson }),
  );
  const submissions: string[] = [];
  await page.route(/\/api\/ask(?:\/|$)/, (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/marked-blocks")) {
      expect(url.searchParams.get("documentId")).toBe(lesson.id);
      expect(url.searchParams.get("revisionId")).toBe(lesson.revisionId);
      return route.fulfill({ json: [lastHeading.id] });
    }
    if (route.request().method() === "POST") {
      submissions.push(route.request().postData() ?? "");
      return route.fulfill({ status: 500 });
    }
    return route.fulfill({ json: [] });
  });
  await page.route("**/api/stt/status", (route) =>
    route.fulfill({
      json: {
        implemented: true,
        configured: false,
        providerName: null,
        modelName: null,
      },
    }),
  );

  await page.goto(`/#/documents/${lesson.id}`);
  const paper = page.locator(".reader-page");
  const pageButton = page.getByRole("button", { name: /^Page \d+ of \d+$/ });
  const contents = page.getByRole("dialog", { name: /Table of contents/i });
  await expect(pageButton).toHaveText(/^Page 1 of \d+$/);

  const geometry = () =>
    paper.evaluate((element) => ({
      layout: element.getAttribute("data-layout-id"),
      blocks: Array.from(element.querySelectorAll("[data-geometry]"), (block) =>
        block.getAttribute("data-geometry"),
      ),
      rect: {
        x: element.offsetLeft,
        y: element.offsetTop,
        width: element.offsetWidth,
        height: element.offsetHeight,
      },
    }));
  const initial = await geometry();
  expect(initial.rect).toMatchObject({ width: 676, height: 962 });
  await pageButton.click();
  await expect(contents).toBeVisible();
  expect(await geometry()).toEqual(initial);
  await contents.getByRole("button", { name: "Close" }).click();
  await expect(contents).toBeHidden();
  expect(await geometry()).toEqual(initial);

  const hint = paper.getByRole("button", { name: "Demander un indice" });
  const solution = paper.getByRole("button", {
    name: "Soumettre ma résolution",
  });
  for (const action of [hint, solution]) {
    const bounds = await action.boundingBox();
    expect(bounds?.width).toBeGreaterThanOrEqual(48);
    expect(bounds?.height).toBeGreaterThanOrEqual(48);
    await action.click();
    const ask = page.getByTestId("ask-panel");
    const draft = ask.getByRole("textbox");
    await expect(draft).not.toHaveValue("");
    await draft.fill("Mon raisonnement révisé.");
    await expect(draft).toHaveValue("Mon raisonnement révisé.");
    expect(await geometry()).toEqual(initial);
    await ask.getByRole("button", { name: "Close" }).click();
  }
  expect(submissions).toEqual([]);

  await page.setViewportSize({ width: 320, height: 800 });
  await pageButton.click();
  await expect(contents).toBeVisible();
  const overflow = await contents.evaluate((element) => ({
    document: document.documentElement.scrollWidth - window.innerWidth,
    drawer: element.scrollWidth - element.clientWidth,
  }));
  expect(overflow.document).toBeLessThanOrEqual(0);
  expect(overflow.drawer).toBeLessThanOrEqual(0);
  const actionSizes = await contents
    .locator("button, input")
    .evaluateAll((items) =>
      items.map((item) => {
        const { width, height } = item.getBoundingClientRect();
        return { width, height };
      }),
    );
  for (const { width, height } of actionSizes) {
    expect(width).toBeGreaterThanOrEqual(48);
    expect(height).toBeGreaterThanOrEqual(48);
  }
  await contents.getByText(lastHeading.text, { exact: true }).click();
  await expect(contents).toBeHidden();
  await expect(
    paper.getByRole("heading", { name: lastHeading.text }),
  ).toBeVisible();
  const lastPage = await pageButton.innerText();

  await pageButton.click();
  const pageNumber = contents.getByLabel("Page number");
  await pageNumber.fill("0");
  await pageNumber.press("Enter");
  await expect(contents).toBeVisible();
  await expect(paper).toHaveAttribute("aria-label", lastPage);
  await pageNumber.fill("1");
  await contents.getByRole("button", { name: "Go" }).click();
  await expect(contents).toBeHidden();
  await expect(pageButton).toHaveText(/^Page 1 of \d+$/);
  const mobileExerciseActions = paper.locator(".exercise-actions button");
  await expect(mobileExerciseActions).toHaveCount(2);
  for (const action of await mobileExerciseActions.all()) {
    const bounds = await action.boundingBox();
    expect(bounds?.width).toBeGreaterThanOrEqual(48);
    expect(bounds?.height).toBeGreaterThanOrEqual(48);
  }
  await pageButton.click();
  const markedPage = lastPage.match(/^Page \d+/)?.[0];
  await contents
    .getByRole("button", { name: `${markedPage} · Ask`, exact: true })
    .click();
  await expect(contents).toBeHidden();
  await expect(pageButton).toHaveText(lastPage);
});
