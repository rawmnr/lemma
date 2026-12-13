// @vitest-environment jsdom
/**
 * P2.0-E R4 MemoryPage integrity tests: loaded state, drafts, revisions,
 * submission identities and async results are scoped to USER.md / SOUL.md;
 * stale responses never cross documents, edits during a save are never
 * silently discarded, and a retry after an ambiguous loss reuses the same
 * idempotency key.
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

type Kind = "user" | "soul";

interface Doc {
  name: string;
  kind: Kind;
  revision: number;
  content: string;
  isDefault: boolean;
  origin: string | null;
  updatedAt: string;
}

const state = vi.hoisted(() => ({
  docs: {
    user: {
      name: "USER.md",
      kind: "user",
      revision: 3,
      content: "user-content-v3",
      isDefault: false,
      origin: "learner",
      updatedAt: "2026-12-10T10:00:00.000Z",
    } as Doc,
    soul: {
      name: "SOUL.md",
      kind: "soul",
      revision: 1,
      content: "soul-content-v1",
      isDefault: true,
      origin: null,
      updatedAt: "2026-12-10T10:00:00.000Z",
    } as Doc,
  } as Record<Kind, Doc>,
  revisions: {
    user: [
      {
        revision: 3,
        origin: "learner",
        rationale: "edit",
        createdAt: "2026-12-10T10:00:00.000Z",
      },
    ],
    soul: [
      {
        revision: 1,
        origin: null,
        rationale: null,
        createdAt: "2026-12-10T09:00:00.000Z",
      },
    ],
  } as Record<
    Kind,
    {
      revision: number;
      origin: string | null;
      rationale: string | null;
      createdAt: string;
    }[]
  >,
  updates: [] as { kind: Kind; body: Record<string, unknown> }[],
  updateImpl: null as
    ((kind: Kind, body: Record<string, unknown>) => Promise<unknown>) | null,
}));

vi.mock("./api", () => ({
  memoryApi: {
    get: async (kind: Kind) => state.docs[kind],
    revisions: async (kind: Kind) => ({ revisions: state.revisions[kind] }),
    update: async (kind: Kind, body: Record<string, unknown>) => {
      state.updates.push({ kind, body });
      if (state.updateImpl) return state.updateImpl(kind, body);
      // Default: apply the write as revision+1.
      const doc = state.docs[kind];
      state.docs[kind] = {
        ...doc,
        revision: doc.revision + 1,
        content: body["content"] as string,
        isDefault: false,
        origin: "learner",
        updatedAt: "2026-12-10T11:00:00.000Z",
      };
      state.revisions[kind] = [
        {
          revision: doc.revision + 1,
          origin: "learner",
          rationale: null,
          createdAt: "2026-12-10T11:00:00.000Z",
        },
        ...state.revisions[kind],
      ];
      return { revision: doc.revision + 1 };
    },
  },
}));

import { MemoryPage } from "./pages/MemoryPage";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  state.updates = [];
  state.updateImpl = null;
  state.docs.user = {
    name: "USER.md",
    kind: "user",
    revision: 3,
    content: "user-content-v3",
    isDefault: false,
    origin: "learner",
    updatedAt: "2026-12-10T10:00:00.000Z",
  };
  state.docs.soul = {
    name: "SOUL.md",
    kind: "soul",
    revision: 1,
    content: "soul-content-v1",
    isDefault: true,
    origin: null,
    updatedAt: "2026-12-10T10:00:00.000Z",
  };
});

async function renderPage() {
  await act(async () => {
    root.render(<MemoryPage />);
  });
}

function byTestId(id: string): HTMLElement | null {
  return container.querySelector(`[data-testid="${id}"]`);
}

function editor(): HTMLTextAreaElement {
  return container.querySelector(
    '[data-testid="memory-editor"]',
  ) as HTMLTextAreaElement;
}

async function typeInEditor(text: string) {
  const el = editor();
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      "value",
    )!.set!;
    setter.call(el, text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function clickTab(testId: string) {
  await act(async () => {
    (byTestId(testId) as HTMLButtonElement).click();
  });
}

async function clickSave() {
  await act(async () => {
    (byTestId("memory-save") as HTMLButtonElement).click();
  });
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("P2.0-E R4 MemoryPage editor integrity", () => {
  it("loads USER.md by default and switches documents without mixing state", async () => {
    await renderPage();
    expect(editor().value).toBe("user-content-v3");
    expect(byTestId("memory-meta")?.textContent).toContain("revision 3");
    await clickTab("memory-tab-soul");
    expect(editor().value).toBe("soul-content-v1");
    expect(byTestId("memory-meta")?.textContent).toContain("SOUL.md");
    await clickTab("memory-tab-user");
    expect(editor().value).toBe("user-content-v3");
  });

  it("R4: a save response landing after a tab switch never overwrites the other document", async () => {
    const gate = deferred<unknown>();
    state.updateImpl = (_kind, body) => {
      // The server accepted and advanced USER.md to revision 4.
      state.docs.user = {
        ...state.docs.user,
        revision: 4,
        content: body["content"] as string,
        origin: "learner",
      };
      state.revisions.user = [
        {
          revision: 4,
          origin: "learner",
          rationale: null,
          createdAt: "2026-12-10T11:00:00.000Z",
        },
        ...state.revisions.user,
      ];
      return gate.promise as Promise<unknown>;
    };
    await renderPage();
    await typeInEditor("user edit in flight");
    // Start the save (stays pending), then switch tabs mid-save.
    await clickSave();
    await clickTab("memory-tab-soul");
    expect(editor().value).toBe("soul-content-v1");
    // The USER.md save completes while SOUL.md is open.
    await act(async () => {
      gate.resolve({ revision: 4 });
    });
    await act(async () => {});
    // Still on SOUL.md: its editor and meta are untouched by the USER.md save.
    expect(editor().value).toBe("soul-content-v1");
    expect(byTestId("memory-meta")?.textContent).toContain("SOUL.md");
    expect(byTestId("memory-meta")?.textContent).toContain("revision 1");
    // Back on USER.md the saved state is there.
    await clickTab("memory-tab-user");
    expect(byTestId("memory-meta")?.textContent).toContain("revision 4");
    expect(state.updates).toHaveLength(1);
    expect(state.updates[0]!.kind).toBe("user");
  });

  it("R4: edits made during a save are preserved, not discarded", async () => {
    const gate = deferred<unknown>();
    state.updateImpl = async (_kind, body) => {
      // While the save is in flight the server state advances.
      state.docs.user = {
        ...state.docs.user,
        revision: 4,
        content: body["content"] as string,
      };
      await gate.promise;
      return { revision: 4 };
    };
    await renderPage();
    await typeInEditor("first version");
    await clickSave(); // save in flight
    // Edit during the save.
    await typeInEditor("first version + more");
    await act(async () => {
      gate.resolve(undefined);
    });
    await act(async () => {}); // flush the save continuation
    // The newer draft survives on top of the new revision and stays dirty.
    expect(editor().value).toBe("first version + more");
    expect(byTestId("memory-meta")?.textContent).toContain("revision 4");
    expect((byTestId("memory-save") as HTMLButtonElement).disabled).toBe(false);
  });

  it("R4: retry after an ambiguous loss reuses the same idempotency key", async () => {
    let calls = 0;
    state.updateImpl = async (_kind, body) => {
      calls += 1;
      if (calls === 1) throw new TypeError("fetch failed"); // response lost after accept
      state.docs.user = {
        ...state.docs.user,
        revision: 4,
        content: body["content"] as string,
      };
      return { revision: 4 };
    };
    await renderPage();
    await typeInEditor("retry me");
    await clickSave();
    expect(state.updates).toHaveLength(1);
    // Draft and dirty flag survive the failure.
    expect(editor().value).toBe("retry me");
    await clickSave();
    expect(state.updates).toHaveLength(2);
    expect(state.updates[1]!.body["idempotencyKey"]).toBe(
      state.updates[0]!.body["idempotencyKey"],
    );
    expect(state.updates[1]!.body["content"]).toBe("retry me");
    expect(byTestId("memory-meta")?.textContent).toContain("revision 4");
  });

  it("R4: a concurrent revision conflict surfaces 409, keeps the draft and requires a new key after edits", async () => {
    let calls = 0;
    state.updateImpl = async () => {
      calls += 1;
      if (calls === 1) {
        const err = new Error("STALE_REVISION") as Error & { status: number };
        err.status = 409;
        throw err;
      }
      return { revision: 4 };
    };
    await renderPage();
    await typeInEditor("conflicting edit");
    await clickSave();
    expect(editor().value).toBe("conflicting edit");
    // Same content retry keeps the identity.
    await clickSave();
    expect(state.updates[1]!.body["idempotencyKey"]).toBe(
      state.updates[0]!.body["idempotencyKey"],
    );
    // After an edit the next attempt is a new logical submission.
    await typeInEditor("conflicting edit v2");
    await clickSave();
    expect(state.updates[2]!.body["idempotencyKey"]).not.toBe(
      state.updates[0]!.body["idempotencyKey"],
    );
  });
});
