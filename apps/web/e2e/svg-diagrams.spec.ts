import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

/**
 * R7: Browser qualification E2E for sanitized SVG diagrams (#76/#88,
 * ADR 0009, remediation R1–R8).
 *
 * Verifies real browser rendering (not just DOM presence):
 * - img.decode() succeeds, naturalWidth/naturalHeight > 0
 * - No external network requests from diagram images
 * - No script execution
 * - Copy behavior (R5): alt text once, no raw SVG markup
 * - Fallback for invalid SVG (R3)
 * - Max 3 diagrams per answer, excess fall back
 * - Persistence after reload
 * - Desktop + BOOX viewports
 *
 * Uses API interception (same pattern as answer-rendering.spec.ts) to
 * return deterministic answers containing svg fenced blocks.
 */

const STAMP = "2026-12-10T10:00:00.000Z";
const CONVERSATION_ID = "70000000-0000-4000-8000-000000000011";
const RUN_ID = "70000000-0000-4000-8000-000000000012";

/** Venturi diagram: markers, gradients, dashed lines, text labels. */
const VENTURI_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 450">
  <title>Effet Venturi</title>
  <desc>Dans un rétrécissement, la vitesse augmente et la pression diminue</desc>
  <defs>
    <marker id="arrow" markerWidth="10" markerHeight="10" refX="8" refY="3" orient="auto">
      <path d="M0,0 L8,3 L0,6 Z" fill="#333"/>
    </marker>
    <linearGradient id="pipeGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#e8e8e8"/>
      <stop offset="1" stop-color="#c0c0c0"/>
    </linearGradient>
  </defs>
  <rect x="50" y="180" width="700" height="90" fill="url(#pipeGrad)" stroke="#333" stroke-width="2"/>
  <rect x="350" y="200" width="100" height="50" fill="url(#pipeGrad)" stroke="#333" stroke-width="2"/>
  <line x1="80" y1="225" x2="320" y2="225" stroke="#333" stroke-width="2" stroke-dasharray="8,4" marker-end="url(#arrow)"/>
  <line x1="380" y1="225" x2="720" y2="225" stroke="#333" stroke-width="2" stroke-dasharray="8,4" marker-end="url(#arrow)"/>
  <text x="200" y="160" font-size="24" text-anchor="middle" fill="#333">Large section : v lent, P élevé</text>
  <text x="400" y="160" font-size="24" text-anchor="middle" fill="#333">Étroite : v rapide, P bas</text>
  <text x="600" y="160" font-size="24" text-anchor="middle" fill="#333">Large : v lent, P élevé</text>
</svg>`;

const VENTURI_ANSWER = `## Effet Venturi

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
  await page.screenshot({ path: join(dir, `${name}.png`) });
}

/** Tracks all network requests to detect external resource loading. */
function trackRequests(context: BrowserContext): string[] {
  const requests: string[] = [];
  context.on("request", (request) => {
    const url = request.url();
    // Ignore the app's own origin and blob/data URLs
    if (
      !url.startsWith("http://127.0.0.1") &&
      !url.startsWith("blob:") &&
      !url.startsWith("data:")
    ) {
      requests.push(url);
    }
  });
  return requests;
}

for (const [profile, viewport] of [
  ["boox", { width: 992, height: 1225 }],
  ["desktop", { width: 1440, height: 1000 }],
] as const) {
  test.describe(`SVG diagrams E2E (${profile})`, () => {
    test("Venturi diagram renders with successful image decode", async ({
      page,
      context,
    }) => {
      const externalRequests = trackRequests(context);
      await meRoute(context);
      await conversationDetailRoute(context, VENTURI_ANSWER);
      await page.setViewportSize(viewport);
      await page.goto(`/#/agent/${CONVERSATION_ID}`);

      // Diagram image is present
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

      // Alt text from title + desc
      const alt = await img.getAttribute("alt");
      expect(alt).toContain("Effet Venturi");

      // Figcaption present
      await expect(page.locator("figcaption")).toBeVisible();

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

      // Fallback pre block is shown
      const fallback = page.locator("pre.answer-diagram-fallback");
      await expect(fallback).toBeVisible();
      await expect(fallback).toContainText("this is not valid svg");

      // No img element
      await expect(page.locator("img.answer-diagram-image")).toHaveCount(0);

      // Surrounding text is preserved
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

      // Wait for the answer to render
      await expect(page.locator(".turn-answer")).toBeVisible();

      // No alert dialog (script execution)
      expect(dialogMessages).toHaveLength(0);

      // No external requests
      expect(externalRequests).toHaveLength(0);

      // The malicious SVG should fall back (external url() reference)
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

      // Exactly 3 diagram images
      await expect(page.locator("img.answer-diagram-image")).toHaveCount(3);

      // 1 fallback for the 4th diagram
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

      // Verify decode after reload too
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

    test("copy extracts diagram alt text once, no SVG markup (R5)", async ({
      page,
      context,
    }) => {
      await meRoute(context);
      await conversationDetailRoute(context, VENTURI_ANSWER);
      await page.setViewportSize(viewport);
      await page.goto(`/#/agent/${CONVERSATION_ID}`);

      await expect(page.locator("img.answer-diagram-image")).toBeVisible();

      // Grant clipboard permissions
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);

      // Click the copy button
      const copyButton = page.getByTestId("turn-copy");
      await copyButton.click();

      // Read clipboard content
      const clipboardText = await page.evaluate(() =>
        navigator.clipboard.readText(),
      );

      // Diagram alt text is present
      expect(clipboardText).toContain("[Diagram:");
      expect(clipboardText).toContain("Effet Venturi");

      // Title appears exactly once (not duplicated by figcaption)
      const titleCount = (clipboardText.match(/Effet Venturi/g) ?? []).length;
      expect(titleCount).toBe(1);

      // No raw SVG markup
      expect(clipboardText).not.toContain("<svg");
      expect(clipboardText).not.toContain("xmlns");
      expect(clipboardText).not.toContain("<rect");

      // Surrounding text is preserved
      expect(clipboardText).toContain("Effet Venturi");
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
      await page.getByTestId("turn-copy").click();

      const clipboardText = await page.evaluate(() =>
        navigator.clipboard.readText(),
      );

      // Placeholder instead of raw source
      expect(clipboardText).toContain("[Diagram: could not be rendered]");
      expect(clipboardText).not.toContain("this is not valid svg");
    });
  });
}
