import { z } from "zod";

import { identifierSchema, inkStrokeSchema, pageScopeSchema } from "./ink.js";
import { MAX_LEARNER_ANSWER_LENGTH } from "./limits.js";

const uuid = z.uuid();

export const askMarkedBlockIdsSchema = z.array(uuid).max(10_000);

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
 * P2.0-E: the intent of a global (not document-anchored) conversation.
 * `onboarding` runs the conversational onboarding task skill; `learning` is
 * an ordinary free learning conversation. Block-anchored tutor
 * conversations carry no intent.
 */
export const conversationIntentSchema = z.enum(["onboarding", "learning"]);
export type ConversationIntent = z.infer<typeof conversationIntentSchema>;

/** P2.0-E: block-anchored tutor conversation vs global conversation. */
export const conversationKindSchema = z.enum(["block", "global"]);
export type ConversationKind = z.infer<typeof conversationKindSchema>;
/**
 * P2.0-F: optional typed Atlas subject of a global conversation. The id
 * references the learner's own learning-graph entity; the server persists it
 * with composite owner FK columns so neither existence nor ownership ever
 * relies on client labels or UUID syntax.
 */
export const conversationSubjectSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("domain"), id: uuid }),
  z.strictObject({ kind: z.literal("concept"), id: uuid }),
  z.strictObject({ kind: z.literal("skill"), id: uuid }),
]);
export type ConversationSubject = z.infer<typeof conversationSubjectSchema>;

/** Hard ceiling of an auto-generated conversation title (P2.0-F #58). */
export const MAX_CONVERSATION_TITLE_LENGTH = 80;
/**
 * Bound on one keyset cursor of the owner-scoped entity conversation
 * listing: fixed `YYYY-MM-DDTHH:mm:ss.SSSSSSZ|id` (24 + 1 + 36 chars).
 */
export const MAX_CONVERSATION_CURSOR_LENGTH = 64;
/** Default and maximum page size of the entity conversation listing. */
export const MAX_SUBJECT_CONVERSATION_PAGE_SIZE = 50;

/** Maximum length of a trimmed Ask question, in Unicode code points. */
export const MAX_ASK_QUESTION_LENGTH = 4_000;

/**
 * P1.2-A contextual Ask submission, extended (P1.2-D2) with optional typed
 * attachments. The interaction contract stays independent of input modality:
 * text-only questions work unchanged; `question` may be empty only when at
 * least one attachment is present (handwritten-only submission). When
 * `conversationId` is present the ask is one turn of a persistent tutor
 * conversation: anchored to the same document/revision/block for `block`
 * conversations, or to no document at all (with `intent`) for `global`
 * conversations (P2.0-E). A standalone ask (no `conversationId`) always
 * carries the full anchor triple.
 */
export const contextualAskRequestSchema = z
  .strictObject({
    idempotencyKey: uuid,
    documentId: uuid.optional(),
    revisionId: uuid.optional(),
    blockId: uuid.optional(),
    question: z.string().trim().max(MAX_ASK_QUESTION_LENGTH),
    conversationId: uuid.optional(),
    /**
     * P2.0-E: intent of a global conversation turn. Only meaningful together
     * with `conversationId`; admission verifies it matches the conversation.
     */
    intent: conversationIntentSchema.optional(),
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
    // P2.0-E: the anchor triple is all-or-nothing; a standalone ask always
    // carries it, a global conversation turn never does (admission enforces).
    const anchors = [request.documentId, request.revisionId, request.blockId];
    const anchorCount = anchors.filter((a) => a !== undefined).length;
    if (anchorCount !== 0 && anchorCount !== 3) {
      ctx.addIssue({
        code: "custom",
        path: ["documentId"],
        message:
          "documentId, revisionId and blockId must be given together or not at all.",
      });
    }
    if (anchorCount === 0 && request.conversationId === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["documentId"],
        message:
          "A standalone ask needs documentId, revisionId and blockId; a conversation turn needs conversationId.",
      });
    }
    if (request.intent !== undefined && request.conversationId === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["intent"],
        message: "An intent requires a conversationId.",
      });
    }
  });

/** Explicitly start a new tutor conversation on a semantic block. */
export const startBlockConversationRequestSchema = z.strictObject({
  documentId: uuid,
  revisionId: uuid,
  blockId: uuid,
});

/**
 * P2.0-E: explicitly start a global conversation (conversational onboarding
 * or free learning) without a document anchor. P2.0-F: may carry the typed
 * Atlas subject the conversation is about; the id is validated against the
 * learner's own graph by the server (composite owner FK), never trusted from
 * the label.
 */
export const startGlobalConversationRequestSchema = z.strictObject({
  intent: conversationIntentSchema,
  subject: conversationSubjectSchema.optional(),
});

/** Start a block-anchored or a global conversation. */
export const startConversationRequestSchema = z.union([
  startBlockConversationRequestSchema,
  startGlobalConversationRequestSchema,
]);
/**
 * P2.0-F: optional body of the standalone learning-conversation start (the
 * Atlas CTA): a typed Atlas subject the conversation is about. Absent body
 * starts an unattached learning conversation, exactly as before.
 */
export const startLearningConversationRequestSchema = z.strictObject({
  subject: conversationSubjectSchema.optional(),
});

/**
 * Stable conversation identity. Block conversations are scoped to owner,
 * document, revision and semantic block; global conversations (P2.0-E) have
 * null anchors and carry an `intent`. Standalone Ask interactions (no
 * conversationId) are unaffected and keep their own history. `state` is
 * 'inconsistent' when a committed turn failed with SESSION_INCONSISTENT or
 * SESSION_MODEL_MISMATCH (the durable Pi session could not be verified
 * against committed turns): the conversation stays readable but admits no
 * new turns.
 */
export const tutorConversationSchema = z
  .strictObject({
    id: uuid,
    kind: conversationKindSchema,
    documentId: uuid.nullable(),
    revisionId: uuid.nullable(),
    blockId: uuid.nullable(),
    intent: conversationIntentSchema.nullable(),
    /**
     * P2.0-F: learner-facing title of a global conversation, null until the
     * first committed answer triggers generation (and null on any failure).
     * Block conversations never carry one. Defaulted to null so pre-F shapes
     * parsed by this contract stay valid; the server always includes it.
     */
    title: z
      .string()
      .max(MAX_CONVERSATION_TITLE_LENGTH)
      .nullable()
      .default(null),
    /**
     * P2.0-F: the typed Atlas entity the conversation is about; absent (or
     * null) when the conversation is not attached to an entity. Block
     * conversations never carry one.
     */
    subject: conversationSubjectSchema.nullable().optional(),
    state: z.enum(["active", "inconsistent"]),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .superRefine((conversation, ctx) => {
    // Mirrors the migration CHECK: a block conversation always carries its
    // full anchor triple, no intent and no metadata; a global one never
    // carries anchors and always carries an intent.
    const anchored =
      conversation.documentId !== null &&
      conversation.revisionId !== null &&
      conversation.blockId !== null;
    if (
      conversation.kind === "block" &&
      (!anchored || conversation.intent !== null)
    ) {
      ctx.addIssue({
        code: "custom",
        message: "A block conversation needs its anchor triple and no intent.",
      });
    }
    if (
      conversation.kind === "block" &&
      (conversation.title !== null || conversation.subject !== undefined)
    ) {
      ctx.addIssue({
        code: "custom",
        message: "A block conversation carries no title or subject.",
      });
    }
    if (
      conversation.kind === "global" &&
      (anchored || conversation.intent === null)
    ) {
      ctx.addIssue({
        code: "custom",
        message: "A global conversation has no anchors and carries an intent.",
      });
    }
  });

/**
 * Token usage for one turn (#87): nullable input/output counts as persisted
 * on the run. Absent values are never invented — a null field means the
 * provider did not report it.
 */
export const turnUsageSchema = z.strictObject({
  inputTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
});

/**
 * One committed turn: the question (possibly empty for a handwritten-only
 * turn, which then always carries attachments), the answer only when
 * succeeded, and the content fingerprints of the accepted attachments.
 * #87: `startedAt` and `usage` expose the run metadata already persisted on
 * `app.agent_runs` so the Agent action bar can show duration, token totals
 * and throughput. All new fields are nullable for backward compatibility.
 */
export const tutorTurnSchema = z
  .strictObject({
    runId: uuid,
    question: z.string().max(MAX_ASK_QUESTION_LENGTH),
    answer: z
      .strictObject({ text: z.string().min(1).max(MAX_LEARNER_ANSWER_LENGTH) })
      .nullable(),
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
    startedAt: z.iso.datetime().nullish(),
    usage: turnUsageSchema.nullish(),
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
 * P2.0-F: one page of the owner-scoped conversations attached to one Atlas
 * entity. Keyset-paginated on the stable (updated_at, id) order; `nextBefore`
 * carries the exact last row's cursor and is null on the last page.
 */
export const subjectConversationPageSchema = z
  .object({
    conversations: z
      .array(tutorConversationSchema)
      .max(MAX_SUBJECT_CONVERSATION_PAGE_SIZE),
    nextBefore: z.string().max(MAX_CONVERSATION_CURSOR_LENGTH).nullable(),
  })
  .strict();
export type SubjectConversationPage = z.infer<
  typeof subjectConversationPageSchema
>;

/**
 * P2.0-E: the admitted turn of a global conversation (onboarding or free
 * learning), as returned by the Ask submission route when the request carries
 * a global `conversationId`. `id` is the durable run id; the answer is
 * present only when the run succeeded.
 */
export const globalConversationTurnSchema = z
  .strictObject({
    id: uuid,
    conversationId: uuid,
    intent: conversationIntentSchema,
    question: z.string().max(MAX_ASK_QUESTION_LENGTH),
    attachments: z.array(askAttachmentSummarySchema),
    status: z.enum([
      "queued",
      "running",
      "succeeded",
      "failed",
      "cancellation_requested",
      "cancelled",
    ]),
    answer: z
      .strictObject({ text: z.string().min(1).max(MAX_LEARNER_ANSWER_LENGTH) })
      .nullable(),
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
export type GlobalConversationTurn = z.infer<
  typeof globalConversationTurnSchema
>;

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
    question: z.string().max(MAX_ASK_QUESTION_LENGTH),
    attachments: z.array(askAttachmentSummarySchema),
    status: z.enum([
      "queued",
      "running",
      "succeeded",
      "failed",
      "cancellation_requested",
      "cancelled",
    ]),
    answer: z
      .strictObject({ text: z.string().min(1).max(MAX_LEARNER_ANSWER_LENGTH) })
      .nullable(),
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
export type StartConversationRequest = z.input<
  typeof startConversationRequestSchema
>;
export type StartLearningConversationRequest = z.input<
  typeof startLearningConversationRequestSchema
>;
export type TutorConversation = z.infer<typeof tutorConversationSchema>;
export type TutorTurn = z.infer<typeof tutorTurnSchema>;
export type TurnUsage = z.infer<typeof turnUsageSchema>;
export type TutorConversationDetail = z.infer<
  typeof tutorConversationDetailSchema
>;
export type ConversationSubjectInput = z.input<
  typeof conversationSubjectSchema
>;
export type StartConversationSubject = z.input<
  typeof conversationSubjectSchema
>;
