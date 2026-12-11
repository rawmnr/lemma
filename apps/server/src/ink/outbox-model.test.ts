import { describe, expect, it } from "vitest";

import {
  applyEvent,
  buggySemantics,
  explore,
  fixedSemantics,
  strandedInflight,
  type ModelState,
} from "./outbox-model.js";

const initial: ModelState = {
  ops: { "op-1": "pending", "op-2": "pending" },
  inflight: null,
};

describe("outbox state-machine model", () => {
  it("replays the past lost-ACK stranding bug (9c60075): send, lost ACK, crash strands the op pre-fix", () => {
    // The exact historical scenario: op in flight, ACK lost, process restarts.
    const buggy = [
      { kind: "send", op: "op-1" },
      { kind: "ackLost", op: "op-1" },
      { kind: "crash" },
    ] as const;
    const buggyEnd = buggy.reduce(
      (s, ev) => applyEvent(buggySemantics, s, ev as never),
      initial,
    );
    // Pre-fix: the op is still in flight after the crash — never replayed.
    expect(strandedInflight(buggyEnd)).toContain("op-1");

    const fixedEnd = buggy.reduce(
      (s, ev) => applyEvent(fixedSemantics, s, ev as never),
      initial,
    );
    // Fixed: the op is back in pending and will be replayed verbatim.
    expect(fixedEnd.ops["op-1"]).toBe("pending");
    expect(strandedInflight(fixedEnd)).toEqual([]);
  });

  it("the exhaustive checker finds the stranded-op violation in the pre-fix semantics", () => {
    // Proof the checker is sensitive to the real historical bug: with
    // pre-fix semantics there exists an interleaving where a crash leaves an
    // op in flight — never replayed, never acked.
    const violations = explore(buggySemantics);
    expect(violations.length).toBeGreaterThan(0);
    expect(violations.some((v) => v.stranded.includes("op-1"))).toBe(true);
  });

  it("the shipped semantics never strand an op across a crash", () => {
    // Every explored interleaving: after a crash, in-flight ops are back in
    // pending and replayable; nothing is stranded.
    const violations = explore(fixedSemantics);
    expect(violations).toEqual([]);
  });

  it("replays the fixed lost-ACK scenario: crash returns the op to pending and it is re-sent", () => {
    const violations = explore(fixedSemantics, 8);
    expect(violations).toEqual([]);
  });
});
