// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationSubject, TutorConversation } from "@lemma/contracts";
import type * as ApiModule from "./api";

(globalThis as Record<string, unknown>)["IS_REACT_ACT_ENVIRONMENT"] = true;

const ID = "60000008-0000-4000-8000-000000000002";
const apiState = vi.hoisted(() => ({ create: vi.fn() }));

vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return {
    ...actual,
    onboardingApi: {
      ...actual.onboardingApi,
      startLearningConversation: (
        body?: { subject?: ConversationSubject },
        signal?: AbortSignal,
      ) => apiState.create(body, signal),
    },
  };
});

vi.mock("./auth", () => ({
  useAuth: () => ({
    isCurrentSession: () => true,
    canMutateSession: () => true,
    verifyingIdentity: false,
    revalidateLostSession: () => {},
    workspaceOffline: false,
  }),
}));

import {
  LearningSessionProvider,
  NewLearningComposer,
} from "./learningSession";
import { AtlasConversationActions } from "./pages/atlas/ConversationActions";

let container: HTMLDivElement;
let root: Root;

function conversation(): TutorConversation {
  return {
    id: ID,
    kind: "global",
    intent: "learning",
    state: "active",
    title: null,
    documentId: null,
    revisionId: null,
    blockId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function composer() {
  return container.querySelector<HTMLTextAreaElement>(
    '[aria-label="Your message"]',
  )!;
}

beforeEach(() => {
  window.location.hash = "#/atlas/domains/11111111-1111-4111-8111-111111111111";
  apiState.create.mockReset().mockResolvedValue(conversation());
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("Atlas conversation actions", () => {
  it("creates the visible prompt and preserves the independent Agent draft", async () => {
    await act(async () => {
      root.render(
        <LearningSessionProvider sessionEpoch={1}>
          <NewLearningComposer origin="agent" />
          <AtlasConversationActions
            target={{
              kind: "domain",
              label: "Ancient Rome",
              id: "11111111-1111-4111-8111-111111111111",
            }}
          />
        </LearningSessionProvider>,
      );
    });
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )!.set!.call(composer(), "My independent draft");
      composer().dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(composer().value).toBe("My independent draft");

    await act(async () => {
      (
        Array.from(container.querySelectorAll("button")).find(
          (button) => button.textContent === "Learn",
        ) as HTMLButtonElement
      ).click();
    });
    expect(apiState.create).toHaveBeenCalledTimes(1);
    // P2.0-F (#57): the CTA sends the REAL entity id as the typed subject,
    // never a label; the server verifies existence and ownership.
    expect(apiState.create.mock.calls[0]?.[0]).toEqual({
      subject: {
        kind: "domain",
        id: "11111111-1111-4111-8111-111111111111",
      },
    });
    expect(apiState.create.mock.calls[0]?.[1]).toBeDefined();
    expect(window.location.hash).toBe(`#/agent/${ID}`);
    expect(composer().value).toBe("My independent draft");
    expect(container.textContent).not.toContain("Sending your message");
  });
});
