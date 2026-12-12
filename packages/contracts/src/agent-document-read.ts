import { z } from "zod";
import { isValidGraphText } from "./graph.js";
import {
  documentBlockTypeSchema,
  documentSummarySchema,
  headingBlockSchema,
  paragraphBlockSchema,
  equationBlockSchema,
  codeBlockSchema,
  exampleBlockSchema,
  exerciseBlockSchema,
} from "./documents.js";

const text = (max: number) => z.string().trim().min(1).max(max);
export const MAX_AGENT_LIBRARY_CURSOR_LENGTH = 256;

/** A block position inside an immutable revision: 0-based, blocks max 40. */
const ordinalSchema = z.number().int().min(0).max(39);

/**
 * D2-A agent reads: published document discovery and immutable block reads.
 *
 * Both input schemas are strict and define everything the agent can ask for;
 * the server functions are transport-free (the parent wires validation,
 * authorization and HTTP).
 */

export const agentSearchLibraryInputSchema = z.strictObject({
  /** Literal case-insensitive match on title or summary; empty lists all. */
  q: z
    .string()
    .trim()
    .max(200)
    .refine(isValidGraphText, "Invalid Unicode text.")
    .default(""),
  limit: z.number().int().min(1).max(50).default(20),
  /**
   * Opaque keyset cursor returned as `next` by a previous page. It carries
   * only the exact published-at timestamp (PG microsecond precision) and the
   * document id of the last returned item: never the owner or the query, so
   * it cannot move across scopes. The server re-derives the owner from the
   * principal and re-applies the fresh query, and validates the position
   * against the owner's own rows.
   */
  cursor: z.string().max(MAX_AGENT_LIBRARY_CURSOR_LENGTH).optional(),
});

export const agentSearchLibraryItemSchema = documentSummarySchema.extend({
  summary: text(1000),
});

export const agentSearchLibraryResultSchema = z.strictObject({
  items: z.array(agentSearchLibraryItemSchema).max(50),
  /** Continuation cursor, or null when this is the last page. */
  next: z.string().max(MAX_AGENT_LIBRARY_CURSOR_LENGTH).nullable(),
});

export const agentReadDocumentInputSchema = z.discriminatedUnion("mode", [
  z.strictObject({
    mode: z.literal("metadata"),
    documentId: z.uuid(),
    /** Optional exact immutable revision identity; omitted selects the published revision. */
    revisionId: z.uuid().optional(),
  }),
  z
    .strictObject({
      mode: z.literal("block"),
      documentId: z.uuid(),
      revisionId: z.uuid().optional(),
      /** Canonical block id (uuid). */
      blockId: z.uuid().optional(),
      /** Numeric ordinal within the immutable revision. */
      ordinal: ordinalSchema.optional(),
    })
    .refine(
      (value) => value.blockId !== undefined || value.ordinal !== undefined,
      { message: "block mode needs blockId or ordinal", path: ["blockId"] },
    ),
  z.strictObject({
    mode: z.literal("blocks"),
    documentId: z.uuid(),
    revisionId: z.uuid().optional(),
    limit: z.number().int().min(1).max(10).default(4),
    /** Resume after this ordinal (the `next` of the previous page). */
    after: ordinalSchema.optional(),
  }),
]);

const blockCompleteSchema = z.discriminatedUnion("type", [
  headingBlockSchema.extend({
    ordinal: ordinalSchema,
    oversized: z.literal(false),
  }),
  paragraphBlockSchema.extend({
    ordinal: ordinalSchema,
    oversized: z.literal(false),
  }),
  equationBlockSchema.extend({
    ordinal: ordinalSchema,
    oversized: z.literal(false),
  }),
  codeBlockSchema.extend({
    ordinal: ordinalSchema,
    oversized: z.literal(false),
  }),
  exampleBlockSchema.extend({
    ordinal: ordinalSchema,
    oversized: z.literal(false),
  }),
  exerciseBlockSchema.extend({
    ordinal: ordinalSchema,
    oversized: z.literal(false),
  }),
]);
const blockOversizedSchema = z.strictObject({
  oversized: z.literal(true),
  type: documentBlockTypeSchema,
  id: z.uuid(),
  ordinal: ordinalSchema,
});

/**
 * One canonical block in a read result: the complete immutable block plus its
 * ordinal, or an explicit oversized descriptor (content omitted whole, never
 * split) when the block alone would overflow the 32768-byte result budget.
 */
export const agentDocumentBlockResultSchema = z.discriminatedUnion(
  "oversized",
  [blockCompleteSchema, blockOversizedSchema],
);

const readMeta = {
  id: z.uuid(),
  revisionId: z.uuid(),
  publishedAt: z.iso.datetime(),
  title: text(200),
  summary: text(1000),
  /** Number of blocks in the immutable revision (bounds valid ordinals). */
  blockCount: z.number().int().min(1).max(40),
};

export const agentReadDocumentResultSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("metadata"),
    ...readMeta,
    blocks: z
      .array(
        z.strictObject({
          id: z.uuid(),
          type: documentBlockTypeSchema,
          ordinal: ordinalSchema,
        }),
      )
      .max(40),
  }),
  z.strictObject({
    kind: z.literal("block"),
    ...readMeta,
    block: agentDocumentBlockResultSchema,
  }),
  z.strictObject({
    kind: z.literal("blocks"),
    ...readMeta,
    blocks: z.array(agentDocumentBlockResultSchema).max(10),
    /** Ordinal to pass as `after` for the next page, or null at the end. */
    next: ordinalSchema.nullable(),
  }),
]);

export type AgentSearchLibraryInput = z.input<
  typeof agentSearchLibraryInputSchema
>;
export type AgentSearchLibraryItem = z.infer<
  typeof agentSearchLibraryItemSchema
>;
export type AgentSearchLibraryResult = z.infer<
  typeof agentSearchLibraryResultSchema
>;
export type AgentReadDocumentInput = z.input<
  typeof agentReadDocumentInputSchema
>;
export type AgentReadDocumentResult = z.infer<
  typeof agentReadDocumentResultSchema
>;
export type AgentDocumentBlockResult = z.infer<
  typeof agentDocumentBlockResultSchema
>;
