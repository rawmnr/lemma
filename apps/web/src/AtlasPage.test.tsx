// @vitest-environment jsdom
/**
 * P2.0-F2b SkillMastery regression migration (formerly P2.0-E skill
 * correction fencing in AtlasPage). The correction/evidence surface moved
 * into `pages/atlas/SkillMastery.tsx`, so these tests drive SkillMastery
 * directly with the shared `./data`/`./ui` helpers mocked at their
 * contracts. Every meaningful behaviour from the P2.0-E suite is retained
 * and extended, on top of the fixed correction UX (Edit estimate form,
 * separate withdrawal confirmation) and the progressively disclosed
 * evidence history:
 *
 *  - corrections are bound to the loaded projection's skillId AND a frozen
 *    expected revision captured when the form opens; a coordinated refresh
 *    that changes the projection while editing discards the draft and
 *    requires a fresh explicit choice (Save/Withdrawal still send the
 *    frozen revision, so a stale act receives STALE_REVISION, never a
 *    silent rebase);
 *  - a correction completing/failing after navigating away or after the
 *    session is invalidated changes nothing on the skill now shown (no
 *    note clobber, no re-read, no error);
 *  - synchronous duplicate latch, ambiguous retry with the identical frozen
 *    payload/key (owner+session journal, restored on remount, never
 *    auto-submitted, never leaked across logout/account switch), stale
 *    revision revalidate-and-choose-again, evidence history, and the
 *    authoritative re-read instead of trusting the mutation receipt (a
 *    success message only appears once the re-read reflects the revision);
 *  - the correction transport bounds the response head and body; timeout
 *    is unconfirmed even if a status line has arrived;
 *  - the supporting observation appears once on the page, with explicit
 *    bounded continuation when it has not yet been loaded; history is
 *    progressively disclosed and distinguishes declarations, withdrawals,
 *    tutor observations and inference, deriving changes strictly from the
 *    recorded from/to state and provenance (no invented transitions).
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
  continuing: false,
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
  identityConfirmed: true,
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
    continuing: page.continuing,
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
  SectionReturn: () => null,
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
  page.continuing = false;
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

function editButton(): HTMLButtonElement | null {
  return byTestId("correction-edit") as HTMLButtonElement | null;
}

function estimateSelect(): HTMLSelectElement {
  return container.querySelector(
    'select[aria-label="Estimate"]',
  ) as HTMLSelectElement;
}

function noteInput(): HTMLTextAreaElement {
  return container.querySelector(
    'textarea[aria-label="Correction note"]',
  ) as HTMLTextAreaElement;
}

async function openEditor() {
  await act(async () => {
    editButton()!.click();
  });
}

async function selectEstimate(value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLSelectElement.prototype,
      "value",
    )!.set!;
    setter.call(estimateSelect(), value);
    estimateSelect().dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function typeNote(value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      "value",
    )!.set!;
    setter.call(noteInput(), value);
    noteInput().dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function saveEstimate(state: string, note?: string) {
  await openEditor();
  if (note !== undefined) await typeNote(note);
  await selectEstimate(state);
  await act(async () => {
    (byTestId("correction-save") as HTMLButtonElement).click();
  });
}

async function openHistory() {
  await act(async () => {
    (byTestId("observation-history-toggle") as HTMLButtonElement).click();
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
    expect(editButton()!.disabled).toBe(false);

    await saveEstimate("not_acquired");
    expect(apiState.corrections).toHaveLength(1);
    expect(apiState.corrections[0]!.id).toBe(UUID_A);
    const body = apiState.corrections[0]!.body;
    expect(body["expectedRevision"]).toBe(7);
    expect(body["estimate"]).toBe("not_acquired");

    await act(async () => {});
    // Success re-read both the projection and the history independently.
    expect(read.refreshCount).toBe(1);
    expect(page.refreshCount).toBe(1);
    // The success message is released only after the authoritative re-read
    // reflects the mutation (partial, revision 9), never by the receipt.
    expect(container.textContent).toContain("Correction recorded.");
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
    expect(editButton()!.disabled).toBe(true);

    // A late response for A arrives while B is current; it must not authorize
    // a correction even with A and B sharing revision 7.
    read.value = projectionOf(UUID_A, { state: "partial", revision: 7 });
    read.pending = false;
    await render(UUID_B);
    expect(editButton()!.disabled).toBe(true);
    await act(async () => {
      editButton()!.click();
    });
    expect(apiState.corrections).toHaveLength(0);

    // B resolves with the SAME revision 7: identity, not revision, provides
    // the fence.
    read.value = projectionOf(UUID_B, { state: "not_acquired", revision: 7 });
    read.pending = false;
    await render(UUID_B);
    expect(editButton()!.disabled).toBe(false);
    await saveEstimate("partial");
    expect(apiState.corrections).toHaveLength(1);
    expect(apiState.corrections[0]!.id).toBe(UUID_B);
    expect(apiState.corrections[0]!.body["expectedRevision"]).toBe(7);
    expect(apiState.corrections[0]!.body["estimate"]).toBe("partial");
  });

  it("synchronous duplicate latch: a double click on Save never submits twice", async () => {
    read.value = projectionOf(UUID_A);
    read.pending = false;
    const { promise: correction, resolve: settle } = deferred<unknown>();
    apiState.correct = () => correction;
    await render();
    await openEditor();
    await selectEstimate("acquired");
    const save = byTestId("correction-save") as HTMLButtonElement;
    await act(async () => {
      save.click();
      save.click();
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
      throw new ApiError(
        0,
        "Correction acknowledgement timed out.",
        "REQUEST_TIMEOUT",
      );
    };
    await render();
    await saveEstimate("acquired", "note one");
    expect(apiState.corrections).toHaveLength(1);
    const first = apiState.corrections[0]!.body;
    expect(byTestId("correction-ambiguous")).not.toBeNull();
    expect(byTestId("correction-retry")).not.toBeNull();
    // The editor stays closed while an in-doubt op is pending.
    expect(editButton()!.disabled).toBe(true);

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
    expect(editButton()!.disabled).toBe(false);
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
    await saveEstimate("acquired");
    expect(read.refreshCount).toBe(1);
    expect(container.textContent).toContain("choose again");

    // The editor is closed; the learner must open it and pick again.
    await render();
    apiState.correct = async () => ({
      mastery: projectionOf(UUID_A, { state: "partial", revision: 10 }),
      observation: null,
      replayed: false,
    });
    revalidated = projectionOf(UUID_A, { state: "partial", revision: 9 });
    await saveEstimate("partial");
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
    await openEditor();
    await act(async () => {
      (byTestId("correction-withdraw") as HTMLButtonElement).click();
    });
    expect(byTestId("withdrawal-confirmation")).not.toBeNull();
    await act(async () => {
      (byTestId("correction-confirm-withdraw") as HTMLButtonElement).click();
    });
    expect(apiState.corrections).toHaveLength(1);
    expect(apiState.corrections[0]!.body["estimate"]).toBe("unknown");
    expect(apiState.corrections[0]!.body["expectedRevision"]).toBe(3);
    await act(async () => {});
    expect(container.textContent).toContain(
      "Estimate withdrawn. Evidence remains in the history.",
    );
    await render();
    // Prior demonstrated evidence is preserved, not deleted, by withdrawal.
    await openHistory();
    expect(byTestId("observation-history")).not.toBeNull();
    expect(container.textContent).toContain("Re-demonstrated the technique.");
  });

  it("renders the supporting rationale only for a real change, and reveals older supporting evidence on demand", async () => {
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

    // A no-change ("confirmed") observation is not supporting evidence and
    // needs no further disclosure: it is already loaded.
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
    expect(byTestId("reveal-supporting")).toBeNull();

    // The supporting observation is older than the loaded pages: each
    // explicit continuation may fetch only one more page.
    read.value = projectionOf(UUID_A, { supportingObservationId: "sup-old" });
    page.items = [observationOf("sup-other")];
    page.nextAfter = "cursor-1";
    await render();
    expect(byTestId("supporting-rationale")).toBeNull();
    const reveal = byTestId("reveal-supporting") as HTMLButtonElement;
    expect(reveal).not.toBeNull();
    await act(async () => {
      reveal.click();
    });
    // The disclosure opens and one bounded continuation page is requested.
    expect(
      byTestId("observation-history-toggle")!.getAttribute("aria-expanded"),
    ).toBe("true");
    expect(page.moreCount).toBe(1);
    page.nextAfter = "cursor-2";
    await render();
    expect(page.moreCount).toBe(1);
    await act(async () => reveal.click());
    expect(page.moreCount).toBe(2);
    page.items = [
      observationOf("sup-other"),
      observationOf("sup-old", {
        fromState: "partial",
        toState: "acquired",
        rationale: "Revealed by continuation.",
      }),
    ];
    page.nextAfter = null;
    await render();
    expect(byTestId("supporting-rationale")?.textContent).toBe(
      "Revealed by continuation.",
    );
    expect(byTestId("reveal-supporting")).toBeNull();
  });

  it("discloses observations without implying that each changed the estimate", async () => {
    const learnerSource = {
      kind: "learner_declaration",
      runId: null,
      assessmentRunId: null,
    } as const;
    read.value = projectionOf(UUID_A);
    read.pending = false;
    page.pending = false;
    page.items = [
      observationOf("withdrawal", {
        source: learnerSource,
        fromState: "acquired",
        fromProvenance: "declared",
        toState: "unknown",
        toProvenance: null,
      }),
      observationOf("declaration", {
        source: learnerSource,
        fromState: "acquired",
        fromProvenance: "demonstrated",
        toState: "acquired",
        toProvenance: "declared",
      }),
      observationOf("tutor", {
        source: {
          kind: "tutor_question",
          runId: UUID_B,
          assessmentRunId: null,
        },
        outcome: "correct",
        autonomy: "independent",
        fromState: "acquired",
        fromProvenance: "demonstrated",
        toState: "acquired",
        toProvenance: "demonstrated",
      }),
    ];
    await render();
    expect(byTestId("observation-history")).toBeNull();
    await openHistory();
    const [withdrawal, declaration, tutor] = byTestId(
      "observation-history",
    )!.querySelectorAll("li");
    expect(withdrawal!.textContent).toContain("Estimate withdrawn");
    expect(withdrawal!.textContent).toContain(
      "Estimate changed: acquired:declared → unknown",
    );
    expect(declaration!.textContent).toContain("Learner declaration");
    expect(declaration!.textContent).toContain(
      "Provenance updated: acquired:declared",
    );
    expect(tutor!.textContent).toContain("Tutor observation");
    expect(tutor!.textContent).not.toMatch(
      /Estimate changed|Provenance updated/,
    );
    expect(page.moreCount).toBe(0);
  });

  it("R6b: a correction settling after navigating away changes nothing on the skill now shown", async () => {
    read.value = projectionOf(UUID_A);
    read.pending = false;
    const { promise: aCorrection, resolve: settle } = deferred<unknown>();
    apiState.correct = () => aCorrection;
    await render(UUID_A);
    await saveEstimate("acquired");
    expect(apiState.corrections).toHaveLength(1);
    expect(apiState.corrections[0]!.id).toBe(UUID_A);

    // Navigate to B while A's correction is still in flight.
    read.value = projectionOf(UUID_B, { state: "partial" });
    read.pending = false;
    await render(UUID_B);
    await openEditor();
    await typeNote("note typed on B");
    await selectEstimate("partial");
    // B's own correction surface is live (A's in-flight does not disable it).
    expect((byTestId("correction-save") as HTMLButtonElement).disabled).toBe(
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
    await saveEstimate("acquired");
    read.value = projectionOf(UUID_B, { state: "partial" });
    read.pending = false;
    await render(UUID_B);
    await act(async () => {
      reject(new Error("correction lost"));
    });
    expect(container.textContent).not.toContain("correction lost");
    await openEditor();
    await selectEstimate("partial");
    expect((byTestId("correction-save") as HTMLButtonElement).disabled).toBe(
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
    await saveEstimate("acquired");
    expect(byTestId("correction-ambiguous")).not.toBeNull();
    const key = apiState.corrections[0]!.body["idempotencyKey"];

    // Depart to B: A cannot render its ambiguous retry on top of B.
    read.value = projectionOf(UUID_B, { state: "partial" });
    read.pending = false;
    await render(UUID_B);
    expect(byTestId("correction-ambiguous")).toBeNull();
    expect(byTestId("correction-retry")).toBeNull();
    expect(editButton()!.disabled).toBe(false);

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
    await saveEstimate("acquired");
    read.value = projectionOf(UUID_B);
    await render(UUID_B);
    read.value = projectionOf(UUID_A);
    await render();
    expect(editButton()!.disabled).toBe(true);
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
    await saveEstimate("acquired");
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
    await saveEstimate("partial");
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
    expect(editButton()!.disabled).toBe(false);
    // There is no estimate to withdraw.
    await openEditor();
    expect(byTestId("correction-withdraw")).toBeNull();
    await selectEstimate("not_acquired");
    await act(async () => {
      (byTestId("correction-save") as HTMLButtonElement).click();
    });
    expect(apiState.corrections).toHaveLength(1);
    expect(apiState.corrections[0]!.body["expectedRevision"]).toBe(0);
    expect(apiState.corrections[0]!.body["estimate"]).toBe("not_acquired");
  });

  it("selecting an estimate and cancelling the editor never writes", async () => {
    read.value = projectionOf(UUID_A);
    read.pending = false;
    await render();
    await openEditor();
    await selectEstimate("partial");
    await typeNote("Draft to discard");
    await act(async () => {
      (byTestId("correction-cancel") as HTMLButtonElement).click();
    });
    expect(apiState.corrections).toHaveLength(0);
    expect(byTestId("correction-ambiguous")).toBeNull();
    // Reopening starts from a blank selection: no stale draft survives.
    expect(editButton()!.disabled).toBe(false);
    await openEditor();
    expect(estimateSelect().value).toBe("");
    expect(noteInput().value).toBe("");
  });

  it("cancelling a withdrawal confirmation never writes", async () => {
    read.value = projectionOf(UUID_A, { state: "acquired", revision: 3 });
    read.pending = false;
    await render();
    await openEditor();
    await act(async () => {
      (byTestId("correction-withdraw") as HTMLButtonElement).click();
    });
    expect(byTestId("withdrawal-confirmation")).not.toBeNull();
    await act(async () => {
      (byTestId("correction-withdraw-cancel") as HTMLButtonElement).click();
    });
    expect(apiState.corrections).toHaveLength(0);
    // Back to the editor, with the withdrawal action available again.
    expect(byTestId("withdrawal-confirmation")).toBeNull();
    expect(byTestId("correction-withdraw")).not.toBeNull();
  });

  it("a delayed acknowledgement stays latched until the authoritative reread confirms it", async () => {
    read.value = projectionOf(UUID_A, { state: "partial", revision: 7 });
    read.pending = false;
    const { promise, resolve } = deferred<unknown>();
    apiState.correct = () => promise;
    read.refresh = () => {
      read.refreshCount += 1;
      read.value = projectionOf(UUID_A, {
        state: "acquired",
        provenance: "declared",
        revision: 8,
      });
    };
    await render();
    await saveEstimate("acquired");
    expect(apiState.corrections).toHaveLength(1);
    // While the acknowledgement is delayed the operation is latched: the
    // editor stays closed, the buttons stay disabled, and no success or
    // error claim is made.
    expect(container.textContent).toContain("Saving correction…");
    expect(editButton()!.disabled).toBe(true);
    expect(container.textContent).not.toContain("Correction recorded.");
    expect(byTestId("correction-ambiguous")).toBeNull();
    await act(async () => {
      resolve({
        mastery: projectionOf(UUID_A, { state: "acquired", revision: 8 }),
        observation: null,
        replayed: false,
      });
    });
    expect(read.refreshCount).toBe(1);
    expect(container.textContent).toContain("Correction recorded.");
    await render();
    expect(byTestId("mastery-mark")!.textContent).toBe("acquired:declared");
  });

  it("a correction settling after the session is invalidated changes nothing", async () => {
    read.value = projectionOf(UUID_A);
    read.pending = false;
    const { promise, resolve } = deferred<unknown>();
    apiState.correct = () => promise;
    await render();
    await saveEstimate("acquired");
    expect(apiState.corrections).toHaveLength(1);
    // The app remounts the journal for a new epoch, even on the same skill.
    authState.sessionEpoch += 1;
    await render();
    await act(async () => {
      resolve({
        mastery: projectionOf(UUID_A, { revision: 8 }),
        observation: null,
        replayed: false,
      });
    });
    // No success claim, no reread, no stale message: nothing of the old
    // session leaks into the new one.
    expect(read.refreshCount).toBe(0);
    expect(page.refreshCount).toBe(0);
    expect(container.textContent).not.toContain("Correction recorded.");
    expect(container.textContent).not.toContain("Saving correction…");
  });

  it("a coordinated refresh that changes the revision while editing requires a fresh choice", async () => {
    read.value = projectionOf(UUID_A, { state: "partial", revision: 7 });
    read.pending = false;
    await render();
    await openEditor();
    await selectEstimate("acquired");
    // Refresh page re-reads the projection while the form is open: the
    // revision moves on, so the draft must not silently rebase onto it.
    read.value = projectionOf(UUID_A, {
      state: "acquired",
      provenance: "declared",
      revision: 8,
    });
    await render();
    expect(estimateSelect().value).toBe("");
    expect(container.textContent).toContain(
      "The estimate changed while you were editing. Review it, then choose again.",
    );
    expect((byTestId("correction-save") as HTMLButtonElement).disabled).toBe(
      true,
    );
    // A fresh explicit choice binds to the new revision.
    await selectEstimate("acquired");
    await act(async () => {
      (byTestId("correction-save") as HTMLButtonElement).click();
    });
    expect(apiState.corrections).toHaveLength(1);
    expect(apiState.corrections[0]!.body["expectedRevision"]).toBe(8);
    expect(apiState.corrections[0]!.body["estimate"]).toBe("acquired");
  });
});

describe("correction request deadline", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([null, 200, 409])(
    "stops waiting at 15s even when response status is %s",
    async (status) => {
      const { masteryApi } =
        await vi.importActual<typeof import("./api")>("./api");
      const head = deferred<Response>();
      const body = deferred<unknown>();
      const fetch = vi.fn<typeof globalThis.fetch>(() => head.promise);
      vi.stubGlobal("fetch", fetch);

      const request = masteryApi.correct(UUID_A, {
        estimate: "partial",
        expectedRevision: 7,
        idempotencyKey: UUID_B,
      });
      const unconfirmed = expect(request).rejects.toMatchObject({
        status: 0,
        code: "REQUEST_TIMEOUT",
      });
      if (status !== null) {
        head.resolve({
          ok: status === 200,
          status,
          json: () => body.promise,
        } as Response);
      }
      await vi.advanceTimersByTimeAsync(15_000);
      await unconfirmed;
      expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);

      if (status === null)
        head.resolve(
          Response.json({
            mastery: projectionOf(UUID_A, {
              state: "partial",
              provenance: "declared",
              revision: 8,
            }),
            observation: null,
            replayed: false,
          }),
        );
      else body.resolve({ error: "STALE_REVISION" });
    },
  );
});
