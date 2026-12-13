// @vitest-environment jsdom
/**
 * P2.0-E R3 SkillView identity fencing: navigating from skill A to skill B
 * (same mounted view) must never let A's stale skill data or mastery revision
 * authorize a correction against B. Corrections are bound to the loaded
 * skill identity and revision, and disabled while unresolved.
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

const state = vi.hoisted(() => ({
  skillImpl: null as ((id: string) => Promise<unknown>) | null,
  masteryImpl: null as ((id: string) => Promise<unknown>) | null,
  observationsImpl: null as ((id: string) => Promise<unknown>) | null,
  corrections: [] as { skillId: string; body: Record<string, unknown> }[],
  correctImpl: null as
    | ((skillId: string, body: Record<string, unknown>) => Promise<unknown>)
    | null,
}));

vi.mock("./api", () => ({
  graphApi: {
    getSkill: (id: string) =>
      state.skillImpl
        ? state.skillImpl(id)
        : Promise.resolve({
            skill: {
              id,
              capability: `capability-${id}`,
              criterion: "criterion",
              depth: "foundational",
              lifecycle: "active",
            },
            prerequisites: [],
            dependents: [],
            concepts: [],
          }),
  },
  masteryApi: {
    get: (id: string) =>
      state.masteryImpl
        ? state.masteryImpl(id)
        : Promise.resolve({
            skillId: id,
            state: "acquired",
            provenance: "inferred",
            revision: 7,
            lastDemonstratedAt: null,
          }),
    observations: (id: string) =>
      state.observationsImpl
        ? state.observationsImpl(id)
        : Promise.resolve({ observations: [], next: null }),
    correct: async (skillId: string, body: Record<string, unknown>) => {
      state.corrections.push({ skillId, body });
      if (state.correctImpl) return state.correctImpl(skillId, body);
      return { revision: 8 };
    },
  },
}));

import { AtlasPage } from "./pages/AtlasPage";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  window.location.hash = "#/atlas/skills/skill-a";
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  state.skillImpl = null;
  state.masteryImpl = null;
  state.observationsImpl = null;
  state.correctImpl = null;
  state.corrections = [];
  window.location.hash = "";
});

async function renderPage() {
  await act(async () => {
    root.render(<AtlasPage />);
  });
}

async function goHash(hash: string) {
  await act(async () => {
    window.location.hash = hash;
    window.dispatchEvent(new Event("hashchange"));
  });
}

function byTestId(id: string): HTMLElement | null {
  return container.querySelector(`[data-testid="${id}"]`);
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

const skillDetail = (id: string) => ({
  skill: {
    id,
    capability: `capability-${id}`,
    criterion: "criterion",
    depth: "foundational",
    lifecycle: "active",
  },
  prerequisites: [],
  dependents: [],
  concepts: [],
});

// A and B deliberately share the SAME mastery revision (7): fencing must
// come from the loaded identity, not from revision inequality.
const masteryOf = (id: string) => ({
  skillId: id,
  state: "acquired",
  provenance: "inferred",
  revision: 7,
  lastDemonstratedAt: null,
});

describe("P2.0-E R3 AtlasPage skill correction identity fencing", () => {
  it("loads a skill with mastery and allows a bound correction", async () => {
    await renderPage();
    expect(container.textContent).toContain("capability-skill-a");
    const btn = byTestId("correct-not_acquired") as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
    await act(async () => {
      btn.click();
    });
    expect(state.corrections).toHaveLength(1);
    expect(state.corrections[0]!.skillId).toBe("skill-a");
    expect(state.corrections[0]!.body["expectedRevision"]).toBe(7);
  });

  it("R3: navigating A → B with delayed responses disables and fences corrections", async () => {
    const detailA = deferred<unknown>();
    const masteryA = deferred<unknown>();
    const detailB = deferred<unknown>();
    const masteryB = deferred<unknown>();
    state.skillImpl = (id) =>
      (id === "skill-a" ? detailA.promise : detailB.promise) as Promise<never>;
    state.masteryImpl = (id) =>
      (id === "skill-a"
        ? masteryA.promise
        : masteryB.promise) as Promise<never>;

    await renderPage();
    // Resolve A fully: its data is loaded.
    await act(async () => {
      detailA.resolve(skillDetail("skill-a"));
      masteryA.resolve(masteryOf("skill-a"));
    });
    expect(container.textContent).toContain("capability-skill-a");

    // Navigate to B (same mounted view, no remount) with responses pending.
    await goHash("#/atlas/skills/skill-b");
    // While B is unresolved there is no mutation surface at all: the view
    // shows loading and no correction button exists to click.
    expect(byTestId("correct-not_acquired")).toBeNull();
    expect(container.textContent).not.toContain("capability-skill-a");
    expect(container.textContent).not.toContain("capability-skill-b");

    // A late/duplicate response for A must not repopulate the view either.
    await act(async () => {
      detailA.resolve(skillDetail("skill-a"));
      masteryA.resolve(masteryOf("skill-a"));
    });
    expect(container.textContent).not.toContain("capability-skill-a");

    // B resolves: corrections bind to B's identity and revision (same number
    // as A's — identity, not revision, provides the fence).
    await act(async () => {
      detailB.resolve(skillDetail("skill-b"));
      masteryB.resolve(masteryOf("skill-b"));
    });
    expect(container.textContent).toContain("capability-skill-b");
    expect(container.textContent).not.toContain("capability-skill-a");
    const btnB = byTestId("correct-partial") as HTMLButtonElement;
    expect(btnB).not.toBeNull();
    expect(btnB.disabled).toBe(false);
    await act(async () => {
      btnB.click();
    });
    expect(state.corrections).toHaveLength(1);
    expect(state.corrections[0]!.skillId).toBe("skill-b");
    expect(state.corrections[0]!.body["expectedRevision"]).toBe(7);
    expect(state.corrections[0]!.body["estimate"]).toBe("partial");
  });

  it("R6b: a correction completing after navigating away changes nothing on the skill now shown", async () => {
    const correction = deferred<unknown>();
    state.correctImpl = () => correction.promise as Promise<never>;
    let skillBLoads = 0;
    state.skillImpl = (id) => {
      if (id === "skill-b") skillBLoads += 1;
      return Promise.resolve(skillDetail(id)) as Promise<never>;
    };

    await renderPage();
    await act(async () => {
      (byTestId("correct-not_acquired") as HTMLButtonElement).click();
    });
    expect(state.corrections).toHaveLength(1);
    expect(state.corrections[0]!.skillId).toBe("skill-a");

    // Navigate to B while A's correction is still in flight.
    await goHash("#/atlas/skills/skill-b");
    expect(container.textContent).toContain("capability-skill-b");
    const loadsOnB = skillBLoads;
    const noteInput = () =>
      container.querySelector(
        'input[aria-label="Correction note"]',
      ) as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        "value",
      )!.set!;
      setter.call(noteInput(), "note typed on B");
      noteInput().dispatchEvent(new Event("input", { bubbles: true }));
    });

    // A's correction completes now that B is on screen.
    await act(async () => {
      correction.resolve({ revision: 8 });
    });

    // Nothing about B changed: not its note, not its error, not its reload,
    // not its disabled state.
    expect(noteInput().value).toBe("note typed on B");
    expect((byTestId("correct-partial") as HTMLButtonElement).disabled).toBe(
      false,
    );
    expect(container.textContent).not.toContain(
      "Failed to record the correction",
    );
    expect(skillBLoads).toBe(loadsOnB);
  });

  it("R6b: a correction failing after navigating away never shows its error on the skill now shown", async () => {
    const correction = deferred<unknown>();
    state.correctImpl = () => correction.promise as Promise<never>;

    await renderPage();
    await act(async () => {
      (byTestId("correct-acquired") as HTMLButtonElement).click();
    });
    expect(state.corrections).toHaveLength(1);

    await goHash("#/atlas/skills/skill-b");
    expect(container.textContent).toContain("capability-skill-b");

    await act(async () => {
      correction.reject(new Error("correction lost"));
    });

    expect(container.textContent).not.toContain("correction lost");
    expect((byTestId("correct-partial") as HTMLButtonElement).disabled).toBe(
      false,
    );
  });
});
