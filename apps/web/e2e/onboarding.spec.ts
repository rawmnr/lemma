import { expect, test } from "@playwright/test";

const conversationId = "60000000-0000-4000-8000-000000000001";
const learningId = "60000000-0000-4000-8000-000000000002";
const runId = "70000000-0000-4000-8000-000000000001";
const domainId = "80000000-0000-4000-8000-000000000001";
const skillId = "80000000-0000-4000-8000-000000000002";

function meRoute(context: import("@playwright/test").BrowserContext) {
  return context.route("**/api/me", (route) =>
    route.fulfill({
      json: {
        id: "learner",
        name: "Learner",
        email: "learner@lemma.test",
        role: "learner",
      },
    }),
  );
}

interface OnboardingMock {
  status: string;
  conversationId: string | null;
}

function onboardingRoutes(
  context: import("@playwright/test").BrowserContext,
  state: { current: OnboardingMock },
) {
  context.route("**/api/onboarding**", (route) => {
    const url = new URL(route.request().url());
    if (
      route.request().method() === "GET" &&
      url.pathname === "/api/onboarding"
    ) {
      return route.fulfill({
        json: {
          status: state.current.status,
          conversationId: state.current.conversationId,
          updatedAt: "2026-12-10T10:00:00.000Z",
        },
      });
    }
    if (
      route.request().method() === "POST" &&
      url.pathname === "/api/onboarding/start"
    ) {
      state.current = { status: "active", conversationId };
      return route.fulfill({
        json: {
          state: {
            status: "active",
            conversationId,
            updatedAt: "2026-12-10T10:00:00.000Z",
          },
          conversation: {
            id: conversationId,
            kind: "global",
            documentId: null,
            revisionId: null,
            blockId: null,
            intent: "onboarding",
            state: "active",
            createdAt: "2026-12-10T10:00:00.000Z",
            updatedAt: "2026-12-10T10:00:00.000Z",
          },
        },
      });
    }
    if (
      route.request().method() === "POST" &&
      url.pathname === "/api/onboarding/restart"
    ) {
      state.current = { status: "active", conversationId };
      return route.fulfill({
        json: {
          state: {
            status: "active",
            conversationId,
            updatedAt: "2026-12-10T10:00:00.000Z",
          },
          conversation: {
            id: conversationId,
            kind: "global",
            documentId: null,
            revisionId: null,
            blockId: null,
            intent: "onboarding",
            state: "active",
            createdAt: "2026-12-10T10:00:00.000Z",
            updatedAt: "2026-12-10T10:00:00.000Z",
          },
        },
      });
    }
    if (
      route.request().method() === "POST" &&
      url.pathname === "/api/onboarding/skip"
    ) {
      state.current = { status: "skipped", conversationId: null };
      return route.fulfill({
        json: {
          status: "skipped",
          conversationId: null,
          updatedAt: "2026-12-10T10:00:01.000Z",
        },
      });
    }
    if (
      route.request().method() === "POST" &&
      url.pathname === "/api/onboarding/complete"
    ) {
      state.current = { status: "completed", conversationId };
      return route.fulfill({
        json: {
          status: "completed",
          conversationId,
          updatedAt: "2026-12-10T10:00:02.000Z",
        },
      });
    }
    if (
      route.request().method() === "POST" &&
      url.pathname === "/api/onboarding/learning-conversation"
    ) {
      return route.fulfill({
        status: 201,
        json: {
          id: learningId,
          kind: "global",
          documentId: null,
          revisionId: null,
          blockId: null,
          intent: "learning",
          state: "active",
          createdAt: "2026-12-10T10:00:00.000Z",
          updatedAt: "2026-12-10T10:00:00.000Z",
        },
      });
    }
    return route.fallback();
  });
}

function globalConversationsRoute(
  context: import("@playwright/test").BrowserContext,
  list: () => unknown[],
  detail: (id: string) => unknown,
) {
  context.route("**/api/ask/conversations**", (route) => {
    const url = new URL(route.request().url());
    if (route.request().method() === "POST") return route.fallback();
    const segments = url.pathname.split("/");
    const id = segments[segments.length - 1];
    if (id !== "conversations") return route.fulfill({ json: detail(id) });
    return route.fulfill({ json: list() });
  });
}

function askSubmitRoute(
  context: import("@playwright/test").BrowserContext,
  turn: (body: Record<string, unknown>) => unknown,
) {
  context.route("**/api/ask", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const body = JSON.parse(route.request().postData() ?? "{}") as Record<
      string,
      unknown
    >;
    return route.fulfill({ status: 201, json: turn(body) });
  });
}

function runDetailRoute(
  context: import("@playwright/test").BrowserContext,
  id: string,
  json: unknown,
) {
  return context.route(`**/api/runs/${id}**`, (route) =>
    route.fulfill({ json }),
  );
}

function succeededRun(text: string) {
  return {
    id: runId,
    status: "succeeded",
    runType: "contextual_ask",
    createdAt: "2026-12-10T10:00:03.000Z",
    providerName: "fake",
    modelName: "probe-model",
    startedAt: "2026-12-10T10:00:04.000Z",
    completedAt: "2026-12-10T10:00:05.000Z",
    result: { text },
    errorCode: null,
    usage: null,
  };
}

function conversationDetail(
  conversationIdValue: string,
  intent: string,
  turns: unknown[],
) {
  return {
    conversation: {
      id: conversationIdValue,
      kind: "global",
      documentId: null,
      revisionId: null,
      blockId: null,
      intent,
      state: "active",
      createdAt: "2026-12-10T10:00:00.000Z",
      updatedAt: "2026-12-10T10:05:00.000Z",
    },
    turns,
  };
}

test("fresh learner: onboarding start, chat, resume after reload, complete; then no re-prompt", async ({
  page,
  context,
}) => {
  meRoute(context);
  const state = {
    current: { status: "not_started", conversationId: null } as OnboardingMock,
  };
  onboardingRoutes(context, state);

  const turns: unknown[] = [];
  globalConversationsRoute(
    context,
    () => [
      {
        id: conversationId,
        kind: "global",
        documentId: null,
        revisionId: null,
        blockId: null,
        intent: "onboarding",
        state: "active",
        createdAt: "2026-12-10T10:00:00.000Z",
        updatedAt: "2026-12-10T10:05:00.000Z",
      },
    ],
    (id) => conversationDetail(id, "onboarding", turns),
  );
  askSubmitRoute(context, (body) => {
    turns.push({
      runId,
      question: body["question"],
      attachments: [],
      answer: null,
      status: "queued",
      errorCode: null,
      createdAt: "2026-12-10T10:00:03.000Z",
      completedAt: null,
    });
    return {
      id: runId,
      conversationId: body["conversationId"],
      intent: body["intent"],
      question: body["question"],
      attachments: [],
      status: "queued",
      answer: null,
      errorCode: null,
      createdAt: "2026-12-10T10:00:03.000Z",
      completedAt: null,
    };
  });
  runDetailRoute(
    context,
    runId,
    succeededRun("Nice to meet you! What would you like to explore first?"),
  );

  // Home offers the optional onboarding.
  await page.goto("/");
  await expect(page.getByTestId("home-onboarding")).toBeVisible();

  await page.getByRole("link", { name: "Agent", exact: true }).click();
  await expect(page.getByTestId("onboarding-start")).toBeVisible();
  await page.getByTestId("onboarding-start").click();
  await expect(page).toHaveURL(new RegExp(`#/agent/${conversationId}$`));
  await expect(page.getByTestId("onboarding-status")).toContainText(
    "In progress",
  );

  // Send a turn; the answer arrives via polling and the committed detail.
  await page
    .getByLabel("Your message")
    .fill("Hi! I'm an engineer and I want to learn fluid mechanics.");
  await page.getByTestId("turn-submit").click();
  await expect(page.getByTestId("turn-pending")).toBeVisible();
  turns[0] = {
    ...(turns[0] as Record<string, unknown>),
    status: "succeeded",
    answer: { text: "Nice to meet you! What would you like to explore first?" },
    completedAt: "2026-12-10T10:00:05.000Z",
  };
  await expect(page.getByTestId("turn-answer").first()).toContainText(
    "Nice to meet you",
  );

  // Reload: onboarding still in progress and the committed turn reopens.
  await page.reload();
  await expect(page.getByTestId("onboarding-status")).toContainText(
    "In progress",
  );
  await expect(page.getByTestId("turn-question").first()).toContainText(
    "fluid mechanics",
  );
  await expect(page.getByTestId("turn-answer").first()).toContainText(
    "Nice to meet you",
  );

  // Complete onboarding explicitly.
  await page.getByTestId("onboarding-complete").click();
  await expect(page.getByTestId("onboarding-status")).toBeHidden();

  // Home no longer prompts a returning (completed) learner.
  await page.goto("/");
  await expect(page.getByTestId("home-onboarding")).toHaveCount(0);
});

test("skip onboarding and start learning immediately", async ({
  page,
  context,
}) => {
  meRoute(context);
  const state = {
    current: { status: "not_started", conversationId: null } as OnboardingMock,
  };
  onboardingRoutes(context, state);

  const learningTurns: unknown[] = [];
  globalConversationsRoute(
    context,
    () => [
      {
        id: learningId,
        kind: "global",
        documentId: null,
        revisionId: null,
        blockId: null,
        intent: "learning",
        state: "active",
        createdAt: "2026-12-10T11:00:00.000Z",
        updatedAt: "2026-12-10T11:05:00.000Z",
      },
    ],
    (id) => conversationDetail(id, "learning", learningTurns),
  );
  askSubmitRoute(context, (body) => {
    learningTurns.push({
      runId,
      question: body["question"],
      attachments: [],
      answer: null,
      status: "queued",
      errorCode: null,
      createdAt: "2026-12-10T11:00:03.000Z",
      completedAt: null,
    });
    return {
      id: runId,
      conversationId: body["conversationId"],
      intent: body["intent"],
      question: body["question"],
      attachments: [],
      status: "queued",
      answer: null,
      errorCode: null,
      createdAt: "2026-12-10T11:00:03.000Z",
      completedAt: null,
    };
  });
  runDetailRoute(
    context,
    runId,
    succeededRun("Let's start with Bernoulli's principle."),
  );

  await page.goto("/#/agent");
  await page.getByTestId("onboarding-skip").click();
  await expect(page.getByTestId("onboarding-start")).toHaveCount(0);

  // R5: after skipping, onboarding stays closed but can be reopened voluntarily.
  await expect(page.getByTestId("onboarding-reopen")).toBeVisible();
  await page.getByTestId("onboarding-reopen").click();
  await expect(page).toHaveURL(new RegExp(`#/agent/${conversationId}$`));
  await expect(page.getByTestId("onboarding-status")).toContainText(
    "In progress",
  );
  await page.goto("/#/agent");
  await page.getByTestId("onboarding-skip").click();
  await expect(page.getByTestId("onboarding-start")).toHaveCount(0);

  await page.getByLabel("Your message").fill("Teach me about fluid mechanics.");
  await page.getByTestId("turn-submit").click();
  await expect(page).toHaveURL(new RegExp(`#/agent/${learningId}$`));
  await expect(page.getByTestId("turn-question")).toContainText(
    "fluid mechanics",
  );
  learningTurns[0] = {
    ...(learningTurns[0] as Record<string, unknown>),
    status: "succeeded",
    answer: { text: "Let's start with Bernoulli's principle." },
    completedAt: "2026-12-10T11:00:05.000Z",
  };
  await expect(page.getByTestId("turn-answer").first()).toContainText(
    "Bernoulli",
  );
});

test("atlas: inspect domain, skill mastery and provenance; record a declared correction", async ({
  page,
  context,
}) => {
  meRoute(context);
  context.route(/\/api\/ask\/conversations\?kind=subject/, (route) =>
    route.fulfill({ json: { conversations: [], nextBefore: null } }),
  );
  context.route("**/api/onboarding**", (route) =>
    route.fulfill({
      json: {
        status: "completed",
        conversationId: null,
        updatedAt: "2026-12-10T10:00:00.000Z",
      },
    }),
  );
  context.route("**/api/graph/domains**", (route) =>
    route.fulfill({
      json: {
        domains: [
          {
            id: domainId,
            name: "Fluid mechanics",
            description: "Flows and pressure.",
            parentId: null,
            lifecycle: "active",
            createdAt: "2026-12-10T10:00:00.000Z",
            updatedAt: "2026-12-10T10:00:00.000Z",
          },
        ],
        nextAfter: null,
      },
    }),
  );
  const bernoulli = {
    id: "80000000-0000-4000-8000-000000000003",
    name: "Bernoulli's principle",
    definition: "Speed up, pressure down.",
    aliases: ["Bernoulli equation"],
    lifecycle: "active",
    createdAt: "2026-12-10T10:00:00.000Z",
    updatedAt: "2026-12-10T10:00:00.000Z",
  };
  context.route(`**/api/graph/neighbors/*/*?**`, (route) => {
    const kind = new URL(route.request().url()).pathname.split("/")[4];
    return route.fulfill({
      json: {
        kind,
        items: kind === "domain_concepts" ? [bernoulli] : [],
        nextAfter: null,
      },
    });
  });
  context.route(`**/api/graph/domains/${domainId}**`, (route) =>
    route.fulfill({
      json: {
        domain: {
          id: domainId,
          name: "Fluid mechanics",
          description: "Flows and pressure.",
          parentId: null,
          lifecycle: "active",
          createdAt: "2026-12-10T10:00:00.000Z",
          updatedAt: "2026-12-10T10:00:00.000Z",
        },
        parent: null,
        children: [],
        childrenTruncated: false,
        concepts: [bernoulli],
        conceptsTruncated: false,
      },
    }),
  );
  context.route(`**/api/graph/skills/${skillId}**`, (route) =>
    route.fulfill({
      json: {
        skill: {
          id: skillId,
          capability: "Explain Bernoulli's principle",
          criterion: "Correct statement.",
          depth: "foundational",
          lifecycle: "active",
          createdAt: "2026-12-10T10:00:00.000Z",
          updatedAt: "2026-12-10T10:00:00.000Z",
        },
        concepts: [],
        conceptsTruncated: false,
        prerequisites: [],
        prerequisitesTruncated: false,
        dependents: [],
        dependentsTruncated: false,
      },
    }),
  );
  let masteryRevision = 1;
  let masteryState: "acquired" | "not_acquired" = "acquired";
  let masteryProvenance: "inferred" | "declared" = "inferred";
  const mastery = () => ({
    skillId,
    state: masteryState,
    provenance: masteryProvenance,
    supportingObservationId: "90000000-0000-4000-8000-000000000001",
    revision: masteryRevision,
    lastDemonstratedAt: null,
    updatedAt: "2026-12-10T10:00:00.000Z",
  });
  context.route(`**/api/mastery/skills/${skillId}**`, (route) =>
    route.fulfill({ json: mastery() }),
  );
  context.route(`**/api/mastery/skills/${skillId}/observations**`, (route) =>
    route.fulfill({
      json: {
        observations: [
          {
            id: "90000000-0000-4000-8000-000000000001",
            skillId,
            seq: 1,
            provenance: "inferred",
            source: {
              kind: "agent_inference",
              runId: null,
              assessmentRunId: null,
            },
            outcome: null,
            autonomy: null,
            proposedEstimate: "acquired",
            contraryTarget: null,
            rationale: "Engineering background.",
            policyVersion: "1",
            fromState: "unknown",
            fromProvenance: null,
            toState: "acquired",
            toProvenance: "inferred",
            reason: "inference_established",
            createdAt: "2026-12-10T10:00:00.000Z",
          },
        ],
        nextAfter: null,
      },
    }),
  );
  context.route(`**/api/mastery/skills/${skillId}/corrections**`, (route) => {
    expect(route.request().method()).toBe("POST");
    const body = JSON.parse(route.request().postData() ?? "{}") as Record<
      string,
      unknown
    >;
    expect(body["estimate"]).toBe("not_acquired");
    expect(body["expectedRevision"]).toBe(1);
    masteryRevision = 2;
    masteryState = "not_acquired";
    masteryProvenance = "declared";
    return route.fulfill({
      json: {
        mastery: {
          skillId,
          state: "not_acquired",
          provenance: "declared",
          supportingObservationId: "90000000-0000-4000-8000-000000000002",
          revision: 2,
          lastDemonstratedAt: null,
          updatedAt: "2026-12-10T10:01:00.000Z",
        },
        observation: null,
        replayed: false,
      },
    });
  });
  context.route(/\/api\/runs(?:\?.*)?$/, (route) =>
    route.fulfill({ json: [] }),
  );

  await page.goto("/#/atlas");
  await expect(page.getByTestId("atlas-domains")).toContainText(
    "Fluid mechanics",
  );
  await page.getByText("Fluid mechanics").click();
  await expect(page.getByText("Bernoulli's principle")).toBeVisible();

  await page.goto(`/#/atlas/skills/${skillId}`);
  await expect(page.getByTestId("mastery-state")).toContainText("Acquired");
  await expect(page.getByTestId("mastery-state")).toContainText("inferred");
  await page.getByRole("button", { name: "Edit estimate" }).click();
  await page
    .getByRole("combobox", { name: "Estimate", exact: true })
    .selectOption({ label: "Not acquired" });
  await page.getByLabel("Correction note").fill("I forgot Bernoulli");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByTestId("mastery-state")).toContainText("Not acquired");
  await expect(page.getByTestId("mastery-state")).toContainText("declared");
});

test("memory: inspect and edit USER.md with optimistic concurrency", async ({
  page,
  context,
}) => {
  meRoute(context);
  context.route("**/api/onboarding**", (route) =>
    route.fulfill({
      json: {
        status: "completed",
        conversationId: null,
        updatedAt: "2026-12-10T10:00:00.000Z",
      },
    }),
  );
  let revision = 1;
  let content = "# USER.md\n\n- Background: engineering.";
  context.route("**/api/memory/user**", (route) => {
    if (route.request().method() === "GET") {
      return route.fulfill({
        json: {
          kind: "user",
          name: "USER.md",
          revision,
          content,
          origin: "agent",
          rationale: "Onboarding statement.",
          sourceRunId: runId,
          createdAt: "2026-12-10T10:00:00.000Z",
          isDefault: false,
        },
      });
    }
    if (route.request().method() === "PUT") {
      const body = JSON.parse(route.request().postData() ?? "{}") as Record<
        string,
        unknown
      >;
      expect(body["expectedRevision"]).toBe(1);
      content = body["content"] as string;
      revision = 2;
      return route.fulfill({
        json: {
          kind: "user",
          revision: 2,
          origin: "learner",
          rationale: null,
          sourceRunId: null,
          createdAt: "2026-12-10T10:02:00.000Z",
          unchanged: false,
          replayed: false,
        },
      });
    }
    return route.fallback();
  });
  context.route("**/api/memory/user/revisions**", (route) =>
    route.fulfill({
      json: {
        revisions: [
          {
            kind: "user",
            revision,
            origin: revision === 2 ? "learner" : "agent",
            rationale: revision === 2 ? null : "Onboarding statement.",
            sourceRunId: revision === 2 ? null : runId,
            createdAt: "2026-12-10T10:00:00.000Z",
          },
        ],
        nextAfter: null,
      },
    }),
  );

  await page.goto("/#/memory");
  const editor = page.getByTestId("memory-editor");
  await expect(editor).toHaveValue("# USER.md\n\n- Background: engineering.");
  await expect(page.getByTestId("memory-meta")).toContainText("revision 1");
  await expect(page.getByTestId("memory-meta")).toContainText("agent");

  await editor.fill(
    "# USER.md\n\n- Background: engineering.\n- Loves concrete examples.",
  );
  await page.getByTestId("memory-save").click();
  await expect(page.getByTestId("memory-meta")).toContainText("revision 2");
  await expect(page.getByTestId("memory-revisions")).toContainText(
    "Revision 2",
  );
});
