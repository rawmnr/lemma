import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

/**
 * R7/R7b: Browser qualification E2E for sanitized SVG diagrams (#76/#88,
 * ADR 0009, remediation R1–R8 + R2b/R4b/R7b).
 *
 * Verifies real browser rendering (not just DOM presence):
 * - img.decode() succeeds, naturalWidth/naturalHeight > 0
 * - No external network requests from diagram images
 * - No script execution
 * - Copy behavior (R5/R7b): distinct heading vs diagram titles asserted
 *   independently, no raw SVG markup
 * - Fallback for invalid SVG (R3)
 * - Max 3 diagrams per answer, excess fall back
 * - Persistence after reload
 * - Lazy loading after scroll (R7b)
 * - Desktop + BOOX viewports
 *
 * Uses API interception (same pattern as answer-rendering.spec.ts) to
 * return deterministic answers containing svg fenced blocks.
 *
 * R7b fixture notes: the Markdown heading and the SVG <title> use DISTINCT
 * strings so clipboard assertions can verify each independently.
 */

const STAMP = "2026-12-10T10:00:00.000Z";
const CONVERSATION_ID = "70000000-0000-4000-8000-000000000011";
const RUN_ID = "70000000-0000-4000-8000-000000000012";
const INCOMPLETE_DIAGRAM_LABEL = "Incomplete diagram — cannot be displayed.";

// R7b: distinct strings for Markdown heading vs SVG title
const HEADING_TEXT = "Le théorème de Bernoulli";
const DIAGRAM_TITLE = "Schéma de l'effet Venturi";
const DIAGRAM_DESC =
  "Conduite convergente puis divergente : la vitesse augmente dans le rétrécissement";

/**
 * Venturi diagram (R7b): genuine converging-diverging pipe drawn as a single
 * path (not overlapping rects), with non-overlapping labels positioned above
 * and below the pipe. Uses markers, gradients, and dashed flow lines.
 */
const VENTURI_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 450">
  <title>${DIAGRAM_TITLE}</title>
  <desc>${DIAGRAM_DESC}</desc>
  <defs>
    <marker id="arrow" markerWidth="10" markerHeight="10" refX="8" refY="3" orient="auto">
      <path d="M0,0 L8,3 L0,6 Z" fill="#333"/>
    </marker>
    <linearGradient id="pipeGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#e8e8e8"/>
      <stop offset="1" stop-color="#c0c0c0"/>
    </linearGradient>
  </defs>
  <!-- Pipe body: converging from left (wide) to center (narrow), then diverging to right (wide) -->
  <path d="M50,170 L350,210 L350,240 L50,280 Z" fill="url(#pipeGrad)" stroke="#333" stroke-width="2"/>
  <path d="M350,210 L450,210 L450,240 L350,240 Z" fill="url(#pipeGrad)" stroke="#333" stroke-width="2"/>
  <path d="M450,210 L750,170 L750,280 L450,240 Z" fill="url(#pipeGrad)" stroke="#333" stroke-width="2"/>
  <!-- Flow arrows: dashed lines with arrow markers -->
  <line x1="80" y1="225" x2="330" y2="225" stroke="#333" stroke-width="2" stroke-dasharray="8,4" marker-end="url(#arrow)"/>
  <line x1="370" y1="225" x2="430" y2="225" stroke="#333" stroke-width="2" stroke-dasharray="4,3" marker-end="url(#arrow)"/>
  <line x1="470" y1="225" x2="720" y2="225" stroke="#333" stroke-width="2" stroke-dasharray="8,4" marker-end="url(#arrow)"/>
  <!-- Labels: positioned above and below the pipe, non-overlapping -->
  <text x="200" y="130" font-size="22" text-anchor="middle" fill="#333">Section large : v lent, P élevé</text>
  <text x="400" y="330" font-size="22" text-anchor="middle" fill="#333">Col : v rapide, P bas</text>
  <text x="600" y="130" font-size="22" text-anchor="middle" fill="#333">Section large : v lent, P élevé</text>
</svg>`;

const VENTURI_ANSWER = `## ${HEADING_TEXT}

Dans un écoulement stationnaire, le théorème de Bernoulli donne :

$$p + \\frac{1}{2}\\rho v^2 = \\text{constante}$$

\`\`\`svg
${VENTURI_SVG}
\`\`\`

Quand la section diminue, la vitesse $v$ augmente et la pression $p$ diminue.`;

/** Invalid SVG that should fall back to <pre>. */
const INVALID_SVG_ANSWER = `Voici un schéma :

\`\`\`svg
this is not valid svg at all
\`\`\`

Et le texte continue normalement.`;

/** Answer with 4 diagrams (max 3 + 1 fallback). */
const FOUR_DIAGRAMS_ANSWER = [1, 2, 3, 4]
  .map(
    (n) =>
      `\`\`\`svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><title>Diagramme ${n}</title><rect x="10" y="10" width="80" height="80" fill="#ccc" stroke="#333"/></svg>
\`\`\``,
  )
  .join("\n\n");

/** Answer with a malicious SVG (script + external ref). */
const MALICIOUS_SVG_ANSWER = `\`\`\`svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
  <script>alert("xss")</script>
  <rect width="100" height="100" fill="url(https://evil.com/track.svg#g)"/>
  <image href="https://evil.com/pixel.png" width="1" height="1"/>
</svg>
\`\`\``;

/**
 * Long answer with a diagram far below the fold — for lazy-loading test.
 * The diagram is placed after many paragraphs so it starts off-screen.
 */
const LONG_ANSWER_WITH_DIAGRAM =
  Array.from(
    { length: 30 },
    (_, i) =>
      `Paragraphe ${i + 1} : du texte explicatif qui remplit la page pour pousser le schéma sous la ligne de flottaison.`,
  ).join("\n\n") +
  `

\`\`\`svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100">
  <title>Diagramme en bas de page</title>
  <rect x="10" y="10" width="180" height="80" fill="#cce" stroke="#333"/>
  <text x="100" y="55" font-size="20" text-anchor="middle" fill="#333">Bas de page</text>
</svg>
\`\`\``;

function meRoute(context: BrowserContext) {
  return context.route("**/api/me", (route) =>
    route.fulfill({
      json: {
        id: "e2e-svg",
        name: "E2E Learner",
        email: "e2e@lemma.test",
        role: "learner",
      },
    }),
  );
}

function conversationDetailRoute(context: BrowserContext, answer: string) {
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
            question: "Explique-moi l'effet Venturi",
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

async function capture(page: Page, name: string) {
  const dir = process.env["LEMMA_SVG_CAPTURE_DIR"];
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  await page.screenshot({ path: join(dir, `${name}.png`), fullPage: true });
}

/** Tracks all network requests to detect external resource loading.
 *  Filters out the app's own origin (both 127.0.0.1 and localhost, since
 *  Vite may bind to either) and blob/data URLs. */
function trackRequests(context: BrowserContext): string[] {
  const requests: string[] = [];
  context.on("request", (request) => {
    const url = request.url();
    if (
      !url.startsWith("http://127.0.0.1") &&
      !url.startsWith("http://localhost") &&
      !url.startsWith("blob:") &&
      !url.startsWith("data:")
    ) {
      requests.push(url);
    }
  });
  return requests;
}

/** Hovers over the turn to reveal the copy button (CSS: hidden until :hover). */
async function hoverTurn(page: Page) {
  await page.locator(".turn").first().hover();
}

for (const [profile, viewport] of [
  ["boox", { width: 676, height: 962 }],
  ["desktop", { width: 1440, height: 1000 }],
] as const) {
  test.describe(`SVG diagrams E2E (${profile})`, () => {
    test("historical incomplete SVG is never drawn or copied", async ({
      page,
      context,
    }) => {
      const root =
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20">';
      const fenced = (source: string) => `\`\`\`svg\n${source}\n\`\`\``;
      const answer = [
        "## Prose avant\n\nLa vitesse est $v^2$.",
        fenced(`${root}<rect width="10" height="10"/>`),
        fenced(`${root}<path d="M0 0 L5`),
        fenced(`${root}<path d="M0 0 L5"/></svg>`),
        fenced(`${root}<text>Fragment à ne pas copier`),
        "**Prose après**\n\n$$v = 2$$",
        `\`\`\`svg\n${root}<text>Fragment final $$z=9$$`,
      ].join("\n\n");

      await meRoute(context);
      await conversationDetailRoute(context, answer);
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      await page.setViewportSize(viewport);
      await page.goto(`/#/agent/${CONVERSATION_ID}`);
      await expect(
        page.getByRole("heading", { name: "Prose avant" }),
      ).toBeVisible();

      const turn = page.locator(".turn-answer");
      const placeholders = turn.getByText(INCOMPLETE_DIAGRAM_LABEL, {
        exact: true,
      });
      await capture(page, `svg-incomplete-${profile}`);
      await expect.soft(placeholders).toHaveCount(5);
      await page.reload();

      await expect(turn.getByText("Prose après")).toBeVisible();
      await expect(turn.locator(".math-inline .katex")).toHaveCount(1);
      await expect.soft(turn.locator(".math-display .katex")).toHaveCount(1);
      await expect
        .soft(turn.locator("img.answer-diagram-image, svg"))
        .toHaveCount(0);
      await expect.soft(turn).not.toContainText(/<svg|<path|<text|Fragment/);
      await expect.soft(placeholders).toHaveCount(5);
      await capture(page, `svg-incomplete-after-${profile}`);

      await hoverTurn(page);
      const copy = page.getByTestId("turn-copy");
      await copy.click();
      await expect(copy).toHaveText("Copied");
      const clipboard = await page.evaluate(() =>
        navigator.clipboard.readText(),
      );
      expect(clipboard).toContain("Prose après");
      expect.soft(clipboard).not.toMatch(/<svg|<path|<text|Fragment/);
      expect
        .soft(clipboard.match(/Incomplete diagram — cannot be displayed\./g))
        .toHaveLength(5);
    });

    test("Venturi diagram renders with successful image decode", async ({
      page,
      context,
    }) => {
      const externalRequests = trackRequests(context);
      await meRoute(context);
      await conversationDetailRoute(context, VENTURI_ANSWER);
      await page.setViewportSize(viewport);
      await page.goto(`/#/agent/${CONVERSATION_ID}`);

      const img = page.locator("img.answer-diagram-image");
      await expect(img).toBeVisible();

      // R7: Verify actual browser decode — not just DOM presence
      const decodeResult = await img.evaluate(async (el: HTMLImageElement) => {
        try {
          await el.decode();
          return {
            decoded: true,
            naturalWidth: el.naturalWidth,
            naturalHeight: el.naturalHeight,
            complete: el.complete,
          };
        } catch {
          return {
            decoded: false,
            naturalWidth: 0,
            naturalHeight: 0,
            complete: false,
          };
        }
      });

      expect(decodeResult.decoded).toBe(true);
      expect(decodeResult.naturalWidth).toBeGreaterThan(0);
      expect(decodeResult.naturalHeight).toBeGreaterThan(0);

      // R7b: alt text uses the DISTINCT diagram title
      const alt = await img.getAttribute("alt");
      expect(alt).toContain(DIAGRAM_TITLE);

      // Figcaption shows the diagram title
      await expect(page.locator("figcaption")).toContainText(DIAGRAM_TITLE);

      // Markdown heading uses the DISTINCT heading text
      await expect(
        page.getByRole("heading", { name: HEADING_TEXT }),
      ).toBeVisible();

      // Surrounding KaTeX math still renders
      await expect(page.locator(".math-display .katex")).toBeVisible();
      await expect(page.locator(".math-inline .katex").first()).toBeVisible();

      // No external requests from the diagram
      expect(externalRequests).toHaveLength(0);

      // No horizontal overflow
      const hasOverflow = await page.evaluate(
        () =>
          document.documentElement.scrollWidth >
          document.documentElement.clientWidth,
      );
      expect(hasOverflow).toBe(false);

      await capture(page, `svg-venturi-${profile}`);
    });

    test("invalid SVG falls back to readable pre block", async ({
      page,
      context,
    }) => {
      await meRoute(context);
      await conversationDetailRoute(context, INVALID_SVG_ANSWER);
      await page.setViewportSize(viewport);
      await page.goto(`/#/agent/${CONVERSATION_ID}`);

      const fallback = page.locator("pre.answer-diagram-fallback");
      await expect(fallback).toBeVisible();
      await expect(fallback).toContainText("this is not valid svg");

      await expect(page.locator("img.answer-diagram-image")).toHaveCount(0);

      await expect(page.getByText("Voici un schéma")).toBeVisible();
      await expect(page.getByText("Et le texte continue")).toBeVisible();

      await capture(page, `svg-fallback-${profile}`);
    });

    test("malicious SVG is neutralized — no script, no external requests", async ({
      page,
      context,
    }) => {
      const externalRequests = trackRequests(context);
      const dialogMessages: string[] = [];
      page.on("dialog", (dialog) => {
        dialogMessages.push(dialog.message());
        dialog.dismiss();
      });

      await meRoute(context);
      await conversationDetailRoute(context, MALICIOUS_SVG_ANSWER);
      await page.setViewportSize(viewport);
      await page.goto(`/#/agent/${CONVERSATION_ID}`);

      await expect(page.locator(".turn-answer")).toBeVisible();

      expect(dialogMessages).toHaveLength(0);
      expect(externalRequests).toHaveLength(0);

      const fallback = page.locator("pre.answer-diagram-fallback");
      await expect(fallback).toBeVisible();

      await capture(page, `svg-malicious-${profile}`);
    });

    test("maximum 3 diagrams render, 4th falls back", async ({
      page,
      context,
    }) => {
      await meRoute(context);
      await conversationDetailRoute(context, FOUR_DIAGRAMS_ANSWER);
      await page.setViewportSize(viewport);
      await page.goto(`/#/agent/${CONVERSATION_ID}`);

      await expect(page.locator("img.answer-diagram-image")).toHaveCount(3);
      await expect(page.locator("pre.answer-diagram-fallback")).toHaveCount(1);

      await capture(page, `svg-max-diagrams-${profile}`);
    });

    test("diagram persists after reload", async ({ page, context }) => {
      await meRoute(context);
      await conversationDetailRoute(context, VENTURI_ANSWER);
      await page.setViewportSize(viewport);
      await page.goto(`/#/agent/${CONVERSATION_ID}`);

      await expect(page.locator("img.answer-diagram-image")).toBeVisible();

      await page.reload();

      const img = page.locator("img.answer-diagram-image");
      await expect(img).toBeVisible();

      const decoded = await img.evaluate(async (el: HTMLImageElement) => {
        try {
          await el.decode();
          return el.naturalWidth > 0;
        } catch {
          return false;
        }
      });
      expect(decoded).toBe(true);

      await capture(page, `svg-reload-${profile}`);
    });

    test("copy: heading and diagram title are distinct, each appears correctly (R7b)", async ({
      page,
      context,
    }) => {
      await meRoute(context);
      await conversationDetailRoute(context, VENTURI_ANSWER);
      await page.setViewportSize(viewport);
      await page.goto(`/#/agent/${CONVERSATION_ID}`);

      await expect(page.locator("img.answer-diagram-image")).toBeVisible();

      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      // Copy button is hidden until .turn:hover — hover first
      await hoverTurn(page);
      await page.getByTestId("turn-copy").click();

      const clipboardText = await page.evaluate(() =>
        navigator.clipboard.readText(),
      );

      // R7b: Markdown heading appears in the copied text
      expect(clipboardText).toContain(HEADING_TEXT);

      // R7b: Diagram title appears exactly once (in [Diagram: ...] alt text,
      // NOT duplicated by figcaption)
      expect(clipboardText).toContain("[Diagram:");
      expect(clipboardText).toContain(DIAGRAM_TITLE);
      const diagramTitleCount = (
        clipboardText.match(
          new RegExp(DIAGRAM_TITLE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"),
        ) ?? []
      ).length;
      expect(diagramTitleCount).toBe(1);

      // R7b: Heading and diagram title are DIFFERENT strings
      expect(HEADING_TEXT).not.toBe(DIAGRAM_TITLE);

      // No raw SVG markup
      expect(clipboardText).not.toContain("<svg");
      expect(clipboardText).not.toContain("xmlns");
      expect(clipboardText).not.toContain("<rect");
      expect(clipboardText).not.toContain("<path");

      // Surrounding math text is preserved
      expect(clipboardText).toContain("Bernoulli");
    });

    test("copy of fallback diagram shows placeholder, not raw SVG (R5)", async ({
      page,
      context,
    }) => {
      await meRoute(context);
      await conversationDetailRoute(context, INVALID_SVG_ANSWER);
      await page.setViewportSize(viewport);
      await page.goto(`/#/agent/${CONVERSATION_ID}`);

      await expect(page.locator("pre.answer-diagram-fallback")).toBeVisible();

      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      await hoverTurn(page);
      await page.getByTestId("turn-copy").click();

      const clipboardText = await page.evaluate(() =>
        navigator.clipboard.readText(),
      );

      expect(clipboardText).toContain("[Diagram: could not be rendered]");
      expect(clipboardText).not.toContain("this is not valid svg");
    });

    test("lazy loading: diagram below the fold loads after scroll (R7b)", async ({
      page,
      context,
    }) => {
      await meRoute(context);
      await conversationDetailRoute(context, LONG_ANSWER_WITH_DIAGRAM);
      await page.setViewportSize(viewport);
      await page.goto(`/#/agent/${CONVERSATION_ID}`);

      // The diagram image element exists in the DOM
      const img = page.locator("img.answer-diagram-image");
      await expect(img).toBeAttached();

      // Scroll to the bottom to trigger lazy loading
      await page.evaluate(() => {
        window.scrollTo(0, document.body.scrollHeight);
      });

      // After scroll, the image should be visible and decode successfully
      await expect(img).toBeVisible();

      const decoded = await img.evaluate(async (el: HTMLImageElement) => {
        try {
          await el.decode();
          return el.naturalWidth > 0 && el.naturalHeight > 0;
        } catch {
          return false;
        }
      });
      expect(decoded).toBe(true);

      await capture(page, `svg-lazy-load-${profile}`);
    });
  });
}
