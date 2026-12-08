import { expect, test } from "@playwright/test";

import { scientificLesson } from "./fixtures/scientific-lesson";

const documentId = scientificLesson.id;
const revisionId = scientificLesson.revisionId;
const blockA = "10000000-0000-4000-8000-000000000002"; // paragraph with $E = mc^2$
const runId = "40000000-0000-4000-8000-000000000009";
const conversationId = "50000000-0000-4000-8000-000000000001";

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
  opts: {
    list?: unknown[];
    detail?: Record<string, unknown>;
  } = {},
) {
  return context.route("**/api/ask/conversations**", (route) => {
    const url = new URL(route.request().url());
    if (route.request().method() === "POST") {
      return route.fulfill({ status: 201, json: conversation() });
    }
    const segments = url.pathname.split("/");
    const id = segments[segments.length - 1];
    if (id !== "conversations") {
      return route.fulfill({
        json: opts.detail ?? conversationDetail([]),
      });
    }
    return route.fulfill({ json: opts.list ?? [] });
  });
}

function conversation() {
  return {
    id: conversationId,
    documentId,
    revisionId,
    blockId: blockA,
    state: "active",
    createdAt: "2026-12-08T09:00:00.000Z",
    updatedAt: "2026-12-08T09:00:00.000Z",
  };
}

function conversationDetail(turns: unknown[]) {
  return { conversation: conversation(), turns };
}

function askSubmitRoute(
  context: import("@playwright/test").BrowserContext,
  calls: Record<string, unknown>[],
) {
  return context.route("**/api/ask", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    calls.push(JSON.parse(route.request().postData() ?? "{}"));
    return route.fulfill({
      status: 201,
      json: {
        id: runId,
        documentId,
        revisionId,
        blockId: blockA,
        question: String(
          (
            JSON.parse(route.request().postData() ?? "{}") as {
              question?: string;
            }
          ).question ?? "",
        ),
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
  return context.route(`**/api/runs/${runId}`, (route) =>
    route.fulfill({
      json: {
        id: runId,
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

function sttStatusRoute(
  context: import("@playwright/test").BrowserContext,
  configured: boolean,
) {
  return context.route("**/api/stt/status", (route) =>
    route.fulfill({
      json: {
        implemented: true,
        configured,
        providerName: configured ? "Fake STT" : null,
        modelName: configured ? "fake-whisper" : null,
      },
    }),
  );
}

interface SttCall {
  url: string;
  contentType: string | null;
  body: string;
}

function sttTranscribeRoute(
  context: import("@playwright/test").BrowserContext,
  handler: (call: SttCall) => { status: number; json: unknown },
  calls: SttCall[] = [],
) {
  return context.route("**/api/stt/transcribe**", async (route) => {
    const call: SttCall = {
      url: route.request().url(),
      contentType: route.request().headers()["content-type"] ?? null,
      body: route.request().postData() ?? "",
    };
    calls.push(call);
    const result = handler(call);
    await route.fulfill({ status: result.status, json: result.json });
  });
}

/** Deterministic in-page microphone + MediaRecorder mock (labeled mock, not real hardware). */
async function stubMediaDevices(page: import("@playwright/test").Page) {
  await page.addInitScript(() => {
    class FakeMediaRecorder {
      static isTypeSupported(type: string) {
        return type.startsWith("audio/webm");
      }
      state = "inactive";
      mimeType: string;
      ondataavailable: ((event: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(
        public stream: unknown,
        opts: { mimeType: string },
      ) {
        this.mimeType = opts.mimeType;
      }
      start() {
        this.state = "recording";
      }
      stop() {
        this.state = "inactive";
        this.ondataavailable?.({
          data: new Blob(["fake-audio-bytes"], { type: this.mimeType }),
        });
        this.onstop?.();
      }
    }
    Object.defineProperty(window, "MediaRecorder", {
      value: FakeMediaRecorder,
      configurable: true,
    });
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: async () => ({
          getTracks: () => [{ stop: () => undefined }],
        }),
      },
    });
  });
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

test("dictate fills the editable question, never auto-submits; editing changes what is submitted", async ({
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
  sttStatusRoute(context, true);
  const sttCalls: SttCall[] = [];
  sttTranscribeRoute(
    context,
    () => ({
      status: 200,
      json: { text: TRANSCRIPTION, model: "fake-whisper", latencyMs: 42 },
    }),
    sttCalls,
  );
  await stubMediaDevices(page);

  const panel = await openAskPanel(page);
  await expect(panel.getByTestId("ask-voice-toggle")).toBeEnabled();

  await panel.getByTestId("ask-voice-toggle").click();
  await expect(panel.getByTestId("ask-voice-recording")).toBeVisible();
  await panel.getByTestId("ask-voice-stop").click();

  // The transcription lands in the editable input with the raw text marked.
  const textarea = panel.getByLabel("Your question");
  await expect(textarea).toHaveValue(TRANSCRIPTION);
  await expect(panel.getByTestId("ask-transcription-note")).toContainText(
    "review and edit",
  );
  // One upload, anchored to the current block, carrying audio bytes.
  expect(sttCalls).toHaveLength(1);
  expect(sttCalls[0]!.url).toContain(`blockId=${blockA}`);
  expect(sttCalls[0]!.contentType).toContain("audio/webm");
  expect(sttCalls[0]!.body).toContain("fake-audio-bytes");
  // Transcription never triggers inference: no Ask submission happened.
  expect(askCalls).toHaveLength(0);

  // Edit the transcription; the raw text stays visible and distinct.
  await textarea.fill("Edited: why is the sky blue, really?");
  await expect(panel.getByTestId("ask-transcription-note")).toContainText(
    "Edited from the original transcription",
  );
  await expect(panel.getByTestId("ask-transcription-raw")).toContainText(
    TRANSCRIPTION,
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

test("a stale transcription is discarded when the conversation switches mid-flight", async ({
  page,
  context,
}) => {
  meRoute(context);
  documentRoute(context);
  interactionsRoute(context);
  conversationsRoute(context, { list: [conversation()] });
  const askCalls: Record<string, unknown>[] = [];
  askSubmitRoute(context, askCalls);
  sttStatusRoute(context, true);
  // The transcription response is gated until after the conversation switch.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  context.route("**/api/stt/transcribe**", async (route) => {
    await gate;
    await route.fulfill({
      status: 200,
      json: { text: TRANSCRIPTION, model: "fake-whisper", latencyMs: 1 },
    });
  });
  await stubMediaDevices(page);

  const panel = await openAskPanel(page);
  await panel.getByTestId("ask-voice-toggle").click();
  await panel.getByTestId("ask-voice-stop").click();
  await expect(panel.getByTestId("ask-voice-toggle")).toBeDisabled(); // transcribing

  // Switch to the existing conversation while the request is in flight.
  await panel.getByTestId("ask-conversation-item").click();
  await expect(panel.getByLabel("Follow-up question")).toBeVisible();
  release();

  // The late result must not land in the newly opened conversation.
  await expect(panel.getByLabel("Follow-up question")).toHaveValue("");
  await expect(
    panel.locator('[data-testid="ask-transcription-note"]'),
  ).toHaveCount(0);
  expect(askCalls).toHaveLength(0);
});

test("dictated follow-up inside an open conversation submits with the conversation id", async ({
  page,
  context,
}) => {
  meRoute(context);
  documentRoute(context);
  interactionsRoute(context);
  conversationsRoute(context, {
    list: [conversation()],
    detail: conversationDetail([]),
  });
  const askCalls: Record<string, unknown>[] = [];
  askSubmitRoute(context, askCalls);
  runDetailRoute(context);
  sttStatusRoute(context, true);
  sttTranscribeRoute(context, () => ({
    status: 200,
    json: { text: "And at sunset?", model: "fake-whisper", latencyMs: 7 },
  }));
  await stubMediaDevices(page);

  const panel = await openAskPanel(page);
  await panel.getByTestId("ask-conversation-item").click();
  await expect(panel.getByLabel("Follow-up question")).toBeVisible();
  await panel.getByTestId("ask-voice-toggle").click();
  await panel.getByTestId("ask-voice-stop").click();
  await expect(panel.getByLabel("Follow-up question")).toHaveValue(
    "And at sunset?",
  );
  await panel.getByTestId("ask-submit").click();
  expect(askCalls).toHaveLength(1);
  expect(askCalls[0]).toMatchObject({
    question: "And at sunset?",
    conversationId,
  });
});

test("microphone control is disabled and explained when STT is not configured", async ({
  page,
  context,
}) => {
  meRoute(context);
  documentRoute(context);
  interactionsRoute(context);
  conversationsRoute(context);
  sttStatusRoute(context, false);
  const sttCalls: SttCall[] = [];
  sttTranscribeRoute(context, () => ({ status: 200, json: {} }), sttCalls);
  await stubMediaDevices(page);

  const panel = await openAskPanel(page);
  await expect(panel.getByTestId("ask-voice-unavailable")).toContainText(
    "not configured",
  );
  await expect(panel.getByTestId("ask-voice-toggle")).toBeDisabled();
  expect(sttCalls).toHaveLength(0);
});

test("transcription failure is explicit and submits nothing", async ({
  page,
  context,
}) => {
  meRoute(context);
  documentRoute(context);
  interactionsRoute(context);
  conversationsRoute(context);
  const askCalls: Record<string, unknown>[] = [];
  askSubmitRoute(context, askCalls);
  sttStatusRoute(context, true);
  sttTranscribeRoute(context, () => ({
    status: 502,
    json: {
      error: "PROVIDER_ERROR",
      message: "The transcription provider failed.",
    },
  }));
  await stubMediaDevices(page);

  const panel = await openAskPanel(page);
  await panel.getByTestId("ask-voice-toggle").click();
  await panel.getByTestId("ask-voice-stop").click();
  await expect(panel.getByTestId("ask-voice-error")).toContainText(
    "transcription provider failed",
  );
  await expect(panel.getByLabel("Your question")).toHaveValue("");
  expect(askCalls).toHaveLength(0);
});

test("cancelling a recording sends no transcription request", async ({
  page,
  context,
}) => {
  meRoute(context);
  documentRoute(context);
  interactionsRoute(context);
  conversationsRoute(context);
  sttStatusRoute(context, true);
  const sttCalls: SttCall[] = [];
  sttTranscribeRoute(context, () => ({ status: 200, json: {} }), sttCalls);
  await stubMediaDevices(page);

  const panel = await openAskPanel(page);
  await panel.getByTestId("ask-voice-toggle").click();
  await expect(panel.getByTestId("ask-voice-recording")).toBeVisible();
  await panel.getByTestId("ask-voice-cancel").click();
  await expect(panel.getByTestId("ask-voice-toggle")).toBeEnabled();
  await expect(panel.getByLabel("Your question")).toHaveValue("");
  expect(sttCalls).toHaveLength(0);
});

test("cancel then re-record in the same conversation: the stale response is discarded", async ({
  page,
  context,
}) => {
  meRoute(context);
  documentRoute(context);
  interactionsRoute(context);
  conversationsRoute(context, { list: [conversation()] });
  sttStatusRoute(context, true);
  // First transcription is gated; the second answers immediately.
  let releaseFirst!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let call = 0;
  const responses = ["STALE first dictation", "Second dictation"];
  context.route("**/api/stt/transcribe**", async (route) => {
    const index = call++;
    if (index === 0) await gate;
    await route.fulfill({
      status: 200,
      json: {
        text: responses[Math.min(index, responses.length - 1)]!,
        model: "fake-whisper",
        latencyMs: 1,
      },
    });
  });
  await stubMediaDevices(page);

  const panel = await openAskPanel(page);
  await panel.getByTestId("ask-conversation-item").click();
  const textarea = panel.getByLabel("Follow-up question");

  // First dictation: cancel while its transcription is in flight.
  await panel.getByTestId("ask-voice-toggle").click();
  await expect(panel.getByTestId("ask-voice-recording")).toBeVisible();
  await panel.getByTestId("ask-voice-stop").click();
  await expect(panel.getByTestId("ask-voice-toggle")).toBeDisabled(); // transcribing
  await panel.getByTestId("ask-voice-cancel").click();
  releaseFirst(); // the stale response lands after cancel
  await expect(textarea).toHaveValue("");

  // Re-record in the same conversation; only the new result may land.
  await panel.getByTestId("ask-voice-toggle").click();
  await panel.getByTestId("ask-voice-stop").click();
  await expect(textarea).toHaveValue("Second dictation");
  await expect(panel.getByTestId("ask-transcription-note")).toContainText(
    "review and edit",
  );
});

test("silence preserves typed text and says so explicitly", async ({
  page,
  context,
}) => {
  meRoute(context);
  documentRoute(context);
  interactionsRoute(context);
  conversationsRoute(context);
  sttStatusRoute(context, true);
  sttTranscribeRoute(context, () => ({
    status: 200,
    json: { text: "", model: "fake-whisper", latencyMs: 3 },
  }));
  await stubMediaDevices(page);

  const panel = await openAskPanel(page);
  const textarea = panel.getByLabel("Your question");
  await textarea.fill("Typed by hand");
  await panel.getByTestId("ask-voice-toggle").click();
  await panel.getByTestId("ask-voice-stop").click();
  await expect(panel.getByTestId("ask-transcription-note")).toContainText(
    "No speech was recognized",
  );
  // The typed question survives an empty transcription.
  await expect(textarea).toHaveValue("Typed by hand");
});

test("the configured transcription provider is named before upload", async ({
  page,
  context,
}) => {
  meRoute(context);
  documentRoute(context);
  interactionsRoute(context);
  conversationsRoute(context);
  sttStatusRoute(context, true);
  sttTranscribeRoute(context, () => ({ status: 200, json: {} }));
  await stubMediaDevices(page);

  const panel = await openAskPanel(page);
  await expect(panel.getByTestId("ask-voice-provider")).toContainText(
    "Fake STT",
  );
});
