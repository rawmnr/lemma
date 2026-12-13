import { describe, expect, it } from "vitest";
import { REFLECTION_DEFAULTS } from "@lemma/contracts";
import {
  DEFAULT_REFLECTION_POLICY,
  evaluateReflectionTrigger,
  MAX_ACTIVE_REFLECTIONS_PER_OWNER,
} from "./reflection-policy.js";
import { fitReflectionSourceContext } from "./reflection-service.js";
import { reflectionPlanViolation } from "./reflection-plan.js";
import type { AgentMutationPlanData } from "@lemma/contracts";

describe("P2.0-D4 reflection trigger policy (deterministic)", () => {
  const now = new Date("2026-12-12T12:00:00Z");
  const policy = DEFAULT_REFLECTION_POLICY;

  it("has the spec defaults", () => {
    expect(REFLECTION_DEFAULTS.triggerInteractions).toBe(3);
    expect(REFLECTION_DEFAULTS.inactivityMinInteractions).toBe(2);
    expect(REFLECTION_DEFAULTS.inactivitySeconds).toBe(600);
    expect(REFLECTION_DEFAULTS.maxBatchSources).toBe(8);
    expect(REFLECTION_DEFAULTS.cooldownSeconds).toBe(900);
    expect(REFLECTION_DEFAULTS.dailyCap).toBe(4);
    expect(REFLECTION_DEFAULTS.maxSourceContextBytes).toBe(24 * 1024);
    expect(MAX_ACTIVE_REFLECTIONS_PER_OWNER).toBe(1);
  });

  it("triggers at 3 pending committed interactions regardless of inactivity", () => {
    expect(
      evaluateReflectionTrigger({
        pendingCount: 3,
        lastActivityAt: now,
        now,
        policy,
      }),
    ).toBe(true);
  });

  it("does not trigger below 3 pending interactions while active", () => {
    expect(
      evaluateReflectionTrigger({
        pendingCount: 2,
        lastActivityAt: new Date(now.getTime() - 60_000),
        now,
        policy,
      }),
    ).toBe(false);
    expect(
      evaluateReflectionTrigger({
        pendingCount: 1,
        lastActivityAt: new Date(now.getTime() - 3_600_000),
        now,
        policy,
      }),
    ).toBe(false);
    expect(
      evaluateReflectionTrigger({
        pendingCount: 0,
        lastActivityAt: new Date(now.getTime() - 3_600_000),
        now,
        policy,
      }),
    ).toBe(false);
  });

  it("triggers at 2 pending interactions after 10 minutes of inactivity", () => {
    expect(
      evaluateReflectionTrigger({
        pendingCount: 2,
        lastActivityAt: new Date(now.getTime() - 600_000),
        now,
        policy,
      }),
    ).toBe(true);
    expect(
      evaluateReflectionTrigger({
        pendingCount: 2,
        lastActivityAt: new Date(now.getTime() - 599_000),
        now,
        policy,
      }),
    ).toBe(false);
  });

  it("is deterministic and respects configured overrides", () => {
    const custom = { ...policy, triggerInteractions: 5, inactivitySeconds: 60 };
    expect(
      evaluateReflectionTrigger({
        pendingCount: 4,
        lastActivityAt: new Date(now.getTime() - 10_000),
        now,
        policy: custom,
      }),
    ).toBe(false);
    expect(
      evaluateReflectionTrigger({
        pendingCount: 5,
        lastActivityAt: now,
        now,
        policy: custom,
      }),
    ).toBe(true);
    expect(
      evaluateReflectionTrigger({
        pendingCount: 2,
        lastActivityAt: new Date(now.getTime() - 61_000),
        now,
        policy: custom,
      }),
    ).toBe(true);
  });
});

describe("P2.0-D4 reflection source-context fitting", () => {
  const entry = (runId: string, question: string, answer: string) => ({
    runId,
    question,
    answer,
    mutation: null,
  });

  it("keeps small contexts intact", () => {
    const text = fitReflectionSourceContext(
      {
        sources: [
          entry(
            "11111111-1111-4111-8111-111111111111",
            "What is diffraction?",
            "It bends waves.",
          ),
        ],
      },
      24 * 1024,
    );
    const parsed = JSON.parse(text) as { sources: unknown[] };
    expect(parsed.sources).toHaveLength(1);
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(24 * 1024);
  });

  it("bounds oversized contexts to the byte budget deterministically", () => {
    const big = "x".repeat(40_000);
    const text = fitReflectionSourceContext(
      {
        sources: [
          entry("11111111-1111-4111-8111-111111111111", big, big),
          entry("22222222-2222-4222-8222-222222222222", big, big),
        ],
      },
      1_024,
    );
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(1_024);
    const again = fitReflectionSourceContext(
      {
        sources: [
          entry("11111111-1111-4111-8111-111111111111", big, big),
          entry("22222222-2222-4222-8222-222222222222", big, big),
        ],
      },
      1_024,
    );
    expect(again).toBe(text);
    expect(text).toContain("truncated");
  });
});

describe("P2.0-D4 reflection plan restrictions", () => {
  const batch = [
    "11111111-1111-4111-8111-111111111111",
    "22222222-2222-4222-8222-222222222222",
  ];
  const plan = (
    observations: AgentMutationPlanData["observations"],
  ): AgentMutationPlanData =>
    ({
      observations,
    }) as AgentMutationPlanData;

  it("accepts demonstrated evidence citing an admitted batch source", () => {
    expect(
      reflectionPlanViolation(
        plan([
          {
            kind: "demonstrated",
            skillId: "33333333-3333-4333-8333-333333333333",
            source: {
              kind: "tutor_question",
              runId: batch[0]!,
            },
            outcome: "correct",
            autonomy: "independent",
            rationale: "The learner derived the Airy disk unaided.",
          },
        ]),
        batch,
      ),
    ).toBeNull();
  });

  it("rejects the current run as learner evidence", () => {
    expect(
      reflectionPlanViolation(
        plan([
          {
            kind: "demonstrated",
            skillId: "33333333-3333-4333-8333-333333333333",
            source: { kind: "tutor_question", runId: "current" },
            outcome: "correct",
            autonomy: "independent",
            rationale: "x",
          },
        ]),
        batch,
      ),
    ).toBe("SOURCE_NOT_IN_BATCH");
  });

  it("rejects sources outside the admitted batch", () => {
    expect(
      reflectionPlanViolation(
        plan([
          {
            kind: "demonstrated",
            skillId: "33333333-3333-4333-8333-333333333333",
            source: {
              kind: "tutor_question",
              runId: "44444444-4444-4444-8444-444444444444",
            },
            outcome: "correct",
            autonomy: "independent",
            rationale: "x",
          },
        ]),
        batch,
      ),
    ).toBe("SOURCE_NOT_IN_BATCH");
  });

  it("rejects deferred contrary downgrades", () => {
    expect(
      reflectionPlanViolation(
        plan([
          {
            kind: "demonstrated",
            skillId: "33333333-3333-4333-8333-333333333333",
            source: {
              kind: "tutor_question",
              runId: batch[1]!,
            },
            outcome: "incorrect",
            autonomy: "independent",
            contrary: { targetState: "not_acquired" },
            rationale: "x",
            expectedRevision: 2,
          },
        ]),
        batch,
      ),
    ).toBe("CONTRARY_NOT_ALLOWED");
  });

  it("accepts inferred estimates and empty plans", () => {
    expect(
      reflectionPlanViolation(
        plan([
          {
            kind: "inferred",
            skillId: "33333333-3333-4333-8333-333333333333",
            estimate: "partial",
            rationale: "background hypothesis",
            expectedRevision: 0,
          },
        ]),
        batch,
      ),
    ).toBeNull();
    expect(reflectionPlanViolation(plan(undefined), batch)).toBeNull();
  });
});
