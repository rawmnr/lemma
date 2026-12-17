import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import type {
  TutorConversation,
  TutorConversationDetail,
} from "@lemma/contracts";
import {
  C,
  D,
  S,
  STAMP,
  ids,
  installAtlasApi,
  ok,
  rejected,
  type Reply,
} from "./fixtures/f2b-atlas";

const ATLAS = "/#/atlas";
const ROME = `${ATLAS}/domains/${D.history}`;
const CREATE = "/api/onboarding/learning-conversation";
const JAPANESE = ids(8, 1);
const CREATED = ids(8, 2);
const RUN = ids(9, 1);
const MOZART = "Teach me how Mozart develops a theme.";
const MESSAGE = "季語の使い方を教えてください。";
const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
const input = (page: Page) =>
  page.getByRole("textbox", { name: "Your message" });
const primary = (page: Page) =>
  page.getByRole("navigation", { name: "Primary" });

function conversation(id: string): TutorConversation {
  return {
    id,
    kind: "global",
    intent: "learning",
    state: "active",
    documentId: null,
    revisionId: null,
    blockId: null,
    createdAt: STAMP,
    updatedAt: STAMP,
  };
}

async function installAgent(context: BrowserContext, page: Page) {
  const api = await installAtlasApi(context, { size: 0 });
  const japanese: TutorConversationDetail["turns"][number] = {
    runId: ids(9, 2),
    question: MESSAGE,
    answer: { text: "季節を示す言葉です。" },
    status: "succeeded",
    errorCode: null,
    attachments: [],
    createdAt: STAMP,
    completedAt: STAMP,
  };
  const fixture = {
    posts: [] as { path: string; body: unknown }[],
    turns: new Map([[JAPANESE, [japanese]]]),
    create: async (): Promise<Reply> => ({
      status: 201,
      json: conversation(CREATED),
    }),
    list: () => ok([...fixture.turns.keys()].map(conversation)),
  };
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/api/") && request.method() === "POST")
      fixture.posts.push({
        path,
        body: request.postData() ? request.postDataJSON() : null,
      });
  });
  api.intercept = async (url, next, method) => {
    const path = url.pathname;
    if (path === CREATE && method === "POST") {
      fixture.turns.set(CREATED, []);
      return fixture.create();
    }
    if (path === "/api/onboarding")
      return ok({ status: "skipped", conversationId: null, updatedAt: STAMP });
    if (path === "/api/ask/conversations") return fixture.list();
    if (path.startsWith("/api/ask/conversations/")) {
      const id = path.split("/").at(-1)!;
      const turns = fixture.turns.get(id);
      return turns
        ? ok({ conversation: conversation(id), turns })
        : rejected(404, "NOT_FOUND");
    }
    if (path === "/api/ask" && method === "POST") {
      const request = fixture.posts.findLast(
        (post) => post.path === "/api/ask",
      );
      const body = request?.body as {
        question: string;
        conversationId: string;
        intent: "learning";
      };
      const turn = {
        ...japanese,
        runId: RUN,
        question: body.question,
        answer: { text: "Listen for the theme's return." },
      };
      fixture.turns.set(body.conversationId, [turn]);
      api.roots.push({ ...api.roots[0]!, id: ids(1, 909), name: "Mozart" });
      return {
        status: 201,
        json: {
          ...body,
          idempotencyKey: undefined,
          id: RUN,
          status: turn.status,
          answer: turn.answer,
          attachments: [],
          errorCode: null,
          createdAt: STAMP,
          completedAt: STAMP,
        },
      };
    }
    return next();
  };
  return { api, fixture };
}

async function capture(page: Page, name: string) {
  const dir = process.env["LEMMA_F3_CAPTURE_DIR"];
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  await page.screenshot({ path: join(dir, `${name}.png`) });
}

for (const [profile, viewport, action] of [
  ["boox", { width: 992, height: 1225 }, "Learn"],
  ["desktop", { width: 1440, height: 1000 }, "Explore"],
] as const) {
  test(`Ancient Rome opens an independent unsent draft and Send uses only the edit (${profile})`, async ({
    page,
    context,
  }) => {
    const { fixture } = await installAgent(context, page);
    await page.setViewportSize(viewport);
    await page.goto(`/#/agent/${JAPANESE}`);
    await expect(page.getByText(MESSAGE)).toBeVisible();
    await page.goto(ROME);
    await expect(
      page.getByRole("heading", { name: "Ancient Rome", exact: true }),
    ).toBeVisible();
    await expect(button(page, "Learn")).toBeVisible();
    await expect(button(page, "Explore")).toBeVisible();
    await capture(page, `domain-actions-${profile}`);
    await button(page, action).evaluate((element: HTMLButtonElement) => {
      element.click();
      element.click();
    });
    await expect(page).toHaveURL(new RegExp(`/agent/${CREATED}$`));
    await expect(input(page)).toHaveValue(
      new RegExp(`^${action}.*Ancient Rome`),
    );
    await expect(page.getByText(MESSAGE)).toHaveCount(0);
    await page.getByRole("link", { name: "New conversation" }).click();
    await expect(page).toHaveURL(/#\/agent$/);
    await expect(input(page)).toHaveValue("");
    await page.goto(`/#/agent/${CREATED}`);
    await expect(input(page)).toHaveValue(
      new RegExp(`^${action}.*Ancient Rome`),
    );
    expect(fixture.posts.map(({ path }) => path)).toEqual([CREATE]);
    await capture(page, `agent-draft-${profile}`);

    await input(page).fill(MOZART);
    await input(page).press("Shift+Enter");
    await expect(input(page)).toHaveValue(`${MOZART}\n`);
    expect(fixture.posts.map(({ path }) => path)).toEqual([CREATE]);
    await input(page).fill(MOZART);
    await input(page).press("Enter");
    await expect(
      page.getByTestId("conversation-turns").getByTestId("turn-question"),
    ).toHaveText(MOZART);
    expect(fixture.posts).toEqual([
      {
        path: CREATE,
        body: {
          subject: {
            id: "60000001-0000-4000-8000-000000000002",
            kind: "domain",
          },
        },
      },
      {
        path: "/api/ask",
        body: {
          conversationId: CREATED,
          question: MOZART,
          intent: "learning",
          idempotencyKey: expect.any(String),
        },
      },
    ]);
    await primary(page).getByRole("link", { name: "Atlas" }).click();
    await expect(page.getByRole("link", { name: /^Mozart/ })).toBeVisible();
    await page.goto(`/#/agent/${JAPANESE}`);
    await expect(page.getByText(MESSAGE)).toBeVisible();
    await expect(page.getByText(MOZART, { exact: true })).toHaveCount(0);
  });
}

for (const [path, action, subject] of [
  [ATLAS, "Explore new domain", /domain|subject|topic/i],
  [`${ATLAS}/concepts/${C.kigo}`, "Discuss this concept", /季語/],
  [`${ATLAS}/skills/${S.identify}`, "Discuss this skill", /Identify a kigo/],
] as const) {
  test(`${action} opens an editable draft without sending`, async ({
    page,
    context,
  }) => {
    const { fixture } = await installAgent(context, page);
    await page.goto(path);
    await button(page, action).click();
    await expect(input(page)).toHaveValue(subject);
    expect(fixture.posts.map(({ path }) => path)).toEqual([CREATE]);
  });
}

test("a rejected creation can be retried without losing its draft", async ({
  page,
  context,
}) => {
  const { fixture } = await installAgent(context, page);
  fixture.create = async () => rejected(403, "ORIGIN_REQUIRED");
  await page.goto(ROME);
  await button(page, "Learn").click();
  await expect(page.getByText(/Conversation creation rejected/)).toBeVisible();
  expect(fixture.posts.map(({ path }) => path)).toEqual([CREATE]);
  await page.goto(ATLAS);
  fixture.create = async () => ({
    status: 201,
    json: conversation(CREATED),
  });
  await button(page, "Retry creation").click();
  await expect(page).toHaveURL(new RegExp(`/agent/${CREATED}$`));
  await expect(input(page)).toHaveValue(/Learn Ancient Rome/);
  expect(fixture.posts.map(({ path }) => path)).toEqual([CREATE, CREATE]);
});

test("a rejected Atlas creation can be discarded without another request", async ({
  page,
  context,
}) => {
  const { fixture } = await installAgent(context, page);
  fixture.create = async () => rejected(403, "ORIGIN_REQUIRED");
  await page.goto(ROME);
  await button(page, "Learn").click();
  await expect(page.getByText(/Conversation creation rejected/)).toBeVisible();
  await button(page, "Discard").click();
  await expect(button(page, "Learn")).toBeVisible();
  expect(fixture.posts.map(({ path }) => path)).toEqual([CREATE]);
});

test("unconfirmed creation can be abandoned in favor of a new explicit action", async ({
  page,
  context,
}) => {
  const { fixture } = await installAgent(context, page);
  fixture.create = async () => rejected(502, "UNAVAILABLE");
  fixture.list = () => ok([]);
  await page.goto(ROME);
  await button(page, "Learn").click();
  await expect(
    page.getByText(/Conversation creation is unconfirmed/),
  ).toBeVisible();
  await button(page, "Use a new conversation instead").click();
  await expect(button(page, "Learn")).toBeVisible();
  expect(fixture.posts.map(({ path }) => path)).toEqual([CREATE]);
});

test("an ambiguous creation requires explicit recovery and the empty conversation survives reload", async ({
  page,
  context,
}) => {
  const { fixture } = await installAgent(context, page);
  fixture.turns.clear();
  fixture.create = async () => rejected(502, "UNAVAILABLE");
  fixture.list = () => rejected(503, "UNAVAILABLE");
  await page.goto(ROME);
  await button(page, "Learn").click();
  await expect(
    page.getByText(/Conversation creation is unconfirmed/),
  ).toBeVisible();
  await expect(
    page.getByText(/Could not check your learning conversations/),
  ).toBeVisible();
  expect(fixture.posts.map(({ path }) => path)).toEqual([CREATE]);
  fixture.list = () => ok([conversation(CREATED)]);
  await button(page, "Retry conversation list").click();
  const choice = page.getByRole("button", { name: /^Learning conversation/ });
  await expect(choice).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/domains/${D.history}$`));
  await choice.click();
  await expect(page).toHaveURL(new RegExp(`/agent/${CREATED}$`));
  await expect(input(page)).toHaveValue(/Ancient Rome/);
  await page.reload();
  await expect(input(page)).toHaveValue("");
  await expect(page).toHaveURL(new RegExp(`/agent/${CREATED}$`));
  expect(fixture.posts.map(({ path }) => path)).toEqual([CREATE]);
});

test("ambiguous recovery cannot refill a draft the learner deliberately emptied", async ({
  page,
  context,
}) => {
  const { fixture } = await installAgent(context, page);
  fixture.create = async () => rejected(502, "UNAVAILABLE");
  fixture.list = () => ok([conversation(JAPANESE)]);
  await page.goto(`/#/agent/${JAPANESE}`);
  await expect(page.getByText(MESSAGE)).toBeVisible();
  await input(page).fill("An edited draft");
  await input(page).fill("");

  await page.goto(ROME);
  await button(page, "Learn").click();
  await page.getByRole("button", { name: /^Learning conversation/ }).click();
  await expect(
    page.getByText(/conversation already has a draft or pending send/i),
  ).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/domains/${D.history}$`));
  await page.goto(`/#/agent/${JAPANESE}`);
  await expect(input(page)).toHaveValue("");
  expect(fixture.posts.map(({ path }) => path)).toEqual([CREATE]);
});

for (const boundary of ["route", "account"] as const) {
  test(`a late create cannot redirect after a ${boundary} change`, async ({
    page,
    context,
  }) => {
    const { api, fixture } = await installAgent(context, page);
    const release = Promise.withResolvers<void>();
    fixture.create = async () => {
      await release.promise;
      return { status: 201, json: conversation(CREATED) };
    };
    await page.goto(ROME);
    await button(page, "Learn").click();
    await expect(page.getByText(/Creating a conversation/)).toBeVisible();
    if (boundary === "route") {
      await primary(page).getByRole("link", { name: "Atlas" }).click();
      await expect(
        page.getByRole("heading", { name: "Atlas", exact: true }),
      ).toBeVisible();
      await expect(button(page, "Explore new domain")).toHaveCount(0);
      await page.getByRole("link", { name: /^Ancient Rome/ }).click();
      await expect(
        page.getByRole("heading", { name: "Ancient Rome", exact: true }),
      ).toBeVisible();
      await expect(button(page, "Learn")).toHaveCount(0);
    } else {
      api.owner = "avery";
      await page.evaluate(() => window.dispatchEvent(new Event("pageshow")));
      await expect(page.getByText("Avery", { exact: true })).toBeVisible();
    }
    const response = page.waitForResponse(
      (response) => new URL(response.url()).pathname === CREATE,
    );
    release.resolve();
    await response;
    if (boundary === "route") await expect(button(page, "Learn")).toBeVisible();
    else
      await expect(
        page.getByRole("heading", { name: "Domain", exact: true }),
      ).toBeVisible();
    await expect(page).toHaveURL(/#\/atlas/);
    await expect(input(page)).toHaveCount(0);
    expect(fixture.posts.map(({ path }) => path)).toEqual([CREATE]);
  });
}
test("a late Atlas create preserves an Agent draft authored during the request", async ({
  page,
  context,
}) => {
  const { fixture } = await installAgent(context, page);
  const release = Promise.withResolvers<void>();
  fixture.create = async () => {
    await release.promise;
    return { status: 201, json: conversation(CREATED) };
  };
  await page.goto(ROME);
  await button(page, "Learn").click();
  await expect(page.getByText(/Creating a conversation/)).toBeVisible();
  await primary(page).getByRole("link", { name: "Agent" }).click();
  await expect(input(page)).toBeVisible();
  await input(page).fill("My separate Agent draft");
  const response = page.waitForResponse(
    (response) => new URL(response.url()).pathname === CREATE,
  );
  release.resolve();
  await response;
  await expect(page).toHaveURL(/#\/agent$/);
  await expect(input(page)).toHaveValue("My separate Agent draft");
  expect(fixture.posts.map(({ path }) => path)).toEqual([CREATE]);
});
