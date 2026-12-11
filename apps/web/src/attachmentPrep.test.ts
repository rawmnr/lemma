import { describe, expect, it } from "vitest";
import {
  canSubmit,
  fencePageKey,
  prepReducer,
  readyAttachment,
  selectionScope,
  type PrepState,
} from "./attachmentPrep";
import type { SelectionSnapshotMsg } from "./inkBridge";
import type { CropResult } from "./selectionCrop";
import type { InkSelectionSnapshot } from "@lemma/contracts";

const pageKey = {
  documentId: "doc-1",
  revisionId: "rev-1",
  layoutId: "layout-1",
  pageId: "page-1",
};

function snapshot(strokeIds: string[], page = pageKey): SelectionSnapshotMsg {
  return {
    pageKey: page,
    blocks: ["block-1"],
    strokes: strokeIds.map((id, order) => ({
      id,
      tool: "pen" as const,
      order,
      samples: [
        [0.1, 0.2, 0, 0.5],
        [0.3, 0.4, 9, null],
      ],
    })),
  };
}

const signed = { signature: "s".repeat(64) } as unknown as InkSelectionSnapshot;
const crop = {
  dataBase64: "AA==",
  width: 8,
  height: 8,
  sha256: "c".repeat(64),
} as CropResult;

describe("prepReducer lifecycle", () => {
  it("goes none -> preparing -> ready and ignores stale completions", () => {
    let state: PrepState = { status: "none" };
    state = prepReducer(state, { type: "begin", scope: "A" });
    expect(state).toEqual({ status: "preparing", scope: "A" });
    // A completion for a different (stale) scope must not land.
    state = prepReducer(state, {
      type: "succeeded",
      scope: "B",
      snapshot: signed,
      crop,
    });
    expect(state).toEqual({ status: "preparing", scope: "A" });
    state = prepReducer(state, {
      type: "succeeded",
      scope: "A",
      snapshot: signed,
      crop,
    });
    expect(state.status).toBe("ready");
  });

  it("selection replacement: a new begin invalidates the in-flight run", () => {
    let state: PrepState = prepReducer(
      { status: "none" },
      { type: "begin", scope: "A" },
    );
    state = prepReducer(state, { type: "begin", scope: "B" });
    // Delayed crop generation for scope A arrives late and is dropped.
    state = prepReducer(state, {
      type: "succeeded",
      scope: "A",
      snapshot: signed,
      crop,
    });
    expect(state).toEqual({ status: "preparing", scope: "B" });
    state = prepReducer(state, {
      type: "succeeded",
      scope: "B",
      snapshot: signed,
      crop,
    });
    expect(state.status).toBe("ready");
  });

  it("failed rendering or signing lands as failed only for the live scope", () => {
    let state: PrepState = prepReducer(
      { status: "none" },
      { type: "begin", scope: "A" },
    );
    state = prepReducer(state, { type: "failed", scope: "B", error: "x" });
    expect(state.status).toBe("preparing");
    state = prepReducer(state, {
      type: "failed",
      scope: "A",
      error: "crop failed",
    });
    expect(state).toEqual({
      status: "failed",
      scope: "A",
      error: "crop failed",
    });
    // Retry: a fresh begin after failure works again.
    state = prepReducer(state, { type: "begin", scope: "A" });
    state = prepReducer(state, {
      type: "succeeded",
      scope: "A",
      snapshot: signed,
      crop,
    });
    expect(state.status).toBe("ready");
  });
});

describe("readyAttachment — the single synchronous effective ready state", () => {
  const readyA: PrepState = {
    status: "ready",
    scope: "A",
    snapshot: signed,
    crop,
  };
  it("returns the ready prep only when displayed, ready and scope-matched", () => {
    expect(readyAttachment(readyA, true, "A")).toEqual(readyA);
  });
  it("is null after removal even while prep is still ready (no effect needed)", () => {
    // Ready selection A, then the learner removes it: inkDisplayed=false must
    // synchronously drop the ready payload.
    expect(readyAttachment(readyA, false, "A")).toBeNull();
  });
  it("is null when the selection was replaced (prep scope A, current scope B)", () => {
    expect(readyAttachment(readyA, true, "B")).toBeNull();
  });
  it("is null on page invalidation (no snapshot => no scope) while prep is still ready", () => {
    expect(readyAttachment(readyA, false, null)).toBeNull();
    expect(readyAttachment(readyA, true, null)).toBeNull();
  });
  it("is null while preparing or failed, even for the matching scope", () => {
    expect(
      readyAttachment({ status: "preparing", scope: "A" }, true, "A"),
    ).toBeNull();
    expect(
      readyAttachment(
        { status: "failed", scope: "A", error: "crop failed" },
        true,
        "A",
      ),
    ).toBeNull();
    expect(readyAttachment({ status: "none" }, true, "A")).toBeNull();
  });
});

describe("canSubmit gating (atomic preparation)", () => {
  it("blocks submission while handwriting is displayed but still preparing", () => {
    // Early submission with a typed question must not send text-only while
    // the ink chip is shown.
    expect(
      canSubmit({ status: "preparing", scope: "A" }, true, "A", "my question"),
    ).toBe(false);
  });
  it("blocks submission after a failed preparation until retry/remove", () => {
    expect(
      canSubmit(
        { status: "failed", scope: "A", error: "crop failed" },
        true,
        "A",
        "q",
      ),
    ).toBe(false);
  });
  it("blocks a stale ready prep whose scope no longer matches the selection", () => {
    const readyA: PrepState = {
      status: "ready",
      scope: "A",
      snapshot: signed,
      crop,
    };
    // Ready A then replaced by B: before any effect resets prep, submission
    // for scope B must not be allowed on A's ready state.
    expect(canSubmit(readyA, true, "B", "q")).toBe(false);
    // Ready A then removed: inkDisplayed=false falls back to text-only rules.
    expect(canSubmit(readyA, false, "A", "q")).toBe(true);
    expect(canSubmit(readyA, false, "A", "  ")).toBe(false);
  });
  it("allows submission only when preparation is ready for the current scope", () => {
    const ready: PrepState = {
      status: "ready",
      scope: "A",
      snapshot: signed,
      crop,
    };
    expect(canSubmit(ready, true, "A", "")).toBe(true); // ink-only submit
    expect(canSubmit(ready, true, "A", "q")).toBe(true);
  });
  it("keeps plain text-only submission without any displayed attachment", () => {
    expect(canSubmit({ status: "none" }, false, null, "q")).toBe(true);
    expect(canSubmit({ status: "none" }, false, null, "  ")).toBe(false);
    // Page invalidation while a previous prep is ready: no snapshot means
    // text-only rules apply, and the stale ready prep must not leak in.
    const readyA: PrepState = {
      status: "ready",
      scope: "A",
      snapshot: signed,
      crop,
    };
    expect(canSubmit(readyA, false, null, "q")).toBe(true);
  });
});

describe("selectionScope", () => {
  it("binds the full PageKey and stroke identities", () => {
    const a = selectionScope(snapshot(["s1", "s2"]));
    const b = selectionScope(snapshot(["s2", "s1"]));
    expect(a).toBe(b); // order-independent
    expect(a).not.toBe(selectionScope(snapshot(["s1"])));
    expect(a).not.toBe(
      selectionScope(snapshot(["s1", "s2"], { ...pageKey, pageId: "page-2" })),
    );
    expect(a).not.toBe(
      selectionScope(
        snapshot(["s1", "s2"], { ...pageKey, layoutId: "layout-2" }),
      ),
    );
  });
});

describe("fencePageKey", () => {
  const expected = {
    documentId: "doc-1",
    revisionId: "rev-1",
    layoutId: "layout-1",
    pageId: "page-1",
  };
  it("accepts only an exact four-field match", () => {
    expect(fencePageKey(pageKey, expected)).toBe(true);
  });
  it("rejects a late event from another page of the same revision", () => {
    expect(fencePageKey({ ...pageKey, pageId: "page-2" }, expected)).toBe(
      false,
    );
  });
  it("rejects a late event from another layout of the same revision", () => {
    expect(fencePageKey({ ...pageKey, layoutId: "layout-9" }, expected)).toBe(
      false,
    );
  });
  it("rejects when any expected field is unknown", () => {
    expect(fencePageKey(pageKey, { ...expected, pageId: undefined })).toBe(
      false,
    );
  });
});
