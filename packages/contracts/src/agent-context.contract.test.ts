import { describe, expect, it } from "vitest";
import {
  PERSONAL_CONTEXT_BINDING_VERSION,
  personalContextBindingSchema,
  personalContextOfRequest,
} from "./agent-context.js";

/**
 * P2.0-D1 contract tests for the admitted-context binding: the schema
 * accepts exactly revision identities (persisted or hash-identified
 * revision-0 defaults), carries no content, and rejects anything else.
 */

const HASH = "a".repeat(64);

describe("personalContextBindingSchema (P2.0-D1)", () => {
  it("accepts persisted revision refs and revision-0 default refs", () => {
    const parsed = personalContextBindingSchema.parse({
      version: PERSONAL_CONTEXT_BINDING_VERSION,
      user: { revision: 4 },
      soul: { revision: 0, defaultSha256: HASH },
    });
    expect(parsed.user).toEqual({ revision: 4 });
    expect(parsed.soul).toEqual({ revision: 0, defaultSha256: HASH });
  });

  it("rejects revision 0 without a valid SHA-256 default identity", () => {
    expect(
      personalContextBindingSchema.safeParse({
        version: PERSONAL_CONTEXT_BINDING_VERSION,
        user: { revision: 0 },
        soul: { revision: 1 },
      }).success,
    ).toBe(false);
    expect(
      personalContextBindingSchema.safeParse({
        version: PERSONAL_CONTEXT_BINDING_VERSION,
        user: { revision: 0, defaultSha256: "not-a-hash" },
        soul: { revision: 1 },
      }).success,
    ).toBe(false);
  });

  it("rejects out-of-range revisions and unknown versions", () => {
    expect(
      personalContextBindingSchema.safeParse({
        version: PERSONAL_CONTEXT_BINDING_VERSION,
        user: { revision: 0, defaultSha256: HASH },
        soul: { revision: 2_147_483_648 },
      }).success,
    ).toBe(false);
    expect(
      personalContextBindingSchema.safeParse({
        version: 2,
        user: { revision: 1 },
        soul: { revision: 1 },
      }).success,
    ).toBe(false);
  });

  it("rejects extra fields (no content or owner fields can ride along)", () => {
    expect(
      personalContextBindingSchema.safeParse({
        version: PERSONAL_CONTEXT_BINDING_VERSION,
        user: { revision: 1 },
        soul: { revision: 1 },
        content: "# USER.md\nsecret",
      }).success,
    ).toBe(false);
    expect(
      personalContextBindingSchema.safeParse({
        version: PERSONAL_CONTEXT_BINDING_VERSION,
        user: { revision: 1, content: "x" },
        soul: { revision: 1 },
      }).success,
    ).toBe(false);
  });

  it("personalContextOfRequest extracts only valid bindings and ignores the rest", () => {
    expect(personalContextOfRequest(null)).toBeNull();
    expect(personalContextOfRequest({ idempotencyKey: "x" })).toBeNull();
    expect(
      personalContextOfRequest({ personalContext: { version: 99 } }),
    ).toBeNull();
    const binding = {
      version: PERSONAL_CONTEXT_BINDING_VERSION,
      user: { revision: 2 },
      soul: { revision: 0, defaultSha256: HASH },
    };
    expect(personalContextOfRequest({ personalContext: binding })).toEqual(
      binding,
    );
  });
});
