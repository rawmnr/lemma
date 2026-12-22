import { z } from "zod";
import {
  DEFAULT_AGENT_READ_PAGE_SIZE,
  MAX_AGENT_READ_PAGE_SIZE,
} from "./agent-read.js";
import { conversationIntentSchema, conversationKindSchema } from "./ask.js";
import { MAX_LEARNER_ANSWER_LENGTH } from "./limits.js";

const uuid = z.uuid();

/**
 * D2-A agent reads: owner-wide discovery of tutor conversations and bounded
 * reads of their committed messages.
 *
 * Both input schemas are strict and define everything the agent can ask for;
 * the server functions are transport-free (the parent wires validation,
 * authorization and HTTP).
 *
 * P2.0-E: discovery and retrieval cover BOTH conversation kinds. A block
 * conversation carries its full document anchor triple and no intent; a
 * global conversation (onboarding / learning) carries no anchors and an
 * intent. The descriptor mirrors the `tutor_conversations` CHECK constraint,
 * so the two kinds can never be confused on the wire.
 *
 * Keyset cursors are opaque strings `"<timestamp>|<uuid>"` rendered by the
 * server with PostgreSQL microsecond precision (to_char ... US) and the row
 * id of the last returned message; the keyset predicate re-parses the
 * timestamp with `::timestamptz`, so the position round-trips exactly. A
 * cursor carries only position values — never the owner or a filter — and
 * never grants access; the server re-derives owner scope from the principal
 * and reapplies the current query on every page.
 */

export const MAX_AGENT_CONVERSATION_CURSOR_LENGTH = 128;

/**
 * Hard ceiling on one committed message's characters, in code points.
 * Aligned on MAX_LEARNER_ANSWER_LENGTH so a committed learner answer never
 * fails this schema: the independent agent-tool budget is the byte ceiling
 * of a whole read page (MAX_AGENT_READ_RESULT_BYTES, 32768), enforced by the
 * server's page assembly — a message that cannot fit an otherwise empty
 * page is omitted explicitly ("too_large"), never truncated, dropped or
 * rejected. The maximum text the page machinery can deliver is bounded by
 * that byte ceiling (at most 32_768 ASCII code points), which stays within
 * this ceiling, so every delivered message validates. A committed question
 * is at most 4_000 code points.
 */
export const MAX_AGENT_CONVERSATION_MESSAGE_TEXT = MAX_LEARNER_ANSWER_LENGTH;

const discoveryLimit = z
  .number()
  .int()
  .min(1)
  .max(MAX_AGENT_READ_PAGE_SIZE)
  .default(DEFAULT_AGENT_READ_PAGE_SIZE);
const messageLimit = z
  .number()
  .int()
  .min(1)
  .max(20)
  .default(DEFAULT_AGENT_READ_PAGE_SIZE);

const after = z.string().min(1).max(MAX_AGENT_CONVERSATION_CURSOR_LENGTH);

const runStatus = z.enum([
  "queued",
  "running",
  "succeeded",
  "failed",
  "cancellation_requested",
  "cancelled",
]);

/**
 * Bounded descriptor of one owned conversation, block or global: the
 * existing identity and state, the kind and (for global conversations) the
 * intent, the anchor triple that is non-null exactly for block conversations,
 * plus the immutable published revision's title when the revision row is
 * visible to the owner (the LEFT JOIN yields null when it is absent — a
 * missing revision never hides the conversation from discovery).
 */
export const agentConversationDescriptorSchema = z
  .strictObject({
    id: uuid,
    kind: conversationKindSchema,
    documentId: uuid.nullable(),
    revisionId: uuid.nullable(),
    blockId: uuid.nullable(),
    intent: conversationIntentSchema.nullable(),
    state: z.enum(["active", "inconsistent"]),
    documentTitle: z.string().max(200).nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .superRefine((conversation, ctx) => {
    // Mirrors the migration CHECK: a block conversation always carries its
    // full anchor triple and no intent; a global one the reverse.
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
      conversation.kind === "global" &&
      (anchored || conversation.intent === null)
    ) {
      ctx.addIssue({
        code: "custom",
        message: "A global conversation has no anchors and carries an intent.",
      });
    }
  });

export const agentListConversationsInputSchema = z.strictObject({
  /** Narrow discovery to one document; absent lists the whole owner scope. */
  documentId: uuid.optional(),
  /** Narrow discovery to one conversation kind; absent lists both kinds. */
  kind: conversationKindSchema.optional(),
  /** Opaque keyset cursor (the `next` of the previous page). */
  after: after.optional(),
  limit: discoveryLimit,
});

export const agentListConversationsResultSchema = z.strictObject({
  conversations: z
    .array(agentConversationDescriptorSchema)
    .max(MAX_AGENT_READ_PAGE_SIZE),
  /** Continuation cursor, or null when this is the last page. */
  next: z.string().max(MAX_AGENT_CONVERSATION_CURSOR_LENGTH).nullable(),
});

/**
 * One committed tutor message: `question` always, `answer` only for the
 * turn's own succeeded run (an answer row of a failed, cancelled, stale or
 * foreign run never appears). `text` is null exactly when `omitted` explains
 * why the content is absent: a message that cannot fit into an otherwise
 * empty page is omitted explicitly ("too_large"), never truncated or
 * dropped. A complete message that fits alone but not in the remaining page
 * is returned on the next page. The omitted content remains durably stored,
 * but D2-A has no direct content-continuation operation.
 */
export const agentTutorMessageSchema = z
  .strictObject({
    /** Stable tutor_messages row id. */
    id: uuid,
    /** Durable agent run id that produced this message. */
    runId: uuid,
    role: z.enum(["question", "answer"]),
    status: runStatus,
    errorCode: z.string().max(80).nullable(),
    createdAt: z.iso.datetime(),
    text: z.string().max(MAX_AGENT_CONVERSATION_MESSAGE_TEXT).nullable(),
    omitted: z.literal("too_large").nullable(),
  })
  .superRefine((message, ctx) => {
    if ((message.omitted === null) !== (message.text !== null)) {
      ctx.addIssue({
        code: "custom",
        message: "text is present exactly when the message is not omitted.",
      });
    }
  });

export const agentReadConversationInputSchema = z.strictObject({
  conversationId: uuid,
  /** Direct-evidence follow-up: isolate the turn of one durable run id. */
  runId: uuid.optional(),
  /** Opaque keyset cursor (the `next` of the previous page). */
  after: after.optional(),
  limit: messageLimit,
});

export const agentReadConversationResultSchema = z.strictObject({
  conversation: agentConversationDescriptorSchema,
  messages: z.array(agentTutorMessageSchema).max(20),
  /** Continuation cursor, or null when this is the last page. */
  next: z.string().max(MAX_AGENT_CONVERSATION_CURSOR_LENGTH).nullable(),
});

export type AgentConversationDescriptor = z.infer<
  typeof agentConversationDescriptorSchema
>;
export type AgentListConversationsInput = z.infer<
  typeof agentListConversationsInputSchema
>;
export type AgentListConversationsResult = z.infer<
  typeof agentListConversationsResultSchema
>;
export type AgentTutorMessage = z.infer<typeof agentTutorMessageSchema>;
export type AgentReadConversationInput = z.infer<
  typeof agentReadConversationInputSchema
>;
export type AgentReadConversationResult = z.infer<
  typeof agentReadConversationResultSchema
>;
