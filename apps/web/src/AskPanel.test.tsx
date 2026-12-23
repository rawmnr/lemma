// @vitest-environment jsdom
/**
 * P1.2-D2 review regression tests: synchronous attachment validity in the Ask
 * panel. The effective attachment-ready state (handwriting displayed and not
 * removed + prep ready + prep scope === current selection scope) is derived
 * IN RENDER, not via passive effects — so a removed, replaced or
 * page-invalidated selection can never submit a stale attachment, even in the
 * transition commit before any effect resets the prep state.
 *
 * The harness commits prop/event transitions with flushSync and dispatches the
 * submit click inside the same synchronous commit, so the assertions observe
 * exactly what that render assembled. The actual submitted payload (the mocked
 * askApi.submit argument) is asserted, not only reducer state.
 */
import { webcrypto } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import {
  codePointLength,
  contextualAskRequestSchema,
  type DocumentAst,
} from "@lemma/contracts";

import type { SelectionSnapshotMsg } from "./inkBridge";
import type { CropResult } from "./selectionCrop";
import type { Recording } from "./stt";

// Drive React synchronously by hand (flushSync) instead of via act(), so a
// transition commit can be observed before its passive effects run.
(globalThis as Record<string, unknown>)["IS_REACT_ACT_ENVIRONMENT"] = false;
if (
  typeof globalThis.crypto === "undefined" ||
  typeof globalThis.crypto.randomUUID !== "function"
) {
  (globalThis as Record<string, unknown>)["crypto"] = webcrypto;
}
if (typeof Element.prototype.scrollIntoView !== "function") {
  Element.prototype.scrollIntoView = () => {};
}

const { submitCalls, createRecorder, submitStatus, conversationList } =
  vi.hoisted(() => ({
    submitCalls: [] as Record<string, unknown>[],
    createRecorder: vi.fn(),
    submitStatus: { value: "queued" },
    conversationList: [] as { id: string; createdAt: string }[],
  }));

vi.mock("./api", () => {
  class ApiError extends Error {
    status: number;
    code: string;
    constructor(status: number, code: string, message: string) {
      super(message);
      this.name = "ApiError";
      this.status = status;
      this.code = code;
    }
  }
  return {
    ApiError,
    isTerminal: (status: string) =>
      status === "succeeded" || status === "failed" || status === "cancelled",
    runStatusLabel: (status: string) => status,
    askApi: {
      interactions: async () => [],
      conversations: async () => conversationList,
      conversationDetail: async () => ({
        conversation: { id: "conv-1", state: "consistent" },
        turns: [],
      }),
      startConversation: async () => ({
        id: "conv-1",
        createdAt: "2026-12-11T00:00:00.000Z",
      }),
      submit: async (payload: Record<string, unknown>) => {
        submitCalls.push(payload);
        return {
          id: "run-1",
          documentId: payload["documentId"],
          revisionId: payload["revisionId"],
          blockId: payload["blockId"],
          question: payload["question"],
          attachments: payload["attachments"] ?? [],
          status: submitStatus.value,
          answer: null,
          errorCode: null,
          createdAt: "2026-12-11T00:00:00.000Z",
          completedAt: null,
        };
      },
    },
    runsApi: {
      detail: async () => ({
        id: "run-1",
        status: "succeeded",
        runType: "contextual_ask",
        createdAt: "2026-12-11T00:00:00.000Z",
        providerName: "fake",
        modelName: "fake",
        startedAt: null,
        completedAt: "2026-12-11T00:00:05.000Z",
        result: { text: "answer" },
        errorCode: null,
        usage: null,
      }),
    },
    sttApi: {
      status: async () => ({ configured: false, providerName: null }),
      transcribe: async () => ({ text: "" }),
    },
  };
});

// Deterministic signature: identifies the snapshot by its stroke ids.
vi.mock("./voice", () => ({ createVoiceRecorder: createRecorder }));

vi.mock("./snapshotSign", () => ({
  signSnapshot: async (snapshot: SelectionSnapshotMsg) => ({
    ...snapshot,
    signature: `sig-${snapshot.strokes.map((s) => s.id).join(",")}`,
  }),
}));

// Only AnswerRenderer is used from the reader view; keep the test independent of
// katex/ink-bridge module side effects.
vi.mock("./rendering/answerRendering", () => ({
  AnswerRenderer: ({ text }: { text: string }) => <span>{text}</span>,
}));

import { AskPanel } from "./AskPanel";
import { sttApi } from "./api";

const block: DocumentAst["blocks"][number] = {
  id: "block-1",
  type: "paragraph",
  text: "A passage to ask about.",
};
const exerciseBlock: DocumentAst["blocks"][number] = {
  id: "block-1",
  type: "exercise",
  prompt: "Solve x + 1 = 3.",
};

const basePageKey = {
  documentId: "doc-1",
  revisionId: "rev-1",
  layoutId: "layout-1",
  pageId: "page-1",
};

function makeSnapshot(
  strokeIds: string[],
  pageId = "page-1",
): SelectionSnapshotMsg {
  return {
    pageKey: { ...basePageKey, pageId },
    blocks: ["block-1"],
    strokes: strokeIds.map((id, order) => ({
      id,
      tool: "pen" as const,
      order,
      samples: [
        [0.1, 0.2, 0, 0.5],
        [0.3, 0.4, 8, null],
      ],
    })),
  };
}

const snapshotA = () => makeSnapshot(["stroke-A"]);
const snapshotB = () => makeSnapshot(["stroke-B"]);

/** Crop result identifies the selection it was rendered for. */
async function renderCrop(snapshot: SelectionSnapshotMsg): Promise<CropResult> {
  const id = snapshot.strokes.map((s) => s.id).join("+");
  return {
    blob: new Blob(["png"], { type: "image/png" }),
    width: 8,
    height: 8,
    dataBase64: `crop-${id}`,
    sha256: `sha-${id}`,
  };
}

interface Harness {
  container: HTMLElement;
  root: Root;
  render: (inkSnapshot: SelectionSnapshotMsg | null) => void;
}

function mountPanel(
  cropFn: (
    snapshot: SelectionSnapshotMsg,
  ) => Promise<CropResult | null> = renderCrop,
  options: {
    block?: DocumentAst["blocks"][number];
    documentId?: string;
    revisionId?: string;
    initialExerciseAction?: "hint" | "evaluate";
    onQuestionAdmitted?: (blockId: string) => void;
    inkSnapshot?: SelectionSnapshotMsg | null;
  } = {},
): Harness {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = (inkSnapshot: SelectionSnapshotMsg | null) => {
    flushSync(() => {
      root.render(
        <AskPanel
          documentId={options.documentId ?? "doc-1"}
          revisionId={options.revisionId ?? "rev-1"}
          block={options.block ?? block}
          inkSnapshot={
            options.inkSnapshot === undefined
              ? inkSnapshot
              : options.inkSnapshot
          }
          renderCrop={cropFn}
          {...(options.initialExerciseAction === undefined
            ? {}
            : { initialExerciseAction: options.initialExerciseAction })}
          {...(options.onQuestionAdmitted === undefined
            ? {}
            : { onQuestionAdmitted: options.onQuestionAdmitted })}
          onClose={() => undefined}
        />,
      );
    });
  };
  render(snapshotA());
  return { container, root, render };
}

function deferred<T>() {
  let resolvePromise!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve;
  });
  return { promise, resolve: (value: T) => resolvePromise(value) };
}

/** Lets scheduled renders, promise continuations and passive effects run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function byTestId(container: HTMLElement, id: string): HTMLElement {
  const el = container.querySelector(`[data-testid="${id}"]`);
  if (!el) throw new Error(`missing [data-testid="${id}"]`);
  return el as HTMLElement;
}

function click(el: HTMLElement): void {
  el.dispatchEvent(
    new window.MouseEvent("click", { bubbles: true, cancelable: true }),
  );
}

function typeQuestion(container: HTMLElement, text: string): void {
  const textarea = container.querySelector("textarea");
  if (!textarea) throw new Error("missing question textarea");
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype,
    "value",
  )!.set!;
  setter.call(textarea, text);
  textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
}
function typeField(container: HTMLElement, id: string, text: string): void {
  const textarea = container.querySelector(`#${id}`);
  if (!(textarea instanceof HTMLTextAreaElement)) {
    throw new Error(`missing textarea #${id}`);
  }
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype,
    "value",
  )!.set!;
  setter.call(textarea, text);
  textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
}

function submitButton(container: HTMLElement): HTMLButtonElement {
  return byTestId(container, "ask-submit") as HTMLButtonElement;
}

function attachmentKinds(
  payload: Record<string, unknown>,
): string[] | undefined {
  const attachments = payload["attachments"];
  if (!Array.isArray(attachments)) return undefined;
  return attachments.map((a) => String((a as { kind: unknown }).kind));
}

describe("AskPanel synchronous attachment validity", () => {
  beforeEach(() => {
    submitCalls.length = 0;
    createRecorder.mockReset();
    submitStatus.value = "queued";
    conversationList.length = 0;
    document.body.innerHTML = "";
  });
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("ready selection A, then removal: the transition commit already blocks empty submit and a later text-only submit carries no attachments", async () => {
    const h = mountPanel();
    await settle();
    // Preparation reached ready for A: the crop preview is rendered.
    expect(byTestId(h.container, "ask-crop-preview")).toBeTruthy();

    // Removal committed synchronously; the passive prep-reset effect must NOT
    // be required for correctness.
    flushSync(() => click(byTestId(h.container, "ask-remove-ink")));
    // inkDisplayed=false while prep is still ready(A): preview gone, and with
    // an empty question the submit is disabled (no hidden stale upload).
    expect(
      h.container.querySelector('[data-testid="ask-crop-preview"]'),
    ).toBeNull();
    expect(submitButton(h.container).disabled).toBe(true);

    // Explicit text-only submission after removal: question only, no
    // attachments key at all.
    flushSync(() => typeQuestion(h.container, "typed after removal"));
    expect(submitButton(h.container).disabled).toBe(false);
    flushSync(() => click(submitButton(h.container)));
    await settle();
    expect(submitCalls).toHaveLength(1);
    expect(submitCalls[0]!["question"]).toBe("typed after removal");
    expect("attachments" in submitCalls[0]!).toBe(false);
  });

  it("ready selection A, then replacement with B: a submit in the transition commit is refused; once B is ready the payload carries B, not A", async () => {
    const h = mountPanel();
    await settle();
    expect(byTestId(h.container, "ask-crop-preview")).toBeTruthy();
    flushSync(() => typeQuestion(h.container, "question for B"));

    // Replace the selection A with B and submit INSIDE the transition commit
    // (prep is still ready for scope A there).
    flushSync(() => {
      h.render(snapshotB());
      click(submitButton(h.container));
    });
    await settle();
    // The stale ready-A payload must never be submitted.
    expect(submitCalls).toHaveLength(0);

    // After B's own preparation completes, submission carries B's snapshot
    // and crop.
    await settle();
    expect(byTestId(h.container, "ask-crop-preview")).toBeTruthy();
    flushSync(() => click(submitButton(h.container)));
    await settle();
    expect(submitCalls).toHaveLength(1);
    const payload = submitCalls[0]!;
    expect(payload["question"]).toBe("question for B");
    expect(attachmentKinds(payload)?.sort()).toEqual(["image", "ink"]);
    const attachments = payload["attachments"] as Record<string, unknown>[];
    const ink = attachments.find((a) => a["kind"] === "ink") as {
      snapshot: { strokes: { id: string }[]; signature: string };
    };
    expect(ink.snapshot.strokes.map((s) => s.id)).toEqual(["stroke-B"]);
    expect(ink.snapshot.signature).toBe("sig-stroke-B");
    const image = attachments.find((a) => a["kind"] === "image") as {
      sha256: string;
      dataBase64: string;
    };
    expect(image.sha256).toBe("sha-stroke-B");
    expect(image.dataBase64).toBe("crop-stroke-B");
  });

  it("page invalidation while a previous preparation is ready: snapshot null transition submits text-only, never the stale ready payload", async () => {
    const h = mountPanel();
    await settle();
    expect(byTestId(h.container, "ask-crop-preview")).toBeTruthy();
    flushSync(() => typeQuestion(h.container, "after page change"));

    // The page/layout switched upstream: the snapshot is null in this
    // commit while prep is still ready(A).
    flushSync(() => {
      h.render(null);
      click(submitButton(h.container));
    });
    await settle();
    expect(submitCalls).toHaveLength(1);
    const payload = submitCalls[0]!;
    expect(payload["question"]).toBe("after page change");
    expect("attachments" in payload).toBe(false);
  });

  it("handwritten-only submission after A is ready sends exactly A's ink + crop", async () => {
    const h = mountPanel();
    await settle();
    expect(submitButton(h.container).disabled).toBe(false); // ink-only allowed
    flushSync(() => click(submitButton(h.container)));
    await settle();
    expect(submitCalls).toHaveLength(1);
    const payload = submitCalls[0]!;
    expect(payload["question"]).toBe("");
    expect(attachmentKinds(payload)?.sort()).toEqual(["image", "ink"]);
    const attachments = payload["attachments"] as Record<string, unknown>[];
    const ink = attachments.find((a) => a["kind"] === "ink") as {
      snapshot: { strokes: { id: string }[] };
    };
    expect(ink.snapshot.strokes.map((s) => s.id)).toEqual(["stroke-A"]);
  });

  it("Enter submits a non-empty question; Shift+Enter preserves the newline action", async () => {
    const h = mountPanel();
    await settle();
    typeQuestion(h.container, "A keyboard question");
    const textarea = h.container.querySelector("textarea")!;

    const shifted = new KeyboardEvent("keydown", {
      key: "Enter",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    flushSync(() => textarea.dispatchEvent(shifted));
    expect(shifted.defaultPrevented).toBe(false);
    expect(submitCalls).toHaveLength(0);

    const enter = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    flushSync(() => textarea.dispatchEvent(enter));
    await settle();
    expect(enter.defaultPrevented).toBe(true);
    expect(submitCalls).toHaveLength(1);
    expect(submitCalls[0]!["question"]).toBe("A keyboard question");
  });

  it("keeps Ctrl+Enter as an Ask submit shortcut", async () => {
    const h = mountPanel();
    await settle();
    typeQuestion(h.container, "A modified keyboard question");
    const textarea = h.container.querySelector("textarea")!;
    const enter = new KeyboardEvent("keydown", {
      key: "Enter",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    flushSync(() => textarea.dispatchEvent(enter));
    await settle();
    expect(enter.defaultPrevented).toBe(true);
    expect(submitCalls).toHaveLength(1);
    expect(submitCalls[0]!["question"]).toBe("A modified keyboard question");
  });

  it("does not submit an empty or whitespace-only Ask question on Enter", async () => {
    const h = mountPanel();
    await settle();
    const textarea = h.container.querySelector("textarea")!;
    for (const question of ["", " \t "]) {
      typeQuestion(h.container, question);
      const enter = new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      });
      flushSync(() => textarea.dispatchEvent(enter));
      await settle();
      expect(enter.defaultPrevented).toBe(true);
      expect(submitCalls).toHaveLength(0);
    }
  });

  it("keeps exercise instructions per mode, composes them with the editable question, and admits only after submit succeeds", async () => {
    const onQuestionAdmitted = vi.fn();
    const h = mountPanel(renderCrop, {
      block: exerciseBlock,
      initialExerciseAction: "evaluate",
      onQuestionAdmitted,
      inkSnapshot: null,
    });
    await settle();
    flushSync(() => click(byTestId(h.container, "ask-new-conversation")));
    await settle();

    const hintMode = byTestId(h.container, "ask-exercise-mode-hint");
    const evaluateMode = byTestId(h.container, "ask-exercise-mode-evaluate");
    expect(evaluateMode.getAttribute("aria-pressed")).toBe("true");
    expect(hintMode.getAttribute("aria-pressed")).toBe("false");
    expect(
      (
        h.container.querySelector(
          "#ask-exercise-instructions",
        ) as HTMLTextAreaElement
      ).value,
    ).toBe(
      "Évalue ma démarche avec un retour structuré sur ce qui est juste, les erreurs éventuelles et les pistes d’amélioration, sans remplacer mon raisonnement par la solution.",
    );
    expect(
      (h.container.querySelector("#ask-question") as HTMLTextAreaElement).value,
    ).toBe("");

    flushSync(() => {
      typeField(h.container, "ask-exercise-instructions", "Check my work.");
      typeField(h.container, "ask-question", "x = 2");
      click(hintMode);
    });
    expect(
      (
        h.container.querySelector(
          "#ask-exercise-instructions",
        ) as HTMLTextAreaElement
      ).value,
    ).toBe("Donne-moi un indice pour commencer sans révéler la solution.");

    flushSync(() => {
      typeField(h.container, "ask-exercise-instructions", "Give one clue.");
      click(evaluateMode);
    });
    expect(
      (
        h.container.querySelector(
          "#ask-exercise-instructions",
        ) as HTMLTextAreaElement
      ).value,
    ).toBe("Check my work.");
    expect(
      (h.container.querySelector("#ask-question") as HTMLTextAreaElement).value,
    ).toBe("x = 2");

    flushSync(() => click(submitButton(h.container)));
    expect(hintMode.hasAttribute("disabled")).toBe(true);
    expect(evaluateMode.hasAttribute("disabled")).toBe(true);
    await settle();

    expect(submitCalls).toHaveLength(1);
    expect(submitCalls[0]!["question"]).toBe("Check my work.\n\nx = 2");
    expect(submitCalls[0]!["conversationId"]).toBe("conv-1");
    expect(onQuestionAdmitted).toHaveBeenCalledTimes(1);
    expect(onQuestionAdmitted).toHaveBeenCalledWith("block-1");
  });

  it("does not submit a removed ink attachment after switching exercise mode and only reattaches on request", async () => {
    submitStatus.value = "succeeded";
    const h = mountPanel(renderCrop, {
      block: exerciseBlock,
      initialExerciseAction: "hint",
      inkSnapshot: snapshotA(),
    });
    await settle();
    expect(byTestId(h.container, "ask-crop-preview")).toBeTruthy();

    flushSync(() => {
      click(byTestId(h.container, "ask-remove-ink"));
      click(byTestId(h.container, "ask-exercise-mode-evaluate"));
      typeField(h.container, "ask-question", "Ma tentative.");
    });
    await settle();
    flushSync(() => click(submitButton(h.container)));
    await settle();

    expect(submitCalls).toHaveLength(1);
    expect(attachmentKinds(submitCalls[0]!)).toBeUndefined();
    expect(byTestId(h.container, "ask-reattach-ink")).toBeTruthy();

    flushSync(() => click(byTestId(h.container, "ask-reattach-ink")));
    await settle();
    expect(byTestId(h.container, "ask-crop-preview")).toBeTruthy();
    expect(byTestId(h.container, "ask-remove-ink")).toBeTruthy();

    flushSync(() =>
      typeField(h.container, "ask-question", "Réattachement explicite."),
    );
    flushSync(() => click(submitButton(h.container)));
    await settle();
    expect(submitCalls).toHaveLength(2);
    expect(attachmentKinds(submitCalls[1]!)?.sort()).toEqual(["image", "ink"]);
  });

  it.each(["hint", "evaluate"] as const)(
    "dictates in %s mode without submitting until Ask, preserving edited instructions and raw audio text",
    async (action) => {
      const transcription = "😀".repeat(3_980);
      const instructions = `Consigne ${action} personnalisée.`;
      const contribution = `Réponse relue ${action}.`;
      vi.spyOn(sttApi, "status").mockResolvedValueOnce({
        implemented: true,
        configured: true,
        providerName: "test",
        modelName: "test-model",
      });
      vi.spyOn(sttApi, "transcribe").mockResolvedValueOnce({
        text: transcription,
        model: "test-model",
        latencyMs: 12,
      });
      const { promise: resultPromise, resolve: finishRecording } =
        deferred<Recording>();
      createRecorder.mockReturnValue({
        start: async () => undefined,
        requestStop: vi.fn(),
        cancel: vi.fn(),
        resultPromise,
      });
      conversationList.push({
        id: "conv-1",
        createdAt: "2026-12-11T00:00:00.000Z",
      });
      const h = mountPanel(renderCrop, {
        block: exerciseBlock,
        initialExerciseAction: action,
        inkSnapshot: snapshotA(),
      });
      await settle();

      flushSync(() => {
        typeField(h.container, "ask-exercise-instructions", instructions);
        typeField(h.container, "ask-question", "Existing draft");
        click(byTestId(h.container, "ask-voice-toggle"));
      });
      await settle();
      expect(
        byTestId(h.container, "ask-exercise-mode-hint").hasAttribute(
          "disabled",
        ),
      ).toBe(true);
      expect(
        byTestId(h.container, "ask-exercise-mode-evaluate").hasAttribute(
          "disabled",
        ),
      ).toBe(true);
      expect(submitButton(h.container).disabled).toBe(true);
      expect(
        byTestId(h.container, "ask-new-conversation").hasAttribute("disabled"),
      ).toBe(true);
      const conversation = byTestId(h.container, "ask-conversation-item");
      expect(conversation.hasAttribute("disabled")).toBe(false);
      const enter = new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      });
      flushSync(() =>
        h.container.querySelector("#ask-question")!.dispatchEvent(enter),
      );
      expect(enter.defaultPrevented).toBe(true);
      expect(submitCalls).toHaveLength(0);

      flushSync(() => click(byTestId(h.container, "ask-voice-stop")));
      finishRecording({
        blob: new Blob(["audio"], { type: "audio/webm" }),
        mimeType: "audio/webm",
        durationMs: 100,
        reason: "manual",
      });
      await settle();

      expect(submitCalls).toHaveLength(0);
      expect(
        byTestId(h.container, "ask-new-conversation").hasAttribute("disabled"),
      ).toBe(false);
      expect(
        byTestId(h.container, "ask-conversation-item").hasAttribute("disabled"),
      ).toBe(false);
      const question =
        h.container.querySelector<HTMLTextAreaElement>("#ask-question")!;
      expect(question.value).toBe(transcription);
      expect(submitButton(h.container).disabled).toBe(true);
      flushSync(() => typeField(h.container, "ask-question", contribution));
      expect(
        byTestId(h.container, "ask-transcription-raw").textContent,
      ).toContain(transcription);
      flushSync(() => click(submitButton(h.container)));
      await settle();

      expect(submitCalls).toHaveLength(1);
      expect(submitCalls[0]!["question"]).toBe(
        `${instructions}\n\n${contribution}`,
      );
      expect(attachmentKinds(submitCalls[0]!)?.sort()).toEqual([
        "image",
        "ink",
        "transcription",
      ]);
      const attachments = submitCalls[0]!["attachments"] as {
        kind: string;
        text?: string;
      }[];
      expect(
        attachments.find((attachment) => attachment.kind === "transcription")
          ?.text,
      ).toBe(transcription);
    },
  );

  it("calls the admission callback for a persistent conversation", async () => {
    const onQuestionAdmitted = vi.fn();
    const h = mountPanel(renderCrop, {
      inkSnapshot: null,
      onQuestionAdmitted,
    });
    await settle();

    flushSync(() => click(byTestId(h.container, "ask-new-conversation")));
    await settle();
    flushSync(() =>
      typeQuestion(h.container, "Follow-up in this conversation"),
    );
    flushSync(() => click(submitButton(h.container)));
    await settle();

    expect(submitCalls).toHaveLength(1);
    expect(submitCalls[0]!["conversationId"]).toBe("conv-1");
    expect(onQuestionAdmitted).toHaveBeenCalledTimes(1);
    expect(onQuestionAdmitted).toHaveBeenCalledWith("block-1");
  });

  it("does not restart ink preparation when the exercise mode changes while preparing", async () => {
    const crop = deferred<CropResult | null>();
    const delayedRenderCrop = vi.fn(() => crop.promise);
    const h = mountPanel(delayedRenderCrop, {
      block: exerciseBlock,
      initialExerciseAction: "evaluate",
      inkSnapshot: snapshotA(),
    });
    await settle();
    expect(byTestId(h.container, "ask-ink-preparing")).toBeTruthy();
    expect(delayedRenderCrop).toHaveBeenCalledTimes(1);

    flushSync(() => click(byTestId(h.container, "ask-exercise-mode-hint")));
    flushSync(() => {
      typeField(
        h.container,
        "ask-exercise-instructions",
        "Indice personnalisé.",
      );
      typeField(h.container, "ask-question", "Ma réponse.");
    });
    await settle();
    expect(delayedRenderCrop).toHaveBeenCalledTimes(1);

    crop.resolve(await renderCrop(snapshotA()));
    await settle();
    expect(byTestId(h.container, "ask-crop-preview")).toBeTruthy();
    flushSync(() => click(submitButton(h.container)));
    await settle();

    expect(submitCalls).toHaveLength(1);
    expect(submitCalls[0]!["question"]).toBe(
      "Indice personnalisé.\n\nMa réponse.",
    );
    expect(attachmentKinds(submitCalls[0]!)?.sort()).toEqual(["image", "ink"]);
  });

  it("accepts the schema's 4000-code-point exercise boundary with astral symbols", async () => {
    const h = mountPanel(renderCrop, {
      documentId: "10000000-0000-4000-8000-000000000001",
      revisionId: "10000000-0000-4000-8000-000000000002",
      block: { ...exerciseBlock, id: "10000000-0000-4000-8000-000000000003" },
      inkSnapshot: null,
    });
    await settle();

    const instructions = "i".repeat(3_995);
    const question =
      h.container.querySelector<HTMLTextAreaElement>("#ask-question")!;
    flushSync(() => {
      typeField(h.container, "ask-exercise-instructions", instructions);
      typeField(h.container, "ask-question", "😀".repeat(3));
    });
    expect(question.value).toBe("😀".repeat(3));
    expect(submitButton(h.container).disabled).toBe(false);

    const payload = {
      idempotencyKey: "10000000-0000-4000-8000-000000000004",
      documentId: "10000000-0000-4000-8000-000000000001",
      revisionId: "10000000-0000-4000-8000-000000000002",
      blockId: "10000000-0000-4000-8000-000000000003",
      question: `${instructions}\n\n${question.value}`,
    };
    const parsedPayload = contextualAskRequestSchema.safeParse(payload);
    expect(parsedPayload.success).toBe(true);
    if (!parsedPayload.success) throw new Error(parsedPayload.error.message);
    expect(codePointLength(parsedPayload.data.question)).toBe(4_000);
    expect(parsedPayload.data.question.length).toBe(4_003);

    flushSync(() => click(submitButton(h.container)));
    await settle();

    expect(submitCalls).toHaveLength(1);
    const parsedSubmission = contextualAskRequestSchema.safeParse(
      submitCalls[0],
    );
    expect(parsedSubmission.success).toBe(true);
    if (!parsedSubmission.success) {
      throw new Error(parsedSubmission.error.message);
    }
    expect(parsedSubmission.data.question).toBe(payload.question);
  });

  it("blocks text-only input one code point over the schema limit without truncating it", async () => {
    const h = mountPanel(renderCrop, {
      documentId: "10000000-0000-4000-8000-000000000001",
      revisionId: "10000000-0000-4000-8000-000000000002",
      block: {
        id: "10000000-0000-4000-8000-000000000003",
        type: "paragraph",
        text: "Ask about this passage.",
      },
      inkSnapshot: null,
    });
    await settle();

    const question =
      h.container.querySelector<HTMLTextAreaElement>("#ask-question")!;
    flushSync(() => typeField(h.container, "ask-question", "😀".repeat(4_001)));
    expect(question.value).toBe("😀".repeat(4_001));
    expect(submitButton(h.container).disabled).toBe(true);
    expect(h.container.querySelector('[role="status"]')?.textContent).toContain(
      "Shorten it by 1 code point",
    );
    flushSync(() => click(submitButton(h.container)));
    expect(submitCalls).toHaveLength(0);

    const invalidPayload = contextualAskRequestSchema.safeParse({
      idempotencyKey: "10000000-0000-4000-8000-000000000004",
      documentId: "10000000-0000-4000-8000-000000000001",
      revisionId: "10000000-0000-4000-8000-000000000002",
      blockId: "10000000-0000-4000-8000-000000000003",
      question: question.value,
    });
    expect(invalidPayload.success).toBe(false);

    flushSync(() => typeField(h.container, "ask-question", "😀".repeat(4_000)));
    expect(question.value).toBe("😀".repeat(4_000));
    expect(submitButton(h.container).disabled).toBe(false);
    flushSync(() => click(submitButton(h.container)));
    await settle();

    expect(submitCalls).toHaveLength(1);
    const parsedSubmission = contextualAskRequestSchema.safeParse(
      submitCalls[0],
    );
    expect(parsedSubmission.success).toBe(true);
    if (!parsedSubmission.success) {
      throw new Error(parsedSubmission.error.message);
    }
    expect(codePointLength(parsedSubmission.data.question)).toBe(4_000);
    expect(parsedSubmission.data.question.length).toBe(8_000);
    expect(parsedSubmission.data.question).toBe("😀".repeat(4_000));
  });

  it("keeps the entire learner answer across a mode round trip even if it exceeds the new budget", async () => {
    const h = mountPanel(renderCrop, {
      block: exerciseBlock,
      inkSnapshot: null,
    });
    await settle();

    const answer = `${"a".repeat(3_994)}😀`;
    const question =
      h.container.querySelector<HTMLTextAreaElement>("#ask-question")!;
    const instructions = h.container.querySelector<HTMLTextAreaElement>(
      "#ask-exercise-instructions",
    )!;
    flushSync(() => {
      typeField(h.container, instructions.id, "Go");
      typeField(h.container, question.id, answer);
    });
    expect(submitButton(h.container).disabled).toBe(false);

    flushSync(() => click(byTestId(h.container, "ask-exercise-mode-evaluate")));
    expect(instructions.value).toContain("Évalue ma démarche");
    expect(question.value).toBe(answer);
    expect(submitButton(h.container).disabled).toBe(true);
    expect(h.container.querySelector('[role="status"]')?.textContent).toContain(
      "Question is too long",
    );

    flushSync(() => click(byTestId(h.container, "ask-exercise-mode-hint")));
    expect(instructions.value).toBe("Go");
    expect(question.value).toBe(answer);
    expect(submitButton(h.container).disabled).toBe(false);
    expect(submitCalls).toHaveLength(0);
    flushSync(() => click(submitButton(h.container)));
    expect(submitCalls[0]?.["question"]).toBe(`Go\n\n${answer}`);
    await settle();
  });

  it("displays explicit errors from rejected renderCrop and sttApi.status", async () => {
    vi.spyOn(sttApi, "status").mockRejectedValueOnce(new Error("stt offline"));
    const failingCrop = async (): Promise<CropResult> => {
      throw new Error("WebView crop bridge failed");
    };
    const h = mountPanel(failingCrop);
    await settle();
    expect(byTestId(h.container, "ask-ink-failed").textContent).toContain(
      "WebView crop bridge failed",
    );
    expect(byTestId(h.container, "ask-voice-error").textContent).toContain(
      "stt offline",
    );
  });
});
