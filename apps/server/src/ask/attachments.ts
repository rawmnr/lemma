import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";

import { sql } from "drizzle-orm";

import {
  MAX_ASK_IMAGE_BYTES,
  MAX_ASK_IMAGE_DIMENSION,
  MAX_ASK_INK_SNAPSHOT_BYTES,
  askAttachmentSchema,
  askAttachmentSummarySchema,
  canonicalJson,
  type AskAttachment,
  type AskAttachmentSummary,
  type DocumentAst,
  type InkSelectionSnapshot,
} from "@lemma/contracts";

import type { DbExecutor } from "../db/principal.js";
import { ApiError } from "../http/errors.js";

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const BASE64_RE =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
/** Bounded structural walk: chunk count and pixel ceilings keep validation cheap. */
const MAX_PNG_CHUNKS = 1024;
const MAX_PNG_PIXELS = MAX_ASK_IMAGE_DIMENSION * MAX_ASK_IMAGE_DIMENSION;
const PNG_CHUNK_TYPE_RE = /^[A-Za-z]{4}$/;

/**
 * Structural PNG validation with explicit ceilings. Walks the chunk list and
 * verifies every chunk CRC, so a forged 24-byte prefix (magic + IHDR only), a
 * truncated file or a corrupt IDAT all fail: the first chunk must be a 13-byte
 * IHDR whose dimensions match the declared ones, at least one IDAT must be
 * present, IEND must be the last chunk with no trailing bytes, and
 * width*height is capped. This is bounded validation (no inflate decode); the
 * byte cap is enforced by the caller.
 */
function validatePngStructure(bytes: Buffer, width: number, height: number) {
  const fail = (message: string): never => {
    throw new ApiError(400, "VALIDATION_ERROR", message);
  };
  if (bytes.length < 8 + 12 + 13 || !bytes.subarray(0, 8).equals(PNG_MAGIC)) {
    fail("Image crop is not a PNG.");
  }
  if (width * height > MAX_PNG_PIXELS) {
    fail("Image crop pixel count exceeds the ceiling.");
  }
  let offset = 8;
  let chunks = 0;
  let sawIhdr = false;
  let sawIdat = false;
  let sawIend = false;
  while (offset < bytes.length) {
    if (sawIend) fail("Image crop has trailing data after IEND.");
    if (++chunks > MAX_PNG_CHUNKS) fail("Image crop has too many chunks.");
    if (offset + 8 > bytes.length)
      fail("Image crop chunk header is truncated.");
    const length = bytes.readUInt32BE(offset);
    const type = bytes.subarray(offset + 4, offset + 8).toString("latin1");
    if (!PNG_CHUNK_TYPE_RE.test(type))
      fail("Image crop has an invalid chunk type.");
    if (length > bytes.length - offset - 12) {
      fail("Image crop chunk is truncated.");
    }
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const expectedCrc = bytes.readUInt32BE(dataEnd);
    const actualCrc = crc32(bytes.subarray(offset + 4, dataEnd)) >>> 0;
    if (actualCrc !== expectedCrc) {
      fail(`Image crop chunk ${type} has a corrupt CRC.`);
    }
    if (!sawIhdr) {
      if (type !== "IHDR" || length !== 13) {
        fail("Image crop PNG header is malformed.");
      }
      sawIhdr = true;
    } else if (type === "IHDR") {
      fail("Image crop has a duplicate IHDR chunk.");
    }
    if (type === "IDAT") sawIdat = true;
    if (type === "IEND") {
      if (length !== 0) fail("Image crop IEND chunk is malformed.");
      sawIend = true;
    }
    offset = dataEnd + 4;
  }
  if (!sawIhdr || !sawIdat || !sawIend) {
    fail("Image crop is incomplete (missing IHDR, IDAT or IEND).");
  }
}

export interface PreparedAttachment {
  summary: AskAttachmentSummary;
  /** Binary content for image attachments (bytea). */
  data: Buffer | null;
  /** JSON payload for ink/transcription attachments (jsonb). */
  payload: unknown;
}

function sha256Hex(buffer: Buffer | string): string {
  return createHash("sha256").update(buffer).digest("hex");
}

/**
 * Decodes and validates one PNG crop: strict base64, full structural PNG
 * validation (chunk walk with CRC checks — forged/truncated/corrupt files
 * fail), IHDR dimensions matching the declared ones, the decoded byte cap, the
 * pixel ceiling and the declared sha256. Anything else is rejected as
 * malformed learner data.
 */
export function decodePngCrop(attachment: {
  dataBase64: string;
  width: number;
  height: number;
  sha256: string;
}): Buffer {
  const { dataBase64, width, height, sha256 } = attachment;
  if (!BASE64_RE.test(dataBase64)) {
    throw new ApiError(
      400,
      "VALIDATION_ERROR",
      "Image crop is not valid base64.",
    );
  }
  const bytes = Buffer.from(dataBase64, "base64");
  if (bytes.length <= 0 || bytes.length > MAX_ASK_IMAGE_BYTES) {
    throw new ApiError(
      400,
      "VALIDATION_ERROR",
      `Image crop must be between 1 and ${MAX_ASK_IMAGE_BYTES} bytes.`,
    );
  }
  validatePngStructure(bytes, width, height);
  const ihdrWidth = bytes.readUInt32BE(16);
  const ihdrHeight = bytes.readUInt32BE(20);
  if (ihdrWidth !== width || ihdrHeight !== height) {
    throw new ApiError(
      400,
      "VALIDATION_ERROR",
      "Image crop dimensions do not match its PNG header.",
    );
  }
  if (sha256Hex(bytes) !== sha256) {
    throw new ApiError(
      400,
      "VALIDATION_ERROR",
      "Image crop sha256 does not match its content.",
    );
  }
  return bytes;
}

/**
 * Validates the ink snapshot against the resolved immutable revision: the
 * page identity must equal the ask anchor's document/revision, every referenced
 * block must exist in the revision AST, and the primary anchor block must be
 * among them. The client signature must equal the server-recomputed canonical
 * fingerprint, proving the snapshot was not altered in transit.
 */
export function validateInkSnapshot(
  snapshot: InkSelectionSnapshot,
  documentId: string,
  revisionId: string,
  blockId: string,
  ast: DocumentAst,
): void {
  if (
    snapshot.pageKey.documentId !== documentId ||
    snapshot.pageKey.revisionId !== revisionId
  ) {
    throw new ApiError(
      409,
      "ATTACHMENT_ANCHOR_MISMATCH",
      "The ink snapshot page identity does not match the submitted document and revision.",
    );
  }
  const blockIds = new Set(ast.blocks.map((block) => block.id));
  for (const candidate of snapshot.blocks) {
    if (!blockIds.has(candidate)) {
      throw new ApiError(
        400,
        "VALIDATION_ERROR",
        `Ink snapshot references block ${candidate}, which is not in this document revision.`,
      );
    }
  }
  if (!snapshot.blocks.includes(blockId)) {
    throw new ApiError(
      409,
      "ATTACHMENT_ANCHOR_MISMATCH",
      "The ink snapshot does not include the primary anchor block.",
    );
  }
  const { signature, ...content } = snapshot;
  if (sha256Hex(canonicalJson(content)) !== signature) {
    throw new ApiError(
      400,
      "VALIDATION_ERROR",
      "Ink snapshot signature does not match its content.",
    );
  }
}

/**
 * Validates and fingerprints every submitted attachment. Pure content checks
 * only (no database): returns the summaries stored in the run request plus
 * the storage rows (data/payload) persisted at admission. All submitted
 * content is treated as untrusted learner data and fully schema-checked.
 */
export function prepareAskAttachments(
  attachments: AskAttachment[] | undefined,
): PreparedAttachment[] {
  if (!attachments || attachments.length === 0) return [];
  return attachments.map((raw) => {
    const attachment = askAttachmentSchema.parse(raw);
    switch (attachment.kind) {
      case "ink": {
        const canonical = canonicalJson(attachment.snapshot);
        if (Buffer.byteLength(canonical, "utf8") > MAX_ASK_INK_SNAPSHOT_BYTES) {
          throw new ApiError(
            400,
            "VALIDATION_ERROR",
            "Ink snapshot too large.",
          );
        }
        const summary = askAttachmentSummarySchema.parse({
          kind: "ink",
          mime: "application/json",
          sha256: sha256Hex(canonical),
          sizeBytes: Buffer.byteLength(canonical, "utf8"),
        });
        return { summary, data: null, payload: attachment.snapshot };
      }
      case "image": {
        const bytes = decodePngCrop(attachment);
        const summary = askAttachmentSummarySchema.parse({
          kind: "image",
          mime: attachment.mime,
          sha256: sha256Hex(bytes),
          sizeBytes: bytes.length,
          width: attachment.width,
          height: attachment.height,
        });
        return { summary, data: bytes, payload: null };
      }
      case "transcription": {
        const canonical = canonicalJson({ text: attachment.text });
        const summary = askAttachmentSummarySchema.parse({
          kind: "transcription",
          mime: "text/plain",
          sha256: sha256Hex(canonical),
          sizeBytes: Buffer.byteLength(canonical, "utf8"),
        });
        return { summary, data: null, payload: { text: attachment.text } };
      }
    }
  });
}

/**
 * Persists the accepted immutable attachments inside the admission
 * transaction, right after the run row exists. One row per (run, kind); a
 * replayed admission converges on the same rows instead of duplicating them.
 */
export async function storeAskAttachments(
  tx: DbExecutor,
  runId: string,
  ownerId: string,
  prepared: PreparedAttachment[],
): Promise<void> {
  for (const { summary, data, payload } of prepared) {
    await tx.execute(sql`
      INSERT INTO app.ask_attachments
        (run_id, owner_id, kind, mime, sha256, size_bytes, data, payload)
      VALUES (
        ${runId},
        ${ownerId},
        ${summary.kind},
        ${summary.mime},
        ${summary.sha256},
        ${summary.sizeBytes},
        ${data},
        ${payload === null ? null : sql`${JSON.stringify(payload)}::jsonb`}
      )
      ON CONFLICT (run_id, kind) DO NOTHING
    `);
  }
}

/** Attachment summaries recorded on the run request (empty for legacy runs). */
export function requestAttachmentSummaries(
  request: unknown,
): AskAttachmentSummary[] {
  if (
    typeof request === "object" &&
    request !== null &&
    "attachments" in request &&
    Array.isArray((request as { attachments: unknown }).attachments)
  ) {
    return askAttachmentSummarySchema
      .array()
      .parse((request as { attachments: unknown }).attachments);
  }
  return [];
}

export interface StoredAttachment {
  kind: string;
  mime: string;
  sha256: string;
  sizeBytes: number;
  data: Buffer | null;
  payload: unknown;
}

/**
 * Loads one stored attachment of an owner-authorized run (worker path). RLS
 * plus the owner join keep cross-account access impossible.
 */
export async function loadAskAttachment(
  tx: DbExecutor,
  runId: string,
  ownerId: string,
  kind: string,
): Promise<StoredAttachment | null> {
  const result = await tx.execute(sql`
    SELECT a.kind, a.mime, a.sha256, a.size_bytes, a.data, a.payload
    FROM app.ask_attachments a
    JOIN app.agent_runs r ON r.id = a.run_id AND r.owner_id = a.owner_id
    WHERE a.run_id = ${runId}
      AND a.owner_id = ${ownerId}
      AND a.kind = ${kind}
    LIMIT 1
  `);
  const row = result.rows[0];
  if (!row) return null;
  return {
    kind: String(row["kind"]),
    mime: String(row["mime"]),
    sha256: String(row["sha256"]),
    sizeBytes: Number(row["size_bytes"]),
    data: row["data"] as Buffer | null,
    payload: row["payload"] as unknown,
  };
}

/**
 * Worker-side manifest check: every attachment the admission accepted (the
 * fingerprints stored in the run request) must be present in storage with the
 * accepted mime, and its content fingerprint and size are RECOMPUTED from
 * the loaded binary (image) or canonical JSON payload (ink/transcription) and
 * compared against the manifest — the duplicated metadata columns are never
 * trusted on their own, so tampered content with intact columns still fails.
 * Binary/JSON content must exist for the kinds that carry it. Fails closed —
 * an accepted image that cannot be loaded is an error, never a silent
 * text-only turn.
 */
export function verifyLoadedAttachments(
  manifest: AskAttachmentSummary[],
  loaded: ReadonlyMap<string, StoredAttachment | null>,
): void {
  for (const summary of manifest) {
    const row = loaded.get(summary.kind);
    if (!row) {
      throw new ApiError(
        500,
        "ATTACHMENT_MISSING",
        `Accepted ${summary.kind} attachment is missing from storage.`,
      );
    }
    if (row.mime !== summary.mime) {
      throw new ApiError(
        500,
        "ATTACHMENT_MANIFEST_MISMATCH",
        `Stored ${summary.kind} attachment mime does not match the accepted manifest.`,
      );
    }
    let contentSha256: string;
    let contentSizeBytes: number;
    if (summary.kind === "image") {
      if (row.data == null) {
        throw new ApiError(
          500,
          "ATTACHMENT_MISSING",
          "Accepted image attachment has no binary content.",
        );
      }
      contentSha256 = sha256Hex(row.data);
      contentSizeBytes = row.data.length;
    } else {
      if (row.payload == null) {
        throw new ApiError(
          500,
          "ATTACHMENT_MISSING",
          `Accepted ${summary.kind} attachment has no payload.`,
        );
      }
      const canonical = canonicalJson(row.payload);
      contentSha256 = sha256Hex(canonical);
      contentSizeBytes = Buffer.byteLength(canonical, "utf8");
    }
    if (
      contentSha256 !== summary.sha256 ||
      contentSizeBytes !== summary.sizeBytes
    ) {
      throw new ApiError(
        500,
        "ATTACHMENT_MANIFEST_MISMATCH",
        `Stored ${summary.kind} attachment content does not match the accepted manifest.`,
      );
    }
  }
}
