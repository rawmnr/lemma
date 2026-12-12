import { describe, expect, it } from "vitest";
import {
  PERSONAL_CONTEXT_BINDING_VERSION,
  PERSONAL_CONTEXT_CAPABILITY_BINDING_VERSION,
  PERSONAL_CONTEXT_MUTATION_BINDING_VERSION,
  hasPersonalContextField,
  personalContextBindingSchema,
  personalContextOfRequest,
} from "./agent-context.js";

/**
 * P2.0-D1 contract tests for the admitted-context binding: the schema
 * accepts exactly revision identities (persisted or hash-identified
 * revision-0 defaults) plus the instruction-contract fingerprint, carries
 * no content, and rejects anything else. Presence detection is own-property
 * based and independent of the value, so a present-but-invalid field
 * (null, empty object, primitive, unknown version) can never be mistaken for
 * an absent legacy field.
 */

const HASH = "a".repeat(64);

const validBinding = () => ({
  version: PERSONAL_CONTEXT_BINDING_VERSION,
  instructionsSha256: HASH,
  user: { revision: 4 },
  soul: { revision: 0, defaultSha256: HASH },
});

describe("personalContextBindingSchema (P2.0-D1)", () => {
  it("accepts persisted revision refs, revision-0 default refs and the instruction-contract fingerprint", () => {
    const parsed = personalContextBindingSchema.parse(validBinding());
    expect(parsed.user).toEqual({ revision: 4 });
    expect(parsed.soul).toEqual({ revision: 0, defaultSha256: HASH });
    expect(parsed.instructionsSha256).toBe(HASH);
  });
  it("requires a content-free capability fingerprint only for v3 runs", () => {
    const toolEnabled = {
      ...validBinding(),
      version: PERSONAL_CONTEXT_CAPABILITY_BINDING_VERSION,
      workspaceReadSha256: HASH,
    };
    expect(personalContextBindingSchema.parse(validBinding()).version).toBe(2);
    expect(personalContextBindingSchema.parse(toolEnabled)).toMatchObject({
      version: 3,
      workspaceReadSha256: HASH,
    });
    expect(
      personalContextBindingSchema.safeParse({
        ...toolEnabled,
        workspaceReadSha256: "invalid",
      }).success,
    ).toBe(false);
  });

  it("rejects a binding without the instruction-contract fingerprint", () => {
    const without = validBinding() as Record<string, unknown>;
    delete without["instructionsSha256"];
    expect(personalContextBindingSchema.safeParse(without).success).toBe(false);
    expect(
      personalContextBindingSchema.safeParse({
        ...validBinding(),
        instructionsSha256: "not-a-hash",
      }).success,
    ).toBe(false);
  });

  it("rejects revision 0 without a valid SHA-256 default identity", () => {
    expect(
      personalContextBindingSchema.safeParse({
        ...validBinding(),
        user: { revision: 0 },
      }).success,
    ).toBe(false);
    expect(
      personalContextBindingSchema.safeParse({
        ...validBinding(),
        user: { revision: 0, defaultSha256: "not-a-hash" },
      }).success,
    ).toBe(false);
  });

  it("rejects out-of-range revisions and unknown versions", () => {
    expect(
      personalContextBindingSchema.safeParse({
        ...validBinding(),
        soul: { revision: 2_147_483_648 },
      }).success,
    ).toBe(false);
    expect(
      personalContextBindingSchema.safeParse({
        ...validBinding(),
        version: 1, // a v1 binding (no fingerprint) is unsupported now
      }).success,
    ).toBe(false);
    expect(
      personalContextBindingSchema.safeParse({
        ...validBinding(),
        version: 99,
      }).success,
    ).toBe(false);
  });

  it("rejects extra fields (no content or owner fields can ride along)", () => {
    expect(
      personalContextBindingSchema.safeParse({
        ...validBinding(),
        content: "# USER.md\nsecret",
      }).success,
    ).toBe(false);
    expect(
      personalContextBindingSchema.safeParse({
        ...validBinding(),
        user: { revision: 1, content: "x" },
      }).success,
    ).toBe(false);
  });
});

describe("hasPersonalContextField (P2.0-D1 presence semantics)", () => {
  it("is false only when the own property is absent (legacy pre-D1 request)", () => {
    expect(hasPersonalContextField(null)).toBe(false);
    expect(hasPersonalContextField(undefined)).toBe(false);
    expect(hasPersonalContextField("personalContext")).toBe(false);
    expect(hasPersonalContextField({ idempotencyKey: "x" })).toBe(false);
    expect(
      hasPersonalContextField({ request: { personalContext: HASH } }),
    ).toBe(false); // nested does not count
  });

  it("is true for any present value, including null, empty object and primitives", () => {
    expect(hasPersonalContextField({ personalContext: null })).toBe(true);
    expect(hasPersonalContextField({ personalContext: {} })).toBe(true);
    expect(hasPersonalContextField({ personalContext: "x" })).toBe(true);
    expect(hasPersonalContextField({ personalContext: 0 })).toBe(true);
    expect(hasPersonalContextField({ personalContext: validBinding() })).toBe(
      true,
    );
  });
});

describe("personalContextOfRequest (P2.0-D1 extraction)", () => {
  it("returns null for absent fields and for every present-but-invalid value", () => {
    expect(personalContextOfRequest(null)).toBeNull();
    expect(personalContextOfRequest({ idempotencyKey: "x" })).toBeNull();
    // Present but invalid — callers must fail closed via hasPersonalContextField.
    expect(personalContextOfRequest({ personalContext: null })).toBeNull();
    expect(personalContextOfRequest({ personalContext: {} })).toBeNull();
    expect(personalContextOfRequest({ personalContext: "x" })).toBeNull();
    expect(
      personalContextOfRequest({ personalContext: { version: 99 } }),
    ).toBeNull();
    expect(
      personalContextOfRequest({
        personalContext: { ...validBinding(), version: 1 },
      }),
    ).toBeNull();
  });

  it("returns the parsed binding for a valid v2 binding", () => {
    const binding = validBinding();
    expect(personalContextOfRequest({ personalContext: binding })).toEqual(
      binding,
    );
  });
});

describe("personalContextBindingSchema (P2.0-D3 mutation binding v4)", () => {
  const mutationBinding = () => ({
    ...validBinding(),
    version: PERSONAL_CONTEXT_MUTATION_BINDING_VERSION,
    workspaceReadSha256: HASH,
    workspaceMutationSha256: "cd".repeat(32),
  });

  it("accepts v4 with both capability fingerprints and keeps v3 read-only", () => {
    const parsed = personalContextBindingSchema.parse(mutationBinding());
    expect(parsed.version).toBe(4);
    if (parsed.version === 4) {
      expect(parsed.workspaceMutationSha256).toBe("cd".repeat(32));
      expect(parsed.workspaceReadSha256).toBe(HASH);
    }
    const v3 = {
      ...validBinding(),
      version: PERSONAL_CONTEXT_CAPABILITY_BINDING_VERSION,
      workspaceReadSha256: HASH,
    };
    const parsedV3 = personalContextBindingSchema.parse(v3);
    expect(parsedV3.version).toBe(3);
    expect("workspaceMutationSha256" in parsedV3).toBe(false);
  });

  it("rejects v4 without the mutation fingerprint or with a bad one", () => {
    const without = { ...mutationBinding() } as Record<string, unknown>;
    delete without["workspaceMutationSha256"];
    expect(personalContextBindingSchema.safeParse(without).success).toBe(false);
    expect(
      personalContextBindingSchema.safeParse({
        ...mutationBinding(),
        workspaceMutationSha256: "xyz",
      }).success,
    ).toBe(false);
    // A v3-shaped binding claiming version 4 is invalid, not legacy.
    expect(
      personalContextBindingSchema.safeParse({
        ...validBinding(),
        version: PERSONAL_CONTEXT_MUTATION_BINDING_VERSION,
      }).success,
    ).toBe(false);
  });

  it("extracts a valid v4 binding from a request", () => {
    const binding = mutationBinding();
    expect(personalContextOfRequest({ personalContext: binding })).toEqual(
      binding,
    );
    expect(
      personalContextOfRequest({
        personalContext: { ...binding, version: 42 },
      }),
    ).toBeNull();
  });
});
