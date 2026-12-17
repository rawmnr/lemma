import { expect, test } from "@playwright/test";

import { scientificLesson } from "./fixtures/scientific-lesson";

const documentId = scientificLesson.id;
const revisionId = scientificLesson.revisionId;
const blockA = "10000000-0000-4000-8000-000000000002"; // paragraph with $E = mc^2$
const blockB = "10000000-0000-4000-8000-000000000003"; // display equation
const runId = "40000000-0000-4000-8000-000000000009";

const displayAnswer =
  "First line of the answer.\n$$E_{total} = constant$$\nInline $E=mc^2$ follows.";

function meRoute(context: import("@playwright/test").BrowserContext) {
  return context.route("**/api/me", (route) =>
    route.fulfill({
      json: {
        id: "reader",
        name: "Learner",
        email: "reader@lemma.test",
        role: "learner",
      },
    }),
  );
}

function documentRoute(context: import("@playwright/test").BrowserContext) {
  return context.route(`**/api/documents/${documentId}`, (route) =>
    route.fulfill({ json: scientificLesson }),
  );
}

function interactionsRoute(
  context: import("@playwright/test").BrowserContext,
  byBlock: Map<string, unknown[]>,
) {
  return context.route("**/api/ask/interactions**", (route) => {
    const url = new URL(route.request().url());
    const blockId = url.searchParams.get("blockId") ?? "";
    return route.fulfill({ json: byBlock.get(blockId) ?? [] });
  });
}

function conversationsRoute(
  context: import("@playwright/test").BrowserContext,
  opts: {
    list?: () => unknown[];
    detail?: (id: string) => unknown;
    created?: unknown;
  } = {},
) {
  return context.route("**/api/ask/conversations**", (route) => {
    const url = new URL(route.request().url());
    if (route.request().method() === "POST") {
      return route.fulfill({ status: 201, json: opts.created ?? {} });
    }
    const segments = url.pathname.split("/");
    const id = segments[segments.length - 1];
    if (id !== "conversations" && opts.detail) {
      return route.fulfill({ json: opts.detail(id) });
    }
    return route.fulfill({ json: opts.list ? opts.list() : [] });
  });
}

function sttStatusRoute(context: import("@playwright/test").BrowserContext) {
  return context.route("**/api/stt/status", (route) =>
    route.fulfill({
      json: {
        implemented: true,
        configured: false,
        providerName: null,
        modelName: null,
      },
    }),
  );
}

function askSubmitRoute(
  context: import("@playwright/test").BrowserContext,
  handler: (
    body: Record<string, unknown>,
    calls: Record<string, unknown>[],
  ) => {
    status: number;
    json: unknown;
  },
  calls: Record<string, unknown>[] = [],
) {
  return context.route("**/api/ask", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const body = JSON.parse(route.request().postData() ?? "{}") as Record<
      string,
      unknown
    >;
    calls.push(body);
    const result = handler(body, calls);
    return route.fulfill({ status: result.status, json: result.json });
  });
}

function runDetailRoute(
  context: import("@playwright/test").BrowserContext,
  id: string,
  statuses: Array<{ status: number; json: unknown }>,
  counter = { n: 0 },
) {
  return context.route(`**/api/runs/${id}`, (route) => {
    const entry = statuses[Math.min(counter.n, statuses.length - 1)]!;
    counter.n += 1;
    return route.fulfill({ status: entry.status, json: entry.json });
  });
}

function succeededRun(text: string) {
  return {
    id: runId,
    status: "succeeded",
    runType: "contextual_ask",
    createdAt: "2026-12-08T10:00:00.000Z",
    providerName: "fake",
    modelName: "lemma-fake-model",
    startedAt: "2026-12-08T10:00:01.000Z",
    completedAt: "2026-12-08T10:00:05.000Z",
    result: { text },
    errorCode: null,
    usage: null,
  };
}

function interaction(overrides: Record<string, unknown> = {}) {
  return {
    id: runId,
    documentId,
    revisionId,
    blockId: blockA,
    question: "Why does the total energy stay constant?",
    status: "succeeded",
    answer: { text: displayAnswer },
    errorCode: null,
    createdAt: "2026-12-08T10:00:00.000Z",
    completedAt: "2026-12-08T10:00:05.000Z",
    ...overrides,
  };
}

test("select, ask, display+inline math answer, reload and reopen; geometry untouched", async ({
  page,
  context,
}) => {
  meRoute(context);
  documentRoute(context);
  interactionsRoute(context, new Map());
  conversationsRoute(context);
  sttStatusRoute(context);
  const submissions: Record<string, unknown>[] = [];
  askSubmitRoute(
    context,
    () => ({
      status: 201,
      json: interaction({ status: "queued", answer: null }),
    }),
    submissions,
  );
  runDetailRoute(context, runId, [
    { status: 200, json: succeededRun(displayAnswer) },
  ]);

  await page.goto(`/#/documents/${documentId}`);
  const reader = page.locator(".reader-page");
  await expect(reader).toHaveAttribute("data-layout-id", /scientific-v1/);
  const layoutBefore = await reader.getAttribute("data-layout-id");
  const block = reader.locator(`.reader-page-block[data-block-id="${blockA}"]`);
  await expect(block).toBeVisible();
  const geometryBefore = await block.getAttribute("data-geometry");
  const rectBefore = await block.boundingBox();

  await block.click();
  const panel = page.getByTestId("ask-panel");
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId("ask-preview")).toContainText("E = mc");

  // Opening Ask must not change layout identity, block geometry attributes or
  // the actual visible rectangle of the block.
  expect(await reader.getAttribute("data-layout-id")).toBe(layoutBefore);
  expect(await block.getAttribute("data-geometry")).toBe(geometryBefore);
  expect(await block.boundingBox()).toEqual(rectBefore);
  expect(await block.getAttribute("class")).toContain("is-selected");

  const question = panel.getByLabel("Your question");
  await question.fill("Why does the total energy stay constant?");
  await question.press("Shift+Enter");
  await expect(question).toHaveValue(
    "Why does the total energy stay constant?\n",
  );
  expect(submissions).toHaveLength(0);
  await question.fill("Why does the total energy stay constant?");
  await question.press("Enter");
  expect(submissions).toHaveLength(1);
  const answer = panel.getByTestId("ask-answer-text");
  await expect(answer).toContainText("First line of the answer.");
  // Safe rendering of both display and inline math in the answer.
  await expect(answer.locator(".math-display .katex")).toBeVisible();
  await expect(answer.locator(".math-inline .katex")).toBeVisible();
  await expect(panel.locator("a[href]")).toHaveCount(0);
  // Line breaks are preserved (pre-wrap), no markdown engine involved.
  await expect(answer).toHaveCSS("white-space", "pre-wrap");

  expect(await reader.getAttribute("data-layout-id")).toBe(layoutBefore);
  expect(await block.getAttribute("data-geometry")).toBe(geometryBefore);
  expect(await block.boundingBox()).toEqual(rectBefore);

  // Reload: the committed interaction reopens from the persisted history.
  interactionsRoute(context, new Map([[blockA, [interaction()]]]));
  conversationsRoute(context);
  await page.reload();
  await expect(reader).toHaveAttribute("data-layout-id", /scientific-v1/);
  expect(await reader.getAttribute("data-layout-id")).toBe(layoutBefore);
  const reloadedBlock = reader.locator(
    `.reader-page-block[data-block-id="${blockA}"]`,
  );
  await expect(reloadedBlock).toBeVisible();
  await reloadedBlock.click();
  const reopenedPanel = page.getByTestId("ask-panel");
  await expect(reopenedPanel).toBeVisible();
  await reopenedPanel.getByTestId("ask-history-item").click();
  const historyAnswer = reopenedPanel.getByTestId("ask-history-answer");
  await expect(historyAnswer).toContainText("First line of the answer.");
  await expect(historyAnswer.locator(".math-display .katex")).toBeVisible();
});

test("switching blocks isolates Ask state per anchor", async ({
  page,
  context,
}) => {
  const activeA = interaction({
    status: "queued",
    answer: null,
    completedAt: null,
  });
  meRoute(context);
  documentRoute(context);
  const history = new Map<string, unknown[]>([[blockA, [activeA]]]);
  interactionsRoute(context, history);
  conversationsRoute(context);
  sttStatusRoute(context);
  askSubmitRoute(context, () => ({
    status: 201,
    json: activeA,
  }));
  runDetailRoute(context, runId, [
    { status: 200, json: succeededRun(displayAnswer) },
  ]);

  await page.goto(`/#/documents/${documentId}`);
  const reader = page.locator(".reader-page");
  await expect(reader).toHaveAttribute("data-layout-id", /scientific-v1/);
  const blockAEl = reader.locator(
    `.reader-page-block[data-block-id="${blockA}"]`,
  );
  const blockBEl = reader.locator(
    `.reader-page-block[data-block-id="${blockB}"]`,
  );
  await expect(blockAEl).toBeVisible();
  await expect(blockBEl).toBeVisible();

  // Start a submission on block A (stays queued for now).
  await blockAEl.click();
  let panel = page.getByTestId("ask-panel");
  await expect(panel).toHaveAttribute("data-block-id", blockA);
  await panel.getByLabel("Your question").fill("Question about A?");
  await panel.getByTestId("ask-submit").click();
  await expect(panel.getByTestId("ask-answer")).toContainText("Queued");

  // Switch to block B: the panel is re-keyed, so no state from A leaks in.
  await blockBEl.click();
  panel = page.getByTestId("ask-panel");
  await expect(panel).toHaveAttribute("data-block-id", blockB);
  await expect(panel.getByTestId("ask-preview")).toContainText("x^2");
  await expect(panel.getByLabel("Your question")).toHaveValue("");
  await expect(panel.locator(".ask-answer")).toHaveCount(0);
  await expect(panel.locator(".ask-history-item")).toHaveCount(0);

  // Switch back to A: the submitted run is recovered from history and polled
  // to completion in the background (never cancelled by the switch).
  await blockAEl.click();
  panel = page.getByTestId("ask-panel");
  await expect(panel).toHaveAttribute("data-block-id", blockA);
  await expect(panel.getByTestId("ask-answer-text")).toContainText(
    "First line of the answer.",
  );
  await expect(panel.getByTestId("ask-history-open")).toBeVisible();
});

test("lost submission response retries with the same idempotency key", async ({
  page,
  context,
}) => {
  const calls: Record<string, unknown>[] = [];
  meRoute(context);
  documentRoute(context);
  interactionsRoute(context, new Map());
  conversationsRoute(context);
  sttStatusRoute(context);
  askSubmitRoute(
    context,
    (_body, all) =>
      all.length === 1
        ? { status: 500, json: { error: "INTERNAL_ERROR", message: "boom" } }
        : {
            status: 201,
            json: interaction({ status: "queued", answer: null }),
          },
    calls,
  );
  runDetailRoute(context, runId, [
    { status: 200, json: succeededRun(displayAnswer) },
  ]);

  await page.goto(`/#/documents/${documentId}`);
  const block = page.locator(
    `.reader-page .reader-page-block[data-block-id="${blockA}"]`,
  );
  await expect(block).toBeVisible();
  await block.click();
  const panel = page.getByTestId("ask-panel");
  await panel
    .getByLabel("Your question")
    .fill("Will the POST response get lost?");
  await panel.getByTestId("ask-submit").click();
  // The failed attempt keeps the question and shows an explicit error.
  await expect(panel.getByRole("alert")).toContainText(
    "press Ask again to retry the same submission",
  );
  await expect(panel.getByLabel("Your question")).toHaveValue(
    "Will the POST response get lost?",
  );

  await panel.getByTestId("ask-submit").click();
  await expect(panel.getByTestId("ask-answer-text")).toContainText(
    "First line of the answer.",
  );
  // Both attempts carried the same idempotency key: no duplicate Ask.
  expect(calls).toHaveLength(2);
  expect(calls[0]!["idempotencyKey"]).toBeTruthy();
  expect(calls[1]!["idempotencyKey"]).toBe(calls[0]!["idempotencyKey"]);
});

test("transient polling failures recover automatically, then pause with manual retry", async ({
  page,
  context,
}) => {
  const counter = { n: 0 };
  meRoute(context);
  documentRoute(context);
  interactionsRoute(context, new Map());
  conversationsRoute(context);
  sttStatusRoute(context);
  askSubmitRoute(context, () => ({
    status: 201,
    json: interaction({ status: "queued", answer: null }),
  }));
  context.route(`**/api/runs/${runId}`, (route) => {
    counter.n += 1;
    if (counter.n <= 2) {
      return route.fulfill({
        status: 500,
        json: { error: "INTERNAL_ERROR", message: "boom" },
      });
    }
    if (counter.n === 3) {
      // Third consecutive failure: polling pauses with a visible retry.
      return route.fulfill({
        status: 500,
        json: { error: "INTERNAL_ERROR", message: "boom" },
      });
    }
    return route.fulfill({ status: 200, json: succeededRun(displayAnswer) });
  });

  await page.goto(`/#/documents/${documentId}`);
  const block = page.locator(
    `.reader-page .reader-page-block[data-block-id="${blockA}"]`,
  );
  await expect(block).toBeVisible();
  await block.click();
  const panel = page.getByTestId("ask-panel");
  await panel.getByLabel("Your question").fill("Does polling recover?");
  await panel.getByTestId("ask-submit").click();
  // Two transient failures: still auto-retrying, no terminal error.
  await expect(page.getByTestId("ask-poll-status")).toContainText(
    "Connection issue — retrying…",
  );
  // Third failure pauses polling with an explicit error and manual retry.
  await expect(page.getByTestId("ask-poll-status")).toContainText(
    "Lost connection to the server",
  );
  await expect(panel.getByTestId("ask-poll-retry")).toBeVisible();
  await panel.getByTestId("ask-poll-retry").click();
  await expect(panel.getByTestId("ask-answer-text")).toContainText(
    "First line of the answer.",
  );
});

test("reopening the panel recovers an active run from history", async ({
  page,
  context,
}) => {
  const active = interaction({
    status: "running",
    answer: null,
    completedAt: null,
  });
  meRoute(context);
  documentRoute(context);
  interactionsRoute(context, new Map([[blockA, [active]]]));
  conversationsRoute(context);
  sttStatusRoute(context);
  const counter = { n: 0 };
  context.route(`**/api/runs/${runId}`, (route) => {
    counter.n += 1;
    return route.fulfill({
      status: 200,
      json:
        counter.n === 1
          ? {
              ...succeededRun(displayAnswer),
              status: "running",
              result: null,
              completedAt: null,
            }
          : succeededRun(displayAnswer),
    });
  });

  await page.goto(`/#/documents/${documentId}`);
  const block = page.locator(
    `.reader-page .reader-page-block[data-block-id="${blockA}"]`,
  );
  await expect(block).toBeVisible();
  await block.click();
  const panel = page.getByTestId("ask-panel");
  // No submission in this session, yet the active run is recovered and polled.
  await expect(panel.getByTestId("ask-answer")).toContainText("Running");
  await expect(panel.getByTestId("ask-answer-text")).toContainText(
    "First line of the answer.",
    { timeout: 20_000 },
  );
});

test("submission is disabled offline with an explicit explanation", async ({
  page,
  context,
}) => {
  meRoute(context);
  documentRoute(context);
  interactionsRoute(context, new Map());
  conversationsRoute(context);
  sttStatusRoute(context);
  let askCalled = false;
  context.route("**/api/ask", (route) => {
    askCalled = true;
    return route.fallback();
  });

  await page.goto(`/#/documents/${documentId}`);
  const block = page.locator(
    `.reader-page .reader-page-block[data-block-id="${blockA}"]`,
  );
  await expect(block).toBeVisible();
  await block.click();
  const panel = page.getByTestId("ask-panel");
  await expect(panel).toBeVisible();
  await panel.getByLabel("Your question").fill("Offline question?");
  // Emulate the reader going offline (event listener flips the page state).
  await page.evaluate(() => window.dispatchEvent(new Event("offline")));
  await expect(page.getByTestId("ask-offline-note")).toBeVisible();
  await expect(panel.getByTestId("ask-submit")).toBeDisabled();
  expect(askCalled).toBe(false);
});

test("persistent conversation: new conversation, follow-ups, reload and resume", async ({
  page,
  context,
}) => {
  const convId = "50000000-0000-4000-8000-000000000001";
  const turn1Run = "40000000-0000-4000-8000-000000000010";
  const turn2Run = "40000000-0000-4000-8000-000000000011";
  const answer1 = "First answer: $E_{total}$ stays constant.";
  const answer2 =
    "Follow-up: kinetic energy converts. $$E_k = \\frac{1}{2}mv^2$$";
  const conversation = {
    id: convId,
    documentId,
    revisionId,
    blockId: blockA,
    state: "active" as const,
    createdAt: "2026-12-08T10:00:00.000Z",
    updatedAt: "2026-12-08T10:00:00.000Z",
  };
  // Live turn state: the POST handler queues a turn, the run mock settles it,
  // and the detail mock renders whatever is current — no manual syncing.
  const turnState = new Map<
    string,
    { question: string; answer: string | null; status: string }
  >();
  const detail = () => ({
    conversation,
    turns: [...turnState.entries()].map(([runId, t]) => ({
      runId,
      question: t.question,
      answer: t.answer === null ? null : { text: t.answer },
      status: t.status,
      errorCode: null,
      createdAt: "2026-12-08T10:00:00.000Z",
      completedAt: t.status === "succeeded" ? "2026-12-08T10:00:05.000Z" : null,
    })),
  });

  meRoute(context);
  documentRoute(context);
  interactionsRoute(context, new Map());
  conversationsRoute(context);
  sttStatusRoute(context);
  let started = false;
  conversationsRoute(context, {
    list: () => (started ? [conversation] : []),
    detail: (id) => (id === convId ? detail() : null),
  });
  // Registered after the helper so it wins for POST /api/ask/conversations.
  context.route("**/api/ask/conversations", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    started = true;
    return route.fulfill({ status: 201, json: conversation });
  });
  const askCalls: Record<string, unknown>[] = [];
  context.route("**/api/ask", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const body = JSON.parse(route.request().postData() ?? "{}") as Record<
      string,
      unknown
    >;
    askCalls.push(body);
    const conversationCalls = askCalls.filter(
      (c) => c.conversationId === convId,
    );
    const runId =
      body.conversationId === convId
        ? conversationCalls.length === 1
          ? turn1Run
          : turn2Run
        : "40000000-0000-4000-8000-000000000009";
    if (body.conversationId === convId) {
      turnState.set(runId, {
        question: String(body.question),
        answer: null,
        status: "queued",
      });
    }
    return route.fulfill({
      status: 201,
      json: interaction({
        id: runId,
        question: String(body.question),
        status: "queued",
        answer: null,
        completedAt: null,
      }),
    });
  });
  const runAnswer = (id: string, text: string) => ({
    id,
    status: "succeeded",
    runType: "contextual_ask",
    createdAt: "2026-12-08T10:00:00.000Z",
    providerName: "fake",
    modelName: "lemma-fake-model",
    startedAt: "2026-12-08T10:00:01.000Z",
    completedAt: "2026-12-08T10:00:05.000Z",
    result: { text },
    errorCode: null,
    usage: null,
  });
  context.route(`**/api/runs/${turn1Run}`, (route) => {
    const t = turnState.get(turn1Run);
    if (t) {
      t.status = "succeeded";
      t.answer = answer1;
    }
    return route.fulfill({ status: 200, json: runAnswer(turn1Run, answer1) });
  });
  context.route(`**/api/runs/${turn2Run}`, (route) => {
    const t = turnState.get(turn2Run);
    if (t) {
      t.status = "succeeded";
      t.answer = answer2;
    }
    return route.fulfill({ status: 200, json: runAnswer(turn2Run, answer2) });
  });

  await page.goto(`/#/documents/${documentId}`);
  const reader = page.locator(".reader-page");
  await expect(reader).toHaveAttribute("data-layout-id", /scientific-v1/);
  const block = reader.locator(`.reader-page-block[data-block-id="${blockA}"]`);
  await expect(block).toBeVisible();
  const layoutBefore = await reader.getAttribute("data-layout-id");
  await block.click();
  const panel = page.getByTestId("ask-panel");
  await expect(panel).toBeVisible();

  // Start a new conversation and ask the first question.
  await panel.getByTestId("ask-new-conversation").click();
  await expect(panel.getByTestId("ask-conversation-open")).toBeVisible();
  await panel.getByLabel("Follow-up question").fill("Why is energy conserved?");
  await panel.getByTestId("ask-submit").click();
  await expect(panel.getByTestId("ask-answer-text")).toContainText(
    "First answer",
  );
  expect(askCalls[0]!["conversationId"]).toBe(convId);

  // Follow-up referencing the previous answer; chronological rendering.
  await panel.getByLabel("Follow-up question").fill("And kinetic energy?");
  await panel.getByTestId("ask-submit").click();
  await expect(panel.getByTestId("ask-answer-text")).toContainText(
    "Follow-up: kinetic energy converts",
  );
  expect(askCalls[1]!["conversationId"]).toBe(convId);
  // Distinct idempotency keys for the two turns.
  expect(askCalls[1]!["idempotencyKey"]).not.toBe(
    askCalls[0]!["idempotencyKey"],
  );
  await expect(panel.getByTestId("ask-turn")).toHaveCount(2);
  await expect(
    panel.getByTestId("ask-turn").nth(1).getByTestId("ask-turn-answer"),
  ).toContainText("Follow-up");
  await expect(
    panel.getByTestId("ask-turn-answer").first().locator(".katex"),
  ).toBeVisible();
  await expect(
    panel.getByTestId("ask-turn").nth(1).locator(".math-display .katex"),
  ).toBeVisible();

  // Layout untouched by the conversation UI.
  expect(await reader.getAttribute("data-layout-id")).toBe(layoutBefore);

  // Reload: resume the same conversation with both turns committed.
  await page.reload();
  await expect(reader).toHaveAttribute("data-layout-id", /scientific-v1/);
  const reloadedBlock = reader.locator(
    `.reader-page-block[data-block-id="${blockA}"]`,
  );
  await expect(reloadedBlock).toBeVisible();
  await reloadedBlock.click();
  const reopened = page.getByTestId("ask-panel");
  await reopened.getByTestId("ask-conversation-item").click();
  await expect(reopened.getByTestId("ask-turn")).toHaveCount(2);
  await expect(reopened.getByTestId("ask-turn-question").first()).toContainText(
    "Why is energy conserved?",
  );
  await expect(reopened.getByTestId("ask-turn-answer").first()).toContainText(
    "First answer",
  );
  await expect(reopened.getByTestId("ask-turn-answer").nth(1)).toContainText(
    "Follow-up",
  );
});

test("switching conversations keeps submissions isolated and resumes polling per conversation", async ({
  page,
  context,
}) => {
  const convA = "50000000-0000-4000-8000-000000000010";
  const convB = "50000000-0000-4000-8000-000000000011";
  const runA = "40000000-0000-4000-8000-000000000020";
  const runB = "40000000-0000-4000-8000-000000000021";
  const convMeta = (id: string) => ({
    id,
    documentId,
    revisionId,
    blockId: blockA,
    state: "active" as const,
    createdAt: "2026-12-08T10:00:00.000Z",
    updatedAt: "2026-12-08T10:00:00.000Z",
  });
  // Per-conversation live turn state.
  const turns = new Map<
    string,
    Map<string, { question: string; answer: string | null; status: string }>
  >(
    new Map([
      [convA, new Map()],
      [convB, new Map()],
    ]),
  );
  let createdCount = 0;
  meRoute(context);
  documentRoute(context);
  interactionsRoute(context, new Map());
  sttStatusRoute(context);
  conversationsRoute(context, {
    list: () => [convA, convB].slice(0, createdCount).reverse().map(convMeta),
    detail: (id) => ({
      conversation: convMeta(id),
      turns: [...(turns.get(id)?.entries() ?? [])].map(([runId, t]) => ({
        runId,
        question: t.question,
        answer: t.answer === null ? null : { text: t.answer },
        status: t.status,
        errorCode: null,
        createdAt: "2026-12-08T10:00:00.000Z",
        completedAt:
          t.status === "succeeded" ? "2026-12-08T10:00:05.000Z" : null,
      })),
    }),
  });
  // POST creates conversations in order A then B.
  context.route("**/api/ask/conversations", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    createdCount += 1;
    return route.fulfill({
      status: 201,
      json: convMeta(createdCount === 1 ? convA : convB),
    });
  });
  const askCalls: Record<string, unknown>[] = [];
  context.route("**/api/ask", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const body = JSON.parse(route.request().postData() ?? "{}") as Record<
      string,
      unknown
    >;
    askCalls.push(body);
    const convId = String(body.conversationId);
    const runId = convId === convA ? runA : runB;
    turns.get(convId)!.set(runId, {
      question: String(body.question),
      answer: null,
      status: "queued",
    });
    return route.fulfill({
      status: 201,
      json: interaction({
        id: runId,
        question: String(body.question),
        status: "queued",
        answer: null,
        completedAt: null,
      }),
    });
  });
  const runJson = (id: string, status: string, text: string | null) => ({
    id,
    status,
    runType: "contextual_ask",
    createdAt: "2026-12-08T10:00:00.000Z",
    providerName: "fake",
    modelName: "lemma-fake-model",
    startedAt: "2026-12-08T10:00:01.000Z",
    completedAt: status === "succeeded" ? "2026-12-08T10:00:05.000Z" : null,
    result: text === null ? null : { text },
    errorCode: null,
    usage: null,
  });
  // Turn A stays running for two polls, then succeeds; turn B succeeds at once.
  let pollsA = 0;
  context.route(`**/api/runs/${runA}`, (route) => {
    pollsA += 1;
    const done = pollsA > 2;
    const t = turns.get(convA)!.get(runA)!;
    t.status = done ? "succeeded" : "running";
    t.answer = done ? "Answer in A." : null;
    return route.fulfill({
      status: 200,
      json: runJson(runA, t.status, t.answer),
    });
  });
  context.route(`**/api/runs/${runB}`, (route) => {
    const t = turns.get(convB)!.get(runB)!;
    t.status = "succeeded";
    t.answer = "Answer in B.";
    return route.fulfill({
      status: 200,
      json: runJson(runB, "succeeded", t.answer),
    });
  });

  await page.goto(`/#/documents/${documentId}`);
  const reader = page.locator(".reader-page");
  await expect(reader).toHaveAttribute("data-layout-id", /scientific-v1/);
  const block = reader.locator(`.reader-page-block[data-block-id="${blockA}"]`);
  await expect(block).toBeVisible();
  await block.click();
  const panel = page.getByTestId("ask-panel");
  await expect(panel).toBeVisible();

  // Submit the same question text in conversation A (stays running).
  await panel.getByTestId("ask-new-conversation").click();
  await expect(panel.getByTestId("ask-conversation-open")).toBeVisible();
  await panel.getByLabel("Follow-up question").fill("Same question?");
  await panel.getByTestId("ask-submit").click();
  await expect(panel.getByTestId("ask-answer-text")).toBeHidden();
  await expect(panel.getByTestId("ask-answer")).toBeVisible();
  expect(askCalls[0]!["conversationId"]).toBe(convA);

  // Switch to a new conversation B and submit the identical text: the
  // idempotency key must be scoped per conversation, so this is a new turn.
  await panel.getByTestId("ask-new-conversation").click();
  await panel.getByLabel("Follow-up question").fill("Same question?");
  await panel.getByTestId("ask-submit").click();
  await expect(panel.getByTestId("ask-answer-text")).toContainText(
    "Answer in B.",
  );
  expect(askCalls[1]!["conversationId"]).toBe(convB);
  expect(askCalls[1]!["idempotencyKey"]).not.toBe(
    askCalls[0]!["idempotencyKey"],
  );

  // Switch back to A: its still-running turn is recovered from the detail and
  // keeps polling until terminal, without being disturbed by B.
  await panel.getByTestId("ask-conversation-item").click();
  await expect(panel.getByTestId("ask-conversation-open")).toBeVisible();
  await expect(panel.getByTestId("ask-turn")).toHaveCount(1);
  await expect(panel.getByTestId("ask-turn-answer")).toContainText(
    "Answer in A.",
  );
  await expect(panel.getByTestId("ask-turn-question")).toContainText(
    "Same question?",
  );
});
