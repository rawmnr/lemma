// @vitest-environment jsdom
/**
 * P2.0-E/F1 Agent surface unit tests: the onboarding card reflects the
 * explicit state (never inferred), start/skip/complete drive the onboarding
 * API, a global conversation turn submits with its intent (no document
 * anchors), the active transcript associates each run status and action with
 * its learner message, cancellation goes through the existing runs API for a
 * known run, an explicit resend after terminal failure/cancellation is a new
 * submission, and an intentional edit of an ambiguous send requires an
 * explicit abandon warning. Standalone tests render without the auth or
 * learning-session providers, so the shared new-state composer is absent here.
 */
import { webcrypto } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react";
import katex from "katex";

(globalThis as Record<string, unknown>)["IS_REACT_ACT_ENVIRONMENT"] = true;
if (
  typeof globalThis.crypto === "undefined" ||
  typeof globalThis.crypto.randomUUID !== "function"
) {
  (globalThis as Record<string, unknown>)["crypto"] = webcrypto;
}
// jsdom does not implement scrollIntoView.
Element.prototype.scrollIntoView = () => undefined;
// The shared Composer grows its field with CSS.supports; make it inert in jsdom.
if (typeof globalThis.CSS === "undefined") {
  (globalThis as Record<string, unknown>)["CSS"] = { supports: () => false };
} else {
  const css = globalThis.CSS as { supports?: unknown };
  if (typeof css.supports !== "function") css.supports = () => false;
}

const state = vi.hoisted(() => ({
  onboarding: { status: "not_started", conversationId: null as string | null },
  calls: [] as { method: string; path: string; body?: unknown }[],
  submitted: [] as Record<string, unknown>[],
  cancelled: [] as string[],
  conversationId: "60000000-0000-4000-8000-000000000003",
  runId: "70000000-0000-4000-8000-000000000003",
  // R2/R6 seams: per-conversation detail impl, conversation list, submit impl.
  conversationList: null as unknown[] | null,
  detailImpl: null as ((id: string) => Promise<unknown>) | null,
  submitImpl: null as
    ((body: Record<string, unknown>) => Promise<unknown>) | null,
  restartCalls: 0,
}));

vi.mock("./api", async (importOriginal) => ({
  ApiError: (await importOriginal<typeof import("./api")>()).ApiError,
  isTerminal: (status: string) =>
    status === "succeeded" || status === "failed" || status === "cancelled",
  isCancelable: (status: string) => status === "queued" || status === "running",
  onboardingApi: {
    get: async () => ({
      status: state.onboarding.status,
      conversationId: state.onboarding.conversationId,
      updatedAt: "2026-12-10T10:00:00.000Z",
    }),
    start: async () => {
      state.onboarding = {
        status: "active",
        conversationId: state.conversationId,
      };
      return {
        state: {
          status: "active",
          conversationId: state.conversationId,
          updatedAt: "2026-12-10T10:00:00.000Z",
        },
        conversation: {
          id: state.conversationId,
          kind: "global",
          documentId: null,
          revisionId: null,
          blockId: null,
          intent: "onboarding",
          state: "active",
          createdAt: "2026-12-10T10:00:00.000Z",
          updatedAt: "2026-12-10T10:00:00.000Z",
        },
      };
    },
    skip: async () => {
      state.onboarding = { status: "skipped", conversationId: null };
      return {
        status: "skipped",
        conversationId: null,
        updatedAt: "2026-12-10T10:00:00.000Z",
      };
    },
    complete: async () => {
      state.onboarding = {
        status: "completed",
        conversationId: state.conversationId,
      };
      return {
        status: "completed",
        conversationId: state.conversationId,
        updatedAt: "2026-12-10T10:00:00.000Z",
      };
    },
    startLearningConversation: async () => ({
      id: "conv-learning-1",
      kind: "global",
      documentId: null,
      revisionId: null,
      blockId: null,
      intent: "learning",
      state: "active",
      createdAt: "2026-12-10T10:00:00.000Z",
      updatedAt: "2026-12-10T10:00:00.000Z",
    }),
    restart: async () => {
      state.restartCalls += 1;
      state.onboarding = {
        status: "active",
        conversationId: "conv-onboarding-2",
      };
      return {
        state: {
          status: "active",
          conversationId: "conv-onboarding-2",
          updatedAt: "2026-12-10T10:01:00.000Z",
        },
        conversation: {
          id: "conv-onboarding-2",
          kind: "global",
          documentId: null,
          revisionId: null,
          blockId: null,
          intent: "onboarding",
          state: "active",
          createdAt: "2026-12-10T10:01:00.000Z",
          updatedAt: "2026-12-10T10:01:00.000Z",
        },
      };
    },
  },
  askApi: {
    globalConversations: async () =>
      state.conversationList ?? [
        {
          id: state.conversationId,
          kind: "global",
          documentId: null,
          revisionId: null,
          blockId: null,
          intent: "onboarding",
          state: "active",
          createdAt: "2026-12-10T10:00:00.000Z",
          updatedAt: "2026-12-10T10:00:00.000Z",
        },
      ],
    conversationDetail: (id: string) =>
      state.detailImpl
        ? (state.detailImpl(id) as Promise<never>)
        : Promise.resolve({
            conversation: {
              id: state.conversationId,
              kind: "global",
              documentId: null,
              revisionId: null,
              blockId: null,
              intent: "onboarding",
              state: "active",
              createdAt: "2026-12-10T10:00:00.000Z",
              updatedAt: "2026-12-10T10:00:00.000Z",
            },
            turns: [],
          }),
    submitGlobalTurn: async (body: Record<string, unknown>) => {
      state.submitted.push(body);
      if (state.submitImpl) return state.submitImpl(body) as never;
      return {
        id: state.runId,
        conversationId: body["conversationId"],
        intent: body["intent"],
        question: body["question"],
        attachments: [],
        status: "queued",
        answer: null,
        errorCode: null,
        createdAt: "2026-12-10T10:00:01.000Z",
        completedAt: null,
      };
    },
  },
  runsApi: {
    detail: async () => ({
      id: state.runId,
      status: "succeeded",
      runType: "contextual_ask",
      createdAt: "2026-12-10T10:00:01.000Z",
      providerName: null,
      modelName: null,
      startedAt: null,
      completedAt: "2026-12-10T10:00:02.000Z",
      result: { text: "Welcome!" },
      errorCode: null,
      usage: null,
    }),
    cancel: async (id: string) => {
      state.cancelled.push(id);
      return {
        id,
        status: "cancellation_requested",
        runType: "contextual_ask",
        createdAt: "2026-12-10T10:00:01.000Z",
        providerName: null,
        modelName: null,
        startedAt: null,
        completedAt: null,
        result: null,
        errorCode: null,
        usage: null,
      };
    },
  },
}));

import { AgentPage, AgentRoutePage } from "./pages/AgentPage";

const A = "60000000-0000-4000-8000-000000000001";
const B = "60000000-0000-4000-8000-000000000002";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  window.location.hash = "#/agent";
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  container.remove();
  state.onboarding = { status: "not_started", conversationId: null };
  state.submitted = [];
  state.cancelled = [];
  state.conversationList = null;
  state.detailImpl = null;
  state.submitImpl = null;
  state.restartCalls = 0;
  window.location.hash = "";
});

async function renderPage(conversationId: string | null) {
  // Fresh root per render so the load effect runs again (models a remount /
  // navigation), like the real router does when the route changes.
  act(() => root.unmount());
  container.remove();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<AgentPage conversationId={conversationId} />);
  });
}

function byTestId(id: string): HTMLElement | null {
  return container.querySelector(`[data-testid="${id}"]`);
}

describe("P2.0-E/F1 AgentPage", () => {
  it("shows the onboarding card only while onboarding is unfinished", async () => {
    await renderPage(null);
    expect(byTestId("onboarding-start")).not.toBeNull();
    expect(byTestId("onboarding-status")?.textContent).toContain("Not started");

    state.onboarding = {
      status: "completed",
      conversationId: state.conversationId,
    };
    await renderPage(null);
    expect(byTestId("onboarding-start")).toBeNull();

    state.onboarding = { status: "skipped", conversationId: null };
    await renderPage(null);
    expect(byTestId("onboarding-start")).toBeNull();
  });

  it("starts onboarding and navigates to the resumed conversation", async () => {
    await renderPage(null);
    const button = byTestId("onboarding-start") as HTMLButtonElement;
    await act(async () => {
      button.click();
    });
    expect(state.onboarding.status).toBe("active");
    expect(window.location.hash).toBe(`#/agent/${state.conversationId}`);
  });

  it("skips onboarding", async () => {
    await renderPage(null);
    await act(async () => {
      (byTestId("onboarding-skip") as HTMLButtonElement).click();
    });
    expect(state.onboarding.status).toBe("skipped");
    expect(byTestId("onboarding-start")).toBeNull();
  });

  it("submits a global turn with the conversation intent and no anchors", async () => {
    state.onboarding = {
      status: "active",
      conversationId: state.conversationId,
    };
    await renderPage(state.conversationId);
    const textarea = container.querySelector(
      'textarea[aria-label="Your message"]',
    ) as HTMLTextAreaElement;
    expect(textarea).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        "value",
      )!.set!;
      setter.call(textarea, "I want to learn fluid mechanics.");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      (byTestId("turn-submit") as HTMLButtonElement).click();
    });
    expect(state.submitted).toHaveLength(1);
    const body = state.submitted[0]!;
    expect(body["conversationId"]).toBe(state.conversationId);
    expect(body["intent"]).toBe("onboarding");
    expect(body["question"]).toBe("I want to learn fluid mechanics.");
    expect("documentId" in body).toBe(false);
    expect("revisionId" in body).toBe(false);
    expect("blockId" in body).toBe(false);
  });

  it("Enter submits a non-empty turn; Shift+Enter does not submit", async () => {
    state.onboarding = {
      status: "active",
      conversationId: state.conversationId,
    };
    await renderPage(state.conversationId);
    const textarea = container.querySelector(
      'textarea[aria-label="Your message"]',
    ) as HTMLTextAreaElement;
    const emptyEnter = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      textarea.dispatchEvent(emptyEnter);
    });
    expect(emptyEnter.defaultPrevented).toBe(true);
    expect(state.submitted).toHaveLength(0);

    await typeMessage(" \t ");
    const whitespaceEnter = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      textarea.dispatchEvent(whitespaceEnter);
    });
    expect(whitespaceEnter.defaultPrevented).toBe(true);
    expect(state.submitted).toHaveLength(0);

    await typeMessage("A keyboard question");
    const shifted = new KeyboardEvent("keydown", {
      key: "Enter",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      textarea.dispatchEvent(shifted);
    });
    expect(shifted.defaultPrevented).toBe(false);
    expect(state.submitted).toHaveLength(0);

    const enter = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      textarea.dispatchEvent(enter);
    });
    expect(enter.defaultPrevented).toBe(true);
    expect(state.submitted).toHaveLength(1);
    expect(state.submitted[0]!["question"]).toBe("A keyboard question");
  });

  it("keeps Ctrl+Enter as a submit shortcut", async () => {
    state.onboarding = {
      status: "active",
      conversationId: state.conversationId,
    };
    await renderPage(state.conversationId);
    await typeMessage("A modified keyboard question");
    const textarea = container.querySelector(
      'textarea[aria-label="Your message"]',
    ) as HTMLTextAreaElement;
    const enter = new KeyboardEvent("keydown", {
      key: "Enter",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      textarea.dispatchEvent(enter);
    });
    expect(enter.defaultPrevented).toBe(true);
    expect(state.submitted).toHaveLength(1);
    expect(state.submitted[0]!["question"]).toBe(
      "A modified keyboard question",
    );
  });

  async function typeMessage(text: string) {
    const textarea = container.querySelector(
      'textarea[aria-label="Your message"]',
    ) as HTMLTextAreaElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        "value",
      )!.set!;
      setter.call(textarea, text);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  async function clickSubmit() {
    await act(async () => {
      (byTestId("turn-submit") as HTMLButtonElement).click();
    });
  }

  it("R2: a lost response reuses its key; a new turn after terminal confirmation gets a fresh key", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    state.onboarding = {
      status: "active",
      conversationId: state.conversationId,
    };
    let calls = 0;
    state.submitImpl = async (body) => {
      calls += 1;
      if (calls === 1) throw new TypeError("fetch failed"); // response lost after server accepted
      return {
        id: state.runId,
        conversationId: body["conversationId"],
        intent: body["intent"],
        question: body["question"],
        attachments: [],
        status: "queued",
        answer: null,
        errorCode: null,
        createdAt: "2026-12-10T10:00:01.000Z",
        completedAt: null,
      };
    };
    await renderPage(state.conversationId);
    await typeMessage("What is a derivative?");
    await clickSubmit();
    // Ambiguous failure: the message is kept for retry.
    expect(state.submitted).toHaveLength(1);
    const textarea = container.querySelector(
      'textarea[aria-label="Your message"]',
    ) as HTMLTextAreaElement;
    expect(textarea.value).toBe("What is a derivative?");

    // Retry of the SAME message reuses the key (one logical submission).
    await clickSubmit();
    expect(state.submitted).toHaveLength(2);
    expect(state.submitted[1]!["idempotencyKey"]).toBe(
      state.submitted[0]!["idempotencyKey"],
    );

    // A replay confirms admission, not completion. The next draft is editable
    // but cannot be sent before polling confirms the run is terminal.
    await typeMessage("And an integral?");
    await clickSubmit();
    expect(state.submitted).toHaveLength(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    await clickSubmit();
    expect(byTestId("abandon-warning")).toBeNull();
    expect(state.submitted).toHaveLength(3);
    expect(state.submitted[2]!["idempotencyKey"]).not.toBe(
      state.submitted[0]!["idempotencyKey"],
    );
    expect(state.submitted[2]!["question"]).toBe("And an integral?");
  });

  it("F1: an intentional edit keeps the ambiguous send until abandoned; cancelling the warning sends nothing", async () => {
    state.onboarding = {
      status: "active",
      conversationId: state.conversationId,
    };
    state.submitImpl = async () => {
      throw new TypeError("fetch failed");
    };
    await renderPage(state.conversationId);
    await typeMessage("original");
    await clickSubmit();
    expect(state.submitted).toHaveLength(1);

    await typeMessage("edited");
    await clickSubmit();
    expect(state.submitted).toHaveLength(1); // gated by the abandon warning
    expect(byTestId("abandon-warning")).not.toBeNull();

    await act(async () => {
      (byTestId("abandon-cancel") as HTMLButtonElement).click();
    });
    expect(byTestId("abandon-warning")).toBeNull();
    expect(state.submitted).toHaveLength(1); // nothing was sent
    // The edited draft is preserved for the learner to retry or abandon later.
    const textarea = container.querySelector(
      'textarea[aria-label="Your message"]',
    ) as HTMLTextAreaElement;
    expect(textarea.value).toBe("edited");

    await clickSubmit();
    await act(async () => {
      (byTestId("abandon-confirm") as HTMLButtonElement).click();
    });
    expect(state.submitted).toHaveLength(2);
    expect(state.submitted[1]).toMatchObject({ question: "edited" });
    expect(state.submitted[1]!["idempotencyKey"]).not.toBe(
      state.submitted[0]!["idempotencyKey"],
    );
  });

  interface Deferred<T> {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (reason: unknown) => void;
  }

  // Executor form: Promise.withResolvers is ES2024, but this app's tsconfig
  // targets ES2023, so the executor is the only type-correct stored-resolver
  // form available here.
  function deferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  const conv = (id: string, intent: string, st = "active") => ({
    id,
    kind: "global",
    documentId: null,
    revisionId: null,
    blockId: null,
    intent,
    state: st,
    createdAt: "2026-12-10T10:00:00.000Z",
    updatedAt: "2026-12-10T10:00:00.000Z",
  });

  const detailOf = (id: string, question: string) => ({
    conversation: conv(id, "learning"),
    turns: [
      {
        runId: `run-${id}`,
        question,
        answer: { text: `answer-for-${id}` },
        status: "succeeded",
        errorCode: null,
        createdAt: "2026-12-10T10:00:02.000Z",
        completedAt: "2026-12-10T10:00:03.000Z",
      },
    ],
  });

  async function goHash(hash: string) {
    await act(async () => {
      window.location.hash = hash;
      window.dispatchEvent(new Event("hashchange"));
    });
  }

  it("R6: a real route transition (no remount) ignores out-of-order detail responses", async () => {
    state.conversationList = [conv(A, "learning"), conv(B, "learning")];
    const detailA = deferred<unknown>();
    const detailB = deferred<unknown>();
    state.detailImpl = (id: string) =>
      id === A ? detailA.promise : detailB.promise;

    // One mounted route component; transitions happen via the hash only.
    await act(async () => {
      root.render(<AgentRoutePage />);
    });
    await goHash(`#/agent/${A}`);
    await goHash(`#/agent/${B}`);
    // B resolves first, A resolves late (out of order).
    await act(async () => {
      detailB.resolve(detailOf(B, "question-B"));
    });
    await act(async () => {
      detailA.resolve(detailOf(A, "question-A"));
    });
    const turns = byTestId("conversation-turns");
    expect(turns).not.toBeNull();
    expect(turns!.textContent).toContain(`answer-for-${B}`);
    expect(turns!.textContent).not.toContain(`answer-for-${A}`);
    expect(turns!.textContent).not.toContain("question-A");
  });

  it("R6: navigating away during an active run clears pending state and drafts are per conversation", async () => {
    state.onboarding = { status: "active", conversationId: A };
    state.conversationList = [conv(A, "onboarding"), conv(B, "learning")];
    state.detailImpl = (id: string) =>
      Promise.resolve(detailOf(id, `question-of-${id}`));
    state.submitImpl = async (body) => ({
      id: state.runId,
      conversationId: body["conversationId"],
      intent: body["intent"],
      question: body["question"],
      attachments: [],
      status: "queued",
      answer: null,
      errorCode: null,
      createdAt: "2026-12-10T10:00:01.000Z",
      completedAt: null,
    });

    await act(async () => {
      root.render(<AgentRoutePage />);
    });
    await goHash(`#/agent/${A}`);
    await typeMessage("unsent draft in A");
    // An unsubmitted draft survives navigation scoped to its conversation.
    await goHash(`#/agent/${B}`);
    await goHash(`#/agent/${A}`);
    const draftA = container.querySelector(
      'textarea[aria-label="Your message"]',
    ) as HTMLTextAreaElement;
    expect(draftA.value).toBe("unsent draft in A");
    await clickSubmit();
    expect(byTestId("turn-pending")).not.toBeNull();

    // Navigate to B while the run is still active: pending state must not
    // survive the route change, and B gets its own (empty) draft.
    await goHash(`#/agent/${B}`);
    expect(byTestId("turn-pending")).toBeNull();
    let textarea = container.querySelector(
      'textarea[aria-label="Your message"]',
    ) as HTMLTextAreaElement;
    expect(textarea.value).toBe("");
    await typeMessage("draft in B");

    // Back to A: the submitted draft was consumed; navigating again keeps B's
    // draft scoped to B.
    await goHash(`#/agent/${A}`);
    textarea = container.querySelector(
      'textarea[aria-label="Your message"]',
    ) as HTMLTextAreaElement;
    expect(textarea.value).toBe("");
    await goHash(`#/agent/${B}`);
    textarea = container.querySelector(
      'textarea[aria-label="Your message"]',
    ) as HTMLTextAreaElement;
    expect(textarea.value).toBe("draft in B");
  });

  it("R5: reopen onboarding after skip and restart an inconsistent conversation", async () => {
    state.onboarding = { status: "skipped", conversationId: null };
    await renderPage(null);
    expect(byTestId("onboarding-start")).toBeNull();
    const reopen = byTestId("onboarding-reopen") as HTMLButtonElement;
    expect(reopen).not.toBeNull();
    await act(async () => {
      reopen.click();
    });
    expect(state.onboarding.status).toBe("active");
    expect(window.location.hash).toBe(`#/agent/${state.conversationId}`);

    // Inconsistent active onboarding conversation offers a deliberate restart.
    state.onboarding = { status: "active", conversationId: "conv-old" };
    state.conversationList = [conv("conv-old", "onboarding", "inconsistent")];
    state.detailImpl = () =>
      Promise.resolve({
        conversation: conv("conv-old", "onboarding", "inconsistent"),
        turns: [
          {
            runId: "run-old",
            question: "old question",
            answer: { text: "old answer" },
            status: "succeeded",
            errorCode: null,
            createdAt: "2026-12-10T10:00:02.000Z",
            completedAt: "2026-12-10T10:00:03.000Z",
          },
        ],
      });
    await renderPage("conv-old");
    const restart = byTestId("onboarding-restart") as HTMLButtonElement;
    expect(restart).not.toBeNull();
    await act(async () => {
      restart.click();
    });
    expect(state.restartCalls).toBe(1);
    expect(window.location.hash).toBe("#/agent/conv-onboarding-2");
  });

  // ---- R2b / R6b: submission identity and effect fencing across navigation ----

  const turnOf = (body: Record<string, unknown>) => ({
    id: String(body["conversationId"]).replace(/^60000000-/, "70000000-"),
    conversationId: body["conversationId"],
    intent: body["intent"],
    question: body["question"],
    attachments: [],
    status: "queued",
    answer: null,
    errorCode: null,
    createdAt: "2026-12-10T10:00:01.000Z",
    completedAt: null,
  });

  /** An admission the test resolves by hand, in submission order. */
  const admissionQueue = () => {
    const queued: { body: Record<string, unknown>; d: Deferred<unknown> }[] =
      [];
    state.submitImpl = (body) => {
      const d = deferred<unknown>();
      queued.push({ body, d });
      return d.promise as never;
    };
    return queued;
  };

  const textareaOf = () =>
    container.querySelector(
      'textarea[aria-label="Your message"]',
    ) as HTMLTextAreaElement;

  const alertText = () =>
    container.querySelector('p.error[role="alert"]')?.textContent ?? null;

  const twoConversations = () => {
    state.conversationList = [conv(A, "learning"), conv(B, "learning")];
    state.detailImpl = (id) => Promise.resolve(detailOf(id, `question-${id}`));
  };

  it("R2b: a lost response followed by A → B → A navigation still retries the SAME logical submission", async () => {
    twoConversations();
    let aSubmits = 0;
    state.submitImpl = async (body) => {
      if (body["conversationId"] === A) {
        aSubmits += 1;
        // Accepted by the server, response lost on the way back.
        if (aSubmits === 1) throw new TypeError("fetch failed");
      }
      return turnOf(body);
    };

    await act(async () => {
      root.render(<AgentRoutePage />);
    });
    await goHash(`#/agent/${A}`);
    await typeMessage("one logical run");
    await clickSubmit();
    expect(state.submitted).toHaveLength(1);
    const keyA = state.submitted[0]!["idempotencyKey"];

    // Leave the conversation and come back: the draft is restored AND the
    // unresolved submission identity survives the round trip.
    await goHash(`#/agent/${B}`);
    await typeMessage("draft in B");
    await goHash(`#/agent/${A}`);
    expect(textareaOf().value).toBe("one logical run");

    await clickSubmit();
    expect(state.submitted).toHaveLength(2);
    expect(state.submitted[1]!["conversationId"]).toBe(A);
    expect(state.submitted[1]!["question"]).toBe("one logical run");
    expect(state.submitted[1]!["idempotencyKey"]).toBe(keyA);
  });

  it("R6b: a delayed admission success for A never touches B's draft, pending run, submission key or errors", async () => {
    twoConversations();
    const queued = admissionQueue();

    await act(async () => {
      root.render(<AgentRoutePage />);
    });
    await goHash(`#/agent/${A}`);
    await typeMessage("slow A question");
    await clickSubmit();
    expect(state.submitted).toHaveLength(1);
    const keyA = state.submitted[0]!["idempotencyKey"];

    // Navigate to B while A's admission is still in flight. B is not blocked
    // by A's admission and keeps its own draft.
    await goHash(`#/agent/${B}`);
    await typeMessage("draft in B");
    expect(textareaOf().disabled).toBe(false);

    // A's admission succeeds now, while B is on screen.
    await act(async () => {
      queued[0]!.d.resolve(turnOf(queued[0]!.body));
    });

    expect(textareaOf().value).toBe("draft in B"); // B's draft intact
    expect(byTestId("turn-pending")).toBeNull(); // no A pending run leaking
    expect(alertText()).toBeNull(); // no error injected
    expect(textareaOf().disabled).toBe(false); // A's admission did not latch B

    // B's own submission keeps its own identity.
    await clickSubmit();
    expect(state.submitted).toHaveLength(2);
    expect(state.submitted[1]!["conversationId"]).toBe(B);
    expect(state.submitted[1]!["question"]).toBe("draft in B");
    expect(state.submitted[1]!["idempotencyKey"]).not.toBe(keyA);
  });

  it("R6b: a delayed admission failure for A never modifies B's errors or invalidates B's submission key", async () => {
    twoConversations();
    const queued = admissionQueue();

    await act(async () => {
      root.render(<AgentRoutePage />);
    });
    await goHash(`#/agent/${A}`);
    await typeMessage("A question");
    await clickSubmit();

    await goHash(`#/agent/${B}`);
    await typeMessage("B question");
    await clickSubmit();
    expect(state.submitted).toHaveLength(2);
    const keyB = state.submitted[1]!["idempotencyKey"];
    // B's response is lost after the server accepted it.
    await act(async () => {
      queued[1]!.d.reject(new TypeError("B response lost"));
    });
    expect(alertText()).toContain("B response lost");

    // A's admission fails now, while B is on screen.
    await act(async () => {
      queued[0]!.d.reject(new TypeError("A late failure"));
    });
    expect(alertText()).toContain("B response lost");
    expect(alertText()).not.toContain("A late failure");

    // B's retry still replays its own logical submission.
    await clickSubmit();
    expect(state.submitted).toHaveLength(3);
    expect(state.submitted[2]!["idempotencyKey"]).toBe(keyB);
  });

  it("R6b: a delayed admission that lands after A → B applies to A only, and A → B → A shows only A's own state", async () => {
    twoConversations();
    const queued = admissionQueue();

    await act(async () => {
      root.render(<AgentRoutePage />);
    });
    await goHash(`#/agent/${A}`);
    await typeMessage("A slow question");
    await clickSubmit();

    await goHash(`#/agent/${B}`);
    await typeMessage("B draft");
    // A's own admission is still in flight; B is neither blocked nor touched.
    expect(textareaOf().disabled).toBe(false);

    await act(async () => {
      queued[0]!.d.resolve(turnOf(queued[0]!.body));
    });
    // A's success landing on B's screen changes nothing about B.
    expect(textareaOf().value).toBe("B draft");
    expect(byTestId("turn-pending")).toBeNull();
    expect(alertText()).toBeNull();

    // Returning to A shows A's own conversation and its consumed draft — the
    // result never migrated to B.
    await goHash(`#/agent/${A}`);
    expect(byTestId("conversation-turns")!.textContent).toContain(
      `answer-for-${A}`,
    );
    expect(textareaOf().value).toBe("");

    // And B still owns its draft and no pending run.
    await goHash(`#/agent/${B}`);
    expect(textareaOf().value).toBe("B draft");
    expect(byTestId("turn-pending")).toBeNull();
    expect(byTestId("conversation-turns")!.textContent).not.toContain(
      `answer-for-${A}`,
    );
  });

  const submitButton = () => byTestId("turn-submit") as HTMLButtonElement;

  /** Submits one message per conversation with both admissions left pending. */
  async function admitBothQueued() {
    const queued = admissionQueue();
    await act(async () => {
      root.render(<AgentRoutePage />);
    });
    await goHash(`#/agent/${A}`);
    await typeMessage("A question");
    await clickSubmit();
    await goHash(`#/agent/${B}`);
    await typeMessage("B question");
    await clickSubmit();
    expect(queued).toHaveLength(2);
    return queued;
  }

  it("R6c: simultaneous A and B admissions keep their own admission state", async () => {
    twoConversations();
    await admitBothQueued();

    // On B, B's own unresolved admission keeps B locked.
    expect(textareaOf().disabled).toBe(true);
    expect(submitButton().disabled).toBe(true);

    // Back on A, A's own unresolved admission keeps A locked too. The bug made
    // A editable here because the singleton admission state pointed at B.
    await goHash(`#/agent/${A}`);
    expect(textareaOf().value).toBe("A question");
    expect(textareaOf().disabled).toBe(true);
    expect(submitButton().disabled).toBe(true);

    await goHash(`#/agent/${B}`);
    expect(textareaOf().disabled).toBe(true);
  });

  it("R6c: A → B → A navigation before either admission settles leaves both locked", async () => {
    twoConversations();
    await admitBothQueued();

    // Navigate back and forth without settling anything.
    await goHash(`#/agent/${A}`);
    await goHash(`#/agent/${B}`);
    await goHash(`#/agent/${A}`);
    expect(textareaOf().disabled).toBe(true);
    await goHash(`#/agent/${B}`);
    expect(textareaOf().disabled).toBe(true);
    await goHash(`#/agent/${A}`);
    expect(textareaOf().disabled).toBe(true);
    expect(state.submitted).toHaveLength(2);
  });

  it("R6c: stale completion ordering releases only the entry the completing operation owns", async () => {
    twoConversations();
    const queued = await admitBothQueued();

    // B's admission completes first, while A is on screen.
    await goHash(`#/agent/${A}`);
    await act(async () => {
      queued[1]!.d.resolve(turnOf(queued[1]!.body));
    });
    // A is untouched: its own admission is still unresolved.
    expect(textareaOf().disabled).toBe(true);
    expect(textareaOf().value).toBe("A question");

    // B released its own entry: editable, its accepted draft consumed.
    await goHash(`#/agent/${B}`);
    expect(textareaOf().disabled).toBe(false);
    expect(textareaOf().value).toBe("");

    // A's admission completes last, while B is on screen.
    await act(async () => {
      queued[0]!.d.resolve(turnOf(queued[0]!.body));
    });
    await goHash(`#/agent/${A}`);
    expect(textareaOf().disabled).toBe(false);
    expect(textareaOf().value).toBe("");
    // B was not re-opened or re-locked by A's completion.
    await goHash(`#/agent/${B}`);
    expect(textareaOf().disabled).toBe(false);
  });

  // ---- F1: status association, cancel, explicit resend, direct detail ----

  /** Renders a single committed turn for one active conversation. */
  async function renderTurn(
    conversationId: string,
    turn: {
      status: string;
      question: string;
      answer?: { text: string } | null;
      errorCode?: string | null;
      runId?: string;
    },
  ) {
    state.conversationList = [conv(conversationId, "learning")];
    state.detailImpl = () =>
      Promise.resolve({
        conversation: conv(conversationId, "learning"),
        turns: [
          {
            runId: turn.runId ?? `run-${conversationId}`,
            question: turn.question,
            answer: turn.answer ?? null,
            status: turn.status,
            errorCode: turn.errorCode ?? null,
            createdAt: "2026-12-10T10:00:02.000Z",
            completedAt: "2026-12-10T10:00:03.000Z",
          },
        ],
      });
    await renderPage(conversationId);
  }

  it("F1: a committed queued turn associates its status and Cancel with the learner message, with no committed answer", async () => {
    await renderTurn(A, {
      status: "queued",
      question: "queued question",
      runId: "run-queued",
    });
    expect(byTestId("turn-question")?.textContent).toBe("queued question");
    expect(byTestId("turn-status")?.textContent).toContain("Queued");
    expect(byTestId("turn-cancel")).not.toBeNull();
    expect(byTestId("turn-answer")).toBeNull();
  });

  it("F1: running, cancellation-requested, failed and cancelled each attach the right status to the learner message", async () => {
    await renderTurn("conv-run", {
      status: "running",
      question: "running question",
      runId: "run-running",
    });
    expect(byTestId("turn-status")?.textContent).toContain("Running");
    expect(byTestId("turn-cancel")).not.toBeNull();

    await renderTurn("conv-cancelling", {
      status: "cancellation_requested",
      question: "cancelling question",
      runId: "run-cancelling",
    });
    expect(byTestId("turn-status")?.textContent).toContain(
      "Cancellation requested",
    );
    expect(byTestId("turn-cancel")).toBeNull();

    await renderTurn("conv-failed", {
      status: "failed",
      question: "failed question",
      errorCode: "MODEL_UNAVAILABLE",
      runId: "run-failed",
    });
    expect(byTestId("turn-status")?.textContent).toContain("Failed");
    expect(byTestId("turn-status")?.textContent).toContain("MODEL_UNAVAILABLE");
    expect(byTestId("turn-resend")).not.toBeNull();

    await renderTurn("conv-cancelled", {
      status: "cancelled",
      question: "cancelled question",
      runId: "run-cancelled",
    });
    expect(byTestId("turn-status")?.textContent).toContain("Cancelled");
    expect(byTestId("turn-resend")).not.toBeNull();
  });

  it("F1: a committed succeeded turn renders its answer text, and only then", async () => {
    await renderTurn("conv-ok", {
      status: "succeeded",
      question: "answerable question",
      answer: { text: "the committed answer" },
      runId: "run-ok",
    });
    expect(byTestId("turn-answer")?.textContent).toBe("the committed answer");
    expect(byTestId("turn-status")).toBeNull();
  });

  it("does not render committed LaTeX again while typing in a 20-turn conversation", async () => {
    const conversation = conv(A, "learning");
    state.conversationList = [conversation];
    state.detailImpl = async () => ({
      conversation,
      turns: Array.from({ length: 20 }, (_, index) => ({
        runId: `run-${index}`,
        question: `Explain step ${index}`,
        status: "succeeded",
        answer: { text: `For $x_${index}$:\n\n$$x_{${index}}^2 + y^2 = 1$$` },
        createdAt: "2026-12-10T10:00:02.000Z",
        completedAt: "2026-12-10T10:00:03.000Z",
      })),
    });

    const renderMath = vi.spyOn(katex, "renderToString");
    try {
      await renderPage(A);
      expect(
        container.querySelectorAll('[data-testid="turn-answer"] .katex'),
      ).toHaveLength(40);
      expect(renderMath.mock.calls.length).toBeGreaterThanOrEqual(40);
      renderMath.mockClear();

      const textarea = container.querySelector("textarea")!;
      const submit = container.querySelector<HTMLButtonElement>(
        '[data-testid="turn-submit"]',
      )!;
      expect(submit.disabled).toBe(true);
      const setValue = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        "value",
      )!.set!;
      for (const text of ["H", "How", "How so?"]) {
        await act(async () => {
          setValue.call(textarea, text);
          textarea.dispatchEvent(new Event("input", { bubbles: true }));
        });
      }
      expect(submit.disabled).toBe(false);
      expect(renderMath).not.toHaveBeenCalled();
    } finally {
      renderMath.mockRestore();
    }
  });

  it("#86: a succeeded turn shows the copy action bar; non-succeeded turns do not", async () => {
    // Succeeded: copy action is present.
    await renderTurn("conv-copy", {
      status: "succeeded",
      question: "copyable question",
      answer: { text: "the answer to copy" },
      runId: "run-copy",
    });
    expect(byTestId("turn-actions")).not.toBeNull();
    expect(byTestId("turn-copy")).not.toBeNull();
    expect(byTestId("turn-copy")?.textContent).toBe("Copy");

    // Queued: no copy action.
    await renderTurn("conv-queued", {
      status: "queued",
      question: "queued question",
      runId: "run-queued",
    });
    expect(byTestId("turn-actions")).toBeNull();

    // Running: no copy action.
    await renderTurn("conv-running", {
      status: "running",
      question: "running question",
      runId: "run-running",
    });
    expect(byTestId("turn-actions")).toBeNull();

    // Failed: no copy action.
    await renderTurn("conv-failed", {
      status: "failed",
      question: "failed question",
      errorCode: "MODEL_UNAVAILABLE",
      runId: "run-failed",
    });
    expect(byTestId("turn-actions")).toBeNull();

    // Cancelled: no copy action.
    await renderTurn("conv-cancelled", {
      status: "cancelled",
      question: "cancelled question",
      runId: "run-cancelled",
    });
    expect(byTestId("turn-actions")).toBeNull();
  });

  it("#86: the copy button has an accessible name and copies displayed text", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    await renderTurn("conv-copy2", {
      status: "succeeded",
      question: "math question",
      answer: { text: "The formula $E = mc^2$ is famous." },
      runId: "run-copy2",
    });

    const button = byTestId("turn-copy") as HTMLButtonElement;
    expect(button).not.toBeNull();
    expect(button.getAttribute("aria-label")).toBe(
      "Copy answer text to clipboard",
    );

    await act(async () => {
      button.click();
    });

    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = writeText.mock.calls[0]![0] as string;
    // Displayed text: no $ delimiters, no LaTeX ^ marker, no MathML duplicate.
    expect(copied).not.toContain("$");
    expect(copied).not.toContain("^");
    expect(copied).toContain("The formula");
    expect(copied).toContain("is famous");
    expect(button.textContent).toBe("Copied");
  });

  it("#87: a succeeded turn with metadata shows the stats line in the action bar", async () => {
    state.conversationList = [conv("conv-stats", "learning")];
    state.detailImpl = () =>
      Promise.resolve({
        conversation: conv("conv-stats", "learning"),
        turns: [
          {
            runId: "run-stats",
            question: "stats question",
            answer: { text: "the answer" },
            status: "succeeded",
            errorCode: null,
            createdAt: "2026-12-10T10:00:00.000Z",
            completedAt: "2026-12-10T10:02:28.000Z",
            startedAt: "2026-12-10T10:00:00.000Z",
            usage: { inputTokens: 200_000, outputTokens: 264_000 },
          },
        ],
      });
    await renderPage("conv-stats");

    const stats = byTestId("turn-stats");
    expect(stats).not.toBeNull();
    const text = stats!.textContent ?? "";
    expect(text).toContain("2m 28s");
    expect(text).toContain("464K tok");
    expect(text).toContain("tok/s");
  });

  it("#87: a succeeded turn without metadata shows only completion time, keeping the copy action", async () => {
    await renderTurn("conv-no-stats", {
      status: "succeeded",
      question: "plain question",
      answer: { text: "plain answer" },
      runId: "run-no-stats",
    });

    // renderTurn always includes completedAt, so only the local completion
    // time appears — no duration, tokens, or throughput.
    const stats = byTestId("turn-stats");
    expect(stats).not.toBeNull();
    const text = stats!.textContent ?? "";
    expect(text).not.toContain("tok");
    expect(text).not.toContain("m ");
    expect(text).not.toContain("NaN");
    expect(text).not.toContain("Infinity");
    expect(byTestId("turn-copy")).not.toBeNull();
  });

  it("F1: cancellation is confirmed through the existing runs API for a known run", async () => {
    await renderTurn("conv-cancel", {
      status: "queued",
      question: "cancel me",
      runId: "run-known",
    });
    await act(async () => {
      (byTestId("turn-cancel") as HTMLButtonElement).click();
    });
    expect(state.cancelled).toEqual(["run-known"]);
  });

  it("review R10: the workspace rejects a malformed receipt and retries the original key", async () => {
    await renderTurn(A, {
      status: "succeeded",
      question: "earlier question",
      answer: { text: "earlier reply" },
    });
    state.submitImpl = async (body) => ({
      ...turnOf(body),
      status: state.submitted.length === 1 ? "unrecognized" : "queued",
    });
    await typeMessage("keep this question");
    await clickSubmit();

    expect(textareaOf().value).toBe("keep this question");
    expect(alertText()).toContain("Message admission is unconfirmed");
    expect(byTestId("turn-pending")).toBeNull();

    await clickSubmit();
    expect(state.submitted).toHaveLength(2);
    expect(state.submitted[1]).toEqual(state.submitted[0]);
    expect(textareaOf().value).toBe("");
    expect(byTestId("turn-pending")?.textContent).toContain(
      "keep this question",
    );
  });

  it("F1: an explicit resend after a terminal failure is a new submission with the same question and a fresh key", async () => {
    await renderTurn(A, {
      status: "failed",
      question: "retry this",
      runId: "run-failed",
    });
    expect(state.submitted).toHaveLength(0);
    await act(async () => {
      (byTestId("turn-resend") as HTMLButtonElement).click();
    });
    expect(state.submitted).toHaveLength(1);
    expect(state.submitted[0]!["conversationId"]).toBe(A);
    expect(state.submitted[0]!["question"]).toBe("retry this");
    expect(state.submitted[0]!["intent"]).toBe("learning");
  });

  it("F1: the active conversation takes identity and intent from the authorized detail, not the truncated list", async () => {
    // The truncated list says "learning"; the authorized detail says onboarding.
    state.conversationList = [conv(A, "learning")];
    state.detailImpl = () =>
      Promise.resolve({
        conversation: conv(A, "onboarding"),
        turns: [],
      });
    await renderPage(A);
    // P2.0-F (#57): a global conversation without a generated title falls
    // back to "Learning conversation" in the header.
    expect(byTestId("agent")!.textContent).toContain("Learning conversation");
    await typeMessage("direct detail question");
    await clickSubmit();
    expect(state.submitted).toHaveLength(1);
    expect(state.submitted[0]!["conversationId"]).toBe(A);
    expect(state.submitted[0]!["intent"]).toBe("onboarding");
  });

  it("P2.0-F: shows the generated title and the Atlas subject badge in header and history", async () => {
    const titled = {
      ...conv(A, "learning"),
      title: "Vent solaire",
      subject: { kind: "concept", id: "20000000-0000-4000-8000-000000000001" },
    };
    state.conversationList = [titled];
    state.detailImpl = () =>
      Promise.resolve({ conversation: titled, turns: [] });
    await renderPage(A);
    expect(byTestId("agent")!.textContent).toContain("Vent solaire");
    const badge = container.querySelector<HTMLAnchorElement>(
      ".agent-subject-badge",
    );
    expect(badge).not.toBeNull();
    expect(badge!.textContent).toBe("Concept");
    expect(badge!.getAttribute("href")).toBe(
      "#/atlas/concepts/20000000-0000-4000-8000-000000000001",
    );
    await act(async () => {
      (byTestId("history-toggle") as HTMLButtonElement).click();
    });
    expect(byTestId("conversation-history")!.textContent).toContain(
      "Vent solaire",
    );
  });
});
