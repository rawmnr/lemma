import { expect, test } from "@playwright/test";
import { scientificLesson } from "./fixtures/scientific-lesson";

const boundaryExercise = {
  id: "10000000-0000-4000-8000-000000000023",
  type: "exercise",
  prompt: "Une dernière vérification.",
} as const;

const companionExercise = {
  id: "10000000-0000-4000-8000-000000000024",
  type: "exercise",
  prompt: "Justifiez le résultat obtenu.",
} as const;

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
    blocks: [
      ...scientificLesson.ast.blocks,
      companionExercise,
      boundaryExercise,
      lastHeading,
    ],
  },
};

test("reader overlays preserve the paper and fit touch controls at 320 px", async ({
  page,
  context,
}, testInfo) => {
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
  const runId = "50000000-0000-4000-8000-000000000001";
  await page.route(`**/api/runs/${runId}`, (route) =>
    route.fulfill({
      json: {
        id: runId,
        status: "succeeded",
        runType: "document_generation",
        createdAt: lesson.publishedAt,
        providerName: "fixture",
        modelName: "fixture",
        startedAt: lesson.publishedAt,
        completedAt: lesson.publishedAt,
        result: null,
        errorCode: null,
        usage: null,
      },
    }),
  );
  await page.route(`**/api/documents/drafts/${runId}`, (route) =>
    route.fulfill({ json: { status: "draft", ast: lesson.ast } }),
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

  await page.goto(`/#/documents/drafts/${runId}`);
  const previewBlocks = page.locator(".document > [data-block-id]");
  await expect(previewBlocks).toHaveCount(lesson.ast.blocks.length);
  const previewIds = await previewBlocks.evaluateAll((blocks) =>
    blocks.map((block) => block.getAttribute("data-block-id")),
  );
  expect(previewIds).toEqual(lesson.ast.blocks.map(({ id }) => id));
  await expect(page.locator(".exercise-actions")).toHaveCount(0);
  await page.screenshot({
    path: testInfo.outputPath("reader-ux-preview-baseline.png"),
    fullPage: true,
  });

  await page.goto(`/#/documents/${lesson.id}`);
  const paper = page.locator(".reader-page");
  const pageButton = page.getByRole("button", { name: /^Page \d+ of \d+$/ });
  const contents = page.getByRole("dialog", { name: /Table of contents/i });
  await expect(pageButton).toHaveText(/^Page 1 of \d+$/);

  const geometry = () =>
    paper.evaluate((element) => ({
      layout: element.getAttribute("data-layout-id"),
      pageId: element.getAttribute("data-page-id"),
      readingPosition: localStorage.getItem(
        `lemma-reading:${element.getAttribute("data-layout-id")}`,
      ),
      blocks: Array.from(
        element.querySelectorAll(".reader-page-block[data-block-id]"),
        (block) => ({
          id: block.getAttribute("data-block-id"),
          geometry: block.getAttribute("data-geometry"),
          readingKey: block.getAttribute("data-layout-item"),
        }),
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
  expect(initial.readingPosition).toBe("0");
  // The draft fixture keeps the same AST while exposing the unpaginated preview.
  const publishedIds: string[] = [];
  const nextPage = page.getByRole("button", { name: "Next page" });
  while (true) {
    publishedIds.push(
      ...(await paper
        .locator(".reader-page-block[data-block-id]")
        .evaluateAll((blocks) =>
          blocks.map((block) => block.getAttribute("data-block-id")!),
        )),
    );
    if (await nextPage.isDisabled()) break;
    await nextPage.click();
  }
  expect([...publishedIds].sort()).toEqual([...previewIds].sort());
  const previousPage = page.getByRole("button", { name: "Previous page" });
  while (!(await previousPage.isDisabled())) await previousPage.click();
  await expect(pageButton).toHaveText(/^Page 1 of \d+$/);
  expect(await geometry()).toEqual(initial);
  await page.screenshot({
    path: testInfo.outputPath("reader-ux-desktop.png"),
    fullPage: true,
  });
  await pageButton.click();
  await expect(contents).toBeVisible();
  expect(await geometry()).toEqual(initial);
  await page.screenshot({
    path: testInfo.outputPath("reader-ux-table-of-contents.png"),
    fullPage: true,
  });
  await contents.getByRole("button", { name: "Close" }).click();
  await expect(contents).toBeHidden();
  expect(await geometry()).toEqual(initial);

  const exerciseActions = page.locator(".exercise-actions").first();
  const hint = exerciseActions.getByRole("button", {
    name: "Demander un indice",
  });
  const solution = exerciseActions.getByRole("button", {
    name: "Soumettre ma résolution",
  });
  for (const [action, artifact] of [
    [hint, "hint"],
    [solution, "solution"],
  ] as const) {
    const bounds = await action.boundingBox();
    const paperBounds = await paper.boundingBox();
    expect(bounds?.width).toBeGreaterThanOrEqual(48);
    expect(bounds?.height).toBeGreaterThanOrEqual(48);
    expect(bounds?.y).toBeGreaterThanOrEqual(
      paperBounds!.y + paperBounds!.height,
    );
    await action.click();
    const ask = page.getByTestId("ask-panel");
    const mode = artifact === "hint" ? "hint" : "evaluate";
    await expect(ask.getByTestId(`ask-exercise-mode-${mode}`)).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    const instructions = ask.getByRole("textbox", {
      name: "Exercise instructions",
    });
    await expect(instructions).not.toHaveValue("");
    await instructions.fill("Mon raisonnement révisé.");
    await expect(instructions).toHaveValue("Mon raisonnement révisé.");
    const question = ask.getByRole("textbox", { name: "Your question" });
    await question.fill("Comment vérifier ce raisonnement ?");
    await expect(question).toHaveValue("Comment vérifier ce raisonnement ?");
    expect(await geometry()).toEqual(initial);
    await page.screenshot({
      path: testInfo.outputPath(`reader-ux-exercise-${artifact}.png`),
      fullPage: true,
    });
    await ask.getByRole("button", { name: "Close" }).click();
  }
  expect(submissions).toEqual([]);

  await page.setViewportSize({ width: 320, height: 800 });
  await page.screenshot({
    path: testInfo.outputPath("reader-ux-320.png"),
    fullPage: true,
  });
  await pageButton.click();
  await expect(contents).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath("reader-ux-table-of-contents-320.png"),
    fullPage: true,
  });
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
  await expect(
    paper.getByText(boundaryExercise.prompt, { exact: true }),
  ).toBeVisible();
  const boundaryState = await geometry();
  await expect(
    paper.getByText(companionExercise.prompt, { exact: true }),
  ).toBeVisible();
  for (const [index, exercise] of [
    [1, companionExercise],
    [2, boundaryExercise],
  ] as const) {
    const label = `Exercice ${index} : ${exercise.prompt}`;
    const group = page.getByRole("group", { name: label });
    await expect(group.getByText(label, { exact: true })).toBeVisible();
    await group.getByRole("button", { name: "Demander un indice" }).click();
    const ask = page.getByTestId("ask-panel");
    await expect(ask.getByTestId("ask-preview")).toHaveText(exercise.prompt);
    expect(await geometry()).toEqual(boundaryState);
    await ask.getByRole("button", { name: "Close" }).click();
  }
  const boundarySubmit = page
    .locator(".exercise-actions")
    .last()
    .getByRole("button", { name: "Soumettre ma résolution" });
  const boundaryBounds = await boundarySubmit.boundingBox();
  const boundaryPaperBounds = await paper.boundingBox();
  expect(boundaryBounds?.y).toBeGreaterThanOrEqual(
    boundaryPaperBounds!.y + boundaryPaperBounds!.height,
  );
  await boundarySubmit.click();
  const boundaryAsk = page.getByTestId("ask-panel");
  await expect(
    boundaryAsk.getByTestId("ask-exercise-mode-evaluate"),
  ).toHaveAttribute("aria-pressed", "true");
  const boundaryInstructions = boundaryAsk.getByRole("textbox", {
    name: "Exercise instructions",
  });
  await expect(boundaryInstructions).not.toHaveValue("");
  const boundaryQuestion = boundaryAsk.getByRole("textbox", {
    name: "Your question",
  });
  await boundaryQuestion.fill(
    "Comment vérifier ce raisonnement près de la limite ?",
  );
  await expect(boundaryQuestion).toHaveValue(
    "Comment vérifier ce raisonnement près de la limite ?",
  );
  expect(await geometry()).toEqual(boundaryState);
  await page.screenshot({
    path: testInfo.outputPath("reader-ux-exercise-page-boundary.png"),
    fullPage: true,
  });
  await boundaryAsk.getByRole("button", { name: "Close" }).click();
  const lastPage = await pageButton.innerText();

  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setTouchEmulationEnabled", {
    enabled: true,
    maxTouchPoints: 1,
  });
  const touch = async (startX: number, endX: number, y: number) => {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ id: 0, x: startX, y, radiusX: 5, radiusY: 5, force: 1 }],
    });
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ id: 0, x: endX, y, radiusX: 5, radiusY: 5, force: 1 }],
    });
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
  };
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
  const mobileScroll = page.locator(".reader-paper-scroll");
  const mobileScrollMetrics = await mobileScroll.evaluate((element) => ({
    clientWidth: element.clientWidth,
    scrollWidth: element.scrollWidth,
  }));
  expect(mobileScrollMetrics.scrollWidth).toBeGreaterThan(
    mobileScrollMetrics.clientWidth,
  );
  await mobileScroll.evaluate((element) => {
    element.scrollLeft = 0;
  });
  await page.evaluate(() => window.scrollTo(0, 0));
  const mobilePaperBounds = await paper.boundingBox();
  expect(mobilePaperBounds).toBeTruthy();
  const mobilePageId = await paper.getAttribute("data-page-id");
  const touchY = Math.max(8, Math.min(780, mobilePaperBounds!.y + 8));
  await touch(280, 80, touchY);
  await expect
    .poll(() => mobileScroll.evaluate((element) => element.scrollLeft))
    .toBeGreaterThan(0);
  await expect(paper).toHaveAttribute("data-page-id", mobilePageId!);
  await page.screenshot({
    path: testInfo.outputPath("reader-ux-320-panned.png"),
    fullPage: true,
  });
  const mobileExerciseActions = page
    .locator(".exercise-actions")
    .first()
    .locator("button");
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
  for (const [index, exercise] of [
    [1, companionExercise],
    [2, boundaryExercise],
  ] as const) {
    await expect(
      page.getByRole("group", {
        name: `Exercice ${index} : ${exercise.prompt}`,
      }),
    ).toBeVisible();
  }
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    ),
  ).toBeLessThanOrEqual(0);
  const mobileExerciseActionGroup = page.locator(".exercise-actions").last();
  await mobileExerciseActionGroup
    .getByRole("button", { name: "Soumettre ma résolution" })
    .click();
  const mobileAsk = page.getByTestId("ask-panel");
  await expect(mobileAsk).toBeVisible();
  const mobileAskBounds = await mobileAsk.boundingBox();
  const mobileOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(mobileAskBounds?.width).toBeLessThanOrEqual(320);
  expect(mobileOverflow).toBeLessThanOrEqual(0);
  for (const button of await mobileAsk.locator("button").all()) {
    const bounds = await button.boundingBox();
    const name = await button.innerText();
    expect(bounds?.width, `${name} touch target width`).toBeGreaterThanOrEqual(
      48,
    );
    expect(
      bounds?.height,
      `${name} touch target height`,
    ).toBeGreaterThanOrEqual(48);
  }
  await page.screenshot({
    path: testInfo.outputPath("reader-ux-exercise-320.png"),
    fullPage: true,
  });
  await mobileAsk.getByRole("button", { name: "Close" }).click();

  await page.setViewportSize({ width: 676, height: 962 });
  await page.evaluate(() => window.scrollTo(0, 0));
  await pageButton.click();
  await expect(contents).toBeVisible();
  await contents.getByLabel("Page number").fill("1");
  await contents.getByRole("button", { name: "Go" }).click();
  await expect(contents).toBeHidden();
  await expect(pageButton).toHaveText(/^Page 1 of \d+$/);
  await page.locator(".reader-paper-scroll").evaluate((element) => {
    element.scrollLeft = 0;
  });
  const booxInitial = await geometry();
  const booxPaperBounds = await paper.boundingBox();
  const booxScrollMetrics = await page
    .locator(".reader-paper-scroll")
    .evaluate((element) => ({
      clientWidth: element.clientWidth,
      scrollWidth: element.scrollWidth,
    }));
  expect(booxPaperBounds).toBeTruthy();
  expect(booxPaperBounds?.width).toBe(676);
  expect(booxPaperBounds?.height).toBe(962);
  expect(booxScrollMetrics.clientWidth).toBe(676);
  expect(booxScrollMetrics.scrollWidth).toBeLessThanOrEqual(
    booxScrollMetrics.clientWidth,
  );
  await page.screenshot({
    path: testInfo.outputPath("reader-ux-boox.png"),
    fullPage: true,
  });
  const booxBounds = await paper.boundingBox();
  expect(booxBounds).toBeTruthy();
  const booxY = Math.max(
    8,
    Math.min(booxBounds!.y + 8, page.viewportSize()!.height - 8),
  );
  await touch(
    booxBounds!.x + booxBounds!.width * 0.75,
    booxBounds!.x + booxBounds!.width * 0.55,
    booxY,
  );
  await expect(pageButton).toHaveText(/^Page 2 of \d+$/);
  expect(await geometry()).not.toEqual(booxInitial);
  const nextBounds = await paper.boundingBox();
  expect(nextBounds).toBeTruthy();
  await touch(
    nextBounds!.x + nextBounds!.width * 0.55,
    nextBounds!.x + nextBounds!.width * 0.75,
    Math.max(8, Math.min(nextBounds!.y + 8, page.viewportSize()!.height - 8)),
  );
  await expect(pageButton).toHaveText(/^Page 1 of \d+$/);
  expect(await geometry()).toEqual(booxInitial);
  await cdp.detach();
});
