import { z } from "zod";

/**
 * P2.0-D4 hybrid reflection contracts.
 *
 * Deferred reflection is an independent durable run (`runType: "reflection"`)
 * that reflects over a bounded batch of newly committed learner interactions.
 * The batch of immutable source run identities is bound server-side at
 * admission (never client- or model-supplied) and stored in the internal run
 * request under the `reflection` field. Processed-source checkpointing is
 * per-source-run-id (never a timestamp watermark, which could skip late
 * commits) and commits atomically with successful reflection finalization.
 */

/** Maximum source interactions admitted into one reflection batch. */
export const REFLECTION_MAX_BATCH_SOURCES = 8;
/** Maximum simultaneously active reflection runs per learner. */
export const REFLECTION_MAX_ACTIVE_PER_OWNER = 1;
/** Maximum explicit retries of one failed batch (bounded, idempotent). */
export const REFLECTION_MAX_RETRIES_PER_BATCH = 2;

/**
 * Version of the pinned source-context policy recorded in the run request at
 * admission. The worker always rebuilds the source-context envelope with the
 * PINNED policy (never the current configuration), so a redelivery after a
 * configuration change reproduces the exact admitted native input and the
 * evidence restrictions always correspond to it.
 */
export const REFLECTION_SOURCE_CONTEXT_POLICY_VERSION = 1;

/**
 * Minimum supported injected source-context budget. At this budget the
 * eight-entry envelope skeleton (all text fields truncated to empty) still
 * fits with margin, so the byte ceiling is always representable for a
 * maximum-size batch; smaller budgets are rejected at configuration time and
 * fail closed in the envelope builder.
 */
export const REFLECTION_MIN_SOURCE_CONTEXT_BYTES = 2_048;

/** The source-context policy pinned into the run request at admission (R10). */
export const reflectionSourceContextPolicySchema = z.strictObject({
  version: z.literal(REFLECTION_SOURCE_CONTEXT_POLICY_VERSION),
  /** Injected source-context byte budget pinned at admission. */
  maxBytes: z
    .number()
    .int()
    .min(REFLECTION_MIN_SOURCE_CONTEXT_BYTES)
    .max(65_536),
});
export type ReflectionSourceContextPolicy = z.infer<
  typeof reflectionSourceContextPolicySchema
>;

const uuid = z
  .string()
  .uuid()
  .transform((value) => value.toLowerCase());

/**
 * The server-side reflection payload of a reflection run request. `kind` is
 * "automatic" for reconciler-admitted runs and "retry" for an explicit,
 * bounded, idempotent retry of a failed batch with the SAME sources and a
 * fresh admission. `rootRunId` names the automatic run that opened the
 * batch, so the retry count of the whole batch stays bounded. `sourceContext`
 * pins the source-context policy at admission (R10).
 */
export const reflectionRequestSchema = z
  .strictObject({
    sourceRunIds: z.array(uuid).min(1).max(REFLECTION_MAX_BATCH_SOURCES),
    kind: z.enum(["automatic", "retry"]),
    rootRunId: uuid,
    /**
     * P2.0-D4 review (R10): the source-context policy pinned at admission.
     * Replay-stable: every redelivery rebuilds the envelope with these exact
     * values, matching the recovered native submission.
     */
    sourceContext: reflectionSourceContextPolicySchema,
  })
  // Source identities in one batch are unique (fail closed on duplicates).
  .refine(
    (value) => new Set(value.sourceRunIds).size === value.sourceRunIds.length,
    {
      message: "sourceRunIds must be unique within a batch",
    },
  );
export type ReflectionRequest = z.output<typeof reflectionRequestSchema>;

/**
 * Authoritative successful reflection outcomes. A no-op reflection is a valid
 * successful outcome; a controlled rejection consumes the batch without
 * automatic regeneration.
 */
export const reflectionOutcomeSchema = z.enum([
  "no_change",
  "published",
  "rejected",
]);
export type ReflectionOutcome = z.infer<typeof reflectionOutcomeSchema>;

/**
 * Owner-scoped reflection visibility surfaced through the existing run-detail
 * mechanism: the bound source batch, the run kind and the mutation outcome
 * (null while the run is not successfully terminal).
 */
export const runDetailReflectionSchema = z.strictObject({
  sourceRunIds: z.array(z.string().uuid()),
  kind: z.enum(["automatic", "retry"]),
  rootRunId: z.string().uuid(),
  mutationOutcome: reflectionOutcomeSchema.nullable(),
});
export type RunDetailReflection = z.infer<typeof runDetailReflectionSchema>;

/**
 * Deterministic, configurable server-side trigger defaults (P2.0-D4 §2).
 * No LLM-based trigger classification exists; these are ordinary
 * configuration values, overridable by environment in the server config.
 */
export const REFLECTION_DEFAULTS = Object.freeze({
  /** New committed interactions that trigger a reflection. */
  triggerInteractions: 3,
  /** Inactivity trigger: pending interactions needed … */
  inactivityMinInteractions: 2,
  /** … after at least this much inactivity. */
  inactivitySeconds: 600,
  /** Maximum source interactions per batch. */
  maxBatchSources: REFLECTION_MAX_BATCH_SOURCES,
  /** Maximum active reflection runs per learner. */
  maxActivePerOwner: REFLECTION_MAX_ACTIVE_PER_OWNER,
  /** Minimum cooldown between automatic reflections of one learner. */
  cooldownSeconds: 900,
  /** Maximum automatic reflections per rolling 24 hours. */
  dailyCap: 4,
  /** Maximum bytes of injected source context per reflection. */
  maxSourceContextBytes: 24 * 1024,
  /** Maximum explicit retries per failed batch. */
  maxRetriesPerBatch: REFLECTION_MAX_RETRIES_PER_BATCH,
});

export const REFLECTION_SOURCE_CONTEXT_BYTES =
  REFLECTION_DEFAULTS.maxSourceContextBytes;

/**
 * The reflection source-context envelope injected into the native
 * submission: one entry per admitted source run with the committed learner
 * question, the committed answer (when the run succeeded) and the immediate
 * D3 mutation outcome of that run. All fields are untrusted data. Truncation is
 * recorded as explicit per-entry metadata flags (`questionTruncated` /
 * `answerTruncated`) — never as an in-band marker appended to the text, so the
 * fitting loop is strictly monotonic in bytes.
 */
export const reflectionSourceEntrySchema = z.strictObject({
  runId: z.string().uuid(),
  question: z.string().nullable(),
  answer: z.string().nullable(),
  /** True when `question` was cut to fit the byte budget (incomplete text). */
  questionTruncated: z.boolean(),
  /** True when `answer` was cut to fit the byte budget. */
  answerTruncated: z.boolean(),
  mutation: z
    .strictObject({
      status: z.enum(["staged", "rejected", "published"]).nullable(),
      reason: z.string().max(240).nullable(),
    })
    .nullable(),
});
export type ReflectionSourceEntry = z.infer<typeof reflectionSourceEntrySchema>;

export const reflectionSourceContextSchema = z.strictObject({
  sources: z.array(reflectionSourceEntrySchema),
});
export type ReflectionSourceContext = z.infer<
  typeof reflectionSourceContextSchema
>;
