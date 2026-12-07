import { describe, expect, it } from "vitest";
import { isCancelable, isTerminal, runStatusKind, runStatusLabel } from "./api";
import type { RunStatus } from "./types";

const ALL_STATUSES: readonly RunStatus[] = [
  "queued",
  "running",
  "succeeded",
  "failed",
  "cancellation_requested",
  "cancelled",
];

const TERMINAL: readonly RunStatus[] = ["succeeded", "failed", "cancelled"];

describe("isTerminal", () => {
  it("flags only succeeded, failed and cancelled as terminal", () => {
    for (const status of ALL_STATUSES) {
      expect(isTerminal(status)).toBe(TERMINAL.includes(status));
    }
  });
});

describe("isCancelable", () => {
  it("allows cancel only while queued or running", () => {
    expect(isCancelable("queued")).toBe(true);
    expect(isCancelable("running")).toBe(true);
    for (const status of TERMINAL) expect(isCancelable(status)).toBe(false);
    expect(isCancelable("cancellation_requested")).toBe(false);
  });
});

describe("runStatusLabel", () => {
  it("labels every status", () => {
    for (const status of ALL_STATUSES) {
      expect(runStatusLabel(status).length).toBeGreaterThan(0);
    }
  });
});

describe("runStatusKind", () => {
  it("buckets statuses into the four visual kinds", () => {
    expect(runStatusKind("queued")).toBe("active");
    expect(runStatusKind("running")).toBe("active");
    expect(runStatusKind("cancellation_requested")).toBe("active");
    expect(runStatusKind("succeeded")).toBe("success");
    expect(runStatusKind("failed")).toBe("failure");
    expect(runStatusKind("cancelled")).toBe("cancelled");
  });
});
