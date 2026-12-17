// @vitest-environment jsdom
//
// P2.0-F (#59): the Conversations section of an Atlas entity detail page
// renders the owner's global conversations for that entity — title (or the
// "Learning conversation" fallback), last-activity date, Agent link, bounded
// keyset pagination and the empty state.
import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TutorConversation } from "@lemma/contracts";
import type * as ApiModule from "../../api";
import { AtlasRefresh } from "./data";
import { EntityConversations } from "./EntityConversations";

(globalThis as Record<string, unknown>)["IS_REACT_ACT_ENVIRONMENT"] = true;
Element.prototype.scrollIntoView = () => undefined;

const CONCEPT_ID = "20000000-0000-4000-8000-000000000001";

const apiState = vi.hoisted(() => ({
  subjectConversations: vi.fn(),
}));

vi.mock("../../api", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return {
    ...actual,
    askApi: {
      ...actual.askApi,
      subjectConversations: apiState.subjectConversations,
    },
  };
});

vi.mock("../../auth", () => ({
  useAuth: () => ({
    sessionEpoch: 0,
    identityConfirmed: true,
    verifyingIdentity: false,
    isCurrentSession: () => true,
    canMutateSession: () => true,
    revalidateLostSession: () => {},
    workspaceOffline: false,
  }),
}));

let container: HTMLDivElement;
let root: Root;

function conversation(
  id: string,
  overrides: Partial<TutorConversation> = {},
): TutorConversation {
  return {
    id,
    kind: "global",
    intent: "learning",
    state: "active",
    title: null,
    documentId: null,
    revisionId: null,
    blockId: null,
    createdAt: "2026-12-10T10:00:00.000Z",
    updatedAt: "2026-12-10T10:00:00.000Z",
    ...overrides,
  };
}

function Harness({ children }: { children: ReactNode }) {
  const [, rerender] = useState(0);
  return (
    <AtlasRefresh
      value={{
        generation: 0,
        pending: false,
        preservePages: false,
        refresh: () => rerender((value) => value + 1),
      }}
    >
      {children}
    </AtlasRefresh>
  );
}

async function renderSection() {
  await Promise.resolve();
  await act(async () => {
    root.render(
      <Harness>
        <EntityConversations id={CONCEPT_ID} kind="concept" />
      </Harness>,
    );
  });
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  apiState.subjectConversations.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("Entity conversations section", () => {
  it("renders the title (with fallback), date and Agent link, and paginates by keyset", async () => {
    apiState.subjectConversations.mockImplementation(
      (kind: string, id: string, before: string | null) => {
        expect(kind).toBe("concept");
        expect(id).toBe(CONCEPT_ID);
        if (before === null)
          return Promise.resolve({
            conversations: [
              conversation("conv-1", { title: "Vent solaire" }),
              conversation("conv-2"),
            ],
            nextBefore: "cursor-1",
          });
        expect(before).toBe("cursor-1");
        return Promise.resolve({
          conversations: [conversation("conv-3")],
          nextBefore: null,
        });
      },
    );
    await renderSection();
    expect(container.textContent).toContain("Vent solaire");
    expect(container.textContent).toContain("Learning conversation");
    const links = Array.from(
      container.querySelectorAll<HTMLAnchorElement>(".atlas-row"),
    );
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "#/agent/conv-1",
      "#/agent/conv-2",
    ]);
    expect(links[0]!.textContent).toContain("Updated");

    // Keyset continuation through the cursor, no overlap.
    const more = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Load more conversations",
    )!;
    await act(async () => {
      more.click();
    });
    expect(
      Array.from(
        container.querySelectorAll<HTMLAnchorElement>(".atlas-row"),
      ).map((link) => link.getAttribute("href")),
    ).toEqual(["#/agent/conv-1", "#/agent/conv-2", "#/agent/conv-3"]);
  });

  it("shows the empty state for an entity without conversations", async () => {
    apiState.subjectConversations.mockResolvedValue({
      conversations: [],
      nextBefore: null,
    });
    await renderSection();
    expect(container.textContent).toContain(
      "No conversations about this entity yet.",
    );
    expect(container.querySelectorAll(".atlas-row")).toHaveLength(0);
  });
});
