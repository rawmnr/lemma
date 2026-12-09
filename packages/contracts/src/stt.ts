import { z } from "zod";

const uuid = z.uuid();

/**
 * P1.3-A speech-to-text. The semantic anchor a dictation belongs to: the same
 * immutable document/revision/block identity the contextual Ask contract uses.
 * The anchor is validated server-side (ownership) and ties a transcription
 * request to one conversation context; audio itself is never persisted.
 */
export const sttAnchorSchema = z.strictObject({
  documentId: uuid,
  revisionId: uuid,
  blockId: uuid,
});

/**
 * Result of one bounded transcription. `text` is the raw provider
 * transcription (possibly empty when no speech was recognized); the learner
 * may edit it before submitting — the edited text is what an Ask turn
 * carries, never an automatic submission.
 */
export const transcriptionResultSchema = z.strictObject({
  text: z.string().max(4_000),
  model: z.string().max(200).nullable(),
  /** Server-side processing latency of the transcription call, not audio length. */
  latencyMs: z.number().int().nonnegative(),
});

/**
 * Whether the instance has a usable `speech_to_text` route. Lets the client
 * disable the microphone control explicitly instead of failing on first use.
 */
export const sttStatusSchema = z.strictObject({
  implemented: z.literal(true),
  configured: z.boolean(),
  providerName: z.string().nullable(),
  modelName: z.string().nullable(),
});

export type SttAnchor = z.infer<typeof sttAnchorSchema>;
export type TranscriptionResult = z.infer<typeof transcriptionResultSchema>;
export type SttStatus = z.infer<typeof sttStatusSchema>;
