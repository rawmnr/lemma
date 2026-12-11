import { z } from "zod";
import { graphCharLength, isValidGraphText } from "./graph.js";

/**
 * P2.0-C personal memory contracts.
 *
 * USER.md and SOUL.md are durable, editable, learner-owned Markdown
 * documents, stored as one append-only versioned document per logical
 * identity (owner, kind): every committed revision is one row of
 * `app.personal_memory_revisions`, and the latest committed revision is the
 * current document. A new account has no rows: USER.md is logically empty
 * and SOUL.md resolves to the bundled default below, both at revision 0
 * (`isDefault: true`); an explicitly saved empty document at revision > 0
 * is an intentional learner edit, not a regenerated default. Reads never
 * create rows.
 *
 * Trust boundary: no input contract carries an owner id or an origin —
 * the server derives both from the trusted principal and the operation.
 * Learner updates (over HTTP or the transport-free service) always get
 * `learner` origin; only the internal `updateLearnerProfileFromAgent`
 * operation assigns `agent`, targets USER.md only, and requires a source
 * run id plus a non-blank rationale. Every mutation requires a stable
 * `idempotencyKey` (reused verbatim across retries) and the caller's
 * `expectedRevision`; the stored mutation result carries the revision
 * identity and metadata only, never the Markdown body.
 *
 * Text uses the same PostgreSQL-compatible well-formedness rule as the
 * graph (no NUL, no unpaired surrogates, never rewritten) and bounds count
 * Unicode code points exactly as `char_length` does. UUIDs are lowercased
 * to PostgreSQL's canonical form at this boundary.
 */

/** USER.md content bound, in Unicode code points. */
export const MAX_USER_DOCUMENT_LENGTH = 12_000;
/** SOUL.md content bound, in Unicode code points. */
export const MAX_SOUL_DOCUMENT_LENGTH = 4_000;
/** Optional change-rationale bound, in Unicode code points. */
export const MAX_MEMORY_RATIONALE_LENGTH = 1_000;
/** Default and maximum page size for revision history. */
export const MAX_MEMORY_PAGE_SIZE = 100;
/**
 * Bound on one encoded revision-history cursor. The cursor is
 * {"revision":<positive int4>}; 24 JSON bytes encode to 32 base64url
 * characters, so no server-generated cursor can exceed 64.
 */
export const MAX_MEMORY_CURSOR_LENGTH = 64;

/** The only supported personal-memory document kinds. */
export const memoryDocumentKindSchema = z.enum(["user", "soul"]);
export type MemoryDocumentKind = z.infer<typeof memoryDocumentKindSchema>;

/** Presentation names of the two documents. */
export const MEMORY_DOCUMENT_NAMES: Record<
  MemoryDocumentKind,
  "USER.md" | "SOUL.md"
> = {
  user: "USER.md",
  soul: "SOUL.md",
};

/** Revision origin, assigned by the server operation, never by input. */
export const memoryRevisionOriginSchema = z.enum(["learner", "agent"]);
export type MemoryRevisionOrigin = z.infer<typeof memoryRevisionOriginSchema>;

/**
 * The bundled default SOUL.md of a new account: a short, neutral personal
 * tutor persona. It is application-owned context, not a stored row, and it
 * must not duplicate the invariant system rules (authorization, evidence
 * admission, mastery policy, tool restrictions), which live outside these
 * documents and cannot be altered by them.
 */
export const DEFAULT_SOUL_CONTENT = `# SOUL.md — how LEMMA teaches you

You are a rigorous, clear, curious and adaptable personal tutor.

- Explain accurately and admit uncertainty instead of inventing facts.
- Prefer concrete examples and plain language before formalism; use equations when they clarify.
- Ask a clarifying question only when it materially changes the answer.
- Challenge shaky reasoning respectfully, and correct mistakes directly.
- Keep answers focused on what was asked; offer to go deeper when the learner wants it.
`;

/** The content bound of one document kind, in code points. */
export function memoryDocumentContentMax(kind: MemoryDocumentKind): number {
  return kind === "user" ? MAX_USER_DOCUMENT_LENGTH : MAX_SOUL_DOCUMENT_LENGTH;
}

const uuid = z
  .string()
  .uuid()
  .transform((value) => value.toLowerCase());
const idempotencyKey = uuid;

/**
 * Bounded Markdown text, validated against the storage contract the way
 * PostgreSQL measures it: zod 4's string bounds and `codePointLength` both
 * count Unicode code points exactly as `char_length` does, and the
 * well-formedness rule rejects NUL and unpaired surrogates verbatim — so
 * every accepted value satisfies the migration's CHECK, and nothing is
 * truncated, normalized or rewritten. Empty content is valid (an explicit
 * empty edit); a mandatory rationale must additionally be non-blank.
 */
function memoryTextField(max: number, label: string, required: boolean) {
  // The raw bound counts UTF-16 code units (zod's .max), the storage
  // bound counts code points (char_length): one code point is at most two
  // code units, so a raw bound of 2*max admits every string the code-point
  // check below accepts, and the superRefine enforces the storage limit.
  const base = required
    ? z
        .string()
        .min(1)
        .max(max * 2)
    : z.string().max(max * 2);
  return base.superRefine((value, ctx) => {
    if (value.length === 0) return;
    if (required && value.trim().length === 0) {
      ctx.addIssue({
        code: "custom",
        message: `${label} must not be blank.`,
      });
      return;
    }
    if (!isValidGraphText(value)) {
      ctx.addIssue({
        code: "custom",
        message: `${label} must not contain NUL or unpaired surrogates.`,
      });
      return;
    }
    if (graphCharLength(value) > max) {
      ctx.addIssue({
        code: "custom",
        message: `${label} exceeds the ${max}-character storage limit.`,
      });
    }
  });
}

/** Markdown content bound for one document kind. */
export function memoryDocumentContentSchema(kind: MemoryDocumentKind) {
  return memoryTextField(
    memoryDocumentContentMax(kind),
    `${MEMORY_DOCUMENT_NAMES[kind]} content`,
    false,
  );
}

/**
 * One learner update of one personal-memory document (HTTP
 * `PUT /api/memory/:kind` and the transport-free
 * `updatePersonalMemoryDocument`). Full-document replacement under
 * optimistic concurrency: `expectedRevision` must equal the current
 * revision, and `idempotencyKey` makes the mutation exactly-once — a retry
 * with the same key and content replays the recorded result, a reused key
 * with different content is a controlled conflict.
 */
export function memoryLearnerUpdateInputSchema(kind: MemoryDocumentKind) {
  return z
    .object({
      content: memoryDocumentContentSchema(kind),
      expectedRevision: z.number().int().nonnegative().max(2_147_483_647), // int4, the storage column type
      idempotencyKey,
      rationale: memoryTextField(
        MAX_MEMORY_RATIONALE_LENGTH,
        "Rationale",
        false,
      ).optional(),
    })
    .strict();
}

/**
 * The trusted internal agent update of USER.md
 * (`updateLearnerProfileFromAgent`; never exposed over public HTTP). The
 * kind is fixed to `user` here — an agent-originated update cannot target
 * SOUL.md, which stays learner-controlled. The source run must exist,
 * belong to the owner and have succeeded (validated by the service against
 * authoritative storage); the rationale is mandatory and non-blank.
 */
export const memoryAgentUpdateInputSchema = z
  .object({
    kind: z.literal("user"),
    content: memoryDocumentContentSchema("user"),
    expectedRevision: z.number().int().nonnegative().max(2_147_483_647), // int4, the storage column type
    idempotencyKey,
    rationale: memoryTextField(MAX_MEMORY_RATIONALE_LENGTH, "Rationale", true),
    runId: uuid,
  })
  .strict();
export type MemoryAgentUpdateInput = z.input<
  typeof memoryAgentUpdateInputSchema
>;

/** The current document of one kind, defaults included. */
export const memoryDocumentSchema = z
  .object({
    kind: memoryDocumentKindSchema,
    name: z.enum(["USER.md", "SOUL.md"]),
    revision: z.number().int().nonnegative(),
    content: z.string(),
    origin: memoryRevisionOriginSchema.nullable(),
    rationale: z.string().nullable(),
    sourceRunId: uuid.nullable(),
    createdAt: z.iso.datetime().nullable(),
    /** True at revision 0: the sparse default, no row was ever persisted. */
    isDefault: z.boolean(),
  })
  .strict();
export type MemoryDocument = z.infer<typeof memoryDocumentSchema>;

/** One committed revision with its full Markdown body. */
export const memoryRevisionSchema = z
  .object({
    kind: memoryDocumentKindSchema,
    revision: z.number().int().positive(),
    content: z.string(),
    origin: memoryRevisionOriginSchema,
    rationale: z.string().nullable(),
    sourceRunId: uuid.nullable(),
    createdAt: z.iso.datetime(),
  })
  .strict();
export type MemoryRevision = z.infer<typeof memoryRevisionSchema>;

/**
 * One revision-history entry: metadata only, never the Markdown body.
 * Historical content is retrieved by its explicit revision identity.
 */
export const memoryRevisionMetaSchema = z
  .object({
    kind: memoryDocumentKindSchema,
    revision: z.number().int().positive(),
    origin: memoryRevisionOriginSchema,
    rationale: z.string().nullable(),
    sourceRunId: uuid.nullable(),
    createdAt: z.iso.datetime(),
  })
  .strict();
export type MemoryRevisionMeta = z.infer<typeof memoryRevisionMetaSchema>;

/** One page of a document's bounded revision history, newest first. */
export const memoryRevisionPageSchema = z
  .object({
    revisions: z.array(memoryRevisionMetaSchema).max(MAX_MEMORY_PAGE_SIZE),
    nextAfter: z.string().max(MAX_MEMORY_CURSOR_LENGTH).nullable(),
  })
  .strict();
export type MemoryRevisionPage = z.infer<typeof memoryRevisionPageSchema>;

/**
 * Result of one personal-memory mutation. It carries the committed revision
 * identity and metadata only — never the Markdown body, which belongs
 * exclusively to the versioned table; a replay resolves the original content
 * by its immutable revision identity. `unchanged` marks the
 * identical-content no-op: the expected revision matched and the proposed
 * content was byte-identical to the current document, so no new revision
 * was created.
 */
export const memoryMutationResultSchema = z
  .object({
    kind: memoryDocumentKindSchema,
    revision: z.number().int().nonnegative(),
    origin: memoryRevisionOriginSchema,
    rationale: z.string().nullable(),
    sourceRunId: uuid.nullable(),
    createdAt: z.iso.datetime(),
    unchanged: z.boolean(),
    replayed: z.boolean(),
  })
  .strict();
export type MemoryMutationResult = z.infer<typeof memoryMutationResultSchema>;

/**
 * The bounded personal-context snapshot for the future Pi integration: both
 * documents of one owner, read from one consistent PostgreSQL snapshot.
 */
export const memorySnapshotSchema = z
  .object({
    user: memoryDocumentSchema,
    soul: memoryDocumentSchema,
  })
  .strict();
export type MemorySnapshot = z.infer<typeof memorySnapshotSchema>;
