import { z } from "zod";
import {
  graphAdditionConceptSchema,
  graphAdditionDomainSchema,
  graphAdditionRelationSchema,
  graphAdditionSkillSchema,
  graphCharLength,
  graphRef,
  isValidGraphText,
  MAX_GRAPH_ADDITION_CONCEPTS,
  MAX_GRAPH_ADDITION_DOMAINS,
  MAX_GRAPH_ADDITION_RELATIONS,
  MAX_GRAPH_ADDITION_SKILLS,
} from "./graph.js";
import { agentReadOperationNames } from "./agent-read.js";
import {
  MAX_MASTERY_RATIONALE_LENGTH,
  masteryAutonomySchema,
  masteryOutcomeSchema,
} from "./mastery.js";
import {
  MAX_MEMORY_RATIONALE_LENGTH,
  memoryDocumentContentSchema,
} from "./personal-memory.js";

/**
 * P2.0-D3 validated mutation tool contract (version 1).
 *
 * The native agent stages mutations through one bounded tool,
 * `propose_workspace_update`. Staging is NOT a business mutation: the tool
 * records a typed proposal under a server-derived identity and answers with
 * an explicit receipt (`staged` / `already_staged` / `rejected`). Business
 * state changes only when the worker's fenced successful-run transaction
 * validates the recorded proposal against the native submission's durable
 * tool results and applies it atomically through the shared business
 * services. No model-generated idempotency key ever enters the plan: every
 * operation identity is derived server-side from the trusted run/task
 * identities.
 *
 * Plan bounds are part of the admitted capability fingerprint: the graph
 * section reuses the P2.0-A atomic-addition bounds, observations are capped,
 * and at most one accepted plan may exist per run.
 */

/** The single native mutation operation name (also the budget-ledger name). */
export const WORKSPACE_MUTATION_OPERATION = "propose_workspace_update";

/**
 * Every operation name the shared D2-B/D3 execution ledger accounts for:
 * the twelve read operations plus proposal attempts. The read capability
 * fingerprint (v1) deliberately covers only the twelve reads, so historical
 * v3 runs keep their exact admitted read contract; the ledger type is wider
 * because the ledger is accounting, not a capability grant.
 */
export const workspaceLedgerOperationNames = [
  ...agentReadOperationNames,
  WORKSPACE_MUTATION_OPERATION,
] as const;
export const workspaceLedgerOperationSchema = z.enum(
  workspaceLedgerOperationNames,
);
export type WorkspaceLedgerOperation = z.infer<
  typeof workspaceLedgerOperationSchema
>;

/** Maximum evidence/mastery proposals in one plan. */
export const MAX_MUTATION_OBSERVATIONS = 8;

/** Maximum serialized UTF-8 bytes of the canonical plan JSON. */
export const MAX_AGENT_MUTATION_PLAN_BYTES = 16 * 1024;

/**
 * Raw tool-argument ceiling checked before parsing, so an oversized plan
 * never reaches the handler or the staging store.
 */
export const MAX_AGENT_MUTATION_RAW_ARGUMENT_BYTES = 64 * 1024;

/** Maximum length of a server-derived proposal identity (`runId:taskId`). */
export const MAX_MUTATION_PROPOSAL_ID_LENGTH = 240;

const uuid = z
  .string()
  .uuid()
  .transform((value) => value.toLowerCase());

const rationaleField = (max: number, label: string, required: boolean) => {
  const base = required ? z.string().min(1).max(max) : z.string().max(max);
  return base.superRefine((value, ctx) => {
    if (value.length === 0) return;
    if (required && value.trim().length === 0) {
      ctx.addIssue({ code: "custom", message: `${label} must not be blank.` });
      return;
    }
    if (!isValidGraphText(value)) {
      ctx.addIssue({
        code: "custom",
        message: `${label} must not contain NUL or unpaired surrogates.`,
      });
      return;
    }
    if (graphCharLength(value) > max) {
      ctx.addIssue({
        code: "custom",
        message: `${label} exceeds the ${max}-character limit.`,
      });
    }
  });
};

/**
 * One skill target inside a plan: exactly one of a plan-local batch ref
 * (a skill this plan's graph addition creates) or an existing skill id.
 * The exactly-one rule is enforced at plan level (see
 * `agentMutationPlanSchema`), where every observation is checked at once.
 */
const skillTargetFields = {
  skillRef: graphRef.optional(),
  skillId: uuid.optional(),
};

/** An inferred estimate proposal (agent hypothesis; never demonstrated). */
export const mutationInferredObservationSchema = z.strictObject({
  kind: z.literal("inferred"),
  ...skillTargetFields,
  estimate: z.enum(["not_acquired", "partial", "acquired"]),
  rationale: rationaleField(MAX_MASTERY_RATIONALE_LENGTH, "Rationale", true),
  expectedRevision: z.number().int().nonnegative(),
});

/**
 * A demonstrated observation proposal. The source is resolved from
 * authoritative PostgreSQL records at publication; `runId: "current"`
 * names the run being finalized (admissible only inside that run's
 * successful publication transaction, after its source state exists
 * transactionally). The model can never fabricate source ownership,
 * provenance or run status. A materially contrary proposal must carry the
 * expected mastery revision it was computed against.
 */
export const mutationDemonstratedObservationSchema = z.strictObject({
  kind: z.literal("demonstrated"),
  ...skillTargetFields,
  source: z.strictObject({
    kind: z.literal("tutor_question"),
    runId: z.union([uuid, z.literal("current")]),
  }),
  outcome: masteryOutcomeSchema,
  autonomy: masteryAutonomySchema,
  contrary: z
    .strictObject({ targetState: z.enum(["not_acquired", "partial"]) })
    .optional(),
  rationale: rationaleField(MAX_MASTERY_RATIONALE_LENGTH, "Rationale", true),
  expectedRevision: z.number().int().nonnegative().optional(),
});

export const mutationObservationSchema = z.discriminatedUnion("kind", [
  mutationInferredObservationSchema,
  mutationDemonstratedObservationSchema,
]);
export type MutationObservation = z.input<typeof mutationObservationSchema>;

/**
 * The graph section of one plan: exactly the P2.0-A bounded atomic addition
 * arrays, without an idempotency key (the server derives the operation
 * identity from the run). Batch refs are plan-local and must be unique.
 */
export const mutationGraphAdditionSchema = z
  .strictObject({
    domains: z
      .array(graphAdditionDomainSchema)
      .max(MAX_GRAPH_ADDITION_DOMAINS)
      .default([]),
    concepts: z
      .array(graphAdditionConceptSchema)
      .max(MAX_GRAPH_ADDITION_CONCEPTS)
      .default([]),
    skills: z
      .array(graphAdditionSkillSchema)
      .max(MAX_GRAPH_ADDITION_SKILLS)
      .default([]),
    relations: z
      .array(graphAdditionRelationSchema)
      .max(MAX_GRAPH_ADDITION_RELATIONS)
      .default([]),
  })
  .superRefine((addition, ctx) => {
    const refs = new Set<string>();
    const duplicateRef = (ref: string, path: (string | number)[]) => {
      if (refs.has(ref)) {
        ctx.addIssue({
          code: "custom",
          path,
          message: `Batch ref "${ref}" is used more than once.`,
        });
      }
      refs.add(ref);
    };
    addition.domains.forEach((domain, index) =>
      duplicateRef(domain.ref, ["domains", index, "ref"]),
    );
    addition.concepts.forEach((concept, index) =>
      duplicateRef(concept.ref, ["concepts", index, "ref"]),
    );
    addition.skills.forEach((skill, index) =>
      duplicateRef(skill.ref, ["skills", index, "ref"]),
    );
  });
export type MutationGraphAddition = z.input<typeof mutationGraphAdditionSchema>;

/**
 * The USER.md section of one plan: complete proposed Markdown, the expected
 * current revision (optimistic concurrency against concurrent learner
 * edits), a non-blank rationale and the authoritative source run identity —
 * filled in server-side with the finalizing run. SOUL.md is not targetable.
 */
export const mutationMemoryUpdateSchema = z.strictObject({
  content: memoryDocumentContentSchema("user"),
  expectedRevision: z.number().int().nonnegative().max(2_147_483_647),
  rationale: rationaleField(MAX_MEMORY_RATIONALE_LENGTH, "Rationale", true),
});
export type MutationMemoryUpdate = z.input<typeof mutationMemoryUpdateSchema>;

/**
 * One bounded typed mutation plan. At least one section must be present;
 * every section is optional so the agent can stage a graph-only, evidence-only
 * or memory-only plan. Dependent operations reference plan-local batch refs.
 */
export const agentMutationPlanSchema = z
  .strictObject({
    graphAddition: mutationGraphAdditionSchema.optional(),
    observations: z
      .array(mutationObservationSchema)
      .max(MAX_MUTATION_OBSERVATIONS)
      .optional(),
    memoryUpdate: mutationMemoryUpdateSchema.optional(),
  })
  .superRefine((plan, ctx) => {
    const nonEmptyAddition =
      plan.graphAddition !== undefined &&
      ((plan.graphAddition.domains?.length ?? 0) > 0 ||
        (plan.graphAddition.concepts?.length ?? 0) > 0 ||
        (plan.graphAddition.skills?.length ?? 0) > 0 ||
        (plan.graphAddition.relations?.length ?? 0) > 0);
    if (
      !nonEmptyAddition &&
      (plan.observations === undefined || plan.observations.length === 0) &&
      plan.memoryUpdate === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        message: "A mutation plan needs at least one non-empty section.",
      });
      return;
    }
    const planSkillRefs = new Set(
      (plan.graphAddition?.skills ?? []).map((skill) => skill.ref),
    );
    plan.observations?.forEach((observation, index) => {
      if (
        (observation.skillRef !== undefined) ===
        (observation.skillId !== undefined)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["observations", index],
          message:
            "A skill target must name exactly one of skillRef or skillId.",
        });
      }
      if (
        observation.skillRef !== undefined &&
        !planSkillRefs.has(observation.skillRef)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["observations", index, "skillRef"],
          message: `Skill ref "${observation.skillRef}" is not created by this plan's graph addition.`,
        });
      }
      if (
        observation.kind === "demonstrated" &&
        observation.contrary !== undefined &&
        observation.expectedRevision === undefined
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["observations", index, "expectedRevision"],
          message:
            "A materially contradictory observation requires the mastery revision it was computed against.",
        });
      }
    });
  });
export type AgentMutationPlan = z.input<typeof agentMutationPlanSchema>;
/** The parsed plan: defaults applied (arrays present), ids canonicalized. */
export type AgentMutationPlanData = z.output<typeof agentMutationPlanSchema>;

/** Input of the single native mutation tool. */
export const agentProposeWorkspaceUpdateInputSchema = z.strictObject({
  plan: agentMutationPlanSchema,
});
export type AgentProposeWorkspaceUpdateInput = z.input<
  typeof agentProposeWorkspaceUpdateInputSchema
>;

/**
 * The explicit native receipt. `staged` means accepted for publication
 * (pending the fenced successful-run transaction — never a claim that
 * business state already changed); `already_staged` is the deterministic
 * replay of the same proposal identity; `rejected` carries a bounded
 * machine-readable reason.
 */
export const agentMutationReceiptSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("staged"),
    proposalId: z.string().min(1).max(MAX_MUTATION_PROPOSAL_ID_LENGTH),
    contentSha256: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  z.strictObject({
    status: z.literal("already_staged"),
    proposalId: z.string().min(1).max(MAX_MUTATION_PROPOSAL_ID_LENGTH),
    contentSha256: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  z.strictObject({
    status: z.literal("rejected"),
    reason: z.string().min(1).max(240),
  }),
]);
export type AgentMutationReceipt = z.infer<typeof agentMutationReceiptSchema>;

export const agentProposeWorkspaceUpdateResultSchema =
  agentMutationReceiptSchema;

/** Stable rejection reasons a staged receipt can carry. */
export const mutationRejectReasonSchema = z.enum([
  "INVALID_PLAN",
  "PLAN_TOO_LARGE",
  "PLAN_ALREADY_STAGED",
  "UNKNOWN_REF",
  "FOREIGN_REFERENCE",
  "SOURCE_NOT_COMMITTED",
  "STALE_REVISION",
  "EXECUTION_BUDGET_EXHAUSTED",
  "UNAUTHORIZED_PRINCIPAL",
  "MUTATION_IDENTITY_CONFLICT",
  "INTERNAL_ERROR",
  /** P2.0-D4: a reflection plan cited a source outside its admitted batch. */
  "SOURCE_NOT_IN_BATCH",
  /** P2.0-D4: deferred contrary mastery downgrades are not allowed. */
  "CONTRARY_NOT_ALLOWED",
  /**
   * P2.0-D4 review: a reflection plan cited a source whose committed learner
   * question was truncated out of the source-context envelope, so the only
   * learner text behind the evidence is incomplete.
   */
  "SOURCE_TEXT_TRUNCATED",
]);
export type MutationRejectReason = z.infer<typeof mutationRejectReasonSchema>;
