import { expect, test } from "@playwright/test";

import { scientificLesson } from "./fixtures/scientific-lesson";

/**
 * P1.3-B native dictation through the real Ask panel.
 *
 * The Android shell is replaced by a deterministic in-page fake of
 * `window.lemmaAudio` (labeled mock, not hardware): it answers the control
 * envelopes the shell answers and hands back a complete m4a-shaped recording in
 * ordered chunks. Everything else — recorder selection, chunk reassembly,
 * terminal validation, the transcription upload, the editable transcript and
 * the explicit Ask — is the production code path.
 */

const documentId = scientificLesson.id;
const revisionId = scientificLesson.revisionId;
const blockA = "10000000-0000-4000-8000-000000000002";

const NATIVE_BYTES = "native-m4a-bytes";
const TRANSCRIPTION = "Why is the sky blue?";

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
        configured: true,
        providerName: "Fake STT",
        modelName: "fake-whisper",
      },
    }),
  );
}

interface SttCall {
  contentType: string | null;
  body: string;
}

function sttTranscribeRoute(
  context: import("@playwright/test").BrowserContext,
  calls: SttCall[],
  handler: () => { status: number; json: unknown } = () => ({
    status: 200,
    json: { text: TRANSCRIPTION, model: "fake-whisper", latencyMs: 7 },
  }),
) {
  return context.route("**/api/stt/transcribe**", async (route) => {
    calls.push({
      contentType: route.request().headers()["content-type"] ?? null,
      body: route.request().postData() ?? "",
    });
    const result = handler();
    await route.fulfill({ status: result.status, json: result.json });
  });
}

function askSubmitRoute(
  context: import("@playwright/test").BrowserContext,
  calls: Record<string, unknown>[],
) {
  return context.route("**/api/ask", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const body = JSON.parse(route.request().postData() ?? "{}") as {
      question?: string;
    };
    calls.push(body as Record<string, unknown>);
    return route.fulfill({
      status: 201,
      json: {
        id: "40000000-0000-4000-8000-000000000009",
        documentId,
        revisionId,
        blockId: blockA,
        question: body.question ?? "",
        status: "queued",
        answer: null,
        errorCode: null,
        createdAt: "2026-12-08T10:00:00.000Z",
        completedAt: null,
      },
    });
  });
}

function runDetailRoute(context: import("@playwright/test").BrowserContext) {
  return context.route("**/api/runs/**", (route) =>
    route.fulfill({
      json: {
        id: "40000000-0000-4000-8000-000000000009",
        status: "succeeded",
        runType: "contextual_ask",
        createdAt: "2026-12-08T10:00:00.000Z",
        providerName: "fake",
        modelName: "lemma-fake-model",
        startedAt: "2026-12-08T10:00:01.000Z",
        completedAt: "2026-12-08T10:00:05.000Z",
        result: { text: "Because of Rayleigh scattering." },
        errorCode: null,
        usage: null,
      },
    }),
  );
}

interface FakePortOptions {
  /** Terminal answer the fake shell gives; defaults to a complete recording. */
  terminal?: "ended" | "failed";
  /** Declared byte count sent in `ended` (defaults to the real payload length). */
  declaredBytes?: number;
}

/** Deterministic fake of the Android shell's `window.lemmaAudio` port. */
async function stubNativePort(
  page: import("@playwright/test").Page,
  options: FakePortOptions = {},
) {
  await page.addInitScript(
    ({
      bytes,
      terminal,
      declaredBytes,
    }: {
      bytes: string;
      terminal: string;
      declaredBytes: number | null;
    }) => {
      const listeners = new Set<(event: MessageEvent) => void>();
      const emit = (message: Record<string, unknown>) => {
        for (const listener of [...listeners]) {
          listener({ data: JSON.stringify(message) } as MessageEvent);
        }
      };
      const port = {
        postMessage(raw: string) {
          const message = JSON.parse(raw) as {
            type: string;
            requestId: string;
          };
          if (message.type === "start") {
            setTimeout(
              () =>
                emit({ v: 1, type: "started", requestId: message.requestId }),
              5,
            );
            return;
          }
          if (message.type === "cancel") return;
          if (message.type === "stop") {
            if (terminal === "failed") {
              setTimeout(
                () =>
                  emit({
                    v: 1,
                    type: "failed",
                    requestId: message.requestId,
                    code: "failed",
                  }),
                5,
              );
              return;
            }
            setTimeout(() => {
              const encoded = btoa(bytes);
              emit({
                v: 1,
                type: "chunk",
                requestId: message.requestId,
                seq: 0,
                data: encoded,
              });
              emit({
                v: 1,
                type: "ended",
                requestId: message.requestId,
                mimeType: "audio/mp4",
                durationMs: 1_800,
                bytes: declaredBytes ?? bytes.length,
                reason: "manual",
              });
            }, 5);
          }
        },
        addEventListener(
          _type: string,
          listener: (event: MessageEvent) => void,
        ) {
          listeners.add(listener);
        },
        removeEventListener(
          _type: string,
          listener: (event: MessageEvent) => void,
        ) {
          listeners.delete(listener);
        },
      };
      Object.defineProperty(window, "lemmaAudio", {
        value: port,
        configurable: true,
      });
    },
    {
      bytes: NATIVE_BYTES,
      terminal: options.terminal ?? "ended",
      declaredBytes: options.declaredBytes ?? null,
    },
  );
}

async function openAskPanel(page: import("@playwright/test").Page) {
  await page.goto(`/#/documents/${documentId}`);
  const block = page
    .locator(".reader-page")
    .locator(`.reader-page-block[data-block-id="${blockA}"]`);
  await expect(block).toBeVisible();
  await block.click();
  const panel = page.getByTestId("ask-panel");
  await expect(panel).toBeVisible();
  return panel;
}

test("native capture feeds the existing transcription flow, never auto-submitting", async ({
  page,
  context,
}) => {
  meRoute(context);
  documentRoute(context);
  interactionsRoute(context);
  conversationsRoute(context);
  const askCalls: Record<string, unknown>[] = [];
  askSubmitRoute(context, askCalls);
  runDetailRoute(context);
  sttStatusRoute(context);
  const sttCalls: SttCall[] = [];
  sttTranscribeRoute(context, sttCalls);
  await stubNativePort(page);

  const panel = await openAskPanel(page);
  await expect(panel.getByTestId("ask-voice-toggle")).toBeEnabled();

  // Inside the shell the mic drives native capture, not getUserMedia.
  await panel.getByTestId("ask-voice-toggle").click();
  await expect(panel.getByTestId("ask-voice-recording")).toBeVisible();
  await panel.getByTestId("ask-voice-stop").click();

  const textarea = panel.getByLabel("Your question");
  await expect(textarea).toHaveValue(TRANSCRIPTION);
  await expect(panel.getByTestId("ask-transcription-note")).toContainText(
    "review and edit",
  );

  // One upload, anchored to the block, carrying the native m4a bytes.
  expect(sttCalls).toHaveLength(1);
  expect(sttCalls[0]!.contentType).toContain("audio/mp4");
  expect(sttCalls[0]!.body).toContain(NATIVE_BYTES);
  expect(askCalls).toHaveLength(0);

  // Editing changes what is submitted; the transcription stays distinguishable.
  await textarea.fill("Edited: why is the sky blue, really?");
  await expect(panel.getByTestId("ask-transcription-note")).toContainText(
    "Edited from the original transcription",
  );
  await panel.getByTestId("ask-submit").click();
  expect(askCalls).toHaveLength(1);
  expect(askCalls[0]).toMatchObject({
    question: "Edited: why is the sky blue, really?",
    blockId: blockA,
    documentId,
    revisionId,
  });
});

test("a native recording with a mismatching declared size is rejected before upload", async ({
  page,
  context,
}) => {
  meRoute(context);
  documentRoute(context);
  interactionsRoute(context);
  conversationsRoute(context);
  sttStatusRoute(context);
  const sttCalls: SttCall[] = [];
  sttTranscribeRoute(context, sttCalls);
  await stubNativePort(page, { declaredBytes: NATIVE_BYTES.length + 7 });

  const panel = await openAskPanel(page);
  await panel.getByTestId("ask-voice-toggle").click();
  await expect(panel.getByTestId("ask-voice-recording")).toBeVisible();
  await panel.getByTestId("ask-voice-stop").click();

  // No partial or inconsistent audio is ever uploaded, and the panel returns to
  // an idle mic with a visible error.
  await expect(panel.getByTestId("ask-voice-error")).toBeVisible();
  await expect(panel.getByTestId("ask-voice-toggle")).toBeEnabled();
  expect(sttCalls).toHaveLength(0);
  await expect(panel.getByLabel("Your question")).toHaveValue("");
});

test("a native capture that fails surfaces the error and uploads nothing", async ({
  page,
  context,
}) => {
  meRoute(context);
  documentRoute(context);
  interactionsRoute(context);
  conversationsRoute(context);
  sttStatusRoute(context);
  const sttCalls: SttCall[] = [];
  sttTranscribeRoute(context, sttCalls);
  await stubNativePort(page, { terminal: "failed" });

  const panel = await openAskPanel(page);
  await panel.getByTestId("ask-voice-toggle").click();
  await expect(panel.getByTestId("ask-voice-recording")).toBeVisible();
  await panel.getByTestId("ask-voice-stop").click();

  await expect(panel.getByTestId("ask-voice-error")).toBeVisible();
  expect(sttCalls).toHaveLength(0);
  await expect(panel.getByTestId("ask-voice-toggle")).toBeEnabled();
});
