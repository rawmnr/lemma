// @vitest-environment jsdom
/**
 * P2.0-F2b SkillMastery regression migration (formerly P2.0-E skill
 * correction fencing in AtlasPage). The correction/evidence surface moved
 * from `AtlasPage` into `pages/atlas/SkillMastery.tsx`, so these tests now
 * drive SkillMastery directly with the shared `./data`/`./ui` helpers mocked
 * at their contracts. Every meaningful behaviour from the P2.0-E suite is
 * retained and extended:
 *
 *  - corrections are bound to the loaded projection's skillId AND revision,
 *    gated while the projection is unresolved or belongs to another skill
 *    (the identity, not the revision, provides the fence);
 *  - a correction completing/failing after navigating away changes nothing
 *    on the skill now shown (no note clobber, no re-read, no error);
 *  - synchronous duplicate latch, ambiguous retry with the identical frozen
 *    payload/key (owner+session journal, restored on remount, never
 *    auto-submitted, never leaked across logout/account switch), stale
 *    revision revalidate-and-choose-again, evidence history, and the
 *    authoritative re-read instead of trusting the mutation receipt.
 */
import { webcrypto } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react";
import type { MasteryObservation, MasteryProjection } from "@lemma/contracts";

(globalThis as Record<string, unknown>)["IS_REACT_ACT_ENVIRONMENT"] = true;
if (
  typeof globalThis.crypto === "undefined" ||
  typeof globalThis.crypto.randomUUID !== "function"
) {
  (globalThis as Record<string, unknown>)["crypto"] = webcrypto;
}

const UUID_A = "11111111-1111-4111-8111-111111111111";
const UUID_B = "22222222-2222-4222-8222-222222222222";

// Shared mutable state the mocked hooks expose. `read`/`page` are referenced
// directly by the test body and by the mock factories below.
const read = vi.hoisted(() => ({
  value: undefined as MasteryProjection | undefined,
  pending: false,
  error: undefined as unknown,
  refreshCount: 0,
  refresh: () => {
    read.refreshCount += 1;
  },
}));
const page = vi.hoisted(() => ({
  items: undefined as MasteryObservation[] | undefined,
  nextAfter: null as string | null,
  pending: false,
  error: undefined as unknown,
  refreshCount: 0,
  moreCount: 0,
  more: () => {
    page.moreCount += 1;
  },
  retry: () => {},
  refresh: () => {
    page.refreshCount += 1;
  },
}));
const apiState = vi.hoisted(() => ({
  corrections: [] as { id: string; body: Record<string, unknown> }[],
  correct: null as
    null | ((id: string, body: Record<string, unknown>) => Promise<unknown>),
  get: null as null | ((id: string) => Promise<MasteryProjection>),
  observations: null as
    | null
    | ((
        id: string,
        q: unknown,
      ) => Promise<{ observations: MasteryObservation[]; nextAfter: unknown }>),
}));
const authState = vi.hoisted(() => ({
  me: {
    id: "owner-1",
    name: "Owner",
    email: "owner@example.com",
    role: "learner",
  },
  sessionEpoch: 0,
}));

vi.mock("./api", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  masteryApi: {
    get: (id: string) =>
      apiState.get ? apiState.get(id) : Promise.resolve(projectionOf(id)),
    observations: (id: string, q: unknown) =>
      apiState.observations
        ? apiState.observations(id, q)
        : Promise.resolve({ observations: [], nextAfter: null }),
    correct: (id: string, body: Record<string, unknown>) => {
      apiState.corrections.push({ id, body });
      return apiState.correct
        ? apiState.correct(id, body)
        : Promise.resolve({
            mastery: projectionOf(id, {
              state: body["estimate"] as MasteryProjection["state"],
              revision: Number(body["expectedRevision"]) + 1,
            }),
            observation: null,
            replayed: false,
          });
    },
  },
  // `src/ui.tsx` (imported by SkillMastery) binds these at load time.
  runStatusKind: (status: unknown) => status as never,
  runStatusLabel: (status: unknown) => String(status),
}));

vi.mock("./auth", () => ({
  useAuth: () => ({
    ...authState,
    isCurrentSession: (epoch: number) => epoch === authState.sessionEpoch,
    canMutateSession: (epoch: number) => epoch === authState.sessionEpoch,
    revalidateLostSession: () => {},
    verifyingIdentity: false,
  }),
}));

vi.mock("./pages/atlas/data", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useAtlasRead: () => ({
    value: read.value,
    pending: read.pending,
    error: read.error,
    refresh: read.refresh,
  }),
  useAtlasPage: () => ({
    items: page.items,
    nextAfter: page.nextAfter,
    pending: page.pending,
    error: page.error,
    more: page.more,
    retry: page.retry,
    refresh: page.refresh,
  }),
}));

vi.mock("./pages/atlas/ui", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  MasteryMark: ({
    state,
    provenance,
  }: {
    state: string;
    provenance: string | null;
  }) => (
    <span data-testid="mastery-mark">
      {state}
      {provenance ? `:${provenance}` : ""}
    </span>
  ),
  ReadStatus: () => null,
  CollectionStatus: () => null,
  CollectionTitle: () => null,
}));

import { SkillMastery } from "./pages/atlas/SkillMastery";
import { ApiError } from "./api";
import { AtlasCorrectionSession } from "./pages/atlas/correctionSession";

function projectionOf(
  id: string,
  overrides: Partial<MasteryProjection> = {},
): MasteryProjection {
  return {
    skillId: id,
    state: "acquired",
    provenance: "inferred",
    revision: 7,
    supportingObservationId: null,
    lastDemonstratedAt: null,
    updatedAt: null,
    ...overrides,
  };
}

function observationOf(
  id: string,
  overrides: Partial<MasteryObservation> = {},
): MasteryObservation {
  return {
    id,
    skillId: UUID_A,
    seq: 1,
    provenance: "inferred",
    source: { kind: "agent_inference", runId: null, assessmentRunId: null },
    outcome: null,
    autonomy: null,
    proposedEstimate: null,
    contraryTarget: null,
    rationale: null,
    policyVersion: "1",
    fromState: "unknown",
    fromProvenance: null,
    toState: "acquired",
    toProvenance: "inferred",
    reason: "inference_established",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;
let sessionSeq = 0;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  // A fresh in-memory session every test: the ambiguous-operation journal
  // (keyed by owner+session) can never leak between tests.
  authState.sessionEpoch = ++sessionSeq;
  read.value = undefined;
  read.pending = true;
  read.error = undefined;
  read.refreshCount = 0;
  read.refresh = () => {
    read.refreshCount += 1;
  };
  page.items = undefined;
  page.nextAfter = null;
  page.pending = true;
  page.error = undefined;
  page.refreshCount = 0;
  page.moreCount = 0;
  page.refresh = () => {
    page.refreshCount += 1;
  };
  apiState.corrections = [];
  apiState.correct = null;
  apiState.get = null;
  apiState.observations = null;
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function render(id: string = UUID_A) {
  await act(async () => {
    window.location.hash = `#/atlas/skills/${id}`;
    root.render(
      <AtlasCorrectionSession key={authState.sessionEpoch}>
        <SkillMastery key={id} id={id} />
      </AtlasCorrectionSession>,
    );
  });
}

function byTestId(id: string): HTMLElement | null {
  return container.querySelector(`[data-testid="${id}"]`);
}

function noteInput(): HTMLInputElement {
  return container.querySelector(
    'input[aria-label="Correction note"]',
  ) as HTMLInputElement;
}

async function typeNote(value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      "value",
    )!.set!;
    setter.call(noteInput(), value);
    noteInput().dispatchEvent(new Event("input", { bubbles: true }));
  });
}

// The tsconfig lib predates Promise.withResolvers, so rejections/settlements
// use this repo-standard helper for controllable, un-nested deferreds.
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const missingProj = (id: string) => ({
  skillId: id,
  state: "unknown" as const,
  provenance: null,
  revision: 0,
  supportingObservationId: null,
  lastDemonstratedAt: null,
  updatedAt: null,
});

describe("P2.0-F2b SkillMastery", () => {
  it("loads a projection and allows a bound correction; re-reads authority, never the receipt", async () => {
    read.value = projectionOf(UUID_A, { state: "acquired", revision: 7 });
    read.pending = false;
    // A replay receipt for an earlier revision. The authoritative re-read
    // refreshes to the newer partial estimate.
    apiState.correct = async () => ({
      mastery: projectionOf(UUID_A, { state: "not_acquired", revision: 8 }),
      observation: null,
      replayed: true,
    });
    read.refresh = () => {
      read.refreshCount += 1;
      read.value = projectionOf(UUID_A, {
        state: "partial",
        provenance: "declared",
        revision: 9,
      });
    };

    await render();
    expect(byTestId("mastery-state")).not.toBeNull();
    const btn = byTestId("correct-not_acquired") as HTMLButtonElement;
    expect(btn.disabled).toBe(false);

    await act(async () => {
      btn.click();
    });
    expect(apiState.corrections).toHaveLength(1);
    expect(apiState.corrections[0]!.id).toBe(UUID_A);
    const body = apiState.corrections[0]!.body;
    expect(body["expectedRevision"]).toBe(7);
    expect(body["estimate"]).toBe("not_acquired");

    await act(async () => {});
    // Success re-read both the projection and the history independently.
    expect(read.refreshCount).toBe(1);
    expect(page.refreshCount).toBe(1);
    await render();
    // The displayed estimate comes from the authoritative re-read (partial,
    // revision 9), not from the receipt (not acquired, revision 8).
    expect(byTestId("mastery-mark")!.textContent).toBe("partial:declared");
  });

  it("R3: same revision but foreign identity never authorizes a correction", async () => {
    await render(UUID_A);
    // B is unresolved first.
    read.value = undefined;
    read.pending = true;
    await render(UUID_B);
    const btnWhileUnresolved = byTestId(
      "correct-not_acquired",
    ) as HTMLButtonElement;
    expect(btnWhileUnresolved.disabled).toBe(true);

    // A late response for A arrives while B is current; it must not authorize
    // a correction even with A and B sharing revision 7.
    read.value = projectionOf(UUID_A, { state: "partial", revision: 7 });
    read.pending = false;
    await render(UUID_B);
    expect((byTestId("correct-partial") as HTMLButtonElement).disabled).toBe(
      true,
    );
    await act(async () => {
      (byTestId("correct-partial") as HTMLButtonElement).click();
    });
    expect(apiState.corrections).toHaveLength(0);

    // B resolves with the SAME revision 7: identity, not revision, provides
    // the fence.
    read.value = projectionOf(UUID_B, { state: "not_acquired", revision: 7 });
    read.pending = false;
    await render(UUID_B);
    const btnB = byTestId("correct-partial") as HTMLButtonElement;
    expect(btnB.disabled).toBe(false);
    await act(async () => {
      btnB.click();
    });
    expect(apiState.corrections).toHaveLength(1);
    expect(apiState.corrections[0]!.id).toBe(UUID_B);
    expect(apiState.corrections[0]!.body["expectedRevision"]).toBe(7);
    expect(apiState.corrections[0]!.body["estimate"]).toBe("partial");
  });

  it("synchronous duplicate latch: a double click never submits twice", async () => {
    read.value = projectionOf(UUID_A);
    read.pending = false;
    const { promise: correction, resolve: settle } = deferred<unknown>();
    apiState.correct = () => correction;
    await render();
    const btn = byTestId("correct-acquired") as HTMLButtonElement;
    await act(async () => {
      btn.click();
      btn.click();
    });
    expect(apiState.corrections).toHaveLength(1);
    await act(async () => {
      settle({
        mastery: projectionOf(UUID_A, { revision: 8 }),
        observation: null,
        replayed: false,
      });
    });
  });

  it("ambiguous failure retries the identical frozen payload and key", async () => {
    read.value = projectionOf(UUID_A, { state: "partial", revision: 7 });
    read.pending = false;
    apiState.correct = async () => {
      throw { status: 0, name: "ApiError", message: "Network error" };
    };
    await render();
    await typeNote("note one");
    await act(async () => {
      (byTestId("correct-acquired") as HTMLButtonElement).click();
    });
    await act(async () => {});
    expect(apiState.corrections).toHaveLength(1);
    const first = apiState.corrections[0]!.body;
    expect(byTestId("correction-ambiguous")).not.toBeNull();
    expect(byTestId("correction-retry")).not.toBeNull();
    // The main estimate buttons are disabled while an in-doubt op is pending.
    expect((byTestId("correct-partial") as HTMLButtonElement).disabled).toBe(
      true,
    );

    const { promise: retryPromise, resolve: resolveRetry } =
      deferred<unknown>();
    apiState.correct = () => retryPromise;
    read.refresh = () => {
      read.value = projectionOf(UUID_A, {
        revision: 8,
        provenance: "declared",
      });
    };
    await render();
    await act(async () => {
      (byTestId("correction-retry") as HTMLButtonElement).click();
    });
    expect(apiState.corrections).toHaveLength(2);
    const retried = apiState.corrections[1]!.body;
    expect(retried["idempotencyKey"]).toBe(first["idempotencyKey"]);
    expect(retried["estimate"]).toBe("acquired");
    expect(retried["note"]).toBe("note one");
    expect(retried["expectedRevision"]).toBe(7);

    await act(async () => {
      resolveRetry({
        mastery: projectionOf(UUID_A, { revision: 8 }),
        observation: null,
        replayed: true,
      });
    });
    await render();
    expect(byTestId("correction-ambiguous")).toBeNull();
    expect((byTestId("correct-partial") as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it("stale revision revalidates and requires a new explicit choice with the new revision", async () => {
    read.value = projectionOf(UUID_A, { state: "partial", revision: 5 });
    read.pending = false;
    apiState.correct = async () => {
      throw new ApiError(
        409,
        "Expected revision 5 but the skill is at revision 9.",
        "STALE_REVISION",
      );
    };
    let revalidated = projectionOf(UUID_A, { state: "partial", revision: 9 });
    read.refresh = () => {
      read.refreshCount += 1;
      read.value = revalidated;
    };
    await render();
    await act(async () => {
      (byTestId("correct-acquired") as HTMLButtonElement).click();
    });
    await act(async () => {});
    expect(read.refreshCount).toBe(1);
    expect(container.textContent).toContain("choose again");

    // The estimate buttons stay enabled: the learner must pick again.
    await render();
    apiState.correct = async () => ({
      mastery: projectionOf(UUID_A, { state: "partial", revision: 10 }),
      observation: null,
      replayed: false,
    });
    revalidated = projectionOf(UUID_A, { state: "partial", revision: 9 });
    const btn = byTestId("correct-partial") as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
    await act(async () => {
      btn.click();
    });
    expect(apiState.corrections).toHaveLength(2);
    expect(apiState.corrections[1]!.body["expectedRevision"]).toBe(9);
    expect(apiState.corrections[1]!.body["idempotencyKey"]).not.toBe(
      apiState.corrections[0]!.body["idempotencyKey"],
    );
    expect(apiState.corrections[1]!.body["idempotencyKey"]).toBeTypeOf(
      "string",
    );
  });

  it("withdrawal (unknown) records the declared estimate and preserves history", async () => {
    read.value = projectionOf(UUID_A, {
      state: "acquired",
      provenance: "demonstrated",
      revision: 3,
      supportingObservationId: "sup-11111111",
    });
    read.pending = false;
    page.items = [
      observationOf("sup-11111111", {
        provenance: "demonstrated",
        source: {
          kind: "tutor_question",
          runId: UUID_B,
          assessmentRunId: null,
        },
        fromState: "partial",
        outcome: "correct",
        autonomy: "independent",
        toState: "acquired",
        toProvenance: "demonstrated",
        reason: "demonstration_superseded",
        rationale: "Re-demonstrated the technique.",
      }),
    ];
    page.nextAfter = null;
    page.pending = false;
    apiState.correct = async () => ({
      mastery: projectionOf(UUID_A, {
        state: "unknown",
        provenance: null,
        revision: 4,
      }),
      observation: null,
      replayed: false,
    });
    const withdrew = projectionOf(UUID_A, {
      state: "unknown",
      provenance: null,
      revision: 4,
    });
    read.refresh = () => {
      read.refreshCount += 1;
      read.value = withdrew;
    };
    await render();
    await act(async () => {
      (byTestId("correct-unknown") as HTMLButtonElement).click();
    });
    expect(apiState.corrections).toHaveLength(1);
    expect(apiState.corrections[0]!.body["estimate"]).toBe("unknown");
    expect(apiState.corrections[0]!.body["expectedRevision"]).toBe(3);
    await act(async () => {});
    await render();
    // Prior demonstrated evidence is preserved, not deleted, by withdrawal.
    expect(byTestId("observation-history")).not.toBeNull();
    expect(container.textContent).toContain("Re-demonstrated the technique.");
  });

  it("renders the supporting rationale only for a real change, and hints to load older evidence", async () => {
    read.value = projectionOf(UUID_A, {
      supportingObservationId: "sup-change",
    });
    read.pending = false;
    page.items = [
      observationOf("sup-change", {
        fromState: "partial",
        toState: "acquired",
        rationale: "They solved it independently.",
      }),
    ];
    page.nextAfter = null;
    page.pending = false;
    await render();
    expect(byTestId("supporting-rationale")).not.toBeNull();
    expect(container.textContent).toContain("They solved it independently.");

    // A no-change ("confirmed") observation is not supporting evidence.
    read.value = projectionOf(UUID_A, { supportingObservationId: "sup-nop" });
    page.items = [
      observationOf("sup-nop", {
        provenance: "declared",
        fromState: "acquired",
        fromProvenance: "declared",
        toState: "acquired",
        toProvenance: "declared",
        reason: "declaration_confirmed",
      }),
    ];
    page.nextAfter = null;
    await render();
    expect(byTestId("supporting-rationale")).toBeNull();

    // The supporting observation is older than the loaded pages.
    read.value = projectionOf(UUID_A, { supportingObservationId: "sup-old" });
    page.items = [observationOf("sup-other")];
    page.nextAfter = "cursor-1";
    await render();
    expect(byTestId("supporting-rationale")).toBeNull();
    expect(container.textContent).toContain(
      "Load more history to see the observation supporting this estimate.",
    );
  });

  it("R6b: a correction settling after navigating away changes nothing on the skill now shown", async () => {
    read.value = projectionOf(UUID_A);
    read.pending = false;
    const { promise: aCorrection, resolve: settle } = deferred<unknown>();
    apiState.correct = () => aCorrection;
    await render(UUID_A);
    await act(async () => {
      (byTestId("correct-acquired") as HTMLButtonElement).click();
    });
    expect(apiState.corrections).toHaveLength(1);
    expect(apiState.corrections[0]!.id).toBe(UUID_A);

    // Navigate to B while A's correction is still in flight.
    read.value = projectionOf(UUID_B, { state: "partial" });
    read.pending = false;
    await render(UUID_B);
    await typeNote("note typed on B");
    // B's own correction surface is live (A's in-flight does not disable it).
    expect((byTestId("correct-partial") as HTMLButtonElement).disabled).toBe(
      false,
    );

    read.refreshCount = 0;
    page.refreshCount = 0;
    await act(async () => {
      settle({
        mastery: projectionOf(UUID_A, { revision: 8 }),
        observation: null,
        replayed: false,
      });
    });
    // Nothing about B changed: no note clobber, no re-read, no error.
    expect(noteInput().value).toBe("note typed on B");
    expect(read.refreshCount).toBe(0);
    expect(page.refreshCount).toBe(0);
    expect((byTestId("correct-partial") as HTMLButtonElement).disabled).toBe(
      false,
    );
    expect(container.textContent).not.toContain(
      "Failed to record the correction",
    );
  });

  it("R6b: a correction failing after navigating away never surfaces its error", async () => {
    read.value = projectionOf(UUID_A);
    read.pending = false;
    const { promise: failing, reject } = deferred<unknown>();
    apiState.correct = () => failing;
    await render(UUID_A);
    await act(async () => {
      (byTestId("correct-acquired") as HTMLButtonElement).click();
    });
    read.value = projectionOf(UUID_B, { state: "partial" });
    read.pending = false;
    await render(UUID_B);
    await act(async () => {
      reject(new Error("correction lost"));
    });
    expect(container.textContent).not.toContain("correction lost");
    expect((byTestId("correct-partial") as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it("an ambiguous op survives A→B→A, is never auto-submitted, and retries the same key", async () => {
    read.value = projectionOf(UUID_A);
    read.pending = false;
    apiState.correct = async () => {
      throw { status: 0, name: "ApiError", message: "Network error" };
    };
    await render(UUID_A);
    await act(async () => {
      (byTestId("correct-acquired") as HTMLButtonElement).click();
    });
    await act(async () => {});
    expect(byTestId("correction-ambiguous")).not.toBeNull();
    const key = apiState.corrections[0]!.body["idempotencyKey"];

    // Depart to B: A cannot render its ambiguous retry on top of B.
    read.value = projectionOf(UUID_B, { state: "partial" });
    read.pending = false;
    await render(UUID_B);
    expect(byTestId("correction-ambiguous")).toBeNull();
    expect(byTestId("correction-retry")).toBeNull();
    expect((byTestId("correct-acquired") as HTMLButtonElement).disabled).toBe(
      false,
    );

    // Return to A: the ambiguous op is restored from the journal, not resubmitted.
    read.value = projectionOf(UUID_A);
    read.pending = false;
    await render(UUID_A);
    expect(byTestId("correction-ambiguous")).not.toBeNull();
    expect(apiState.corrections).toHaveLength(1);

    const { promise: retryActive, resolve: resolveRetry } = deferred<unknown>();
    apiState.correct = () => retryActive;
    await act(async () => {
      (byTestId("correction-retry") as HTMLButtonElement).click();
    });
    expect(apiState.corrections).toHaveLength(2);
    expect(apiState.corrections[1]!.body["idempotencyKey"]).toBe(key);
    expect(apiState.corrections[1]!.id).toBe(UUID_A);
    await act(async () => {
      resolveRetry({
        mastery: projectionOf(UUID_A, { revision: 8 }),
        observation: null,
        replayed: true,
      });
    });
  });

  it("fences an outstanding correction across A → B → A without discarding its key", async () => {
    read.pending = false;
    read.value = projectionOf(UUID_A);
    const original = deferred<unknown>();
    apiState.correct = () => original.promise;
    await render();
    await act(async () => {
      (byTestId("correct-acquired") as HTMLButtonElement).click();
    });
    read.value = projectionOf(UUID_B);
    await render(UUID_B);
    read.value = projectionOf(UUID_A);
    await render();
    expect((byTestId("correct-acquired") as HTMLButtonElement).disabled).toBe(
      true,
    );
    await act(async () => {
      original.resolve({
        mastery: projectionOf(UUID_A, { revision: 8 }),
        observation: null,
        replayed: false,
      });
    });
    expect(read.refreshCount).toBe(0);
    expect(page.refreshCount).toBe(0);
    await act(async () => {
      (byTestId("correction-retry") as HTMLButtonElement).click();
    });
    expect(apiState.corrections).toHaveLength(2);
    expect(apiState.corrections[1]).toEqual(apiState.corrections[0]);
    expect(read.refreshCount).toBe(1);
    expect(page.refreshCount).toBe(1);
  });

  it("keeps a provenance-only change inspectable as support", async () => {
    read.value = projectionOf(UUID_A, {
      state: "partial",
      provenance: "demonstrated",
      supportingObservationId: "rebased",
    });
    read.pending = false;
    page.items = [
      observationOf("rebased", {
        fromState: "partial",
        fromProvenance: "inferred",
        toState: "partial",
        toProvenance: "demonstrated",
        provenance: "demonstrated",
        reason: "assisted_rebased",
        rationale: "Showed part of the technique independently.",
      }),
    ];
    await render();
    expect(byTestId("supporting-rationale")?.textContent).toBe(
      "Showed part of the technique independently.",
    );
  });

  it("an ambiguous op never leaks across a logout / account-switch session", async () => {
    read.value = projectionOf(UUID_A);
    read.pending = false;
    apiState.correct = async () => {
      throw { status: 0, name: "ApiError", message: "Network error" };
    };
    await render(UUID_A);
    await act(async () => {
      (byTestId("correct-acquired") as HTMLButtonElement).click();
    });
    await act(async () => {});
    expect(byTestId("correction-ambiguous")).not.toBeNull();

    // A new sign-in after the App unmounts (logout) gets a different
    // in-memory session identity: the journaled op must not come back.
    act(() => root.unmount());
    container.remove();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    authState.sessionEpoch += 1000;
    await render(UUID_A);
    expect(byTestId("correction-ambiguous")).toBeNull();
    expect(byTestId("correction-retry")).toBeNull();
    expect(apiState.corrections).toHaveLength(1);
    // The fresh session can dispatch a brand-new correction.
    apiState.correct = async () => ({
      mastery: projectionOf(UUID_A, { state: "partial", revision: 8 }),
      observation: null,
      replayed: false,
    });
    await act(async () => {
      (byTestId("correct-partial") as HTMLButtonElement).click();
    });
    expect(apiState.corrections).toHaveLength(2);
    expect(apiState.corrections[1]!.body["idempotencyKey"]).not.toBe(
      apiState.corrections[0]!.body["idempotencyKey"],
    );
  });

  it("a sparse owned skill still shows a correction surface (unknown/null, revision 0)", async () => {
    read.value = missingProj(UUID_A);
    read.pending = false;
    await render();
    // unknown carries null provenance — no provenance suffix renders.
    expect(byTestId("mastery-mark")!.textContent).toBe("unknown");
    expect((byTestId("correct-unknown") as HTMLButtonElement).disabled).toBe(
      false,
    );
  });
});
