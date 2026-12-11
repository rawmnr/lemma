import { z } from "zod";

import { identifierSchema, inkStrokeSchema, pageScopeSchema } from "./ink.js";

const uuid = z.uuid();

const hex64 = z
  .string()
  .regex(/^[0-9a-f]{64}$/, "Expected a sha256 hex digest");

/* ------------------------------------------------------------------ */
/* P1.2-D2 multimodal attachments                                     */
/* ------------------------------------------------------------------ */

/** Bounds for the optional typed attachments of one contextual Ask turn. */
export const MAX_ASK_INK_STROKES = 64;
export const MAX_ASK_INK_SAMPLES = 8_192;
export const MAX_ASK_INK_BLOCK_IDS = 8;
/** Hard ceiling on one serialized ink snapshot (server CHECK mirrors it). */
export const MAX_ASK_INK_SNAPSHOT_BYTES = 128 * 1024;
/** Hard ceiling on one decoded PNG crop (server CHECK mirrors it). */
export const MAX_ASK_IMAGE_BYTES = 2 * 1024 * 1024;
/** Per-dimension ceiling on one crop. */
export const MAX_ASK_IMAGE_DIMENSION = 2048;
export const MAX_ASK_TRANSCRIPTION_CHARS = 4_000;
export const MAX_ASK_ATTACHMENTS = 3;
/**
 * Hard ceiling on one whole ask request body, enforced before JSON parsing.
 * base64 inflates binary by ~4/3, so a 2 MiB PNG fits inside this budget.
 */
export const MAX_ASK_BODY_BYTES = 4 * 1024 * 1024;

/**
 * Immutable identity of the page the selected ink lives on. `documentId` and
 * `revisionId` must equal the ask anchor; `layoutId`/`pageId` identify the
 * exact measured layout so the server can reject stale or relocated geometry.
 */
export const inkSelectionPageKeySchema = z.strictObject({
  documentId: uuid,
  revisionId: uuid,
  layoutId: pageScopeSchema,
  pageId: pageScopeSchema,
});

/**
 * Bounded immutable snapshot of the selected original vector strokes, in
 * page-normalized coordinates, exactly as the native capture engine recorded
 * them (reuses the P1.2-D1 stroke shape; `sourcePoint` view pixels are never
 * included — they are layout-relative and would relocate ink elsewhere).
 * `signature` is the client's sha256 over the canonical snapshot, echoed back
 * in the attachment summary so retries can prove identical content.
 */
export const inkSelectionSnapshotSchema = z
  .strictObject({
    pageKey: inkSelectionPageKeySchema,
    /** Candidate semantic block ids the selection resolved to (primary anchor first). */
    blocks: z.array(identifierSchema).min(1).max(MAX_ASK_INK_BLOCK_IDS),
    strokes: z.array(inkStrokeSchema).min(1).max(MAX_ASK_INK_STROKES),
    signature: hex64,
  })
  .superRefine((snapshot, ctx) => {
    const ids = new Set<string>();
    let samples = 0;
    for (const stroke of snapshot.strokes) {
      if (ids.has(stroke.id)) {
        ctx.addIssue({
          code: "custom",
          message: `duplicate stroke id ${stroke.id}`,
        });
      }
      ids.add(stroke.id);
      samples += stroke.samples.length;
    }
    if (samples > MAX_ASK_INK_SAMPLES) {
      ctx.addIssue({
        code: "custom",
        message: `more than ${MAX_ASK_INK_SAMPLES} samples`,
      });
    }
    if (JSON.stringify(snapshot).length > MAX_ASK_INK_SNAPSHOT_BYTES) {
      ctx.addIssue({ code: "custom", message: "ink snapshot too large" });
    }
  });

export type InkSelectionSnapshot = z.infer<typeof inkSelectionSnapshotSchema>;

/** Original vector ink attached to one question (the authoritative artifact). */
export const inkAttachmentSchema = z.strictObject({
  kind: z.literal("ink"),
  snapshot: inkSelectionSnapshotSchema,
});

/**
 * Deterministic visual crop derived from the selected ink and the frozen page
 * rendering. A derived representation only: the original vectors remain
 * available independently in the `ink` attachment.
 */
export const imageCropAttachmentSchema = z.strictObject({
  kind: z.literal("image"),
  mime: z.literal("image/png"),
  dataBase64: z
    .string()
    .min(1)
    .max(Math.ceil((MAX_ASK_IMAGE_BYTES * 4) / 3) + 1024),
  width: z.number().int().min(1).max(MAX_ASK_IMAGE_DIMENSION),
  height: z.number().int().min(1).max(MAX_ASK_IMAGE_DIMENSION),
  /** sha256 of the decoded PNG bytes. */
  sha256: hex64,
});

/** Original (pre-edit) STT transcription, kept distinguishable from the final text. */
export const transcriptionAttachmentSchema = z.strictObject({
  kind: z.literal("transcription"),
  text: z.string().max(MAX_ASK_TRANSCRIPTION_CHARS),
});

export const askAttachmentSchema = z.discriminatedUnion("kind", [
  inkAttachmentSchema,
  imageCropAttachmentSchema,
  transcriptionAttachmentSchema,
]);

export type AskAttachment = z.infer<typeof askAttachmentSchema>;

/**
 * Content fingerprint of one accepted attachment. Stored in the run request
 * (so idempotency-key comparison rejects a changed payload) and returned in
 * interaction/turn DTOs; the heavy bytes/payload live in app.ask_attachments.
 */
export const askAttachmentSummarySchema = z.strictObject({
  kind: z.enum(["ink", "image", "transcription"]),
  mime: z.string().min(1).max(64),
  sha256: hex64,
  sizeBytes: z.number().int().positive().max(MAX_ASK_IMAGE_BYTES),
  width: z.number().int().min(1).max(MAX_ASK_IMAGE_DIMENSION).optional(),
  height: z.number().int().min(1).max(MAX_ASK_IMAGE_DIMENSION).optional(),
});

export type AskAttachmentSummary = z.infer<typeof askAttachmentSummarySchema>;

/**
 * P1.2-A contextual Ask submission, extended (P1.2-D2) with optional typed
 * attachments. The interaction contract stays independent of input modality:
 * text-only questions work unchanged; `question` may be empty only when at
 * least one attachment is present (handwritten-only submission). When
 * `conversationId` is present the ask is one turn of a persistent tutor
 * conversation anchored to the same document/revision/block.
 */
export const contextualAskRequestSchema = z
  .strictObject({
    idempotencyKey: uuid,
    documentId: uuid,
    revisionId: uuid,
    blockId: uuid,
    question: z.string().trim().max(4000),
    conversationId: uuid.optional(),
    attachments: z
      .array(askAttachmentSchema)
      .max(MAX_ASK_ATTACHMENTS)
      .optional(),
  })
  .superRefine((request, ctx) => {
    if (
      request.question.length === 0 &&
      (request.attachments ?? []).length === 0
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["question"],
        message: "A question or at least one attachment is required.",
      });
    }
    const kinds = (request.attachments ?? []).map(
      (attachment) => attachment.kind,
    );
    if (new Set(kinds).size !== kinds.length) {
      ctx.addIssue({
        code: "custom",
        path: ["attachments"],
        message: "At most one attachment per kind.",
      });
    }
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

/**
 * One committed turn: the question (possibly empty for a handwritten-only
 * turn, which then always carries attachments), the answer only when
 * succeeded, and the content fingerprints of the accepted attachments.
 */
export const tutorTurnSchema = z
  .strictObject({
    runId: uuid,
    question: z.string().max(4000),
    answer: z.strictObject({ text: z.string().min(1).max(12_000) }).nullable(),
    attachments: z.array(askAttachmentSummarySchema),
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
  })
  .superRefine((turn, ctx) => {
    if (turn.question.length === 0 && turn.attachments.length === 0) {
      ctx.addIssue({
        code: "custom",
        message: "A turn needs a question or at least one attachment.",
      });
    }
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
export const askInteractionSchema = z
  .strictObject({
    id: uuid,
    documentId: uuid,
    revisionId: uuid,
    blockId: uuid,
    question: z.string().max(4000),
    attachments: z.array(askAttachmentSummarySchema),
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
  })
  .superRefine((interaction, ctx) => {
    if (
      interaction.question.length === 0 &&
      interaction.attachments.length === 0
    ) {
      ctx.addIssue({
        code: "custom",
        message: "An interaction needs a question or at least one attachment.",
      });
    }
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
