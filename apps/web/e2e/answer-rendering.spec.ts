import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  expect,
  test,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";

/**
 * R6: Production-browser E2E for unified safe answer rendering (#74).
 * Covers Agent, RunPanel, and Ask surfaces with markdown + math answers,
 * persisted history after reload, desktop and BOOX viewports, and overflow
 * (long equations, code blocks). Uses API interception to return
 * markdown-formatted answers deterministically.
 */

const STAMP = "2026-12-10T10:00:00.000Z";
const CONVERSATION_ID = "70000000-0000-4000-8000-000000000001";
const RUN_ID = "70000000-0000-4000-8000-000000000002";
const DOCUMENT_ID = "70000000-0000-4000-8000-000000000003";
const REVISION_ID = "70000000-0000-4000-8000-000000000004";
const BLOCK_ID = "70000000-0000-4000-8000-000000000005";

/** STEM answer with headings, lists, inline/display math, code, emphasis. */
const STEM_ANSWER = `## Équations de Bernoulli

Pour un écoulement **stationnaire, incompressible et non visqueux** :

$$p + \\frac{1}{2}\\rho v^2 + \\rho g h = \\text{constante}$$

Où $p$ est la pression, $\\rho$ la masse volumique, $v$ la vitesse et $h$ l'altitude.

- Premier principe
- Deuxième principe
- Troisième principe

\`\`\`python
def bernoulli(p, rho, v, h):
    return p + 0.5 * rho * v**2 + rho * 9.81 * h
\`\`\`

Utilisez \`bernoulli()\` pour calculer.`;

/** Answer using \(...\) inline math (#85 reproduction). */
const PAREN_MATH_ANSWER = `## Midi solaire

La durée \\(D\\) et le calcul \\(1 + 1 = 2\\) donnent l'angle \\(23{,}4^\\circ\\).

- Premier point \\(x\\)
- Deuxième point \\(y\\)`;

/** Non-STEM answer with emphasis, lists, inline code. */
const NON_STEM_ANSWER = `## Machiavel appliqué à l'entreprise

**1. La légende vs le Machiavel réel**

Le prince doit être *à la fois* renard et lion.

1. Étude du contexte
2. Analyse des forces
3. Décision stratégique

Utilisez \`analyse SWOT\` pour structurer votre réflexion.`;

/** Answer with a long equation for overflow testing. */
const LONG_EQUATION_ANSWER = `## Équation longue

$$\\frac{\\partial}{\\partial t}\\left(\\rho\\right) + \\nabla\\cdot(\\rho\\mathbf{v}) = \\frac{\\partial}{\\partial t}\\left(\\frac{p}{c^2}\\right) + \\nabla\\cdot\\left(\\frac{p\\mathbf{v}}{c^2}\\right) = 0$$`;

/** Answer with a wide code block for overflow testing. */
const WIDE_CODE_ANSWER = `\`\`\`
function veryLongFunctionName(parameter1, parameter2, parameter3, parameter4) {
  const result = parameter1 + parameter2 + parameter3 + parameter4;
  return result;
}
\`\`\``;

function meRoute(context: BrowserContext) {
  return context.route("**/api/me", (route) =>
    route.fulfill({
      json: {
        id: "e2e-reader",
        name: "E2E Learner",
        email: "e2e@lemma.test",
        role: "learner",
      },
    }),
  );
}

function conversationDetailRoute(
  context: BrowserContext,
  answer: string,
  question = "Explain Bernoulli equations",
) {
  return context.route("**/api/ask/conversations/**", (route) => {
    const url = new URL(route.request().url());
    const segments = url.pathname.split("/");
    const id = segments[segments.length - 1];
    if (id === "conversations") {
      return route.fulfill({
        json: [
          {
            id: CONVERSATION_ID,
            kind: "global",
            intent: "learning",
            state: "active",
            documentId: null,
            revisionId: null,
            blockId: null,
            createdAt: STAMP,
            updatedAt: STAMP,
          },
        ],
      });
    }
    return route.fulfill({
      json: {
        conversation: {
          id: CONVERSATION_ID,
          kind: "global",
          intent: "learning",
          state: "active",
          documentId: null,
          revisionId: null,
          blockId: null,
          createdAt: STAMP,
          updatedAt: STAMP,
        },
        turns: [
          {
            runId: RUN_ID,
            question,
            answer: { text: answer },
            status: "succeeded",
            errorCode: null,
            attachments: [],
            createdAt: STAMP,
            completedAt: STAMP,
          },
        ],
      },
    });
  });
}

function runDetailRoute(context: BrowserContext, answer: string) {
  return context.route(`**/api/runs/${RUN_ID}`, (route) =>
    route.fulfill({
      json: {
        id: RUN_ID,
        status: "succeeded",
        runType: "contextual_ask",
        createdAt: STAMP,
        providerName: "fake-provider",
        modelName: "lemma-fake-model",
        startedAt: STAMP,
        completedAt: STAMP,
        result: { text: answer },
        errorCode: null,
        usage: { inputTokens: 32, outputTokens: 38, costUsd: 0.001 },
      },
    }),
  );
}

function askInteractionsRoute(context: BrowserContext, answer: string) {
  return context.route("**/api/ask/interactions**", (route) =>
    route.fulfill({
      json: [
        {
          id: RUN_ID,
          status: "succeeded",
          question: "What is Bernoulli's principle?",
          answer: { text: answer },
          errorCode: null,
          attachments: [],
          createdAt: STAMP,
          completedAt: STAMP,
        },
      ],
    }),
  );
}

function askConversationsListRoute(context: BrowserContext) {
  return context.route("**/api/ask/conversations?*", (route) =>
    route.fulfill({ json: [] }),
  );
}

function documentRoute(context: BrowserContext) {
  return context.route(`**/api/documents/${DOCUMENT_ID}`, (route) =>
    route.fulfill({
      json: {
        id: DOCUMENT_ID,
        revisionId: REVISION_ID,
        publishedAt: STAMP,
        ast: {
          version: 1,
          title: "Test Document",
          summary: "A test document",
          blocks: [
            {
              id: BLOCK_ID,
              type: "paragraph",
              text: "A passage about Bernoulli's principle: $v^2$.",
            },
          ],
        },
      },
    }),
  );
}

async function capture(page: Page, name: string) {
  const dir = process.env["LEMMA_R6_CAPTURE_DIR"];
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  await page.screenshot({ path: join(dir, `${name}.png`) });
}

async function expectSingleVisualMath(scope: Page | Locator, kind: string) {
  const formula = scope.locator(`.math-${kind} .katex`).first();
  const katexStylesheets = await formula.evaluate(
    () =>
      Array.from(document.styleSheets).filter((sheet) =>
        Array.from(sheet.cssRules).some(
          (rule) =>
            "selectorText" in rule &&
            rule.selectorText.includes(".katex-mathml"),
        ),
      ).length,
  );
  expect(katexStylesheets).toBe(1);
  await expect(formula.getByRole("math")).toHaveCount(1);
  const html = formula.locator(".katex-html");
  await expect(html).toBeVisible();
  await expect(html).toHaveAttribute("aria-hidden", "true");
  const mathml = await formula.locator(".katex-mathml").evaluate((element) => {
    const style = getComputedStyle(element);
    const { width, height } = element.getBoundingClientRect();
    return {
      clipped:
        style.position === "absolute" &&
        style.clipPath === "inset(50%)" &&
        style.overflow === "hidden" &&
        width <= 1 &&
        height <= 1,
      accessible:
        style.display !== "none" &&
        style.visibility === "visible" &&
        !element.hasAttribute("aria-hidden"),
    };
  });
  expect(mathml).toEqual({ clipped: true, accessible: true });
}

for (const [profile, viewport] of [
  ["boox", { width: 676, height: 962 }],
  ["desktop", { width: 1440, height: 1000 }],
] as const) {
  test.describe(`Answer rendering E2E (${profile})`, () => {
    test("Agent page renders markdown and math in conversation transcript", async ({
      page,
      context,
    }) => {
      await meRoute(context);
      await conversationDetailRoute(context, STEM_ANSWER);
      await page.setViewportSize(viewport);
      await page.goto(`/#/agent/${CONVERSATION_ID}`);

      // Verify heading is rendered as h2, not literal ##
      const heading = page.getByRole("heading", {
        name: "Équations de Bernoulli",
      });
      await expect(heading).toBeVisible();
      await capture(page, `agent-stem-before-${profile}`);

      // Verify bold is rendered as <strong>, not literal **
      await expect(
        page.getByText("stationnaire, incompressible et non visqueux"),
      ).toBeVisible();

      // Verify display math is rendered by KaTeX
      await expect(page.locator(".math-display .katex")).toBeVisible();

      // Verify inline math is rendered by KaTeX
      await expect(page.locator(".math-inline .katex").first()).toBeVisible();

      // Verify list is rendered as <ul>/<li>, not literal -
      const listItems = page.locator(".answer-list li");
      await expect(listItems).toHaveCount(3);

      // Verify code block is rendered as <pre><code>
      await expect(page.locator("pre.answer-code-block code")).toBeVisible();

      // Verify inline code is rendered as <code class="inline-code">
      await expect(page.locator("code.inline-code").first()).toBeVisible();

      await capture(page, `agent-stem-${profile}`);
      await expectSingleVisualMath(page, "inline");
      await expectSingleVisualMath(page, "display");
    });

    test("Agent page renders \\(...\\) inline math (#85)", async ({
      page,
      context,
    }) => {
      await meRoute(context);
      await conversationDetailRoute(context, PAREN_MATH_ANSWER);
      await page.setViewportSize(viewport);
      await page.goto(`/#/agent/${CONVERSATION_ID}`);

      // Every math span renders through KaTeX; no literal delimiter remains.
      await expect(page.locator(".math-inline .katex")).toHaveCount(5);
      await expect(page.locator(".answer-paragraph").first()).not.toContainText(
        "\\(",
      );
      await expect(
        page.getByRole("heading", { name: "Midi solaire" }),
      ).toBeVisible();

      await capture(page, `agent-paren-math-${profile}`);
    });

    test("Agent page renders non-STEM answer with emphasis and ordered list", async ({
      page,
      context,
    }) => {
      await meRoute(context);
      await conversationDetailRoute(
        context,
        NON_STEM_ANSWER,
        "Tell me about Machiavelli",
      );
      await page.setViewportSize(viewport);
      await page.goto(`/#/agent/${CONVERSATION_ID}`);

      // Verify ordered list is rendered as <ol>
      const ol = page.locator("ol.answer-list");
      await expect(ol).toBeVisible();
      const items = ol.locator("li");
      await expect(items).toHaveCount(3);

      // Verify italic is rendered as <em>
      await expect(
        page.locator("em").filter({ hasText: "à la fois" }),
      ).toBeVisible();

      // Verify inline code
      await expect(
        page.locator("code.inline-code").filter({ hasText: "analyse SWOT" }),
      ).toBeVisible();

      await capture(page, `agent-non-stem-${profile}`);
    });

    test("Persisted history renders after reload", async ({
      page,
      context,
    }) => {
      await meRoute(context);
      await conversationDetailRoute(context, STEM_ANSWER);
      await page.setViewportSize(viewport);
      await page.goto(`/#/agent/${CONVERSATION_ID}`);

      // Verify answer is visible
      await expect(page.locator(".math-display .katex")).toBeVisible();

      // Reload the page
      await page.reload();

      // Verify answer is still rendered after reload (persisted history)
      await expect(page.locator(".math-display .katex")).toBeVisible();
      await expect(
        page.getByRole("heading", { name: "Équations de Bernoulli" }),
      ).toBeVisible();

      await capture(page, `agent-reload-${profile}`);
    });

    test("Long equation renders without overflow", async ({
      page,
      context,
    }) => {
      await meRoute(context);
      await conversationDetailRoute(context, LONG_EQUATION_ANSWER);
      await page.setViewportSize(viewport);
      await page.goto(`/#/agent/${CONVERSATION_ID}`);

      // Verify the long equation is rendered
      await expect(page.locator(".math-display .katex")).toBeVisible();

      // Verify no horizontal page overflow
      const hasOverflow = await page.evaluate(() => {
        return (
          document.documentElement.scrollWidth >
          document.documentElement.clientWidth
        );
      });
      expect(hasOverflow).toBe(false);

      await capture(page, `agent-long-equation-${profile}`);
    });

    test("Wide code block renders without overflow", async ({
      page,
      context,
    }) => {
      await meRoute(context);
      await conversationDetailRoute(context, WIDE_CODE_ANSWER);
      await page.setViewportSize(
        profile === "boox" ? { width: 992, height: 1225 } : viewport,
      );
      await page.goto(`/#/agent/${CONVERSATION_ID}`);

      // Verify code block is rendered
      await expect(page.locator("pre.answer-code-block code")).toBeVisible();

      // Verify no horizontal page overflow
      const hasOverflow = await page.evaluate(() => {
        return (
          document.documentElement.scrollWidth >
          document.documentElement.clientWidth
        );
      });
      expect(hasOverflow).toBe(false);

      await capture(page, `agent-wide-code-${profile}`);
    });
  });

  test.describe(`RunPanel answer rendering (${profile})`, () => {
    test("RunPanel renders markdown and math in run result", async ({
      page,
      context,
    }) => {
      await meRoute(context);
      await runDetailRoute(context, STEM_ANSWER);
      await page.setViewportSize(viewport);
      await page.goto(`/#/runs/${RUN_ID}`);

      // Verify heading is rendered
      await expect(
        page.getByRole("heading", { name: "Équations de Bernoulli" }),
      ).toBeVisible();

      // Verify display math
      await expect(page.locator(".math-display .katex")).toBeVisible();

      // Verify list
      const listItems = page.locator(".answer-list li");
      await expect(listItems).toHaveCount(3);

      await capture(page, `run-panel-stem-${profile}`);
      await expectSingleVisualMath(page, "inline");
      await expectSingleVisualMath(page, "display");
    });
  });

  test.describe(`Ask panel answer rendering (${profile})`, () => {
    test("Ask panel renders markdown and math in answer", async ({
      page,
      context,
    }) => {
      await meRoute(context);
      await documentRoute(context);
      await askInteractionsRoute(context, STEM_ANSWER);
      await askConversationsListRoute(context);
      await page.setViewportSize(viewport);
      await page.goto(`/#/documents/${DOCUMENT_ID}`);

      // Wait for the document to load (reader pagination)
      const reader = page.locator(".reader-page");
      await expect(reader).toBeVisible();
      await capture(page, `reader-math-${profile}`);
      await expectSingleVisualMath(reader, "inline");

      // Click on the paragraph block to open the Ask panel
      const block = reader.locator(
        `.reader-page-block[data-block-id="${BLOCK_ID}"]`,
      );
      await expect(block).toBeVisible();
      await block.click();

      // Wait for the Ask panel to open
      const panel = page.getByTestId("ask-panel");
      await expect(panel).toBeVisible();

      // Wait for history to load
      await expect(panel.getByTestId(/ask-history-/)).toBeVisible();

      // Click on the history item to expand it and show the answer
      const historyItem = panel
        .locator("[data-testid^='ask-history-']")
        .first();
      await historyItem.click();

      // Verify the answer is rendered with markdown and math
      await expect(panel.locator(".math-display .katex")).toBeVisible();
      await expect(
        panel.getByRole("heading", { name: "Équations de Bernoulli" }),
      ).toBeVisible();

      await capture(page, `ask-panel-stem-${profile}`);
      await expectSingleVisualMath(panel, "inline");
      await expectSingleVisualMath(panel, "display");
    });
  });
}
