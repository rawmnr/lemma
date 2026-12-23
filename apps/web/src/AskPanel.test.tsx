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
import type { DocumentAst } from "@lemma/contracts";

import type { SelectionSnapshotMsg } from "./inkBridge";
import type { CropResult } from "./selectionCrop";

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

const { submitCalls } = vi.hoisted(() => ({
  submitCalls: [] as Record<string, unknown>[],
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
      conversations: async () => [],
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
          status: "queued",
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
  cropFn: (snapshot: SelectionSnapshotMsg) => Promise<CropResult> = renderCrop,
): Harness {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = (inkSnapshot: SelectionSnapshotMsg | null) => {
    flushSync(() => {
      root.render(
        <AskPanel
          documentId="doc-1"
          revisionId="rev-1"
          block={block}
          inkSnapshot={inkSnapshot}
          renderCrop={cropFn}
          onClose={() => undefined}
        />,
      );
    });
  };
  render(snapshotA());
  return { container, root, render };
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
