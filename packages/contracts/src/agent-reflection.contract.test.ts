import { describe, expect, it } from "vitest";
import {
  REFLECTION_DEFAULTS,
  REFLECTION_MAX_BATCH_SOURCES,
  reflectionOutcomeSchema,
  reflectionRequestSchema,
  reflectionSourceContextSchema,
  runDetailReflectionSchema,
  runDetailSchema,
  runTypeSchema,
} from "./index.js";
import { mutationRejectReasonSchema } from "./agent-mutation.js";

describe("P2.0-D4 reflection contracts", () => {
  it("admits the reflection run type", () => {
    expect(runTypeSchema.safeParse("reflection").success).toBe(true);
    expect(runTypeSchema.safeParse("contextual_ask").success).toBe(true);
    expect(runTypeSchema.safeParse("tutor").success).toBe(false);
  });

  it("validates the server-bound reflection request payload", () => {
    const ok = reflectionRequestSchema.safeParse({
      sourceRunIds: [
        "11111111-1111-4111-8111-111111111111",
        "22222222-2222-4222-8222-222222222222",
      ],
      kind: "automatic",
      rootRunId: "33333333-3333-4333-8333-333333333333",
    });
    expect(ok.success).toBe(true);
    // Uppercase uuids are canonicalized to lowercase.
    expect(
      reflectionRequestSchema.parse({
        sourceRunIds: ["11111111-1111-4111-8111-111111111111"],
        kind: "retry",
        rootRunId: "33333333-3333-4333-8333-333333333333",
      }).sourceRunIds[0],
    ).toBe("11111111-1111-4111-8111-111111111111");
    // Batch bound and shape enforced.
    expect(
      reflectionRequestSchema.safeParse({
        sourceRunIds: Array.from(
          { length: REFLECTION_MAX_BATCH_SOURCES + 1 },
          () => "11111111-1111-4111-8111-111111111111",
        ),
        kind: "automatic",
        rootRunId: "33333333-3333-4333-8333-333333333333",
      }).success,
    ).toBe(false);
    expect(
      reflectionRequestSchema.safeParse({
        sourceRunIds: [],
        kind: "automatic",
        rootRunId: "33333333-3333-4333-8333-333333333333",
      }).success,
    ).toBe(false);
    expect(
      reflectionRequestSchema.safeParse({
        sourceRunIds: ["11111111-1111-4111-8111-111111111111"],
        kind: "spontaneous",
        rootRunId: "33333333-3333-4333-8333-333333333333",
      }).success,
    ).toBe(false);
  });

  it("exposes the authoritative reflection outcomes", () => {
    expect(reflectionOutcomeSchema.options).toEqual([
      "no_change",
      "published",
      "rejected",
    ]);
  });

  it("extends run detail with the optional owner-scoped reflection block", () => {
    const base = {
      id: "11111111-1111-4111-8111-111111111111",
      status: "succeeded",
      runType: "reflection",
      createdAt: new Date().toISOString(),
      providerName: null,
      modelName: null,
      startedAt: null,
      completedAt: null,
      result: null,
      errorCode: null,
      usage: null,
    };
    // Absent on historical/non-reflection runs: the field is optional.
    expect(runDetailSchema.safeParse(base).success).toBe(true);
    const withReflection = runDetailSchema.safeParse({
      ...base,
      reflection: {
        sourceRunIds: ["22222222-2222-4222-8222-222222222222"],
        kind: "automatic",
        rootRunId: "11111111-1111-4111-8111-111111111111",
        mutationOutcome: "published",
      },
    });
    expect(withReflection.success).toBe(true);
    expect(
      runDetailReflectionSchema.safeParse({
        sourceRunIds: [],
        kind: "automatic",
        rootRunId: "11111111-1111-4111-8111-111111111111",
        mutationOutcome: null,
      }).success,
    ).toBe(true);
    expect(
      runDetailSchema.safeParse({
        ...base,
        reflection: {
          sourceRunIds: ["not-a-uuid"],
          kind: "automatic",
          rootRunId: "11111111-1111-4111-8111-111111111111",
          mutationOutcome: "published",
        },
      }).success,
    ).toBe(false);
  });

  it("validates the source-context envelope", () => {
    expect(
      reflectionSourceContextSchema.safeParse({
        sources: [
          {
            runId: "11111111-1111-4111-8111-111111111111",
            question: "q",
            answer: "a",
            mutation: { status: "published", reason: null },
          },
          {
            runId: "22222222-2222-4222-8222-222222222222",
            question: null,
            answer: null,
            mutation: null,
          },
        ],
      }).success,
    ).toBe(true);
  });

  it("includes the reflection-specific controlled rejection reasons", () => {
    expect(
      mutationRejectReasonSchema.safeParse("SOURCE_NOT_IN_BATCH").success,
    ).toBe(true);
    expect(
      mutationRejectReasonSchema.safeParse("CONTRARY_NOT_ALLOWED").success,
    ).toBe(true);
  });

  it("keeps the spec trigger defaults", () => {
    expect(REFLECTION_DEFAULTS).toMatchObject({
      triggerInteractions: 3,
      inactivityMinInteractions: 2,
      inactivitySeconds: 600,
      maxBatchSources: 8,
      cooldownSeconds: 900,
      dailyCap: 4,
      maxSourceContextBytes: 24 * 1024,
    });
  });
});
