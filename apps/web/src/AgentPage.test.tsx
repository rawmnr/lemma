// @vitest-environment jsdom
/**
 * P2.0-E Agent surface unit tests: the onboarding card reflects the explicit
 * state (never inferred), start/skip/complete drive the onboarding API, and a
 * global conversation turn submits with its intent (no document anchors).
 */
import { webcrypto } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react";

(globalThis as Record<string, unknown>)["IS_REACT_ACT_ENVIRONMENT"] = true;
if (
  typeof globalThis.crypto === "undefined" ||
  typeof globalThis.crypto.randomUUID !== "function"
) {
  (globalThis as Record<string, unknown>)["crypto"] = webcrypto;
}
// jsdom does not implement scrollIntoView.
Element.prototype.scrollIntoView = () => undefined;

const state = vi.hoisted(() => ({
  onboarding: { status: "not_started", conversationId: null as string | null },
  calls: [] as { method: string; path: string; body?: unknown }[],
  submitted: [] as Record<string, unknown>[],
  conversationId: "conv-onboarding-1",
}));

vi.mock("./api", () => ({
  isTerminal: (status: string) =>
    status === "succeeded" || status === "failed" || status === "cancelled",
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
  },
  askApi: {
    globalConversations: async () => [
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
    conversationDetail: async () => ({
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
      return {
        id: "run-1",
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
      id: "run-1",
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
  },
}));

import { AgentPage } from "./pages/AgentPage";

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
  container.remove();
  state.onboarding = { status: "not_started", conversationId: null };
  state.submitted = [];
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

describe("P2.0-E AgentPage", () => {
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
});
