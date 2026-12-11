import { describe, expect, it } from "vitest";

import { guardVerdict } from "./db-skip-guard.js";

describe("DB-skip guard verdict", () => {
  it("fails the run when tests were skipped and TEST_DATABASE_URL is unset, naming the fix", () => {
    const v = guardVerdict(95, false);
    expect(v.fail).toBe(true);
    expect(v.message).toContain("TEST_DATABASE_URL");
    expect(v.message).toContain("test:unit");
    expect(v.message).toContain("95");
  });

  it("passes when no test was skipped", () => {
    expect(guardVerdict(0, false).fail).toBe(false);
  });

  it("passes when TEST_DATABASE_URL is set (CI path), even if something skipped", () => {
    expect(guardVerdict(95, true).fail).toBe(false);
  });
});
