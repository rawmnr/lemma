import { describe, expect, it } from "vitest";
import {
  accountCreateSchema,
  diagnosticRequestSchema,
  diagnosticResultSchema,
  passwordResetSchema,
  providerInputSchema,
  providerPatchSchema,
  providerTestResultSchema,
  providerSummarySchema,
} from "./index.js";

describe("diagnostic contracts", () => {
  it("accepts a UUID idempotency key and rejects client-supplied execution fields", () => {
    expect(
      diagnosticRequestSchema.safeParse({
        idempotencyKey: "de305d54-75b4-431b-adb2-eb6b9e546014",
      }).success,
    ).toBe(true);
    expect(
      diagnosticRequestSchema.safeParse({
        idempotencyKey: "de305d54-75b4-431b-adb2-eb6b9e546014",
        ownerId: "other-user",
      }).success,
    ).toBe(false);
  });

  it("bounds result text and rejects empty output", () => {
    expect(
      diagnosticResultSchema.safeParse({ text: "A skill is assessable." })
        .success,
    ).toBe(true);
    expect(diagnosticResultSchema.safeParse({ text: "" }).success).toBe(false);
  });
});

describe("provider contracts", () => {
  it("accepts only HTTP(S) endpoints without URL credentials or fragments", () => {
    const base = {
      name: "Local inference",
      protocol: "openai_compatible",
    } as const;
    expect(
      providerInputSchema.safeParse({
        ...base,
        baseUrl: "https://llm.example/v1",
      }).success,
    ).toBe(true);
    expect(
      providerInputSchema.safeParse({
        name: "Native OpenAI",
        protocol: "pi_native",
        providerId: "openai",
        apiKey: "configured-secret",
      }).success,
    ).toBe(true);
    expect(
      providerInputSchema.safeParse({ ...base, baseUrl: "file:///etc/passwd" })
        .success,
    ).toBe(false);
    expect(
      providerInputSchema.safeParse({
        ...base,
        baseUrl: "https://user:pass@llm.example",
      }).success,
    ).toBe(false);
    expect(
      providerInputSchema.safeParse({
        ...base,
        baseUrl: "https://llm.example/#fragment",
      }).success,
    ).toBe(false);
  });

  it("rejects credentials in public provider summaries", () => {
    const publicSummary = {
      id: "de305d54-75b4-431b-adb2-eb6b9e546014",
      name: "Hosted provider",
      protocol: "openai_compatible",
      baseUrl: "https://llm.example/v1",
      providerId: null,
      allowPrivateNetwork: false,
      timeoutMs: 30_000,
      enabled: true,
      keyless: false,
      hasApiKey: true,
      health: "unknown",
      lastTestAt: null,
    };
    expect(providerSummarySchema.safeParse(publicSummary).success).toBe(true);
    expect(
      providerSummarySchema.safeParse({ ...publicSummary, apiKey: "secret" })
        .success,
    ).toBe(false);
  });

  it("accepts a native Pi provider without a custom endpoint", () => {
    expect(
      providerSummarySchema.safeParse({
        id: "de305d54-75b4-431b-adb2-eb6b9e546014",
        name: "Native OpenAI",
        protocol: "pi_native",
        providerId: "openai",
        baseUrl: null,
        timeoutMs: 30_000,
        enabled: true,
        keyless: false,
        hasApiKey: false,
        health: "unknown",
        lastTestAt: null,
      }).success,
    ).toBe(true);
  });
  it("accepts safe provider edits and rejects empty edits or secrets in test results", () => {
    expect(
      providerPatchSchema.safeParse({ apiKey: "replacement-key" }).success,
    ).toBe(true);
    expect(providerPatchSchema.safeParse({}).success).toBe(false);
    expect(
      providerPatchSchema.safeParse({
        baseUrl: "https://user:pass@llm.example",
      }).success,
    ).toBe(false);
    const result = {
      ok: false,
      checkedAt: "2026-12-07T12:00:00.000Z",
      latencyMs: 120,
      message: "Provider authentication failed.",
      errorCode: "INVALID_CREDENTIALS",
    };
    expect(providerTestResultSchema.safeParse(result).success).toBe(true);
    expect(
      providerTestResultSchema.safeParse({ ...result, apiKey: "secret" })
        .success,
    ).toBe(false);
  });
});
describe("account contracts", () => {
  it("requires a strong admin-provisioned password and a known role", () => {
    const account = {
      name: "Learner",
      email: "learner@example.test",
      password: "a-secure-passphrase",
      role: "learner",
    };
    expect(accountCreateSchema.safeParse(account).success).toBe(true);
    expect(
      accountCreateSchema.safeParse({ ...account, password: "short" }).success,
    ).toBe(false);
    expect(
      accountCreateSchema.safeParse({ ...account, role: "owner" }).success,
    ).toBe(false);
    expect(
      passwordResetSchema.safeParse({
        currentPassword: "administrator-password",
        password: "another-secure-passphrase",
      }).success,
    ).toBe(true);
  });
});
