import { z } from "zod";

const text = (max: number) => z.string().trim().min(1).max(max);
const uuid = z.uuid();

/**
 * P1.2-A contextual Ask submission. The interaction contract is independent
 * of input modality: text today, handwriting/vision/voice later reuse the
 * same document/revision/block anchors and idempotency key.
 */
export const contextualAskRequestSchema = z.strictObject({
  idempotencyKey: uuid,
  documentId: uuid,
  revisionId: uuid,
  blockId: uuid,
  question: text(4000),
});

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
