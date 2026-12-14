import { join } from "node:path";
import type {
  RunStatus,
  TutorConversation,
  TutorConversationDetail,
} from "@lemma/contracts";
import {
  expect,
  test,
  type BrowserContext,
  type Locator,
  type Page,
  type Route,
} from "@playwright/test";
import { scientificLesson } from "./fixtures/scientific-lesson";

const A = "60000000-0000-4000-8000-000000000001";
const B = "60000000-0000-4000-8000-000000000002";
const RUN = "70000000-0000-4000-8000-000000000001";
const DOMAIN = "80000000-0000-4000-8000-000000000001";
const CONCEPT = "80000000-0000-4000-8000-000000000002";
const STAMP = "2026-12-10T10:00:00.000Z";
const GRAPH_FIELDS = {
  lifecycle: "active",
  createdAt: STAMP,
  updatedAt: STAMP,
};
const ROME = {
  ...GRAPH_FIELDS,
  id: DOMAIN,
  parentId: null,
  name: "Ancient Rome",
  description: "History and literature",
};
const QUESTION = "How does 季語 work in haiku?";
const EARLIEST = "Why compare a poem and a painting?";
const LATEST = "余白はどのように読めますか。";
const REPLY =
  "A season word places a poem in time without describing the weather. It can bring a set of shared associations into a few lines.";

const conversation = (
  id = A,
  intent: TutorConversation["intent"] = "learning",
): TutorConversation => ({
  id,
  kind: "global",
  intent,
  documentId: null,
  revisionId: null,
  blockId: null,
  state: "active",
  createdAt: STAMP,
  updatedAt: STAMP,
});
const committedTurn = (
  index: number,
  question: string,
): TutorConversationDetail["turns"][number] => ({
  runId: `70000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
  question,
  attachments: [],
  status: "succeeded",
  answer: { text: REPLY },
  createdAt: STAMP,
  completedAt: STAMP,
  errorCode: null,
});

type AskBody = {
  question: string;
  idempotencyKey: string;
  conversationId: string;
  intent: string;
};
function accepted(route: Route, body: AskBody, status = 201) {
  return route.fulfill({
    status,
    json: {
      ...body,
      idempotencyKey: undefined,
      id: RUN,
      status: "queued",
      attachments: [],
      answer: null,
      createdAt: STAMP,
      completedAt: null,
      errorCode: null,
    },
  });
}

function hold() {
  const { promise: until, resolve: release } = Promise.withResolvers<void>();
  return { until, release };
}

async function installApi(context: BrowserContext) {
  let owner = "learner-a";
  const role = "learner";
  let onboarding = "skipped";
  let domainError: 401 | false = false;
  let listError = false;
  let signedOut = false;
  let runStatus: RunStatus = "running";
  const posts: string[] = [];
  const reads: string[] = [];
  const asks: AskBody[] = [];
  let history: TutorConversation[] = [];
  let turns: TutorConversationDetail["turns"] = [];
  let create: (route: Route, number: number) => Promise<void> = (route) =>
    route.fulfill({ status: 201, json: conversation() });
  let admit: (route: Route, body: AskBody, number: number) => Promise<void> = (
    route,
    body,
  ) => accepted(route, body);
  await context.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    if (request.method() === "POST") posts.push(path);
    if (request.method() === "GET") reads.push(path);
    if (path === "/api/me")
      return signedOut
        ? route.fulfill({ status: 401, json: { error: "UNAUTHENTICATED" } })
        : route.fulfill({
            json: {
              id: owner,
              name: owner === "learner-a" ? "Sam" : "Avery",
              email: `${owner}@lemma.test`,
              role,
            },
          });
    if (path === "/api/auth/sign-out") {
      signedOut = true;
      return route.fulfill({ json: { success: true } });
    }
    if (path === "/api/auth/sign-in/email") {
      signedOut = false;
      return route.fulfill({ json: { success: true } });
    }
    if (path === "/api/onboarding")
      return route.fulfill({
        json: { status: onboarding, conversationId: null, updatedAt: STAMP },
      });
    if (path === "/api/onboarding/skip") {
      onboarding = "skipped";
      return route.fulfill({
        json: { status: onboarding, conversationId: null, updatedAt: STAMP },
      });
    }
    if (path === "/api/onboarding/learning-conversation")
      return create(route, posts.filter((entry) => entry === path).length);
    if (path === "/api/ask/conversations")
      return listError
        ? route.fulfill({ status: 503, json: { error: "UNAVAILABLE" } })
        : route.fulfill({ json: history });
    if (
      path === `/api/ask/conversations/${A}` ||
      path === `/api/ask/conversations/${B}`
    )
      return route.fulfill({
        json: { conversation: conversation(path.split("/").at(-1)), turns },
      });
    if (path === "/api/ask") {
      const body = request.postDataJSON() as AskBody;
      asks.push(body);
      return admit(route, body, asks.length);
    }
    if (path === `/api/runs/${RUN}/cancel`)
      runStatus = "cancellation_requested";
    if (path.startsWith("/api/runs/"))
      return route.fulfill({ json: { id: RUN, status: runStatus } });
    if (path === "/api/runs") return route.fulfill({ json: [] });
    if (path === "/api/documents")
      return route.fulfill({
        json: [
          { ...scientificLesson, title: scientificLesson.ast.title },
          {
            ...scientificLesson,
            id: B,
            title: "余白を読む · Reading negative space",
          },
          { ...scientificLesson, id: DOMAIN, title: "Reading an inscription" },
        ],
      });
    if (path === `/api/documents/${scientificLesson.id}`)
      return route.fulfill({ json: scientificLesson });
    if (path === "/api/graph/domains")
      return domainError
        ? route.fulfill({
            status: domainError,
            json: { error: "UNAUTHENTICATED" },
          })
        : route.fulfill({
            json: {
              domains:
                onboarding === "not_started"
                  ? []
                  : [
                      ROME,
                      {
                        ...GRAPH_FIELDS,
                        id: B,
                        parentId: null,
                        name: "日本語",
                        description: "Language and poetry",
                      },
                    ],
              nextAfter: null,
            },
          });
    if (path === `/api/graph/domains/${DOMAIN}`) {
      return route.fulfill({
        json: {
          domain: ROME,
          parent: null,
          children: [],
          childrenTruncated: false,
          concepts: [],
          conceptsTruncated: false,
        },
      });
    }
    if (path === `/api/graph/concepts/${CONCEPT}`) {
      return route.fulfill({
        json: {
          concept: {
            ...GRAPH_FIELDS,
            id: CONCEPT,
            name: "Rhetoric",
            definition: "The art of persuasion.",
            aliases: [],
          },
          domains: [],
          domainsTruncated: false,
          skills: [],
          skillsTruncated: false,
          associations: [],
          associationsTruncated: false,
        },
      });
    }
    if (path === "/api/graph/membership") {
      const query = new URL(route.request().url()).searchParams;
      return route.fulfill({
        json: {
          kind: "domain_concept",
          exists:
            query.get("domainId") === DOMAIN &&
            query.get("conceptId") === CONCEPT,
        },
      });
    }
    return route.fulfill({ status: 404, json: { error: "NOT_FOUND" } });
  });
  return {
    reads,
    posts,
    asks,
    creates: () =>
      posts.filter((path) => path === "/api/onboarding/learning-conversation")
        .length,
    account(id: string) {
      owner = id;
    },
    onboarding(value: string) {
      onboarding = value;
    },
    failDomains(value: typeof domainError) {
      domainError = value;
    },
    failList(value: boolean) {
      listError = value;
    },
    history(value: typeof history) {
      history = value;
    },
    turns(value: typeof turns) {
      turns = value;
    },
    status(value: RunStatus) {
      runStatus = value;
    },
    create(handler: typeof create) {
      create = handler;
    },
    admit(handler: typeof admit) {
      admit = handler;
    },
  };
}

const input = (page: Page) => page.getByLabel("Your message");
const homeSend = (page: Page) => page.getByTestId("home-send");
async function inViewport(page: Page, target: Locator) {
  await expect(target).toBeVisible();
  const viewport = page.viewportSize()!;
  const rect = (await target.boundingBox())!;
  expect(rect.y).toBeGreaterThanOrEqual(0);
  expect(rect.y + rect.height).toBeLessThanOrEqual(viewport.height);
  expect(rect.width).toBeGreaterThanOrEqual(48);
  expect(rect.height).toBeGreaterThanOrEqual(48);
}

async function capture(page: Page, name: string) {
  const dir = process.env["LEMMA_F1_CAPTURE_DIR"];
  if (dir) await page.screenshot({ path: join(dir, `${name}.png`) });
}

test("Home freezes a single first send; focus and edits do no work", async ({
  page,
  context,
}) => {
  const api = await installApi(context);
  const creation = hold();
  const admission = hold();
  api.create(async (route) => {
    await creation.until;
    await route.fulfill({ status: 201, json: conversation() });
  });
  api.admit(async (route, body) => {
    await admission.until;
    await accepted(route, body);
  });
  await page.goto("/");
  await input(page).focus();
  await input(page).fill(` ${QUESTION} `);
  await expect(homeSend(page)).toBeEnabled();
  expect(api.posts).toEqual([]);
  await homeSend(page).evaluate((button) => {
    (button as HTMLButtonElement).click();
    (button as HTMLButtonElement).click();
    (button as HTMLButtonElement).form?.requestSubmit();
  });
  await expect.poll(api.creates).toBe(1);
  await expect(
    page.getByText("Creating a conversation…", { exact: true }),
  ).toBeVisible();
  expect(api.asks).toEqual([]);
  creation.release();
  await expect
    .poll(() => api.asks)
    .toEqual([
      {
        conversationId: A,
        intent: "learning",
        question: QUESTION,
        idempotencyKey: expect.any(String),
      },
    ]);
  await expect(
    page.getByText("Sending your message…", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Cancel", exact: true }),
  ).toHaveCount(0);
  admission.release();
  await expect(page).toHaveURL(new RegExp(`#/agent/${A}$`));
  await expect(page.getByTestId("turn-question")).toHaveText(QUESTION);
  await expect(page.getByTestId("turn-answer")).toHaveCount(0);
  expect(api.creates()).toBe(1);
  expect(api.asks).toHaveLength(1);
});

test("definitive rejection can retry; invalid create reconciles without guessing", async ({
  page,
  context,
}) => {
  const api = await installApi(context);
  api.create((route, n) =>
    n === 1
      ? route.fulfill({
          status: 403,
          json: {
            error: "ORIGIN_NOT_TRUSTED",
            message: "Request origin is not allowed.",
          },
        })
      : route.fulfill({
          status: 201,
          json: { ...conversation(), id: "invalid" },
        }),
  );
  api.history([conversation(A, "onboarding"), conversation(B)]);
  await page.goto("/");
  await input(page).fill(QUESTION);
  await homeSend(page).click();
  await expect(
    page.getByRole("alert").filter({ hasText: "creation rejected" }),
  ).toBeVisible();
  await expect(input(page)).toHaveValue(QUESTION);
  await homeSend(page).click();
  await expect(
    page.getByRole("alert").filter({ hasText: "creation is unconfirmed" }),
  ).toBeVisible();
  await expect(homeSend(page)).toBeDisabled();
  expect(api.asks).toEqual([]);
  await expect(
    page.getByText(/unconfirmed empty conversation may still exist/),
  ).toBeVisible();
  await page
    .getByRole("button", { name: /^Learning conversation Updated/ })
    .click();
  await expect(page.getByText(/Conversation ready/)).toBeVisible();
  expect(api.asks).toEqual([]);
  await homeSend(page).click();
  await expect(page).toHaveURL(new RegExp(`#/agent/${B}$`));
  expect(api.asks[0]?.conversationId).toBe(B);
  expect(api.creates()).toBe(2);
});

test("lost create with failed or empty list requires explicit new conversation decision", async ({
  page,
  context,
}) => {
  const api = await installApi(context);
  api.failList(true);
  api.create((route, n) =>
    n === 1
      ? route.abort("timedout")
      : route.fulfill({ status: 201, json: conversation(B) }),
  );
  await page.goto("/");
  await input(page).fill(QUESTION);
  await homeSend(page).click();
  await expect(
    page.getByText("Could not check your learning conversations."),
  ).toBeVisible();
  api.failList(false);
  await page.getByRole("button", { name: "Retry conversation list" }).click();
  await expect(
    page.getByText("No continuable learning conversations were found."),
  ).toBeVisible();
  expect(api.creates()).toBe(1);
  await page
    .getByRole("button", { name: "Use a new conversation instead" })
    .click();
  await expect(homeSend(page)).toBeEnabled();
  expect(api.creates()).toBe(1);
  await homeSend(page).click();
  await expect(page).toHaveURL(new RegExp(`#/agent/${B}$`));
  expect(api.creates()).toBe(2);
});

test("admission rejection and lost replay stay in the confirmed conversation", async ({
  page,
  context,
}) => {
  const api = await installApi(context);
  api.admit((route, body, n) => {
    if (n === 1)
      return route.fulfill({
        status: 400,
        json: { error: "VALIDATION_ERROR", message: "Invalid question" },
      });
    if (n === 2) return route.abort("failed");
    return accepted(route, body, 200);
  });
  await page.goto("/");
  await input(page).fill(QUESTION);
  await homeSend(page).click();
  await expect(page.getByText(/message was not admitted/)).toBeVisible();
  await expect(input(page)).toHaveValue(QUESTION);
  await input(page).fill(LATEST);
  await homeSend(page).click();
  await expect(page.getByText(/admission is unconfirmed/)).toBeVisible();
  await expect(homeSend(page)).toHaveText("Retry send");
  await homeSend(page).click();
  await expect(page).toHaveURL(new RegExp(`#/agent/${A}$`));
  expect(api.creates()).toBe(1);
  expect(api.asks).toHaveLength(3);
  expect(api.asks[1]).toEqual(api.asks[2]);
  expect(api.asks[1]?.idempotencyKey).not.toBe(api.asks[0]?.idempotencyKey);
  expect(api.asks[1]?.question).toBe(LATEST);
});

test("review R9: terminal replay can retry a failed initial detail read", async ({
  page,
  context,
}) => {
  const api = await installApi(context);
  const committed = committedTurn(1, QUESTION);
  const { runId, ...turn } = committed;
  api.admit((route, body, n) => {
    if (n === 1) {
      api.turns([committed]);
      return route.abort("failed");
    }
    return route.fulfill({
      status: 200,
      json: {
        ...turn,
        id: runId,
        conversationId: body.conversationId,
        intent: body.intent,
        answer: { text: "Receipt only; do not render this reply." },
      },
    });
  });
  const detailPath = `/api/ask/conversations/${A}`;
  let detailAvailable = false;
  await context.route(`**${detailPath}`, (route) =>
    detailAvailable
      ? route.fallback()
      : route.fulfill({
          status: 503,
          json: { message: "Conversation temporarily unavailable" },
        }),
  );
  await page.goto("/");
  await input(page).fill(QUESTION);
  await homeSend(page).click();
  await expect(homeSend(page)).toHaveText("Retry send");
  await homeSend(page).click();
  const question = page.getByTestId("turn-question");
  await expect(question).toHaveText(QUESTION);
  await expect(question).toHaveAttribute("id", `turn-${runId}`);
  await expect(page.getByRole("alert")).toHaveText(
    "Conversation temporarily unavailable",
  );
  await expect(page.getByTestId("turn-answer")).toHaveCount(0);
  detailAvailable = true;
  await page
    .getByRole("button", { name: "Retry conversation" })
    .click({ timeout: 2_500 });
  await expect(page.getByTestId("turn-answer")).toHaveText(REPLY);
  await expect(question).toHaveCount(1);
  await expect(question).toHaveAttribute("id", `turn-${runId}`);
  expect(api.reads.filter((path) => path === detailPath)).toHaveLength(1);
  expect(api.reads).not.toContain(`/api/runs/${runId}`);
  expect(api.creates()).toBe(1);
  expect(api.asks).toHaveLength(2);
  expect(api.asks[1]).toEqual(api.asks[0]);
});

test("review R10: a successful HTTP response with malformed status preserves the first send", async ({
  page,
  context,
}) => {
  const api = await installApi(context);
  api.admit((route, body, n) => {
    if (n !== 1) return accepted(route, body, 200);
    const { runId, ...turn } = committedTurn(1, body.question);
    return route.fulfill({
      status: 201,
      json: {
        ...turn,
        id: runId,
        conversationId: body.conversationId,
        intent: body.intent,
        status: "unrecognized",
      },
    });
  });
  await page.goto("/");
  await input(page).fill(QUESTION);
  await homeSend(page).click();
  await expect(homeSend(page)).toHaveText("Retry send");
  await expect(input(page)).toHaveValue(QUESTION);
  await expect(page).toHaveURL(/#\/$/);
  await homeSend(page).click();
  await expect(page.getByTestId("turn-pending")).toContainText(QUESTION);
  expect(api.creates()).toBe(1);
  expect(api.asks).toHaveLength(2);
  expect(api.asks[1]).toEqual(api.asks[0]);
});

test("editing unresolved admission requires an explicit abandon", async ({
  page,
  context,
}) => {
  const api = await installApi(context);
  api.admit((route, body, n) =>
    n === 1 ? route.abort("failed") : accepted(route, body),
  );
  await page.goto("/");
  await input(page).fill(QUESTION);
  await homeSend(page).click();
  await expect(page.getByText(/admission is unconfirmed/)).toBeVisible();
  await input(page).fill(LATEST);
  await expect(homeSend(page)).toBeDisabled();
  await expect(
    page.getByText(/original message in the conversation/),
  ).toBeVisible();
  await page.getByRole("button", { name: "Abandon previous send" }).click();
  await homeSend(page).click();
  await expect(page).toHaveURL(new RegExp(`#/agent/${A}$`));
  expect(api.creates()).toBe(1);
  expect(api.asks).toHaveLength(2);
  expect(api.asks[1]).toMatchObject({ question: LATEST, conversationId: A });
  expect(api.asks[1]?.idempotencyKey).not.toBe(api.asks[0]?.idempotencyKey);
});

for (const boundary of ["cancel", "leave and return"] as const)
  test(`${boundary} before admission needs a new explicit Send`, async ({
    page,
    context,
  }) => {
    const api = await installApi(context);
    const creation = hold();
    api.create(async (route) => {
      await creation.until;
      await route.fulfill({ status: 201, json: conversation() });
    });
    await page.goto("/");
    await input(page).fill(QUESTION);
    await homeSend(page).click();
    await expect.poll(api.creates).toBe(1);
    if (boundary === "cancel")
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
    else {
      await page.getByRole("link", { name: "Library", exact: true }).click();
      await expect(
        page.getByRole("heading", { name: "Library", exact: true }),
      ).toBeVisible();
      await page.goBack();
      await expect(input(page)).toHaveValue(QUESTION);
    }
    creation.release();
    const open = page.getByRole("link", { name: "open the conversation" });
    await expect(open).toHaveAttribute("href", `#/agent/${A}`);
    expect(api.asks).toEqual([]);
    await open.click();
    await expect(page).toHaveURL(new RegExp(`#/agent/${A}$`));
    expect(api.asks).toEqual([]);
    await page.goBack();
    await expect(input(page)).toHaveValue(QUESTION);
    await homeSend(page).click();
    await expect(page).toHaveURL(new RegExp(`#/agent/${A}$`));
    expect(api.creates()).toBe(1);
    expect(api.asks).toHaveLength(1);
  });

test("leaving after dispatch cannot redirect or clear a different draft", async ({
  page,
  context,
}) => {
  const api = await installApi(context);
  const admission = hold();
  api.admit(async (route, body) => {
    await admission.until;
    await accepted(route, body);
  });
  await page.goto("/");
  await input(page).fill(QUESTION);
  await homeSend(page).click();
  await expect.poll(() => api.asks.length).toBe(1);
  await page.getByRole("link", { name: "Agent", exact: true }).click();
  await input(page).fill(LATEST);
  const settled = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/ask",
  );
  admission.release();
  await settled;
  await expect(page).toHaveURL(/#\/agent$/);
  await expect(input(page)).toHaveValue(LATEST);
  api.history([conversation()]);
  api.turns([committedTurn(1, QUESTION)]);
  await page.getByRole("link", { name: "Home", exact: true }).click();
  await expect(input(page)).toHaveValue("");
  await page
    .getByRole("link", { name: /^Learning conversation Updated/ })
    .click();
  await expect(page.getByTestId("turn-question")).toHaveText(QUESTION);
  await expect(page.getByTestId("turn-answer")).toHaveText(REPLY);
});

test("account switch fences a late creation response", async ({
  page,
  context,
}) => {
  const api = await installApi(context);
  const creation = hold();
  api.create(async (route) => {
    await creation.until;
    await route.fulfill({ status: 201, json: conversation() });
  });
  await page.goto("/");
  await input(page).fill(QUESTION);
  await homeSend(page).click();
  await expect.poll(api.creates).toBe(1);
  api.account("learner-b");
  await page.evaluate(() => dispatchEvent(new Event("online")));
  await expect(input(page)).toHaveValue("");
  await input(page).fill(LATEST);
  const settled = page.waitForResponse((response) =>
    response.url().endsWith("/learning-conversation"),
  );
  creation.release();
  await settled;
  await expect(input(page)).toHaveValue(LATEST);
  await expect(
    page.getByRole("link", { name: "open the conversation" }),
  ).toHaveCount(0);
  expect(api.asks).toEqual([]);
});

test("logout during admission drops the old result even after same-account sign-in", async ({
  page,
  context,
}) => {
  const api = await installApi(context);
  const admission = hold();
  api.admit(async (route, body) => {
    await admission.until;
    await accepted(route, body);
  });
  await page.goto("/");
  await input(page).fill(QUESTION);
  await homeSend(page).click();
  await expect.poll(() => api.asks.length).toBe(1);
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await page.getByLabel("Email").fill("learner-a@lemma.test");
  await page.getByLabel("Password").fill("disposable-test-password");
  await page.getByRole("button", { name: "Sign in" }).click();
  await input(page).fill(LATEST);
  const settled = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/ask",
  );
  admission.release();
  await settled;
  await expect(page).toHaveURL(/#\/$/);
  await expect(input(page)).toHaveValue(LATEST);
  await expect(
    page.getByRole("link", { name: "open the conversation" }),
  ).toHaveCount(0);
  expect(api.asks).toHaveLength(1);
});

test("review R1: admission converges on the second visit to the same conversation", async ({
  page,
  context,
}) => {
  const api = await installApi(context);
  const admission = hold();
  api.admit(async (route, body) => {
    await admission.until;
    await accepted(route, body);
  });
  await page.goto(`/#/agent/${A}`);
  await input(page).fill(QUESTION);
  await page.getByTestId("turn-submit").click();
  await expect.poll(() => api.asks.length).toBe(1);
  await page.goto(`/#/agent/${B}`);
  await expect(input(page)).toHaveValue("");
  await page.goto(`/#/agent/${A}`);
  await expect(page.getByTestId("local-submission")).toContainText("Sending");
  await expect(page.getByText(/^Say hello/)).toBeVisible();
  admission.release();
  await expect(page.getByTestId("turn-pending")).toContainText(QUESTION);
  await expect
    .poll(() => api.reads.filter((path) => path === `/api/runs/${RUN}`))
    .not.toHaveLength(0);
  api.turns([committedTurn(1, QUESTION)]);
  api.status("succeeded");
  await expect(page.getByTestId("turn-answer")).toHaveText(REPLY);
  await expect(page.getByTestId("turn-question")).toHaveCount(1);
  expect(api.asks).toHaveLength(1);
});

for (const stage of ["creation", "admission", "polling"] as const) {
  for (const revoked of [false, true]) {
    test(`review R2: ${stage} 401 waits for ${revoked ? "confirmed revocation" : "same identity"}`, async ({
      page,
      context,
    }) => {
      const api = await installApi(context);
      const verifyStarted = hold();
      const verification = hold();
      api.history([conversation()]);
      const unauthorized = (route: Route) =>
        route.fulfill({ status: 401, json: { error: "UNAUTHENTICATED" } });
      if (stage === "creation") api.create(unauthorized);
      if (stage === "admission")
        api.admit((route, body, n) =>
          n === 1 ? unauthorized(route) : accepted(route, body, 200),
        );
      if (stage === "polling")
        await context.route(`**/api/runs/${RUN}`, unauthorized, { times: 1 });
      await page.goto(stage === "polling" ? `/#/agent/${A}` : "/");
      const send =
        stage === "polling" ? page.getByTestId("turn-submit") : homeSend(page);
      await input(page).fill(QUESTION);
      await context.route(
        "**/api/me",
        async (route) => {
          verifyStarted.release();
          await verification.until;
          if (revoked) await unauthorized(route);
          else await route.fallback();
        },
        { times: 1 },
      );
      await send.click();
      await verifyStarted.until;
      try {
        await expect(
          page.getByRole("navigation", { name: "Primary" }),
        ).toBeVisible({ timeout: 1_500 });
        if (stage === "polling") {
          await expect(page.getByTestId("turn-pending")).toContainText(
            QUESTION,
          );
          await input(page).fill(LATEST);
        } else {
          await expect(input(page)).toHaveValue(QUESTION);
        }
        await expect(send).toBeDisabled();
      } finally {
        verification.release();
      }

      if (revoked) {
        await expect(
          page.getByRole("button", { name: "Sign in" }),
        ).toBeVisible();
        await page.getByLabel("Email").fill("learner-a@lemma.test");
        await page.getByLabel("Password").fill("disposable-test-password");
        await page.getByRole("button", { name: "Sign in" }).click();
        await expect(input(page)).toHaveValue("");
        await expect(page.getByTestId("local-submission")).toHaveCount(0);
        await expect(page.getByTestId("turn-pending")).toHaveCount(0);
        expect(api.asks).toHaveLength(stage === "creation" ? 0 : 1);
      } else if (stage === "creation") {
        await expect(page.getByText(/creation is unconfirmed/)).toBeVisible();
        await page
          .getByRole("button", { name: /^Learning conversation Updated/ })
          .click();
        await expect(input(page)).toHaveValue(QUESTION);
        await send.click();
        await expect(page.getByTestId("turn-pending")).toContainText(QUESTION);
        expect(api.creates()).toBe(1);
        expect(api.asks).toHaveLength(1);
      } else if (stage === "admission") {
        await expect(send).toHaveText("Retry send");
        await send.click();
        await expect(page.getByTestId("turn-pending")).toContainText(QUESTION);
        expect(api.creates()).toBe(1);
        expect(api.asks).toHaveLength(2);
        expect(api.asks[1]).toEqual(api.asks[0]);
      } else {
        api.turns([committedTurn(1, QUESTION)]);
        api.status("succeeded");
        await expect(page.getByTestId("turn-answer")).toHaveText(REPLY);
        await expect(input(page)).toHaveValue(LATEST);
        await expect(send).toBeEnabled();
        expect(api.asks).toHaveLength(1);
      }
    });
  }
}

test("review R3: Home and Agent share one frozen submission across delayed retry", async ({
  page,
  context,
}) => {
  const api = await installApi(context);
  const retry = hold();
  api.history([conversation()]);
  api.admit(async (route, body, n) => {
    if (n === 1) return route.abort("failed");
    await retry.until;
    await accepted(route, body, 200);
  });
  await page.goto("/");
  await input(page).fill(QUESTION);
  await homeSend(page).click();
  await expect(page.getByText(/admission is unconfirmed/)).toBeVisible();
  await page
    .getByRole("link", { name: /^Learning conversation Updated/ })
    .first()
    .click();
  await expect(input(page)).toHaveValue(QUESTION, { timeout: 1_500 });
  await page.getByRole("button", { name: "Retry send" }).click();
  await expect.poll(() => api.asks.length).toBe(2);
  expect(api.asks[1]).toEqual(api.asks[0]);
  await page.getByRole("link", { name: "Home", exact: true }).click();
  await expect(input(page)).toHaveValue(QUESTION);
  await expect(homeSend(page)).toBeDisabled();
  await homeSend(page).evaluate((button) => {
    (button as HTMLButtonElement).form?.requestSubmit();
  });
  retry.release();
  await expect(input(page)).toHaveValue("");
  await expect(page).toHaveURL(/#\/$/);
  await page
    .getByRole("link", { name: /^Learning conversation Updated/ })
    .click();
  await expect(page.getByTestId("turn-pending")).toContainText(QUESTION);
  expect(api.creates()).toBe(1);
  expect(api.asks).toHaveLength(2);
});

test("Agent retries the original key across primary destinations and cancels only the admitted run", async ({
  page,
  context,
}) => {
  const api = await installApi(context);
  api.admit((route, body, n) =>
    n === 1 ? route.abort("failed") : accepted(route, body, 200),
  );
  await page.setViewportSize({ width: 992, height: 1225 });
  await page.goto(`/#/agent/${A}`);
  await input(page).fill(QUESTION);
  await page.getByTestId("turn-submit").click();
  const unresolved = page.getByTestId("local-submission");
  await expect(unresolved).toContainText("Message admission is unconfirmed");
  await expect(unresolved).toContainText(QUESTION);
  await expect(page.getByTestId("turn-cancel")).toHaveCount(0);
  await capture(page, "agent-retry-boox");
  await page.getByRole("link", { name: "Library", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Library", exact: true }),
  ).toBeVisible();
  await page.goBack();
  await expect(input(page)).toHaveValue(QUESTION);
  await page.getByTestId("turn-submit").click();
  const pending = page.getByTestId("turn-pending");
  await expect(pending).toContainText(QUESTION);
  await expect(pending.getByTestId("turn-cancel")).toBeVisible();
  expect(api.asks[1]).toEqual(api.asks[0]);
  await capture(page, "agent-pending-boox");
  await pending.getByTestId("turn-cancel").click();
  await expect(pending).toContainText("Cancellation requested");
  expect(api.posts.filter((path) => path.endsWith("/cancel"))).toEqual([
    `/api/runs/${RUN}/cancel`,
  ]);
  api.turns([
    { ...committedTurn(1, QUESTION), answer: null, status: "cancelled" },
  ]);
  api.status("cancelled");
  await expect(page.getByTestId("turn-status")).toContainText("Cancelled");
  await expect(page.getByTestId("turn-answer")).toHaveCount(0);
  await capture(page, "agent-cancelled-boox");
});

test("review R4: an authoritative active run blocks new Send but not editing", async ({
  page,
  context,
}) => {
  const api = await installApi(context);
  api.turns([
    { ...committedTurn(1, EARLIEST), answer: null, status: "running" },
  ]);
  await page.goto(`/#/agent/${A}`);
  await expect(page.getByTestId("turn-pending")).toContainText(EARLIEST);
  await input(page).fill(QUESTION);
  const send = page.getByRole("button", { name: "Send", exact: true });
  await expect(send).toBeDisabled();
  await input(page).press("Control+Enter");
  await expect(input(page)).toHaveValue(QUESTION);
  api.turns([committedTurn(1, EARLIEST)]);
  api.status("succeeded");
  await expect(send).toBeEnabled();
  expect(api.asks).toEqual([]);
  await send.click();
  await expect.poll(() => api.asks.length).toBe(1);
  expect(api.asks[0]).toMatchObject({ question: QUESTION, conversationId: A });
});

test("review R5/R6: New conversation refreshes open history once on confirmed creation", async ({
  page,
  context,
}) => {
  const api = await installApi(context);
  api.history([conversation(B)]);
  api.create(async (route) => {
    api.history([conversation(), conversation(B)]);
    await route.fulfill({ status: 201, json: conversation() });
  });
  await page.goto(`/#/agent/${B}`);
  await expect(input(page)).toBeVisible();
  const history = page.getByTestId("conversation-history");
  await page.getByRole("button", { name: "Conversation history" }).click();
  await expect(history.getByRole("link")).toHaveCount(1);
  const before = api.reads.length;
  const newConversation = page.getByRole("link", { name: "New conversation" });
  await newConversation.focus();
  await newConversation.press("Enter");
  await expect(page).toHaveURL(/#\/agent$/);
  expect(api.creates()).toBe(0);
  await input(page).fill(QUESTION);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`#/agent/${A}$`));
  await expect(history.getByRole("link")).toHaveCount(2);
  await expect(history.locator("[aria-current=page]")).toHaveAttribute(
    "href",
    `#/agent/${A}`,
  );
  const newReads = api.reads.slice(before);
  expect(
    newReads.filter((path) => path === "/api/ask/conversations"),
  ).toHaveLength(1);
  expect(
    newReads.filter((path) => path.startsWith("/api/ask/conversations/")),
  ).toEqual([`/api/ask/conversations/${A}`]);
  expect(newReads).not.toContain("/api/onboarding");
});

for (const profile of [
  { name: "boox", width: 992, height: 1225 },
  { name: "desktop", width: 1440, height: 1000 },
])
  test(`editorial ${profile.name}: empty and returning Home, Library, Agent and Settings`, async ({
    page,
    context,
    baseURL,
  }) => {
    const api = await installApi(context);
    api.onboarding("not_started");
    const origin = new URL(baseURL!).origin;
    const external: string[] = [];
    page.on("request", (request) => {
      if (
        /^https?:/.test(request.url()) &&
        new URL(request.url()).origin !== origin
      )
        external.push(request.url());
    });
    await page.clock.setFixedTime(new Date(STAMP));
    await page.setViewportSize(profile);
    await page.goto("/");
    await inViewport(page, page.getByTestId("home-onboarding"));
    await inViewport(page, homeSend(page));
    await capture(page, `home-empty-${profile.name}`);
    // A single collection's 401 does not erase the still-confirmed session
    // or the rest of Home. This also covers a proxy/API auth mismatch.
    api.failDomains(401);
    await page
      .getByRole("button", { name: "Skip onboarding", exact: true })
      .click();
    await expect(page.getByTestId("home-onboarding")).toHaveCount(0);
    await page.reload();
    await expect(
      page.getByRole("button", { name: "Retry domains" }),
    ).toBeVisible();
    await expect(page.getByTestId("home-onboarding")).toHaveCount(0);
    await expect(page.getByText("Could not load domains.")).toBeVisible();
    api.failDomains(false);
    await page.getByRole("button", { name: "Retry domains" }).click();
    await expect(
      page.getByRole("link", { name: /Ancient Rome/ }),
    ).toBeVisible();
    api.history([conversation()]);
    await page.getByRole("link", { name: "Library", exact: true }).click();
    await page
      .getByRole("link", { name: /La conservation de l'énergie/ })
      .click();
    await expect(
      page.getByRole("heading", { name: "La conservation de l'énergie" }),
    ).toBeVisible();
    await page.getByRole("link", { name: "Home", exact: true }).click();
    const resume = page.getByRole("link", {
      name: /^Learning conversation Updated/,
    });
    await inViewport(page, resume);
    await capture(page, `home-returning-${profile.name}`);
    const nav = page.getByRole("navigation", { name: "Primary" });
    await expect(nav.getByRole("link")).toHaveText([
      "Home",
      "Atlas",
      "Library",
      "Agent",
    ]);
    await nav.getByRole("link", { name: "Library" }).click();
    await expect(
      page.getByRole("heading", { name: "Published lessons" }),
    ).toBeVisible();
    await expect(page.getByRole("link", { name: /余白を読む/ })).toBeVisible();
    await capture(page, `library-${profile.name}`);
    await page.getByRole("link", { name: "Settings", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Settings", exact: true }),
    ).toBeVisible();
    await expect(nav.locator("[aria-current=page]")).toHaveCount(0);
    await expect(
      page.getByRole("link", { name: /Teaching style/ }),
    ).toBeVisible();
    await capture(page, `settings-${profile.name}`);
    await nav.getByRole("link", { name: "Agent" }).click();
    await expect(input(page)).toBeVisible();
    await capture(page, `agent-new-${profile.name}`);
    api.turns([committedTurn(1, QUESTION), committedTurn(2, LATEST)]);
    await page.goto(`/#/agent/${A}`);
    await expect(page.getByTestId("turn-question").last()).toHaveText(LATEST);
    await capture(page, `agent-active-${profile.name}`);
    expect(external).toEqual([]);
  });

test("short and narrow viewports retain transcript endpoints and a bounded named composer", async ({
  page,
  context,
}) => {
  const api = await installApi(context);
  api.history([conversation(), conversation(B)]);
  api.turns(
    Array.from({ length: 18 }, (_, i) =>
      committedTurn(
        i + 1,
        i === 0 ? EARLIEST : i === 17 ? LATEST : `Learning note ${i + 1}`,
      ),
    ),
  );
  await page.setViewportSize({ width: 992, height: 510 });
  await page.goto(`/#/agent/${A}`);
  const reply = page.getByTestId("turn-answer").last();
  const first = page.getByText(EARLIEST, { exact: true });
  const latest = page.getByText(LATEST, { exact: true });
  await first.scrollIntoViewIfNeeded();
  await expect(first).toBeInViewport();
  await latest.scrollIntoViewIfNeeded();
  await expect(latest).toBeInViewport();
  await reply.scrollIntoViewIfNeeded();
  await expect(reply).toBeInViewport();
  const disclosure = page.getByRole("button", { name: "Conversation history" });
  await expect(disclosure).toBeVisible();
  const closedWidth = (await input(page).boundingBox())!.width;
  await disclosure.click();
  await expect(
    page.getByRole("link", { name: /^Learning conversation Updated/ }).first(),
  ).toBeVisible();
  expect((await input(page).boundingBox())!.width).toBeLessThan(closedWidth);
  await capture(page, "agent-history-short");
  await disclosure.click();
  await expect(
    page.getByRole("link", { name: /^Learning conversation Updated/ }).first(),
  ).not.toBeVisible();
  expect((await input(page).boundingBox())!.width).toBe(closedWidth);
  const draft = Array.from({ length: 24 }, () => QUESTION).join("\n");
  await input(page).fill(draft);
  await input(page).focus();
  await page.keyboard.press("Tab");
  const send = page.getByTestId("turn-submit");
  await expect(send).toBeFocused();
  await expect(send).toBeInViewport();
  const composer = page.locator(".learning-composer");
  await page.keyboard.press("End");
  // Native keyboard scrolling can finish after the key event returns.
  await expect(composer).toBeInViewport({ ratio: 1 });
  await inViewport(page, composer);
  await inViewport(page, input(page));
  await inViewport(page, send);
  const layout = await input(page).evaluate((element) => ({
    client: element.clientHeight,
    content: element.scrollHeight,
    position: getComputedStyle(element.closest("form")!).position,
  }));
  expect(layout.position).toBe("static");
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  expect(layout.client).toBeLessThanOrEqual(192);
  expect(layout.content).toBeGreaterThan(layout.client);
  expect(
    (await reply.boundingBox())!.y + (await reply.boundingBox())!.height,
  ).toBeLessThanOrEqual((await input(page).boundingBox())!.y);
  await capture(page, "agent-composer-keyboard");
  await page.setViewportSize({ width: 320, height: 510 });
  await send.scrollIntoViewIfNeeded();
  await expect(send).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    320,
  );
  expect(api.asks).toEqual([]);
  await capture(page, "agent-composer-narrow");
  await page.setViewportSize({ width: 992, height: 510 });
  await send.focus();
  await send.press("Enter");
  await expect
    .poll(() => api.asks)
    .toMatchObject([{ conversationId: A, question: draft }]);
});

test("hash routes preserve direct context and browser history without interpreting encoded separators", async ({
  page,
  context,
}) => {
  const api = await installApi(context);
  await page.goto("/#/library-unknown");
  await expect(page.getByTestId("home-send")).toBeVisible();
  const nav = page.getByRole("navigation", { name: "Primary" });
  await nav.getByRole("link", { name: "Library" }).click();
  await expect(page).toHaveURL(/#\/documents$/);
  await nav.getByRole("link", { name: "Library" }).click();
  await page.goBack();
  await expect(page).toHaveURL(/#\/$/);
  await page.goForward();
  await expect(page).toHaveURL(/#\/documents$/);
  await page.goto(`/#/atlas/concepts/${CONCEPT}?domain=${DOMAIN}`);
  await expect(page).toHaveURL(
    new RegExp(`#\\/atlas/concepts/${CONCEPT}\\?domain=${DOMAIN}$`),
  );
  await page.reload();
  await expect(page).toHaveURL(new RegExp(`domain=${DOMAIN}$`));
  await expect(
    page
      .getByRole("navigation", { name: "Breadcrumb" })
      .getByRole("link", { name: "Ancient Rome" }),
  ).toBeVisible();
  await page.goto(`/#/atlas/concepts/${CONCEPT}?domain=%E0%A4%A`);
  await expect(page).toHaveURL(new RegExp(`${CONCEPT}$`));
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`domain=${DOMAIN}$`));
  await page.goto("/#/atlas/concepts/%E0%A4%A");
  await expect(page.getByText(/not found/i).first()).toBeVisible();
  await page.goto("/#/atlas/concepts%2Fnot-a-concept");
  await expect(
    page.getByRole("heading", { name: "Not found", exact: true }),
  ).toBeVisible();
  expect(
    api.reads
      .filter((path) => path.startsWith("/api/graph/concepts/"))
      .every((path) => path === `/api/graph/concepts/${CONCEPT}`),
  ).toBe(true);
  await page.goto("/#/admin");
  await expect(page.getByText("Admin only")).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Admin", exact: true }),
  ).toHaveCount(0);
  await page.goto("/#/documents/drafts");
  await expect(page.getByRole("heading", { name: /Drafts/ })).toBeVisible();
  await page.goto("/#/history");
  await expect(page.getByRole("heading", { name: /history/i })).toBeVisible();
});
