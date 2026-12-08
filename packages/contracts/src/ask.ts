import { z } from "zod";

const text = (max: number) => z.string().trim().min(1).max(max);
const uuid = z.uuid();

/**
 * P1.2-A contextual Ask submission. The interaction contract is independent
 * of input modality: text today, handwriting/vision/voice later reuse the
 * same document/revision/block anchors and idempotency key. When
 * `conversationId` is present the ask is one turn of a persistent tutor
 * conversation anchored to the same document/revision/block.
 */
export const contextualAskRequestSchema = z.strictObject({
  idempotencyKey: uuid,
  documentId: uuid,
  revisionId: uuid,
  blockId: uuid,
  question: text(4000),
  conversationId: uuid.optional(),
});

/** Explicitly start a new tutor conversation on a semantic block. */
export const startConversationRequestSchema = z.strictObject({
  documentId: uuid,
  revisionId: uuid,
  blockId: uuid,
});

/**
 * Stable conversation identity, scoped to owner, document, revision and
 * semantic block. Standalone Ask interactions (no conversationId) are
 * unaffected and keep their own history. `state` is 'inconsistent' when a
 * committed turn failed with SESSION_INCONSISTENT or SESSION_MODEL_MISMATCH
 * (the durable Pi session could not be verified against committed turns):
 * the conversation stays readable but admits no new turns.
 */
export const tutorConversationSchema = z.strictObject({
  id: uuid,
  documentId: uuid,
  revisionId: uuid,
  blockId: uuid,
  state: z.enum(["active", "inconsistent"]),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

/** One committed turn: the question always, the answer only when succeeded. */
export const tutorTurnSchema = z.strictObject({
  runId: uuid,
  question: text(4000),
  answer: z.strictObject({ text: z.string().min(1).max(12_000) }).nullable(),
  status: z.enum([
    "queued",
    "running",
    "succeeded",
    "failed",
    "cancellation_requested",
    "cancelled",
  ]),
  errorCode: z.string().max(80).nullable(),
  createdAt: z.iso.datetime(),
  completedAt: z.iso.datetime().nullable(),
});

export const tutorConversationDetailSchema = z.strictObject({
  conversation: tutorConversationSchema,
  turns: z.array(tutorTurnSchema),
});

export const tutorConversationListSchema = z.array(tutorConversationSchema);

/**
 * A persisted interaction anchored to a semantic block. `id` is the durable
 * run id; the answer is only present when the run succeeded.
 */
export const askInteractionSchema = z.strictObject({
  id: uuid,
  documentId: uuid,
  revisionId: uuid,
  blockId: uuid,
  question: text(4000),
  status: z.enum([
    "queued",
    "running",
    "succeeded",
    "failed",
    "cancellation_requested",
    "cancelled",
  ]),
  answer: z.strictObject({ text: z.string().min(1).max(12_000) }).nullable(),
  errorCode: z.string().max(80).nullable(),
  createdAt: z.iso.datetime(),
  completedAt: z.iso.datetime().nullable(),
});

export const askInteractionListSchema = z.array(askInteractionSchema);

export type ContextualAskRequest = z.infer<typeof contextualAskRequestSchema>;
export type AskInteraction = z.infer<typeof askInteractionSchema>;
export type StartConversationRequest = z.infer<
  typeof startConversationRequestSchema
>;
export type TutorConversation = z.infer<typeof tutorConversationSchema>;
export type TutorTurn = z.infer<typeof tutorTurnSchema>;
export type TutorConversationDetail = z.infer<
  typeof tutorConversationDetailSchema
>;
