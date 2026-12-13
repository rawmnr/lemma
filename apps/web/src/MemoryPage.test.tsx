// @vitest-environment jsdom
/**
 * P2.0-E R4 MemoryPage integrity tests: loaded state, drafts, revisions,
 * submission identities and async results are scoped to USER.md / SOUL.md;
 * stale responses never cross documents, edits during a save are never
 * silently discarded, and a retry after an ambiguous loss reuses the same
 * idempotency key. R4b adds the tab-switch round trips: a reload refreshes
 * server state but never discards a draft or a submission identity, and a
 * dirty draft is never bound to a revision the learner has not seen.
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
  state.revisions.user = [
    {
      revision: 3,
      origin: "learner",
      rationale: "edit",
      createdAt: "2026-12-10T10:00:00.000Z",
    },
  ];
  state.revisions.soul = [
    {
      revision: 1,
      origin: null,
      rationale: null,
      createdAt: "2026-12-10T09:00:00.000Z",
    },
  ];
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

/** Commits one learner write to the mocked server as the next revision. */
function applyLearnerWrite(kind: Kind, content: string): number {
  const next = state.docs[kind].revision + 1;
  state.docs[kind] = {
    ...state.docs[kind],
    revision: next,
    content,
    isDefault: false,
    origin: "learner",
    updatedAt: "2026-12-10T11:00:00.000Z",
  };
  state.revisions[kind] = [
    {
      revision: next,
      origin: "learner",
      rationale: null,
      createdAt: "2026-12-10T11:00:00.000Z",
    },
    ...state.revisions[kind],
  ];
  return next;
}

async function flush() {
  await act(async () => {});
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

  it("R4b: an unsaved USER.md draft survives USER.md -> SOUL.md -> USER.md and stays saveable", async () => {
    await renderPage();
    await typeInEditor("unsaved user draft");
    expect((byTestId("memory-save") as HTMLButtonElement).disabled).toBe(false);

    await clickTab("memory-tab-soul");
    expect(editor().value).toBe("soul-content-v1");

    await clickTab("memory-tab-user");
    // The tab switch refreshed the document but never wiped the draft.
    expect(editor().value).toBe("unsaved user draft");
    expect(byTestId("memory-meta")?.textContent).toContain("revision 3");
    expect(byTestId("memory-conflict")).toBeNull();
    expect((byTestId("memory-save") as HTMLButtonElement).disabled).toBe(false);

    // …and the draft is still saveable against the revision it is based on.
    await clickSave();
    expect(state.updates).toHaveLength(1);
    expect(state.updates[0]!.body["content"]).toBe("unsaved user draft");
    expect(state.updates[0]!.body["expectedRevision"]).toBe(3);
  });

  it("R4b: an unresolved submission keeps its idempotency key across a tab switch", async () => {
    let calls = 0;
    state.updateImpl = async (_kind, body) => {
      calls += 1;
      // The response of the first attempt is lost after the server accepted it.
      if (calls === 1) throw new TypeError("fetch failed");
      return { revision: applyLearnerWrite("user", body["content"] as string) };
    };
    await renderPage();
    await typeInEditor("ambiguous submission");
    await clickSave();
    expect(state.updates).toHaveLength(1);
    expect(editor().value).toBe("ambiguous submission");

    await clickTab("memory-tab-soul");
    expect(editor().value).toBe("soul-content-v1");
    await clickTab("memory-tab-user");
    // The unresolved submission identity and the draft both survive.
    expect(editor().value).toBe("ambiguous submission");

    await clickSave();
    expect(state.updates).toHaveLength(2);
    expect(state.updates[1]!.body["idempotencyKey"]).toBe(
      state.updates[0]!.body["idempotencyKey"],
    );
    expect(state.updates[1]!.body["content"]).toBe("ambiguous submission");
  });

  it("R4b: a save result crossing a tab switch keeps the edits made after it was submitted", async () => {
    const gate = deferred<unknown>();
    state.updateImpl = async (_kind, body) => {
      const revision = applyLearnerWrite("user", body["content"] as string);
      await gate.promise;
      return { revision };
    };
    await renderPage();
    await typeInEditor("submitted content");
    await clickSave(); // in flight
    await typeInEditor("submitted content + later edits");

    await clickTab("memory-tab-soul");
    expect(editor().value).toBe("soul-content-v1");
    await clickTab("memory-tab-user");
    // Back on USER.md while the save is still unresolved: the newer edits are
    // the draft, and the result has not landed yet.
    expect(editor().value).toBe("submitted content + later edits");

    await act(async () => {
      gate.resolve(undefined);
    });
    await flush();

    // The result lands on the learner's own revision without discarding the
    // edits made after submission; they stay dirty on top of that revision.
    expect(editor().value).toBe("submitted content + later edits");
    expect(byTestId("memory-meta")?.textContent).toContain("revision 4");
    expect((byTestId("memory-save") as HTMLButtonElement).disabled).toBe(false);
    expect(byTestId("memory-conflict")).toBeNull();
    expect(state.updates).toHaveLength(1);
  });

  it("R4b: an agent revision landing after the learner's save is reported, never adopted", async () => {
    state.updateImpl = async (_kind, body) => {
      const revision = applyLearnerWrite("user", body["content"] as string);
      // The agent's own USER.md update commits between the learner's save and
      // the follow-up revision read of the page.
      state.docs.user = {
        ...state.docs.user,
        revision: revision + 1,
        content: "agent rewrite the learner never saw",
        origin: "agent",
      };
      state.revisions.user = [
        {
          revision: revision + 1,
          origin: "agent",
          rationale: "profile update",
          createdAt: "2026-12-10T11:30:00.000Z",
        },
        ...state.revisions.user,
      ];
      return { revision };
    };
    await renderPage();
    await typeInEditor("learner content");
    await clickSave();
    await flush();

    // The learner's own content and their own save revision stay in the editor.
    expect(editor().value).toBe("learner content");
    expect(byTestId("memory-meta")?.textContent).toContain("revision 4");
    expect(byTestId("memory-meta")?.textContent).not.toContain("revision 5");
    expect(editor().value).not.toContain("agent rewrite");
    // The unseen revision is surfaced as an explicit conflict naming it.
    expect(byTestId("memory-conflict")?.textContent).toContain("revision 5");
    // The draft equals the learner's own save, so it is clean, not sticky.
    expect((byTestId("memory-save") as HTMLButtonElement).disabled).toBe(true);
  });

  it("R4b: edits made and undone during an in-flight save end non-dirty on the saved content", async () => {
    const gate = deferred<unknown>();
    state.updateImpl = async (_kind, body) => {
      const revision = applyLearnerWrite("user", body["content"] as string);
      await gate.promise;
      return { revision };
    };
    await renderPage();
    await typeInEditor("saved content");
    await clickSave(); // in flight
    await typeInEditor("saved content + discarded edits");
    // The learner reverts the editor to the content being saved.
    await typeInEditor("saved content");

    await act(async () => {
      gate.resolve(undefined);
    });
    await flush();

    expect(editor().value).toBe("saved content");
    expect(byTestId("memory-meta")?.textContent).toContain("revision 4");
    // dirty is derived from the baseline, so it is false here: not sticky from
    // the interrupted edit, and the save button is disabled again.
    expect((byTestId("memory-save") as HTMLButtonElement).disabled).toBe(true);
  });

  it("R4b: reverting to the previous baseline during an in-flight save keeps that input unsaved, never discarded", async () => {
    const gate = deferred<unknown>();
    state.updateImpl = async (_kind, body) => {
      const revision = applyLearnerWrite("user", body["content"] as string);
      await gate.promise;
      return { revision };
    };
    await renderPage();
    await typeInEditor("learner edit");
    await clickSave(); // in flight, committing "learner edit" as revision 4
    // The learner reverts the editor to the OLD baseline content while the save
    // is still unresolved.
    await typeInEditor("user-content-v3");

    await act(async () => {
      gate.resolve(undefined);
    });
    await flush();

    // The learner's own save is the baseline (revision 4), and the reverted
    // text is NOT what the server now holds — so it stays an unsaved edit
    // instead of being silently discarded or reported as clean.
    expect(editor().value).toBe("user-content-v3");
    expect(byTestId("memory-meta")?.textContent).toContain("revision 4");
    expect((byTestId("memory-save") as HTMLButtonElement).disabled).toBe(false);

    // Saving again targets the learner's own authoritative revision.
    await clickSave();
    expect(state.updates).toHaveLength(2);
    expect(state.updates[1]!.body["content"]).toBe("user-content-v3");
    expect(state.updates[1]!.body["expectedRevision"]).toBe(4);
    expect(state.updates[1]!.body["idempotencyKey"]).not.toBe(
      state.updates[0]!.body["idempotencyKey"],
    );
  });
});
