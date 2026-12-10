import { z } from "zod";

/**
 * P1.2-D1 annotation synchronization contract (version 1).
 *
 * An *annotation* is one independently versioned ink unit on one page of one
 * immutable document revision. Its identity is
 * (owner, document, revision, layout, page, annotation id): the id is stable and
 * client-generated, scoped by an explicit epoch so ink created after an explicit
 * Clear gets a new identity instead of resurrecting a tombstone, and the server
 * refuses to read or write it under any other owner, document, revision, layout
 * or page, so ink can never be silently relocated onto another layout identity.
 *
 * The payload preserves what the capture engine recorded, losslessly and in
 * order: every stroke with every vector sample (page-normalized x/y), the
 * pen/eraser tool, per-sample time and pressure when the digitizer provided
 * them, each stroke's position in the page history, the semantic anchor (a block
 * id or the page itself) and stable capture timestamps. Eraser operations are
 * strokes like any other, so a restoring client replays the same ordered history
 * through the same deterministic rule instead of trusting a second, divergent
 * erase model. Annotations are bounded, and a bounded snapshot is never silently
 * truncated: a client that cannot express a page within these limits must fail
 * visibly rather than send a lossy or partially destructive payload. ONYX
 * view-pixel `sourcePoint`s are *not* synchronized: they are layout-relative and
 * would relocate ink if replayed on another layout.
 *
 * Operations are the whole synchronization protocol: a `put` carries the latest
 * full snapshot of one annotation, a `delete` is an explicit tombstone. Every
 * operation has a client-generated `opId`, persisted with the complete immutable
 * request before its first send, and a `baseSeq` (the server sequence the client
 * last acknowledged, 0 for "never synchronized"). The server fingerprints the
 * canonical request, applies an operation only when `baseSeq` matches its
 * current row, refuses a reused `opId` carrying different content, and replays a
 * repeated operation with its *original* outcome — a replayed refusal is never
 * reported as success.
 */

export const INK_ANNOTATION_VERSION = 1;
export const MAX_ANNOTATION_STROKES = 256;
export const MAX_STROKE_SAMPLES = 4096;
export const MAX_ANNOTATION_SAMPLES = 24_000;
export const MAX_ANNOTATION_OPS = 32;
/** Hard ceiling on one serialized annotation payload (server CHECK mirrors it). */
export const MAX_ANNOTATION_BYTES = 128 * 1024;
/** Ceiling on one whole-page snapshot, so one bridge message always fits. */
export const MAX_PAGE_SNAPSHOT_BYTES = 192 * 1024;
/** Ceiling on one restore chunk, so one bridge message always fits. */
export const MAX_RESTORE_BYTES = 160 * 1024;
export const MAX_RESTORE_ANNOTATIONS = 16;
/** Server-side ceiling on one request body, enforced before JSON parsing. */
export const MAX_OPERATION_BATCH_BYTES = 1024 * 1024;
/** Page-scoped read page size (the client pages until `nextAfter` is null). */
export const MAX_LISTED_ANNOTATIONS = 32;

export const identifierSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/, "Expected an identifier of [A-Za-z0-9_-]");
const identifier = identifierSchema;
export const pageScopeSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-z0-9-]+$/, "Expected a sanitized page identity token");
const pageScope = pageScopeSchema;

/** [page-normalized x, page-normalized y, ms since stroke start, pressure]. */
const unit = z.number().finite().min(0).max(1);
export const inkSampleSchema = z.tuple([
  unit,
  unit,
  z.number().int().nonnegative().nullable(),
  unit.nullable(),
]);

export const inkAnchorSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("page") }),
  z.strictObject({ kind: z.literal("block"), blockId: identifier }),
]);
export type InkAnchor = z.infer<typeof inkAnchorSchema>;

export const inkStrokeSchema = z.strictObject({
  id: identifier,
  tool: z.enum(["pen", "eraser"]),
  /**
   * Position of this stroke in the page's stroke history (0-based, across all
   * annotations of the page). Erasing is order-dependent, so a restoring client
   * replays strokes by `order`, not by annotation grouping.
   */
  order: z.number().int().nonnegative(),
  samples: z.array(inkSampleSchema).min(1).max(MAX_STROKE_SAMPLES),
});
export type InkStroke = z.infer<typeof inkStrokeSchema>;

export const inkAnnotationPayloadSchema = z
  .strictObject({
    version: z.literal(INK_ANNOTATION_VERSION),
    anchor: inkAnchorSchema,
    /** Empty means "this anchor has no visible ink any more" (not a deletion). */
    strokes: z.array(inkStrokeSchema).max(MAX_ANNOTATION_STROKES),
    /** Stable: the first capture time of this annotation identity. */
    createdAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
  })
  .superRefine((payload, ctx) => {
    const ids = new Set<string>();
    let samples = 0;
    for (const stroke of payload.strokes) {
      if (ids.has(stroke.id)) {
        ctx.addIssue({
          code: "custom",
          message: `duplicate stroke id ${stroke.id}`,
        });
      }
      ids.add(stroke.id);
      samples += stroke.samples.length;
    }
    if (samples > MAX_ANNOTATION_SAMPLES) {
      ctx.addIssue({
        code: "custom",
        message: `more than ${MAX_ANNOTATION_SAMPLES} samples`,
      });
    }
    if (payload.updatedAtMs < payload.createdAtMs) {
      ctx.addIssue({
        code: "custom",
        message: "updatedAtMs precedes createdAtMs",
      });
    }
    if (JSON.stringify(payload).length > MAX_ANNOTATION_BYTES) {
      ctx.addIssue({ code: "custom", message: "annotation payload too large" });
    }
  });
export type InkAnnotationPayload = z.infer<typeof inkAnnotationPayloadSchema>;

const group = {
  documentId: z.uuid(),
  revisionId: z.uuid(),
  layoutId: pageScope,
  pageId: pageScope,
  annotationId: z.uuid(),
  /** Last acknowledged server sequence for this annotation (0 = never synchronized). */
  baseSeq: z.number().int().nonnegative(),
};

export const inkAnnotationOpSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    opId: z.uuid(),
    kind: z.literal("put"),
    ...group,
    payload: inkAnnotationPayloadSchema,
  }),
  z.strictObject({
    opId: z.uuid(),
    kind: z.literal("delete"),
    ...group,
    deletedAtMs: z.number().int().nonnegative(),
  }),
]);
export type InkAnnotationOp = z.infer<typeof inkAnnotationOpSchema>;

export const inkAnnotationOpRequestSchema = z.strictObject({
  ops: z.array(inkAnnotationOpSchema).min(1).max(MAX_ANNOTATION_OPS),
});
export type InkAnnotationOpRequest = z.infer<
  typeof inkAnnotationOpRequestSchema
>;

/**
 * Outcomes are the server's verdicts, never a client-side interpretation:
 * - `applied`  the write is stored at `seq`;
 * - `stale`    refused because `baseSeq` was not current; nothing changed;
 * - `rejected` refused permanently (unknown revision, foreign page identity,
 *              reused operation id with different content, deleted annotation).
 * `replayed` marks a repeated operation answered from the operation log.
 */
export const inkAnnotationOutcomeSchema = z.enum([
  "applied",
  "stale",
  "rejected",
]);
export type InkAnnotationOutcome = z.infer<typeof inkAnnotationOutcomeSchema>;

export const inkAnnotationAckSchema = z.strictObject({
  opId: z.uuid(),
  /** The annotation this operation addressed, as recorded by the server. */
  annotationId: z.uuid(),
  outcome: inkAnnotationOutcomeSchema,
  /** Resulting server sequence (0 when the operation stored nothing). */
  seq: z.number().int().nonnegative(),
  reason: z.string().min(1).max(120).nullable(),
  replayed: z.boolean(),
});
export type InkAnnotationAck = z.infer<typeof inkAnnotationAckSchema>;

export const inkAnnotationAckResponseSchema = z.strictObject({
  acks: z.array(inkAnnotationAckSchema),
});
export type InkAnnotationAckResponse = z.infer<
  typeof inkAnnotationAckResponseSchema
>;

/** One synchronized annotation as stored on the server (tombstones included). */
export const inkAnnotationSchema = z.strictObject({
  id: z.uuid(),
  documentId: z.uuid(),
  revisionId: z.uuid(),
  layoutId: pageScope,
  pageId: pageScope,
  seq: z.number().int().nonnegative(),
  deleted: z.boolean(),
  payload: inkAnnotationPayloadSchema.nullable(),
  updatedAt: z.iso.datetime(),
});
export type InkAnnotation = z.infer<typeof inkAnnotationSchema>;

/**
 * One page of one revision, ordered by annotation id. `nextAfter` is the cursor
 * of the next page of results or null when the listing is complete: a client
 * must keep reading until it sees null rather than assume a full first page is
 * everything.
 */
export const inkAnnotationPageSchema = z.strictObject({
  annotations: z.array(inkAnnotationSchema),
  nextAfter: z.uuid().nullable(),
});
export type InkAnnotationPage = z.infer<typeof inkAnnotationPageSchema>;
