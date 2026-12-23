import { expect, test } from "@playwright/test";

import { scientificLesson } from "./fixtures/scientific-lesson";

/**
 * P1.2-D2 multimodal Ask e2e. The Android shell is replaced by a deterministic
 * in-page fake of `window.lemmaInk` (labeled mock, not hardware): it only
 * delivers the typed selection envelope the shell would send, now carrying the
 * immutable stroke snapshot. Everything else — snapshot validation, block
 * resolution, crop rendering, the composer, the explicit submit payload — is
 * the production code path.
 */

const documentId = scientificLesson.id;
const revisionId = scientificLesson.revisionId;
const blockA = "10000000-0000-4000-8000-000000000002"; // paragraph with $E = mc^2$
const blockB = "10000000-0000-4000-8000-000000000003"; // next paragraph, same page
const runId = "40000000-0000-4000-8000-000000000009";

function makeSnapshot(
  pageKey: { layoutId: string; pageId: string },
  blocks: string[] = [blockA],
  strokeIds: string[] = ["stroke-1"],
) {
  return {
    pageKey: {
      documentId,
      revisionId,
      layoutId: pageKey.layoutId,
      pageId: pageKey.pageId,
    },
    blocks,
    strokes: strokeIds.map((id, order) => ({
      id,
      tool: "pen",
      order,
      samples: [
        [0.2, 0.3, 0, 0.5],
        [0.25, 0.35, 8, 0.6],
        [0.3, 0.4, 16, null],
      ],
    })),
  };
}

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

function interactionsRoute(context: import("@playwright/test").BrowserContext) {
  return context.route("**/api/ask/interactions**", (route) =>
    route.fulfill({ json: [] }),
  );
}

function conversationsRoute(
  context: import("@playwright/test").BrowserContext,
) {
  return context.route("**/api/ask/conversations**", (route) =>
    route.fulfill({ json: [] }),
  );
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
  calls: Record<string, unknown>[],
) {
  return context.route("**/api/ask", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const body = JSON.parse(route.request().postData() ?? "{}") as Record<
      string,
      unknown
    >;
    calls.push(body);
    return route.fulfill({
      status: 201,
      json: {
        id: runId,
        documentId,
        revisionId,
        blockId: blockA,
        question: String(body["question"] ?? ""),
        attachments: (body["attachments"] ?? []) as unknown,
        status: "queued",
        answer: null,
        errorCode: null,
        createdAt: "2026-12-10T10:00:00.000Z",
        completedAt: null,
      },
    });
  });
}

function runDetailRoute(context: import("@playwright/test").BrowserContext) {
  return context.route(`**/api/runs/${runId}`, (route) =>
    route.fulfill({
      status: 200,
      json: {
        id: runId,
        status: "succeeded",
        runType: "contextual_ask",
        createdAt: "2026-12-10T10:00:00.000Z",
        providerName: "fake",
        modelName: "lemma-fake-vision",
        startedAt: "2026-12-10T10:00:01.000Z",
        completedAt: "2026-12-10T10:00:05.000Z",
        result: { text: "The derivation is correct." },
        errorCode: null,
        usage: null,
      },
    }),
  );
}

/** Installs the fake native ink port and returns an emitter for outbound envelopes. */
async function installFakeInkPort(page: import("@playwright/test").Page) {
  await page.addInitScript(() => {
    const listeners: ((event: { data: unknown }) => void)[] = [];
    const sent: unknown[] = [];
    (window as unknown as Record<string, unknown>)["lemmaInk"] = {
      postMessage: (raw: unknown) => {
        sent.push(typeof raw === "string" ? JSON.parse(raw) : raw);
      },
      addEventListener: (
        _type: string,
        listener: (event: { data: unknown }) => void,
      ) => {
        listeners.push(listener);
      },
      removeEventListener: (
        _type: string,
        listener: (event: { data: unknown }) => void,
      ) => {
        const index = listeners.indexOf(listener);
        if (index >= 0) listeners.splice(index, 1);
      },
    };
    (window as unknown as Record<string, unknown>)["__emitInk"] = (
      message: unknown,
    ) => {
      for (const listener of [...listeners]) {
        listener({ data: JSON.stringify(message) });
      }
    };
    (window as unknown as Record<string, unknown>)["__inkSent"] = sent;
  });
}

/**
 * The PageKey the production code currently reports to the shell (last `page`
 * message), so test snapshots are fenced to the exact live layout/page.
 */
async function currentPageKey(page: import("@playwright/test").Page) {
  const pages = await page.evaluate(() => {
    const sent = (window as unknown as Record<string, unknown>)[
      "__inkSent"
    ] as {
      type?: string;
      layoutId?: string;
      pageId?: string;
    }[];
    return sent.filter((m) => m.type === "page");
  });
  const last = pages.at(-1);
  if (!last?.layoutId || !last.pageId)
    throw new Error("no page message sent yet");
  // Mirror the native sanitizer (InkGeometry.pageKeyComponent): the snapshot
  // pageKey carries the dash-sanitized form of the web layout/page ids.
  const sanitize = (raw: string) =>
    raw
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 128);
  return { layoutId: sanitize(last.layoutId), pageId: sanitize(last.pageId) };
}

async function emitSelection(
  page: import("@playwright/test").Page,
  message: Record<string, unknown>,
) {
  await page.evaluate((msg) => {
    (window as unknown as Record<string, unknown>)["__emitInk"](msg);
  }, message);
}

test("native ink selection attaches snapshot + crop and submits them explicitly", async ({
  page,
  context,
}) => {
  meRoute(context);
  documentRoute(context);
  interactionsRoute(context);
  conversationsRoute(context);
  sttStatusRoute(context);
  const calls: Record<string, unknown>[] = [];
  askSubmitRoute(context, calls);
  runDetailRoute(context);
  await installFakeInkPort(page);

  await page.goto(`/#/documents/${documentId}`);
  const reader = page.locator(".reader-page");
  await expect(reader).toHaveAttribute("data-layout-id", /scientific-v1/);
  const layoutBefore = await reader.getAttribute("data-layout-id");
  const block = reader.locator(`.reader-page-block[data-block-id="${blockA}"]`);
  await expect(block).toBeVisible();
  const geometryBefore = await block.getAttribute("data-geometry");
  const snapshot = makeSnapshot(await currentPageKey(page));

  // The native shell reports the committed stroke with its immutable snapshot.
  await emitSelection(page, {
    v: 1,
    type: "selection",
    blocks: [blockA],
    strokes: 1,
    snapshot,
  });

  const panel = page.getByTestId("ask-panel");
  await expect(panel).toBeVisible();
  // The attachment chip is visible and inspectable; the crop preview renders.
  await expect(panel.getByTestId("ask-ink-attachment")).toContainText(
    "1 stroke",
  );
  const preview = panel.getByTestId("ask-crop-preview");
  await expect(preview).toBeVisible();
  const src = await preview.getAttribute("src");
  expect(src).toMatch(/^data:image\/png;base64,iVBOR/); // real PNG magic

  // No layout/pagination regression from opening the panel with attachments.
  expect(await reader.getAttribute("data-layout-id")).toBe(layoutBefore);
  expect(await block.getAttribute("data-geometry")).toBe(geometryBefore);

  await panel.getByLabel("Your question").fill("Is my note right?");
  await panel.getByTestId("ask-submit").click();
  await expect(panel.getByTestId("ask-answer-text")).toContainText(
    "The derivation is correct.",
  );

  expect(calls).toHaveLength(1);
  const body = calls[0]!;
  expect(body["question"]).toBe("Is my note right?");
  const attachments = body["attachments"] as Array<Record<string, unknown>>;
  expect(attachments.map((a) => a["kind"]).sort()).toEqual(["image", "ink"]);
  const ink = attachments.find((a) => a["kind"] === "ink") as {
    snapshot: Record<string, unknown>;
  };
  expect(ink.snapshot["signature"]).toMatch(/^[0-9a-f]{64}$/);
  expect(ink.snapshot["blocks"]).toEqual([blockA]);
  const image = attachments.find((a) => a["kind"] === "image") as Record<
    string,
    unknown
  >;
  expect(image["mime"]).toBe("image/png");
  expect(String(image["dataBase64"])).toMatch(/^iVBOR/);
  expect(image["sha256"]).toMatch(/^[0-9a-f]{64}$/);
  expect(Number(image["width"])).toBeGreaterThan(0);
  expect(Number(image["height"])).toBeGreaterThan(0);
});

test("handwritten-only submission works; removing the attachment disables it", async ({
  page,
  context,
}) => {
  meRoute(context);
  documentRoute(context);
  interactionsRoute(context);
  conversationsRoute(context);
  sttStatusRoute(context);
  const calls: Record<string, unknown>[] = [];
  askSubmitRoute(context, calls);
  runDetailRoute(context);
  await installFakeInkPort(page);

  await page.goto(`/#/documents/${documentId}`);
  const reader = page.locator(".reader-page");
  await expect(
    reader.locator(`.reader-page-block[data-block-id="${blockA}"]`),
  ).toBeVisible();
  const snapshot = makeSnapshot(await currentPageKey(page));
  await emitSelection(page, {
    v: 1,
    type: "selection",
    blocks: [blockA],
    strokes: 1,
    snapshot,
  });

  const panel = page.getByTestId("ask-panel");
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId("ask-crop-preview")).toBeVisible();
  // Nothing typed: with the handwriting attached the Ask is submittable.
  await expect(panel.getByTestId("ask-submit")).toBeEnabled();
  await panel.getByTestId("ask-submit").click();
  await expect(calls).toHaveLength(1);
  expect(calls[0]!["question"]).toBe("");
  expect(
    (calls[0]!["attachments"] as Array<unknown>).map(
      (a) => (a as Record<string, unknown>)["kind"],
    ),
  ).toContain("ink");

  // Removing the attachment (without touching the page ink) makes an empty
  // question unsubmittable and drops the attachment from the payload.
  await page.reload();
  await expect(
    reader.locator(`.reader-page-block[data-block-id="${blockA}"]`),
  ).toBeVisible();
  await emitSelection(page, {
    v: 1,
    type: "selection",
    blocks: [blockA],
    strokes: 1,
    snapshot: makeSnapshot(await currentPageKey(page)),
  });
  await expect(panel.getByTestId("ask-ink-attachment")).toBeVisible();
  await panel.getByTestId("ask-remove-ink").click();
  await expect(panel.getByTestId("ask-crop-preview")).toHaveCount(0);
  await expect(panel.getByTestId("ask-submit")).toBeDisabled();
  await panel.getByLabel("Your question").fill("Typed only now");
  await panel.getByTestId("ask-submit").click();
  await expect(calls).toHaveLength(2);
  expect(calls[1]!["attachments"]).toBeUndefined();
});

test("a selection snapshot fenced to another revision is ignored", async ({
  page,
  context,
}) => {
  page.on("console", (m) =>
    console.log("CONSOLE:", m.type(), m.text().slice(0, 200)),
  );
  page.on("pageerror", (e) =>
    console.log("PAGEERROR:", String(e).slice(0, 400)),
  );
  meRoute(context);
  documentRoute(context);
  interactionsRoute(context);
  conversationsRoute(context);
  sttStatusRoute(context);
  askSubmitRoute(context, []);
  await installFakeInkPort(page);

  await page.goto(`/#/documents/${documentId}`);
  const reader = page.locator(".reader-page");
  await expect(
    reader.locator(`.reader-page-block[data-block-id="${blockA}"]`),
  ).toBeVisible();

  // Stale snapshot: different revision than the open anchor. The ENTIRE
  // snapshot-bearing envelope is discarded — it must not open the Ask panel,
  // change the selection or touch any attachment state.
  const liveKey = await currentPageKey(page);
  await emitSelection(page, {
    v: 1,
    type: "selection",
    blocks: [blockA],
    strokes: 1,
    snapshot: {
      ...makeSnapshot(liveKey),
      pageKey: {
        documentId,
        revisionId: "99999999-9999-4999-8999-999999999999",
        layoutId: liveKey.layoutId,
        pageId: liveKey.pageId,
      },
    },
  });
  await page.evaluate(() =>
    (window as unknown as Record<string, unknown>)["__emitInk"]({
      v: 1,
      type: "ping",
    }),
  );
  const panel = page.getByTestId("ask-panel");
  await expect(panel).toHaveCount(0);
  // A bare legacy selection (no snapshot) still opens Ask without attachments.
  await emitSelection(page, {
    v: 1,
    type: "selection",
    blocks: [blockA],
    strokes: 1,
  });
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId("ask-attachments")).toHaveCount(0);
  await expect(panel.getByTestId("ask-submit")).toBeDisabled(); // empty question, no attachments
});

test("a late selection from another page/layout of the same revision is ignored", async ({
  page,
  context,
}) => {
  // Full PageKey fencing: document and revision match, but the layout or page
  // does not — the ENTIRE snapshot-bearing envelope is discarded (no panel, no
  // selection change, no attachment, and the snapshot is never rasterized over
  // the page the learner is looking at).
  meRoute(context);
  documentRoute(context);
  interactionsRoute(context);
  conversationsRoute(context);
  sttStatusRoute(context);
  askSubmitRoute(context, []);
  await installFakeInkPort(page);

  await page.goto(`/#/documents/${documentId}`);
  const reader = page.locator(".reader-page");
  await expect(
    reader.locator(`.reader-page-block[data-block-id="${blockA}"]`),
  ).toBeVisible();
  const liveKey = await currentPageKey(page);

  for (const wrongKey of [
    { ...liveKey, pageId: `${liveKey.pageId}-x` }, // another page, same layout
    { ...liveKey, layoutId: `${liveKey.layoutId}-x` }, // another layout, same page
  ]) {
    await emitSelection(page, {
      v: 1,
      type: "selection",
      blocks: [blockA],
      strokes: 1,
      snapshot: makeSnapshot(wrongKey),
    });
    await expect(page.getByTestId("ask-panel")).toHaveCount(0);
  }

  // The correctly fenced snapshot still attaches.
  await emitSelection(page, {
    v: 1,
    type: "selection",
    blocks: [blockA],
    strokes: 1,
    snapshot: makeSnapshot(liveKey),
  });
  const panel = page.getByTestId("ask-panel");
  await expect(panel.getByTestId("ask-ink-attachment")).toBeVisible();
  await expect(panel.getByTestId("ask-crop-preview")).toBeVisible();
});

test("a delayed snapshot-bearing selection from a stale page leaves the live selection B and its preview untouched", async ({
  page,
  context,
}) => {
  // Review regression: the ENTIRE snapshot-bearing envelope is discarded when
  // its full PageKey does not match the active page — a delayed invalid event
  // must not change the selected block, clear the live attachment or open
  // ambiguous candidates. Bare legacy events (no snapshot) stay compatible.
  meRoute(context);
  documentRoute(context);
  interactionsRoute(context);
  conversationsRoute(context);
  sttStatusRoute(context);
  const calls: Record<string, unknown>[] = [];
  askSubmitRoute(context, calls);
  runDetailRoute(context);
  await installFakeInkPort(page);

  await page.goto(`/#/documents/${documentId}`);
  const reader = page.locator(".reader-page");
  await expect(
    reader.locator(`.reader-page-block[data-block-id="${blockB}"]`),
  ).toBeVisible();
  const liveKey = await currentPageKey(page);

  // Valid selection B: snapshot fenced to the live page.
  await emitSelection(page, {
    v: 1,
    type: "selection",
    blocks: [blockB],
    strokes: 1,
    snapshot: makeSnapshot(liveKey, [blockB], ["stroke-B"]),
  });
  const panel = page.getByTestId("ask-panel");
  await expect(panel).toHaveAttribute("data-block-id", blockB);
  const preview = panel.getByTestId("ask-crop-preview");
  await expect(preview).toBeVisible();
  const previewSrcB = await preview.getAttribute("src");

  // Delayed snapshot-bearing events from a stale page (wrong pageId): one
  // naming block A, one ambiguous (A + B). Both envelopes are discarded.
  const staleKey = { ...liveKey, pageId: `${liveKey.pageId}-stale` };
  await emitSelection(page, {
    v: 1,
    type: "selection",
    blocks: [blockA],
    strokes: 1,
    snapshot: makeSnapshot(staleKey, [blockA], ["stroke-A"]),
  });
  await emitSelection(page, {
    v: 1,
    type: "selection",
    blocks: [blockA, blockB],
    strokes: 2,
    snapshot: makeSnapshot(staleKey, [blockA, blockB], ["stroke-A"]),
  });

  // B and its preview are unchanged; no ambiguity chooser opened.
  await expect(panel).toHaveAttribute("data-block-id", blockB);
  await expect(preview).toBeVisible();
  expect(await preview.getAttribute("src")).toBe(previewSrcB);
  await expect(page.locator(".ink-candidates")).toHaveCount(0);

  // The submitted payload carries B's attachment, not the stale A's.
  await panel.getByLabel("Your question").fill("Question about B");
  await panel.getByTestId("ask-submit").click();
  await expect(calls).toHaveLength(1);
  const attachments = calls[0]!["attachments"] as Array<
    Record<string, unknown>
  >;
  expect(attachments.map((a) => a["kind"]).sort()).toEqual(["image", "ink"]);
  const ink = attachments.find((a) => a["kind"] === "ink") as {
    snapshot: { blocks: string[]; strokes: { id: string }[] };
  };
  expect(ink.snapshot.blocks).toEqual([blockB]);
  expect(ink.snapshot.strokes.map((s) => s.id)).toEqual(["stroke-B"]);
});
test("first offline ink crop loads its renderer from the shell precache", async ({
  page,
  context,
}) => {
  meRoute(context);
  documentRoute(context);
  interactionsRoute(context);
  conversationsRoute(context);
  sttStatusRoute(context);
  await installFakeInkPort(page);

  await page.goto(`/#/documents/${documentId}`);
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.getByRole("button", { name: "Download for offline" }).click();
  await expect(
    page.getByRole("button", { name: "Downloaded for offline" }),
  ).toBeVisible();

  const rendererPrecached = await page.evaluate(async () => {
    const shell = await caches.open("lemma-shell-v2");
    return (await shell.keys()).some(({ url }) =>
      /^\/assets\/html2canvas-[A-Za-z0-9_-]+\.js$/i.test(new URL(url).pathname),
    );
  });
  expect(rendererPrecached).toBe(true);

  await context.setOffline(true);
  await context.unroute("**/api/me");
  await context.unroute(`**/api/documents/${documentId}`);
  await page.reload();
  await expect(
    page.getByRole("status").filter({ hasText: "Offline" }).first(),
  ).toBeVisible();
  const reader = page.locator(".reader-page");
  await expect(reader).toHaveAttribute("data-layout-id", /scientific-v1/);
  const block = reader.locator(`.reader-page-block[data-block-id="${blockA}"]`);
  await expect(block).toBeVisible();

  const snapshot = makeSnapshot(await currentPageKey(page));
  await emitSelection(page, {
    v: 1,
    type: "selection",
    blocks: [blockA],
    strokes: 1,
    snapshot,
  });
  const panel = page.getByTestId("ask-panel");
  const preview = panel.getByTestId("ask-crop-preview");
  await expect(preview).toBeVisible();
  expect(await preview.getAttribute("src")).toMatch(
    /^data:image\/png;base64,iVBOR/,
  );
});
