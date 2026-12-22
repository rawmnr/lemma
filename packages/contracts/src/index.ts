import { z } from "zod";
import { runDetailReflectionSchema } from "./agent-reflection.js";
import {
  codePointLength,
  MAX_INTERNAL_RUN_RESULT_LENGTH,
  MAX_LEARNER_ANSWER_LENGTH,
} from "./limits.js";

export const roleSchema = z.enum(["admin", "learner"]);
export const runStatusSchema = z.enum([
  "queued",
  "running",
  "succeeded",
  "failed",
  "cancellation_requested",
  "cancelled",
]);
export const runTypeSchema = z.enum([
  "diagnostic",
  "document_generation",
  "contextual_ask",
  /** P2.0-D4: deferred hybrid reflection run (own durable session). */
  "reflection",
]);
export const capabilityRoleSchema = z.enum([
  "general_reasoning",
  "document_generation",
  "margin_tutoring",
  "socratic_tutoring",
  "structured_assessment",
  "vision",
  "speech_to_text",
  "ocr",
]);
export const providerProtocolSchema = z.enum([
  "pi_native",
  "openai_compatible",
]);
export const providerHealthSchema = z.enum(["unknown", "ok", "failed"]);

export const diagnosticRequestSchema = z
  .object({
    idempotencyKey: z.string().uuid(),
  })
  .strict();
export const diagnosticResultSchema = z
  .object({
    text: z.string().min(1).max(MAX_INTERNAL_RUN_RESULT_LENGTH),
  })
  .strict();
/**
 * Result of a learner-facing run (contextual ask, tutor or global
 * conversation turn): the pedagogical answer shown to the learner, bounded
 * by MAX_LEARNER_ANSWER_LENGTH code points. Diagnostic and reflection runs
 * keep diagnosticResultSchema (MAX_INTERNAL_RUN_RESULT_LENGTH); document
 * generation runs persist a document AST, not a text result.
 */
export const learnerAnswerResultSchema = z
  .object({
    text: z.string().min(1).max(MAX_LEARNER_ANSWER_LENGTH),
  })
  .strict();

export const learnerSchema = z
  .object({
    id: z.string().min(1),
    name: z.string(),
    email: z.string().email(),
    role: roleSchema,
  })
  .strict();
export const accountSummarySchema = learnerSchema
  .extend({
    disabled: z.boolean(),
    createdAt: z.string().datetime(),
  })
  .strict();
export const accountCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    email: z.string().trim().email().max(254),
    password: z.string().min(12).max(128),
    role: roleSchema,
  })
  .strict();
export const passwordResetSchema = z
  .object({
    currentPassword: z.string().min(1).max(128),
    password: z.string().min(12).max(128),
  })
  .strict();

export const providerCapabilitiesSchema = z
  .object({
    text: z.boolean(),
    image: z.boolean(),
    tools: z.boolean(),
    structured: z.boolean(),
    /**
     * Audio input (e.g. speech-to-text). Optional with a `false` default so
     * rows and clients written before P1.3-A remain valid and are simply not
     * eligible for audio-capability routes such as `speech_to_text`.
     */
    audio: z.boolean().default(false),
  })
  .strict();
const httpUrlSchema = z
  .string()
  .url()
  .refine((value) => {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      url.username === "" &&
      url.password === "" &&
      url.hash === ""
    );
  }, "Expected an HTTP(S) URL without userinfo or fragment");

const providerInputCommon = {
  name: z.string().trim().min(1).max(100),
  timeoutMs: z.number().int().min(1_000).max(120_000).default(30_000),
  /** Explicit intent that the provider needs no API key (no outbound Authorization, no ambient credentials). */
  keyless: z.boolean().default(false),
  apiKey: z.string().min(1).max(4_096).optional(),
  enabled: z.boolean().default(true),
};
export const providerInputSchema = z
  .discriminatedUnion("protocol", [
    z
      .object({
        ...providerInputCommon,
        protocol: z.literal("pi_native"),
        providerId: z.literal("openai"),
      })
      .strict(),
    z
      .object({
        ...providerInputCommon,
        protocol: z.literal("openai_compatible"),
        providerId: z.null().default(null),
        baseUrl: httpUrlSchema,
        allowPrivateNetwork: z.boolean().default(false),
      })
      .strict(),
  ])
  .refine(
    (value) => !(value.keyless && value.apiKey),
    "A keyless provider cannot carry an API key.",
  );
const providerSummaryCommon = {
  id: z.string().uuid(),
  name: z.string(),
  timeoutMs: z.number().int(),
  enabled: z.boolean(),
  keyless: z.boolean(),
  hasApiKey: z.boolean(),
  health: providerHealthSchema,
  lastTestAt: z.string().datetime().nullable(),
};
export const providerSummarySchema = z.discriminatedUnion("protocol", [
  z
    .object({
      ...providerSummaryCommon,
      protocol: z.literal("pi_native"),
      providerId: z.literal("openai"),
      baseUrl: z.null(),
    })
    .strict(),
  z
    .object({
      ...providerSummaryCommon,
      protocol: z.literal("openai_compatible"),
      providerId: z.null(),
      baseUrl: httpUrlSchema,
      allowPrivateNetwork: z.boolean(),
    })
    .strict(),
]);
export const providerPatchSchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    baseUrl: httpUrlSchema.optional(),
    allowPrivateNetwork: z.boolean().optional(),
    timeoutMs: z.number().int().min(1_000).max(120_000).optional(),
    /** `null` clears the stored key (explicit keyless); a string replaces it. */
    apiKey: z.string().min(1).max(4_096).nullable().optional(),
    keyless: z.boolean().optional(),
    enabled: z.boolean().optional(),
  })
  .strict()
  .refine(
    (value) => Object.keys(value).length > 0,
    "At least one field is required",
  )
  .refine(
    (value) => !(value.keyless === true && typeof value.apiKey === "string"),
    "A keyless provider cannot carry an API key.",
  );
export const providerTestResultSchema = z
  .object({
    ok: z.boolean(),
    checkedAt: z.string().datetime(),
    latencyMs: z.number().int().nonnegative(),
    message: z.string().min(1).max(240),
    errorCode: z.string().max(80).nullable(),
  })
  .strict();
export const modelInputSchema = z
  .object({
    providerId: z.string().uuid(),
    modelId: z.string().trim().min(1).max(200),
    displayName: z.string().trim().min(1).max(100),
    capabilities: providerCapabilitiesSchema,
    contextLimit: z.number().int().positive().nullable().default(null),
    outputLimit: z.number().int().positive().nullable().default(null),
    enabled: z.boolean().default(true),
  })
  .strict();
export const modelSummarySchema = modelInputSchema
  .extend({
    id: z.string().uuid(),
    probedCapabilities: providerCapabilitiesSchema.nullable(),
  })
  .strict();
export const providerModelCatalogOptionSchema = z
  .object({
    modelId: z.string().trim().min(1).max(200),
    displayName: z.string().trim().min(1).max(100),
    capabilities: providerCapabilitiesSchema,
    contextLimit: z.number().int().positive().nullable(),
    outputLimit: z.number().int().positive().nullable(),
  })
  .strict();
export const providerModelCatalogSchema = z
  .array(providerModelCatalogOptionSchema)
  .max(5_000);
export const routeInputSchema = z
  .object({
    modelId: z.string().uuid().nullable(),
  })
  .strict();
export const routeSummarySchema = z
  .object({
    role: capabilityRoleSchema,
    modelId: z.string().uuid().nullable(),
    modelName: z.string().nullable(),
    implemented: z.boolean(),
  })
  .strict();

export const usageSchema = z
  .object({
    inputTokens: z.number().int().nonnegative().nullable(),
    outputTokens: z.number().int().nonnegative().nullable(),
    costUsd: z.number().nonnegative().nullable(),
  })
  .strict();
export const runSummarySchema = z
  .object({
    id: z.string().uuid(),
    status: runStatusSchema,
    runType: runTypeSchema,
    createdAt: z.string().datetime(),
    providerName: z.string().nullable(),
    modelName: z.string().nullable(),
  })
  .strict();
export const runDetailSchema = runSummarySchema
  .extend({
    startedAt: z.string().datetime().nullable(),
    completedAt: z.string().datetime().nullable(),
    /**
     * The run's text result. The structural ceiling is the learner answer
     * budget; the superRefine below enforces the tighter internal budget on
     * the run types that own one, so a stored result is validated against
     * the budget of ITS run type — a long learner answer stays readable
     * while an oversized diagnostic or reflection result never validates.
     */
    result: learnerAnswerResultSchema.nullable(),
    errorCode: z.string().max(80).nullable(),
    usage: usageSchema.nullable(),
    /**
     * P2.0-D4: owner-scoped reflection visibility on reflection runs only —
     * the bound source batch and the mutation outcome. Absent on every
     * other run type, so historical run details keep their exact shape.
     */
    reflection: runDetailReflectionSchema.optional(),
  })
  .strict()
  .superRefine((detail, ctx) => {
    if (detail.result === null) return;
    const budget =
      detail.runType === "contextual_ask"
        ? MAX_LEARNER_ANSWER_LENGTH
        : MAX_INTERNAL_RUN_RESULT_LENGTH;
    if (codePointLength(detail.result.text) > budget) {
      ctx.addIssue({
        code: "custom",
        message: `A ${detail.runType} run result exceeds its ${budget} code point budget.`,
        path: ["result", "text"],
      });
    }
  });

export const apiErrorSchema = z
  .object({
    error: z.string().min(1).max(80),
    message: z.string().min(1).max(240),
  })
  .strict();

export type Role = z.infer<typeof roleSchema>;
export type RunStatus = z.infer<typeof runStatusSchema>;
export type RunType = z.infer<typeof runTypeSchema>;
export type CapabilityRole = z.infer<typeof capabilityRoleSchema>;
export type ProviderInput = z.input<typeof providerInputSchema>;
export type ProviderSummary = z.infer<typeof providerSummarySchema>;
export type ModelInput = z.input<typeof modelInputSchema>;
export type ModelSummary = z.infer<typeof modelSummarySchema>;
export type ProviderModelCatalogOption = z.infer<
  typeof providerModelCatalogOptionSchema
>;
export type RunSummary = z.infer<typeof runSummarySchema>;
export type RunDetail = z.infer<typeof runDetailSchema>;
export type DiagnosticResult = z.infer<typeof diagnosticResultSchema>;
export type LearnerAnswerResult = z.infer<typeof learnerAnswerResultSchema>;
export type UserIdentity = z.infer<typeof learnerSchema>;
export type AccountSummary = z.infer<typeof accountSummarySchema>;
export type ProviderCapabilities = z.infer<typeof providerCapabilitiesSchema>;
export type RouteInput = z.input<typeof routeInputSchema>;
export type RouteSummary = z.infer<typeof routeSummarySchema>;
export type Usage = z.infer<typeof usageSchema>;
export type DiagnosticRequest = z.input<typeof diagnosticRequestSchema>;
export type ApiError = z.infer<typeof apiErrorSchema>;
export type ProviderPatch = z.input<typeof providerPatchSchema>;
export type ProviderTestResult = z.infer<typeof providerTestResultSchema>;
export type AccountCreateInput = z.input<typeof accountCreateSchema>;
export type PasswordResetInput = z.input<typeof passwordResetSchema>;
export * from "./documents.js";
export * from "./ask.js";
export * from "./stt.js";
export * from "./ink.js";
export * from "./graph.js";
export * from "./mastery.js";
export * from "./personal-memory.js";
export * from "./agent-read.js";
export * from "./agent-mutation.js";
export * from "./agent-document-read.js";
export * from "./agent-conversation-read.js";
export * from "./agent-context.js";
export * from "./agent-reflection.js";
export * from "./onboarding.js";
export * from "./json.js";
export * from "./limits.js";
