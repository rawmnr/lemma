import type { StorageState } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

const adminEmail = process.env["LEMMA_E2E_ADMIN_EMAIL"] ?? "admin@lemma.test";
const adminPassword =
  process.env["LEMMA_E2E_ADMIN_PASSWORD"] ?? "lemma-ci-admin-password";
const learnerPassword =
  process.env["LEMMA_E2E_LEARNER_PASSWORD"] ?? "lemma-ci-learner-password";
const resetLearnerPassword = "lemma-ci-reset-learner-password";
const providerUrl =
  process.env["LEMMA_E2E_PROVIDER_URL"] ?? "http://fake-provider:8080/v1";

function recordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

async function signIn(page: Page, email: string, password: string) {
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
}

/** Navigate an already-spa-loaded page by hash, as an anchor/direct link
 * would; the F1 shell then normalizes the hash without a reload. */
async function openHash(page: Page, hash: string) {
  await page.evaluate((h) => {
    window.location.hash = h;
  }, hash);
}

/** Administration is a secondary screen reachable from Settings. */
async function openAdmin(page: Page) {
  await page.getByRole("link", { name: "Settings" }).click();
  await page.getByRole("link", { name: "Admin" }).click();
}

/** Admin session captured in beforeAll and reused by the keyless-provider
 * test, which sits outside the describe block and cannot sign in again
 * without exceeding the sign-in rate limit (10/min per client address). */
let adminStorage: StorageState;

async function restartAppAndWorker(page: Page) {
  const repoRoot = resolve(process.cwd(), "../..");
  execFileSync(
    "docker",
    [
      "compose",
      "--env-file",
      ".env",
      "-f",
      "deploy/compose.yaml",
      "-f",
      "deploy/compose.test.yaml",
      "restart",
      "lemma-app",
      "lemma-worker",
    ],
    { cwd: repoRoot, stdio: "inherit" },
  );
  await expect
    .poll(
      async () =>
        (
          await fetch(
            new URL(
              "/api/health/ready",
              process.env["LEMMA_E2E_BASE_URL"] ?? "http://127.0.0.1:3000",
            ),
          ).catch(() => null)
        )?.status ?? 0,
      { timeout: 60_000 },
    )
    .toBe(200);
  await page.reload();
}

test.describe("platform end-to-end", () => {
  let learnerA: string;
  let learnerB: string;
  let runId = "";

  test.beforeAll(async ({ browser }) => {
    const runSuffix = randomUUID().slice(0, 8);
    learnerA = `learner-a-${runSuffix}@lemma.test`;
    learnerB = `learner-b-${runSuffix}@lemma.test`;
    const providerName = `CI local provider ${runSuffix}`;
    const modelName = `LEMMA CI model ${runSuffix}`;

    const page = await browser.newPage({ trace: "off" });
    try {
      await page.goto("/");
      await signIn(page, adminEmail, adminPassword);

      await openAdmin(page);
      await page.getByPlaceholder("Name").fill("Learner A");
      await page.getByPlaceholder("Email").fill(learnerA);
      await page.getByPlaceholder("Initial password").fill(learnerPassword);
      await page.getByRole("button", { name: "Create account" }).click();
      await expect(page.getByText(learnerA)).toBeVisible();
      await page.getByPlaceholder("Name").fill("Learner B");
      await page.getByPlaceholder("Email").fill(learnerB);
      await page.getByPlaceholder("Initial password").fill(learnerPassword);
      await page.getByRole("button", { name: "Create account" }).click();
      await expect(page.getByText(learnerB)).toBeVisible();

      const learnerBRow = page.locator("tr").filter({ hasText: learnerB });
      await learnerBRow.getByRole("button", { name: "Reset password" }).click();
      await page
        .getByPlaceholder("Your administrator password")
        .fill(adminPassword);
      await page.getByPlaceholder("New password").fill(resetLearnerPassword);
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(page.getByPlaceholder("New password")).toHaveCount(0);

      await page.getByRole("button", { name: "Providers" }).click();
      const providerForm = page
        .locator("form")
        .filter({ has: page.getByPlaceholder("Base URL") });
      await providerForm.getByPlaceholder("Name").fill(providerName);
      await providerForm.getByPlaceholder("Base URL").fill(providerUrl);
      await providerForm
        .getByPlaceholder("API key (optional)")
        .fill("lemma-ci-key");
      await providerForm.getByLabel("Allow private network").check();
      await providerForm.getByRole("button", { name: "Add provider" }).click();
      const providerRow = page
        .locator(".row")
        .filter({ hasText: providerName });
      await expect(providerRow).toBeVisible();

      await page.getByRole("button", { name: "Models" }).click();
      const modelForm = page
        .locator("form")
        .filter({ has: page.getByPlaceholder("Display name") });
      await modelForm
        .locator("select")
        .first()
        .selectOption({ label: providerName });
      await modelForm.getByPlaceholder("Display name").fill(modelName);
      await modelForm.getByPlaceholder("Model ID").fill("lemma-fake-model");
      await modelForm.getByLabel("tools").check();
      await modelForm.getByRole("button", { name: "Register model" }).click();
      await expect(page.getByText(modelName)).toBeVisible();
      await page.getByRole("button", { name: "Providers" }).click();
      await providerRow.getByRole("button", { name: "Test" }).click();
      await expect(
        providerRow.getByText("Provider reached and answered the probe."),
      ).toBeVisible({ timeout: 60_000 });

      await page.getByRole("button", { name: "Routing" }).click();
      const routeRow = page
        .locator(".row")
        .filter({ hasText: "General reasoning" });
      await routeRow.locator("select").selectOption({ label: modelName });
      await routeRow.getByRole("button", { name: "Save" }).click();
      await expect(routeRow.getByText(`currently ${modelName}`)).toBeVisible();
      const documentRouteRow = page
        .locator(".row")
        .filter({ hasText: "Document generation" });
      await documentRouteRow
        .locator("select")
        .selectOption({ label: modelName });
      await documentRouteRow.getByRole("button", { name: "Save" }).click();
      await expect(
        documentRouteRow.getByText(`currently ${modelName}`),
      ).toBeVisible();
      // P1.2-A: the margin tutor route is implemented and configurable in the UI.
      const marginRouteRow = page
        .locator(".row")
        .filter({ hasText: "Margin tutoring" });
      await expect(marginRouteRow.getByText("Implemented")).toBeVisible();
      await marginRouteRow.locator("select").selectOption({ label: modelName });
      await marginRouteRow.getByRole("button", { name: "Save" }).click();
      await expect(
        marginRouteRow.getByText(`currently ${modelName}`),
      ).toBeVisible();

      adminStorage = await page.context().storageState();
    } finally {
      await page.close();
    }
  });

  test("Home and Agent admit exactly one first turn after bodyless creation", async ({
    browser,
    page,
  }) => {
    const creationPath = "/api/onboarding/learning-conversation";
    const observeResponses = (target: Page) => {
      const creationStatuses: number[] = [];
      const admissionStatuses: number[] = [];
      target.on("response", (response) => {
        const pathname = new URL(response.url()).pathname;
        if (pathname === creationPath) creationStatuses.push(response.status());
        if (pathname === "/api/ask") admissionStatuses.push(response.status());
      });
      return { creationStatuses, admissionStatuses };
    };

    const homeResponses = observeResponses(page);
    await page.goto("/", { timeout: 10_000 });
    await signIn(page, learnerA, learnerPassword);
    const homeQuestion =
      "Explain one learning domain and one assessable skill.";
    const homeCreationPromise = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === creationPath,
      { timeout: 10_000 },
    );
    const homeAdmissionPromise = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/api/ask",
      { timeout: 10_000 },
    );
    await page.getByLabel("Your message").fill(homeQuestion, {
      timeout: 10_000,
    });
    await page.getByRole("button", { name: "Send" }).click({ timeout: 10_000 });
    const homeCreation = await homeCreationPromise;
    expect(homeCreation.status()).toBe(201);
    expect(homeCreation.request().postData() ?? "").toBe("");
    const { id: homeConversationId } = (await homeCreation.json()) as {
      id: string;
    };
    await expect(
      page.getByTestId("conversation-turns").getByTestId("turn-question"),
    ).toContainText(homeQuestion, { timeout: 10_000 });
    const homeAdmission = await homeAdmissionPromise;
    expect(homeAdmission.status()).toBe(201);
    const homeTurn = recordOf(await homeAdmission.json());
    expect(homeTurn?.["conversationId"]).toBe(homeConversationId);
    expect(homeTurn?.["question"]).toBe(homeQuestion);
    const homeRunId = homeTurn?.["id"];
    if (typeof homeRunId !== "string")
      throw new Error("Home Ask response did not include a run id.");
    await expect
      .poll(() => homeResponses.admissionStatuses, { timeout: 10_000 })
      .toEqual([201]);
    expect(homeResponses.creationStatuses).toEqual([201]);
    const waitForCommittedAnswer = async (
      target: Page,
      conversationId: string,
      runId: string,
    ) => {
      await expect
        .poll(
          async () => {
            const response = await target.request.get(
              `/api/ask/conversations/${conversationId}`,
            );
            if (response.status() !== 200) return false;
            const detail = recordOf(await response.json());
            const turns = detail?.["turns"];
            if (!Array.isArray(turns)) return false;
            return turns.some((value) => {
              const turn = recordOf(value);
              const answer = recordOf(turn?.["answer"]);
              return (
                turn?.["runId"] === runId &&
                turn["status"] === "succeeded" &&
                answer !== null &&
                typeof answer["text"] === "string" &&
                answer["text"].length > 0
              );
            });
          },
          { timeout: 60_000, intervals: [250, 500, 1000, 2000] },
        )
        .toBe(true);
    };
    await waitForCommittedAnswer(page, homeConversationId, homeRunId);

    const agentContext = await browser.newContext({
      storageState: await page.context().storageState(),
    });
    try {
      const agentPage = await agentContext.newPage();
      await agentPage.setViewportSize({ width: 992, height: 510 });
      const agentResponses = observeResponses(agentPage);
      await agentPage.goto("/#/agent", { timeout: 10_000 });
      await expect(agentPage).toHaveURL(/#\/agent$/, { timeout: 10_000 });
      const composer = agentPage.getByLabel("Your message");
      const agentQuestion = "Describe another assessable skill.";
      await composer.fill(agentQuestion, { timeout: 10_000 });
      await composer.focus();
      await agentPage.keyboard.press("Tab");
      const sendButton = agentPage.getByRole("button", { name: "Send" });
      await expect(sendButton).toBeFocused({ timeout: 10_000 });
      const agentCreationPromise = agentPage.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname === creationPath,
        { timeout: 10_000 },
      );
      const agentAdmissionPromise = agentPage.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname === "/api/ask",
        { timeout: 10_000 },
      );
      await agentPage.keyboard.press("Enter");
      const agentCreation = await agentCreationPromise;
      expect(agentCreation.status()).toBe(201);
      expect(agentCreation.request().postData() ?? "").toBe("");
      const { id: agentConversationId } = (await agentCreation.json()) as {
        id: string;
      };
      await expect(
        agentPage
          .getByTestId("conversation-turns")
          .getByTestId("turn-question"),
      ).toContainText(agentQuestion, { timeout: 10_000 });
      const agentAdmission = await agentAdmissionPromise;
      expect(agentAdmission.status()).toBe(201);
      const agentTurn = recordOf(await agentAdmission.json());
      expect(agentTurn?.["conversationId"]).toBe(agentConversationId);
      expect(agentTurn?.["question"]).toBe(agentQuestion);
      const agentRunId = agentTurn?.["id"];
      if (typeof agentRunId !== "string")
        throw new Error("Agent Ask response did not include a run id.");
      await expect
        .poll(() => agentResponses.admissionStatuses, { timeout: 10_000 })
        .toEqual([201]);
      expect(agentResponses.creationStatuses).toEqual([201]);
      await waitForCommittedAnswer(agentPage, agentConversationId, agentRunId);
    } finally {
      await agentContext.close();
    }
  });

  test("Atlas subject creation preserves the typed subject on the real server", async ({
    page,
  }) => {
    await page.goto("/");
    await signIn(page, learnerA, learnerPassword);
    const seeded = await page.request.post("/api/graph/domains", {
      headers: { origin: new URL(page.url()).origin },
      data: { name: `HTTP contract ${randomUUID()}` },
    });
    expect(seeded.status()).toBe(200);
    const { domain } = (await seeded.json()) as {
      domain: { id: string; name: string };
    };

    const creations: { body: unknown; status: number }[] = [];
    const askRequests: string[] = [];
    page.on("response", (response) => {
      const request = response.request();
      if (
        request.method() === "POST" &&
        new URL(response.url()).pathname ===
          "/api/onboarding/learning-conversation"
      )
        creations.push({
          body: request.postDataJSON(),
          status: response.status(),
        });
    });
    page.on("request", (request) => {
      if (
        request.method() === "POST" &&
        new URL(request.url()).pathname === "/api/ask"
      )
        askRequests.push(request.postData() ?? "");
    });

    await page.goto(`/#/atlas/domains/${domain.id}`);
    await page.getByRole("button", { name: "Explore", exact: true }).click();
    await expect(page).toHaveURL(/#\/agent\/[0-9a-f-]{36}$/i);
    await expect(page.getByLabel("Your message")).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.getByLabel("Your message")).toHaveValue(
      /Explore.*HTTP contract/,
      { timeout: 10_000 },
    );
    await expect.poll(() => creations, { timeout: 10_000 }).toHaveLength(1);
    expect(askRequests).toEqual([]);
    expect(creations[0]).toMatchObject({
      body: { subject: { kind: "domain", id: domain.id } },
      status: 201,
    });
    const conversationId = new URL(page.url()).hash.split("/").at(-1);
    const detail = await page.request.get(
      `/api/ask/conversations/${conversationId}`,
    );
    expect(detail.status()).toBe(200);
    expect((await detail.json()).conversation.subject).toEqual({
      kind: "domain",
      id: domain.id,
    });
  });

  test("a learner runs a private diagnostic and recovers it after a restart", async ({
    page,
  }) => {
    const runText = /A concept is an idea or category/;
    await page.goto("/");
    await signIn(page, learnerA, learnerPassword);
    await openHash(page, "/diagnose");
    await page.getByRole("button", { name: "Run diagnostic" }).click();
    await expect(page.getByText(runText)).toBeVisible({ timeout: 60_000 });
    runId = await page.locator("dd.mono").first().innerText();
    expect(runId).toMatch(/^[0-9a-f-]{36}$/i);
    await openHash(page, "/history");
    const runLink = page.locator("button.row-link").filter({ hasText: runId });
    await expect(runLink).toBeVisible();
    await runLink.click();
    await expect(page.getByText(runText)).toBeVisible({ timeout: 60_000 });

    if (process.env["LEMMA_E2E_RESTART_AFTER_RUN"] === "1") {
      await restartAppAndWorker(page);
      await expect(page.getByText(runText)).toBeVisible({ timeout: 60_000 });
    }
  });

  test("a learner generates, publishes and asks; the conversation resumes after reload", async ({
    page,
  }) => {
    await page.goto("/");
    await signIn(page, learnerA, learnerPassword);
    await page.getByRole("link", { name: "Library" }).click();
    await page
      .getByLabel("Learning prompt")
      .fill("Explain energy conservation with one example and an exercise.");
    await page.getByRole("button", { name: "Generate lesson" }).click();
    await expect(
      page.getByRole("heading", { name: "Energy conservation" }),
    ).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId("publish-draft")).toBeVisible();
    if (process.env["LEMMA_E2E_RESTART_AFTER_RUN"] === "1") {
      await restartAppAndWorker(page);
      await expect(
        page.getByRole("heading", { name: "Energy conservation" }),
      ).toBeVisible({ timeout: 60_000 });
      await expect(page.getByTestId("publish-draft")).toBeVisible();
    }
    await page.getByTestId("publish-draft").click();
    await expect(
      page.getByText("This draft is already published."),
    ).toBeVisible();
    await page.getByRole("button", { name: "Back to library" }).click();
    await page.getByRole("link", { name: /Energy conservation/ }).click();
    await expect(
      page.getByRole("heading", { name: "Energy conservation" }),
    ).toBeVisible();
    await expect(
      page.locator(".reader-page").getByText(/AI-generated lesson · published/),
    ).toBeVisible();
    // P1.2-A: select a semantic block, ask, and receive the fake provider's
    // margin-tutor answer (with display math) in the separate Ask panel.
    const lessonBlock = page
      .locator(".reader-page .reader-page-block[data-block-id]")
      .filter({ hasText: "Energy transfers between forms" })
      .first();
    await expect(lessonBlock).toBeVisible();
    await lessonBlock.click();
    const askPanel = page.getByTestId("ask-panel");
    await expect(askPanel).toBeVisible();
    await expect(askPanel.getByTestId("ask-preview")).toContainText(
      "Energy transfers between forms",
    );
    await askPanel
      .getByLabel("Your question")
      .fill("Why does the total energy stay constant?");
    await askPanel.getByTestId("ask-submit").click();
    await expect(askPanel.getByTestId("ask-answer-text")).toContainText(
      "Margin tutor answer",
      { timeout: 60_000 },
    );
    await expect(
      askPanel.getByTestId("ask-answer-text").locator(".math-display .katex"),
    ).toBeVisible();
    // Reload: the interaction reopens from the persisted per-block history.
    await page.reload();
    const reopenedBlock = page
      .locator(".reader-page .reader-page-block[data-block-id]")
      .filter({ hasText: "Energy transfers between forms" })
      .first();
    await expect(reopenedBlock).toBeVisible();
    await reopenedBlock.click();
    const reopenedPanel = page.getByTestId("ask-panel");
    await reopenedPanel.getByTestId("ask-history-item").click();
    await expect(reopenedPanel.getByTestId("ask-history-answer")).toContainText(
      "Margin tutor answer",
      { timeout: 60_000 },
    );
    // P1.2-B: start a persistent conversation on the same block and ask a
    // follow-up; both turns commit and render chronologically.
    await reopenedPanel.getByTestId("ask-new-conversation").click();
    await reopenedPanel
      .getByLabel("Follow-up question")
      .fill("Why does the total energy stay constant?");
    await reopenedPanel.getByTestId("ask-submit").click();
    await expect(reopenedPanel.getByTestId("ask-answer-text")).toContainText(
      "Margin tutor answer",
      { timeout: 60_000 },
    );
    await reopenedPanel
      .getByLabel("Follow-up question")
      .fill("And what about kinetic energy?");
    await reopenedPanel.getByTestId("ask-submit").click();
    await expect(reopenedPanel.getByTestId("ask-answer-text")).toContainText(
      "Margin tutor answer",
      { timeout: 60_000 },
    );
    await expect(reopenedPanel.getByTestId("ask-turn")).toHaveCount(2);
    // Reload and resume the same conversation.
    await page.reload();
    const convBlock = page
      .locator(".reader-page .reader-page-block[data-block-id]")
      .filter({ hasText: "Energy transfers between forms" })
      .first();
    await expect(convBlock).toBeVisible();
    await convBlock.click();
    const resumedPanel = page.getByTestId("ask-panel");
    // After reload the panel auto-opens the conversation when it still has an
    // active turn; otherwise open the newest one from the list.
    await expect(
      resumedPanel.getByTestId(/ask-conversation-(open|item)/).first(),
    ).toBeVisible();
    // The panel auto-opens the active conversation after reload, but not
    // always. The auto-open lands asynchronously and flips the list button's
    // testid between item and open, so click the stable button element and
    // require the open representation to settle instead of assuming a fixed
    // one at check time.
    await expect(async () => {
      if ((await resumedPanel.getByTestId("ask-conversation-open").count()) > 0)
        return;
      await resumedPanel
        .locator(".ask-conversations .ask-history-item")
        .first()
        .click();
      expect(
        await resumedPanel.getByTestId("ask-conversation-open").count(),
      ).toBe(1);
    }).toPass();
    await expect(resumedPanel.getByTestId("ask-turn")).toHaveCount(2);
    await expect(
      resumedPanel.getByTestId("ask-turn-question").first(),
    ).toContainText("Why does the total energy stay constant?");
    await expect(
      resumedPanel.getByTestId("ask-turn-answer").first(),
    ).toContainText("Margin tutor answer");
    await resumedPanel.getByRole("button", { name: "Close" }).click();
    await expect(page.getByTestId("ask-panel")).toHaveCount(0);
    await page.getByRole("button", { name: "Sign out" }).click();
  });

  test("a second learner cannot see the first learner's data", async ({
    browser,
    page,
  }) => {
    // Resolve learner A's private document here instead of depending on the
    // preceding test assigning a shared URL at its end, so an earlier failure
    // cannot cascade into this isolation check. Opening the lesson as its
    // owner also proves the URL below points at an existing private document.
    let documentUrl: string;
    const ownerContext = await browser.newContext();
    try {
      const ownerPage = await ownerContext.newPage();
      await ownerPage.goto("/");
      await signIn(ownerPage, learnerA, learnerPassword);
      await ownerPage.getByRole("link", { name: "Library" }).click();
      const lessonLink = ownerPage.getByRole("link", {
        name: /Energy conservation/,
      });
      await expect(lessonLink).toBeVisible();
      await lessonLink.click();
      await expect(
        ownerPage.getByRole("heading", { name: "Energy conservation" }),
      ).toBeVisible();
      documentUrl = ownerPage.url();
    } finally {
      await ownerContext.close();
    }

    await page.goto("/");
    await signIn(page, learnerB, resetLearnerPassword);
    await page.goto(documentUrl);
    await expect(page.getByText(/Document not found/i)).toBeVisible();
    await page.goto(`/#/runs/${runId}`);
    await expect(page.getByText(/not found|Run not found/i)).toBeVisible();
    await openHash(page, "/history");
    await expect(
      page.getByText("Nothing here yet — start your first diagnostic above."),
    ).toBeVisible();
  });

  test("account disable revokes access and reset does not re-enable it", async ({
    browser,
    page,
  }) => {
    await page.goto("/");
    await signIn(page, learnerB, resetLearnerPassword);
    await openHash(page, "/history");
    await expect(
      page.getByText("Nothing here yet — start your first diagnostic above."),
    ).toBeVisible();

    const passwordAfterDisable = "lemma-ci-disabled-reset-password";
    await test.step("disable revokes the existing learner session", async () => {
      const admin = await browser.newPage({
        storageState: adminStorage,
        trace: "off",
      });
      try {
        await admin.goto("/");
        await openAdmin(admin);
        const account = admin.getByRole("row").filter({ hasText: learnerB });
        await expect(
          account.getByText("Active", { exact: true }),
        ).toBeVisible();
        const [disabled] = await Promise.all([
          admin.waitForResponse(
            (response) =>
              response.request().method() === "POST" &&
              /^\/api\/admin\/users\/[^/]+\/disable$/.test(
                new URL(response.url()).pathname,
              ),
          ),
          account.getByRole("button", { name: "Disable", exact: true }).click(),
        ]);
        expect(disabled.status()).toBe(200);
        await expect(
          account.getByText("Disabled", { exact: true }),
        ).toBeVisible();
        expect((await page.request.get("/api/me")).status()).toBe(401);
        await page.reload();
        await expect(
          page.getByRole("button", { name: "Sign in" }),
        ).toBeVisible();

        await account.getByRole("button", { name: "Reset password" }).click();
        await admin
          .getByPlaceholder("Your administrator password")
          .fill(adminPassword);
        await admin.getByPlaceholder("New password").fill(passwordAfterDisable);
        const [reset] = await Promise.all([
          admin.waitForResponse(
            (response) =>
              response.request().method() === "POST" &&
              /^\/api\/admin\/users\/[^/]+\/reset-password$/.test(
                new URL(response.url()).pathname,
              ),
          ),
          admin.getByRole("button", { name: "Save", exact: true }).click(),
        ]);
        expect(reset.status()).toBe(200);
        await expect(admin.getByPlaceholder("New password")).toHaveCount(0);
        await expect(
          account.getByText("Disabled", { exact: true }),
        ).toBeVisible();
        // Keep the admin session alive: the keyless-provider test below reuses
        // this storage state instead of a fresh sign-in, because this file
        // otherwise exceeds the sign-in rate limit (10/min per client address).
      } finally {
        await admin.close();
      }
    });

    await test.step("neither credential can sign in after reset", async () => {
      for (const password of [resetLearnerPassword, passwordAfterDisable]) {
        const fresh = await browser.newPage({ trace: "off" });
        try {
          await fresh.goto("/");
          await fresh.getByLabel("Email").fill(learnerB);
          await fresh.getByLabel("Password").fill(password);
          const [denial] = await Promise.all([
            fresh.waitForResponse(
              (response) =>
                response.request().method() === "POST" &&
                new URL(response.url()).pathname === "/api/auth/sign-in/email",
            ),
            fresh.getByRole("button", { name: "Sign in" }).click(),
          ]);
          expect([401, 403]).toContain(denial.status());
          await expect(
            fresh.getByRole("button", { name: "Sign in" }),
          ).toBeVisible();
          expect((await fresh.request.get("/api/me")).status()).toBe(401);
        } finally {
          await fresh.close();
        }
      }
    });
  });
});

test("admin probes an explicit keyless provider without any API key", async ({
  page,
}) => {
  const runSuffix = randomUUID().slice(0, 8);
  const providerName = `CI keyless provider ${runSuffix}`;
  const modelName = `LEMMA CI keyless model ${runSuffix}`;

  // Reuse the beforeAll admin session rather than signing in again: this file
  // already reaches the sign-in rate limit (10/min per client address) when
  // every test authenticates from scratch.
  await page.context().addCookies(adminStorage.cookies);
  await page.goto("/");
  await openAdmin(page);
  await page.getByRole("button", { name: "Providers" }).click();

  const providerForm = page
    .locator("form")
    .filter({ has: page.getByPlaceholder("Base URL") });
  await providerForm.getByPlaceholder("Name").fill(providerName);
  await providerForm.getByPlaceholder("Base URL").fill(providerUrl);
  await providerForm.getByLabel("Keyless (no API key)").check();
  await providerForm.getByLabel("Allow private network").check();
  await providerForm.getByRole("button", { name: "Add provider" }).click();
  const providerRow = page.locator(".row").filter({ hasText: providerName });
  await expect(providerRow).toBeVisible();
  await expect(
    providerRow
      .locator(".row-main .muted.small")
      .filter({ hasText: "Enabled" }),
  ).toContainText("Keyless");

  // A probe needs an enabled model to be meaningful.
  await page.getByRole("button", { name: "Models" }).click();
  const modelForm = page
    .locator("form")
    .filter({ has: page.getByPlaceholder("Display name") });
  await modelForm
    .locator("select")
    .first()
    .selectOption({ label: providerName });
  await modelForm.getByPlaceholder("Display name").fill(modelName);
  await modelForm.getByPlaceholder("Model ID").fill("lemma-fake-model");
  await modelForm.getByRole("button", { name: "Register model" }).click();
  await expect(page.getByText(modelName)).toBeVisible();

  await page.getByRole("button", { name: "Providers" }).click();
  await providerRow.getByRole("button", { name: "Test" }).click();
  // The fake provider answers keyless requests; reaching it proves the wire
  // carried no Authorization.
  await expect(
    providerRow.getByText("Provider reached and answered the probe."),
  ).toBeVisible({ timeout: 60_000 });
});
