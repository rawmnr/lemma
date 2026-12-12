import { describe, expect, it } from "vitest";
import {
  agentMutationPlanSchema,
  agentMutationReceiptSchema,
  agentProposeWorkspaceUpdateInputSchema,
  MAX_AGENT_MUTATION_PLAN_BYTES,
  MAX_MUTATION_OBSERVATIONS,
  mutationRejectReasonSchema,
  workspaceLedgerOperationNames,
  WORKSPACE_MUTATION_OPERATION,
  type AgentMutationPlan,
} from "./agent-mutation.js";
import { agentReadOperationNames } from "./agent-read.js";

const SKILL_ID = "00000000-0000-4000-8000-000000000001";
const RUN_ID = "00000000-0000-4000-8000-0000000000aa";

const basePlan = (): AgentMutationPlan => ({
  graphAddition: {
    domains: [{ ref: "optics", name: "Optics" }],
    concepts: [
      {
        ref: "psf",
        name: "Point spread function",
        definition: "The response of an optical system to a point source.",
      },
    ],
    skills: [
      {
        ref: "derive-psf",
        capability: "Derive the point spread function of an optical system",
        criterion: "Correct derivation from first principles",
        depth: "advanced",
      },
    ],
    relations: [
      { kind: "domain_concept", domainRef: "optics", conceptRef: "psf" },
      { kind: "concept_skill", conceptRef: "psf", skillRef: "derive-psf" },
    ],
  },
});

describe("agentMutationPlanSchema (P2.0-D3)", () => {
  it("accepts a graph-only plan and applies array defaults", () => {
    const parsed = agentMutationPlanSchema.parse(basePlan());
    expect(parsed.graphAddition?.domains).toHaveLength(1);
    expect(parsed.graphAddition?.concepts).toHaveLength(1);
  });

  it("rejects an empty plan", () => {
    expect(agentMutationPlanSchema.safeParse({}).success).toBe(false);
  });

  it("accepts observations with plan-local skill refs and current-run sources", () => {
    const plan: AgentMutationPlan = {
      ...basePlan(),
      observations: [
        {
          kind: "demonstrated",
          skillRef: "derive-psf",
          source: { kind: "tutor_question", runId: "current" },
          outcome: "correct",
          autonomy: "independent",
          rationale: "Solved it unaided.",
        },
        {
          kind: "inferred",
          skillId: SKILL_ID,
          estimate: "partial",
          rationale: "Background suggests partial familiarity.",
          expectedRevision: 0,
        },
      ],
    };
    expect(agentMutationPlanSchema.safeParse(plan).success).toBe(true);
  });

  it("rejects an observation skillRef the plan does not create", () => {
    const plan: AgentMutationPlan = {
      observations: [
        {
          kind: "inferred",
          skillRef: "missing",
          estimate: "partial",
          rationale: "x",
          expectedRevision: 0,
        },
      ],
    };
    expect(agentMutationPlanSchema.safeParse(plan).success).toBe(false);
  });

  it("rejects a skill target naming both ref and id, or neither", () => {
    const both: AgentMutationPlan = {
      observations: [
        {
          kind: "inferred",
          skillRef: "a",
          skillId: SKILL_ID,
          estimate: "partial",
          rationale: "x",
          expectedRevision: 0,
        },
      ],
    };
    const neither: AgentMutationPlan = {
      observations: [
        {
          kind: "inferred",
          estimate: "partial",
          rationale: "x",
          expectedRevision: 0,
        },
      ],
    };
    expect(agentMutationPlanSchema.safeParse(both).success).toBe(false);
    expect(agentMutationPlanSchema.safeParse(neither).success).toBe(false);
  });

  it("requires expectedRevision on a contrary demonstrated observation", () => {
    const plan: AgentMutationPlan = {
      observations: [
        {
          kind: "demonstrated",
          skillId: SKILL_ID,
          source: { kind: "tutor_question", runId: RUN_ID },
          outcome: "incorrect",
          autonomy: "independent",
          contrary: { targetState: "not_acquired" },
          rationale: "Contradicts the current estimate.",
        },
      ],
    };
    expect(agentMutationPlanSchema.safeParse(plan).success).toBe(false);
    const withRevision: AgentMutationPlan = {
      observations: [
        {
          kind: "demonstrated",
          skillId: SKILL_ID,
          source: { kind: "tutor_question", runId: RUN_ID },
          outcome: "incorrect",
          autonomy: "independent",
          contrary: { targetState: "not_acquired" },
          rationale: "Contradicts the current estimate.",
          expectedRevision: 3,
        },
      ],
    };
    expect(agentMutationPlanSchema.safeParse(withRevision).success).toBe(true);
  });

  it("accepts a memory update with complete markdown, expected revision and rationale", () => {
    const plan: AgentMutationPlan = {
      memoryUpdate: {
        content: "# USER.md\n\nLikes optics.",
        expectedRevision: 0,
        rationale: "Observed interest in optics during the lesson.",
      },
    };
    expect(agentMutationPlanSchema.safeParse(plan).success).toBe(true);
  });

  it("rejects a blank memory rationale and duplicate batch refs", () => {
    const blank: AgentMutationPlan = {
      memoryUpdate: {
        content: "x",
        expectedRevision: 0,
        rationale: "   ",
      },
    };
    expect(agentMutationPlanSchema.safeParse(blank).success).toBe(false);
    const dup: AgentMutationPlan = {
      graphAddition: {
        skills: [
          {
            ref: "s",
            capability: "A",
            criterion: "a",
            depth: "foundational",
          },
          {
            ref: "s",
            capability: "B",
            criterion: "b",
            depth: "foundational",
          },
        ],
      },
    };
    expect(agentMutationPlanSchema.safeParse(dup).success).toBe(false);
  });

  it("bounds the observation count", () => {
    const observations = Array.from(
      { length: MAX_MUTATION_OBSERVATIONS + 1 },
      () => ({
        kind: "inferred" as const,
        skillId: SKILL_ID,
        estimate: "partial" as const,
        rationale: "x",
        expectedRevision: 0,
      }),
    );
    expect(agentMutationPlanSchema.safeParse({ observations }).success).toBe(
      false,
    );
    expect(
      agentMutationPlanSchema.safeParse({
        observations: observations.slice(0, MAX_MUTATION_OBSERVATIONS),
      }).success,
    ).toBe(true);
  });

  it("rejects unknown fields and non-uuid ids", () => {
    const plan = { ...basePlan(), ownerId: "forged" } as unknown;
    expect(agentMutationPlanSchema.safeParse(plan).success).toBe(false);
    const badId: AgentMutationPlan = {
      observations: [
        {
          kind: "inferred",
          skillId: "not-a-uuid",
          estimate: "partial",
          rationale: "x",
          expectedRevision: 0,
        },
      ],
    };
    expect(agentMutationPlanSchema.safeParse(badId).success).toBe(false);
  });
});

describe("agentProposeWorkspaceUpdateInputSchema", () => {
  it("wraps exactly one plan field and rejects extra fields", () => {
    expect(
      agentProposeWorkspaceUpdateInputSchema.safeParse({ plan: basePlan() })
        .success,
    ).toBe(true);
    expect(
      agentProposeWorkspaceUpdateInputSchema.safeParse({
        plan: basePlan(),
        idempotencyKey: RUN_ID,
      }).success,
    ).toBe(false);
  });
});

describe("agentMutationReceiptSchema", () => {
  it("accepts staged, already_staged and rejected receipts", () => {
    const hash = "ab".repeat(32);
    expect(
      agentMutationReceiptSchema.parse({
        status: "staged",
        proposalId: `${RUN_ID}:task-1`,
        contentSha256: hash,
      }).status,
    ).toBe("staged");
    expect(
      agentMutationReceiptSchema.parse({
        status: "already_staged",
        proposalId: `${RUN_ID}:task-1`,
        contentSha256: hash,
      }).status,
    ).toBe("already_staged");
    expect(
      agentMutationReceiptSchema.parse({
        status: "rejected",
        reason: "PLAN_ALREADY_STAGED",
      }).status,
    ).toBe("rejected");
  });

  it("rejects a staged receipt without identity or with a bad hash", () => {
    expect(
      agentMutationReceiptSchema.safeParse({ status: "staged" }).success,
    ).toBe(false);
    expect(
      agentMutationReceiptSchema.safeParse({
        status: "staged",
        proposalId: "x",
        contentSha256: "not-a-hash",
      }).success,
    ).toBe(false);
  });

  it("exposes the stable rejection reasons", () => {
    expect(mutationRejectReasonSchema.parse("PLAN_ALREADY_STAGED")).toBe(
      "PLAN_ALREADY_STAGED",
    );
    expect(mutationRejectReasonSchema.safeParse("SUCCEEDED").success).toBe(
      false,
    );
  });
});

describe("workspaceLedgerOperationNames", () => {
  it("extends the twelve read operations with the mutation operation exactly once", () => {
    expect(workspaceLedgerOperationNames).toHaveLength(
      agentReadOperationNames.length + 1,
    );
    expect(workspaceLedgerOperationNames.at(-1)).toBe(
      WORKSPACE_MUTATION_OPERATION,
    );
    // The read capability list itself is unchanged (v1 fingerprint stability).
    expect(agentReadOperationNames).not.toContain(WORKSPACE_MUTATION_OPERATION);
  });

  it("publishes the plan byte bound", () => {
    expect(MAX_AGENT_MUTATION_PLAN_BYTES).toBe(16 * 1024);
  });
});
