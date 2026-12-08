import { expect, test } from "@playwright/test";

import { scientificLesson } from "./fixtures/scientific-lesson";

const documentId = scientificLesson.id;
const blockId = "10000000-0000-4000-8000-000000000002";
const runId = "40000000-0000-4000-8000-000000000009";
const answerText = "Energy stays constant because $E_{total} = constant$.";

test("select a block, ask, receive an answer, reload and reopen the interaction", async ({
  page,
  context,
}) => {
  let submitted = false;
  const interaction = {
    id: runId,
    documentId,
    revisionId: scientificLesson.revisionId,
    blockId,
    question: "Why does the total energy stay constant?",
    status: "succeeded",
    answer: { text: answerText },
    errorCode: null,
    createdAt: "2026-12-08T10:00:00.000Z",
    completedAt: "2026-12-08T10:00:05.000Z",
  };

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
  await context.route("**/api/ask/interactions**", (route) =>
    route.fulfill({ json: submitted ? [interaction] : [] }),
  );
  await context.route("**/api/ask", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    submitted = true;
    return route.fulfill({
      status: 201,
      json: { ...interaction, status: "queued", answer: null },
    });
  });
  await context.route(`**/api/runs/${runId}`, (route) =>
    route.fulfill({
      json: {
        id: runId,
        status: "succeeded",
        runType: "contextual_ask",
        createdAt: interaction.createdAt,
        providerName: "fake",
        modelName: "lemma-fake-model",
        startedAt: interaction.createdAt,
        completedAt: interaction.completedAt,
        result: { text: answerText },
        errorCode: null,
        usage: null,
      },
    }),
  );

  await page.goto(`/#/documents/${documentId}`);
  const reader = page.locator(".reader-page");
  await expect(reader).toHaveAttribute("data-layout-id", /scientific-v1/);
  const layoutBefore = await reader.getAttribute("data-layout-id");
  const block = reader.locator(
    `.reader-page-block[data-block-id="${blockId}"]`,
  );
  await expect(block).toBeVisible();
  const geometryBefore = await block.getAttribute("data-geometry");

  // Select the block: the Ask panel opens with the context preview.
  await block.click();
  const panel = page.getByTestId("ask-panel");
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId("ask-preview")).toContainText("E = mc");

  // Opening Ask must not change pagination, layout identity or geometry.
  expect(await reader.getAttribute("data-layout-id")).toBe(layoutBefore);
  expect(await block.getAttribute("data-geometry")).toBe(geometryBefore);
  expect(await block.getAttribute("class")).toContain("is-selected");

  // Ask a question and wait for the answer.
  await panel.getByLabel("Your question").fill(interaction.question);
  await panel.getByTestId("ask-submit").click();
  const answer = panel.getByTestId("ask-answer-text");
  await expect(answer).toContainText("Energy stays constant");
  // Safe math rendering inside the answer (KaTeX, no raw LaTeX, no HTML).
  await expect(answer.locator(".katex")).toBeVisible();
  await expect(panel.locator("a[href]")).toHaveCount(0);

  // Layout identity and block geometry are still untouched after answering.
  expect(await reader.getAttribute("data-layout-id")).toBe(layoutBefore);
  expect(await block.getAttribute("data-geometry")).toBe(geometryBefore);

  // Reload: the interaction reopens from the persisted history.
  await page.reload();
  await expect(reader).toHaveAttribute("data-layout-id", layoutBefore ?? /./);
  const reloadedBlock = reader.locator(
    `.reader-page-block[data-block-id="${blockId}"]`,
  );
  await expect(reloadedBlock).toBeVisible();
  await reloadedBlock.click();
  const reopenedPanel = page.getByTestId("ask-panel");
  await expect(reopenedPanel).toBeVisible();
  await reopenedPanel.getByTestId("ask-history-item").click();
  const historyAnswer = reopenedPanel.getByTestId("ask-history-answer");
  await expect(historyAnswer).toContainText("Energy stays constant");
  await expect(historyAnswer.locator(".katex")).toBeVisible();
});
