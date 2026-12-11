import { z } from "zod";
import { graphCharLength, isValidGraphText } from "./graph.js";

/**
 * P2.0-B evidence and mastery contracts (policy version 1).
 *
 * Mastery belongs exclusively to skills, has exactly four states (unknown,
 * not_acquired, partial, acquired) and one of three independent provenance
 * values (inferred, declared, demonstrated) describing the basis of the
 * current estimate — never a second mastery scale. `unknown` is the lack of
 * an adequate estimate, not failure, and carries no provenance; every other
 * state must carry one. There are no numeric grades, confidence percentages,
 * XP or intermediate levels, and no mastery on domains or concepts.
 *
 * Evidence is an append-only observation ledger (`skill_observations`) plus a
 * materialized projection of the current estimate (`skill_mastery`). The
 * observation is the authoritative history; the projection is derived and is
 * reconstructed deterministically by replaying admitted observations through
 * the versioned policy. No observation row is ever updated or deleted, and
 * no forgetting/decay engine exists: time never changes a transition.
 *
 * Trust boundary: these contracts describe an *untrusted observation
 * proposal*. Provenance is not a client label — it is fixed by the operation
 * that records the observation (an inference records `inferred`, a learner
 * correction records `declared`, and only the trusted assessment path can
 * record `demonstrated`, which additionally requires a committed,
 * learner-authored question with non-empty text resolved from authoritative
 * storage). No input contract carries an owner id; the server derives the
 * owner from the authenticated principal. The agent-originated inputs
 * (inference, demonstration) require a stable idempotency key; the explicit
 * learner inputs (declaration, HTTP correction) keep it optional.
 *
 * Text uses the same PostgreSQL-compatible well-formedness rule as the graph
 * (no NUL, no unpaired surrogates, never rewritten) and UUIDs are lowercased
 * to PostgreSQL's canonical form at this boundary.
 */

/** Longest observation rationale or declaration note. */
export const MAX_MASTERY_RATIONALE_LENGTH = 2_000;
/** Default and maximum page size for observation history. */
export const MAX_MASTERY_PAGE_SIZE = 100;
/** Skills one batch mastery lookup may name. */
export const MAX_MASTERY_BATCH_SIZE = 100;
/**
 * Bound on one encoded observation-history cursor. The cursor is
 * {"seq":<positive integer>}; a seq beyond 2^31 needs at most 10 digits plus
 * the 8-byte envelope, so 64 base64url characters cannot be exceeded by any
 * server-generated cursor.
 */
export const MAX_MASTERY_CURSOR_LENGTH = 64;
/** The single explicit policy version of P2.0-B. */
export const MASTERY_POLICY_VERSION = "1";

export const masteryStateSchema = z.enum([
  "unknown",
  "not_acquired",
  "partial",
  "acquired",
]);
export type MasteryState = z.infer<typeof masteryStateSchema>;

export const masteryProvenanceSchema = z.enum([
  "inferred",
  "declared",
  "demonstrated",
]);
export type MasteryProvenance = z.infer<typeof masteryProvenanceSchema>;

/** Kinds of committed source an observation may cite. */
export const masterySourceKindSchema = z.enum([
  "agent_inference",
  "learner_declaration",
  "tutor_question",
]);
export type MasterySourceKind = z.infer<typeof masterySourceKindSchema>;

/** Outcome of an assessed learner performance (demonstrated only). */
export const masteryOutcomeSchema = z.enum(["correct", "partial", "incorrect"]);
export type MasteryOutcome = z.infer<typeof masteryOutcomeSchema>;

/** Assistance level of an assessed learner performance (demonstrated only). */
export const masteryAutonomySchema = z.enum(["independent", "assisted"]);
export type MasteryAutonomy = z.infer<typeof masteryAutonomySchema>;

const uuid = z
  .string()
  .uuid()
  .transform((value) => value.toLowerCase());
const idempotencyKey = uuid;

/**
 * Bounded learner/agent text, validated against the storage contract the way
 * PostgreSQL measures it: zod 4's string bounds and `codePointLength` both
 * count Unicode code points exactly as `char_length` does, and the
 * well-formedness rule rejects NUL and unpaired surrogates verbatim — so
 * every accepted value satisfies the migration's CHECK, and nothing is
 * truncated or rewritten. A mandatory field (a rationale) must also be
 * non-blank: whitespace-only justification is not a justification. The
 * text itself is never trimmed or normalized — only measured.
 */
function masteryTextField(max: number, label: string, required: boolean) {
  const base = required ? z.string().min(1).max(max) : z.string().max(max);
  return base.superRefine((value, ctx) => {
    if (value.length === 0) return;
    if (required && value.trim().length === 0) {
      ctx.addIssue({
        code: "custom",
        message: `${label} must not be blank.`,
      });
      return;
    }
    if (!isWellFormedText(value)) {
      ctx.addIssue({
        code: "custom",
        message: `${label} must not contain NUL or unpaired surrogates.`,
      });
      return;
    }
    if (codePointLength(value) > max) {
      ctx.addIssue({
        code: "custom",
        message: `${label} exceeds the ${max}-character storage limit.`,
      });
    }
  });
}

function isWellFormedText(value: string): boolean {
  return isValidGraphText(value);
}

function codePointLength(value: string): number {
  return graphCharLength(value);
}

/** Machine-readable reasons the policy may admit an observation. */
export const masteryAdmitReasonSchema = z.enum([
  "inference_established",
  "inference_revised",
  "inference_confirmed",
  "inference_preserves_estimate",
  "declaration_established",
  "declaration_revised",
  "declaration_withdrew_estimate",
  "declaration_confirmed",
  "demonstration_established",
  "demonstration_superseded",
  "demonstration_confirmed",
  "assisted_established",
  "assisted_rebased",
  "assisted_confirmed",
  "assisted_no_downgrade",
  "failure_recorded",
  "contrary_revision",
  "contrary_confirmed",
]);
export type MasteryAdmitReason = z.infer<typeof masteryAdmitReasonSchema>;

/** Machine-readable reasons the policy may reject a proposal. */
export const masteryRejectReasonSchema = z.enum([
  "inference_target_unknown",
  "contrary_requires_failure",
  "contrary_requires_capability",
]);
export type MasteryRejectReason = z.infer<typeof masteryRejectReasonSchema>;

/**
 * An inferred estimate: a background/context hypothesis the agent records
 * about a skill. The estimate is never `unknown` (an inference that reaches
 * no conclusion is not recorded), and `runId` optionally names the committed
 * run whose content produced the hypothesis for auditability and
 * source-level deduplication. Internal trusted operation only, and as an
 * agent-originated mutation it requires a stable `idempotencyKey` minted
 * once per logical operation (P2.0-A §11.8): a run-less inference has no
 * committed source to deduplicate on, so the operation key is its only
 * retry protection.
 */
export const masteryInferredInputSchema = z
  .object({
    skillId: uuid,
    estimate: z.enum(["not_acquired", "partial", "acquired"]),
    rationale: masteryTextField(
      MAX_MASTERY_RATIONALE_LENGTH,
      "Rationale",
      true,
    ),
    runId: uuid.optional(),
    idempotencyKey: idempotencyKey,
    expectedRevision: z.number().int().nonnegative().optional(),
  })
  .strict();
export type MasteryInferredInput = z.input<typeof masteryInferredInputSchema>;

/**
 * An explicit learner declaration of a skill estimate. The learner may name
 * any of the four states, including `unknown` (withdrawing their estimate);
 * the server assigns declared provenance and stores the declaration itself
 * as the source. The semantic classification of conversational material as
 * an explicit declaration is the trusted caller's responsibility — bare
 * agreement or "I understand" must never be recorded through this contract.
 */
export const masteryDeclarationInputSchema = z
  .object({
    skillId: uuid,
    estimate: masteryStateSchema,
    note: masteryTextField(
      MAX_MASTERY_RATIONALE_LENGTH,
      "Note",
      false,
    ).optional(),
    idempotencyKey: idempotencyKey.optional(),
    expectedRevision: z.number().int().nonnegative().optional(),
  })
  .strict();
export type MasteryDeclarationInput = z.input<
  typeof masteryDeclarationInputSchema
>;

/**
 * An explicit learner correction over HTTP. Identical to a declaration, but
 * `expectedRevision` is required so a stale client action cannot silently
 * overwrite a more recent correction (optimistic concurrency against the
 * skill's monotonic revision).
 */
export const masteryCorrectionInputSchema = z
  .object({
    estimate: masteryStateSchema,
    note: masteryTextField(
      MAX_MASTERY_RATIONALE_LENGTH,
      "Note",
      false,
    ).optional(),
    idempotencyKey: idempotencyKey.optional(),
    expectedRevision: z.number().int().nonnegative(),
  })
  .strict();
export type MasteryCorrectionInput = z.input<
  typeof masteryCorrectionInputSchema
>;

/**
 * A demonstrated observation: an assessed learner performance against a
 * committed, learner-authored source. The only supported source kind of
 * P2.0-B is a committed tutor question (`role = 'question'`) inside a
 * tutor turn whose agent run reached its successful terminal state; the
 * server resolves the run, its ownership and the question message itself
 * from authoritative storage — the client labels nothing, and the admitted
 * evidence is the learner's authored question *text*: a handwritten-only
 * turn (empty text, ink/image/transcription attachments) is not qualified
 * demonstrated evidence in this increment. An agent answer is structurally
 * not a citable source kind. `contrary` marks a materially justified
 * contradiction of the current capability (the trusted assessment
 * mechanism's classification; the policy validates it supports the
 * requested revision) and — because it may revise the learner's estimate
 * downward — it must carry the `expectedRevision` it was computed against,
 * so a stale assessment can never overwrite a newer explicit learner
 * correction. Internal trusted operation only — never exposed over public
 * HTTP — and as an agent-originated mutation it requires a stable
 * `idempotencyKey` minted once per logical operation (P2.0-A §11.8).
 */
export const masteryDemonstratedInputSchema = z
  .object({
    skillId: uuid,
    source: z
      .object({ kind: z.literal("tutor_question"), runId: uuid })
      .strict(),
    outcome: masteryOutcomeSchema,
    autonomy: masteryAutonomySchema,
    rationale: masteryTextField(
      MAX_MASTERY_RATIONALE_LENGTH,
      "Rationale",
      true,
    ),
    contrary: z
      .object({
        targetState: z.enum(["not_acquired", "partial"]),
      })
      .strict()
      .optional(),
    assessmentRunId: uuid.optional(),
    idempotencyKey: idempotencyKey,
    expectedRevision: z.number().int().nonnegative().optional(),
  })
  .strict()
  .superRefine((input, ctx) => {
    if (input.contrary !== undefined && input.expectedRevision === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["expectedRevision"],
        message:
          "A materially contradictory observation requires the mastery revision it was computed against.",
      });
    }
  });
export type MasteryDemonstratedInput = z.input<
  typeof masteryDemonstratedInputSchema
>;

/** One stored observation's source reference, as persisted. */
export const masterySourceRefSchema = z
  .object({
    kind: masterySourceKindSchema,
    runId: uuid.nullable(),
    assessmentRunId: uuid.nullable(),
  })
  .strict();
export type MasterySourceRef = z.infer<typeof masterySourceRefSchema>;

/** One admitted observation of the append-only ledger. */
export const masteryObservationSchema = z
  .object({
    id: uuid,
    skillId: uuid,
    seq: z.number().int().positive(),
    provenance: masteryProvenanceSchema,
    source: masterySourceRefSchema,
    outcome: masteryOutcomeSchema.nullable(),
    autonomy: masteryAutonomySchema.nullable(),
    proposedEstimate: masteryStateSchema.nullable(),
    contraryTarget: z.enum(["not_acquired", "partial"]).nullable(),
    rationale: z.string().nullable(),
    policyVersion: z.string().min(1).max(16),
    fromState: masteryStateSchema,
    fromProvenance: masteryProvenanceSchema.nullable(),
    toState: masteryStateSchema,
    toProvenance: masteryProvenanceSchema.nullable(),
    reason: masteryAdmitReasonSchema,
    createdAt: z.iso.datetime(),
  })
  .strict()
  .refine(
    (observation) =>
      (observation.fromState === "unknown") ===
      (observation.fromProvenance === null),
    { message: "An unknown from-state carries no provenance." },
  )
  .refine(
    (observation) =>
      (observation.toState === "unknown") ===
      (observation.toProvenance === null),
    { message: "An unknown to-state carries no provenance." },
  );
export type MasteryObservation = z.infer<typeof masteryObservationSchema>;

/**
 * The current mastery estimate of one skill, projected from the ledger. A
 * skill with no observations has no stored row and is reported as
 * unknown/null/null/revision 0. `lastDemonstratedAt` is derived from the
 * immutable ledger (the latest correct, independent, demonstrated
 * observation); it is metadata for a future recommendation system and never
 * influences a transition.
 */
export const masteryProjectionSchema = z
  .object({
    skillId: uuid,
    state: masteryStateSchema,
    provenance: masteryProvenanceSchema.nullable(),
    supportingObservationId: uuid.nullable(),
    revision: z.number().int().nonnegative(),
    lastDemonstratedAt: z.iso.datetime().nullable(),
    updatedAt: z.iso.datetime().nullable(),
  })
  .strict()
  .refine(
    (projection) =>
      (projection.state === "unknown") === (projection.provenance === null),
    { message: "An unknown estimate carries no provenance." },
  );
export type MasteryProjection = z.infer<typeof masteryProjectionSchema>;

/** Result of one mastery mutation: the projection after the transaction. */
export const masteryMutationResultSchema = z
  .object({
    mastery: masteryProjectionSchema,
    observation: masteryObservationSchema.nullable(),
    replayed: z.boolean(),
  })
  .strict();
export type MasteryMutationResult = z.infer<typeof masteryMutationResultSchema>;

/** One page of a skill's observation history, newest first. */
export const masteryObservationPageSchema = z
  .object({
    observations: z.array(masteryObservationSchema).max(MAX_MASTERY_PAGE_SIZE),
    nextAfter: z.string().max(MAX_MASTERY_CURSOR_LENGTH).nullable(),
  })
  .strict();
export type MasteryObservationPage = z.infer<
  typeof masteryObservationPageSchema
>;

/** One skill's entry in a batch mastery lookup. */
export const masteryBatchEntrySchema = z
  .object({ mastery: masteryProjectionSchema })
  .strict();
export type MasteryBatchEntry = z.infer<typeof masteryBatchEntrySchema>;

/** Result of a batch mastery lookup (only owned, existing skills). */
export const masteryBatchResultSchema = z
  .object({
    entries: z.array(masteryBatchEntrySchema).max(MAX_MASTERY_BATCH_SIZE),
  })
  .strict();
export type MasteryBatchResult = z.infer<typeof masteryBatchResultSchema>;

/**
 * Deterministic reconstruction report: the estimate, provenance, supporting
 * observation and revision replayed from the ledger, and whether they equal
 * the persisted projection.
 */
export const masteryProjectionMatchSchema = z
  .object({
    skillId: uuid,
    matches: z.boolean(),
    reconstructed: z
      .object({
        state: masteryStateSchema,
        provenance: masteryProvenanceSchema.nullable(),
        supportingObservationId: uuid.nullable(),
        revision: z.number().int().nonnegative(),
        lastDemonstratedAt: z.iso.datetime().nullable(),
      })
      .strict(),
    persisted: z
      .object({
        state: masteryStateSchema,
        provenance: masteryProvenanceSchema.nullable(),
        supportingObservationId: uuid.nullable(),
        revision: z.number().int().nonnegative(),
        lastDemonstratedAt: z.iso.datetime().nullable(),
      })
      .strict(),
  })
  .strict();
export type MasteryProjectionMatch = z.infer<
  typeof masteryProjectionMatchSchema
>;
