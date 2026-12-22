import { describe, expect, it } from "vitest";

import {
  MAX_ASK_ATTACHMENTS,
  MAX_ASK_IMAGE_BYTES,
  MAX_ASK_INK_SAMPLES,
  MAX_ASK_INK_STROKES,
  askAttachmentSummarySchema,
  askInteractionSchema,
  contextualAskRequestSchema,
  globalConversationTurnSchema,
  imageCropAttachmentSchema,
  inkAttachmentSchema,
  inkSelectionSnapshotSchema,
  transcriptionAttachmentSchema,
  tutorTurnSchema,
} from "./ask.js";
import { diagnosticResultSchema } from "./index.js";
import {
  MAX_INTERNAL_RUN_RESULT_LENGTH,
  MAX_LEARNER_ANSWER_LENGTH,
} from "./limits.js";

const ids = {
  key: "de305d54-75b4-431b-adb2-eb6b9e546014",
  document: "11111111-1111-4111-8111-111111111111",
  revision: "22222222-2222-4222-8222-222222222222",
  block: "44444444-4444-4444-8444-444444444444",
};

const sha = "a".repeat(64);

function snapshot(overrides: Record<string, unknown> = {}) {
  return {
    pageKey: {
      documentId: ids.document,
      revisionId: ids.revision,
      layoutId: "boox-go103-v1",
      pageId: "page-3",
    },
    blocks: [ids.block],
    strokes: [
      {
        id: "stroke-1",
        tool: "pen",
        order: 0,
        samples: [
          [0.1, 0.2, 0, 0.5],
          [0.2, 0.3, 8, null],
        ],
      },
    ],
    signature: sha,
    ...overrides,
  };
}

const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]).toString(
  "base64",
);

const image = {
  kind: "image" as const,
  mime: "image/png" as const,
  dataBase64: pngBase64,
  width: 640,
  height: 480,
  sha256: sha,
};

describe("P1.2-D2 contextual ask contract", () => {
  it("keeps text-only submissions valid and unchanged", () => {
    const parsed = contextualAskRequestSchema.safeParse({
      idempotencyKey: ids.key,
      documentId: ids.document,
      revisionId: ids.revision,
      blockId: ids.block,
      question: "Why is E constant?",
    });
    expect(parsed.success).toBe(true);
  });

  it("rejects an empty question with no attachments", () => {
    const parsed = contextualAskRequestSchema.safeParse({
      idempotencyKey: ids.key,
      documentId: ids.document,
      revisionId: ids.revision,
      blockId: ids.block,
      question: "   ",
    });
    expect(parsed.success).toBe(false);
  });

  it("accepts a handwritten-only submission (empty question + ink attachment)", () => {
    const parsed = contextualAskRequestSchema.safeParse({
      idempotencyKey: ids.key,
      documentId: ids.document,
      revisionId: ids.revision,
      blockId: ids.block,
      question: "",
      attachments: [{ kind: "ink", snapshot: snapshot() }],
    });
    expect(parsed.success).toBe(true);
  });

  it("accepts text + ink + crop + transcription combined", () => {
    const parsed = contextualAskRequestSchema.safeParse({
      idempotencyKey: ids.key,
      documentId: ids.document,
      revisionId: ids.revision,
      blockId: ids.block,
      question: "Is this derivation right?",
      attachments: [
        { kind: "ink", snapshot: snapshot() },
        image,
        { kind: "transcription", text: "is this derivation right" },
      ],
    });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.attachments?.length).toBe(3);
  });

  it("rejects duplicate attachment kinds and too many attachments", () => {
    const dup = contextualAskRequestSchema.safeParse({
      idempotencyKey: ids.key,
      documentId: ids.document,
      revisionId: ids.revision,
      blockId: ids.block,
      question: "q",
      attachments: [
        { kind: "ink", snapshot: snapshot() },
        { kind: "ink", snapshot: snapshot() },
      ],
    });
    expect(dup.success).toBe(false);
    const many = contextualAskRequestSchema.safeParse({
      idempotencyKey: ids.key,
      documentId: ids.document,
      revisionId: ids.revision,
      blockId: ids.block,
      question: "q",
      attachments: new Array(MAX_ASK_ATTACHMENTS + 1).fill({
        kind: "transcription",
        text: "x",
      }),
    });
    expect(many.success).toBe(false);
  });

  it("rejects ink snapshots with duplicate stroke ids or too many samples", () => {
    expect(
      inkSelectionSnapshotSchema.safeParse(
        snapshot({
          strokes: [
            {
              id: "s",
              tool: "pen",
              order: 0,
              samples: [[0.1, 0.1, null, null]],
            },
            {
              id: "s",
              tool: "pen",
              order: 1,
              samples: [[0.2, 0.2, null, null]],
            },
          ],
        }),
      ).success,
    ).toBe(false);
    const big = Array.from({ length: MAX_ASK_INK_SAMPLES + 1 }, () => [
      0.5,
      0.5,
      null,
      null,
    ]);
    expect(
      inkSelectionSnapshotSchema.safeParse(
        snapshot({
          strokes: [{ id: "s", tool: "pen", order: 0, samples: big }],
        }),
      ).success,
    ).toBe(false);
    expect(
      inkSelectionSnapshotSchema.safeParse(
        snapshot({
          strokes: Array.from({ length: MAX_ASK_INK_STROKES + 1 }, (_, i) => ({
            id: `s${i}`,
            tool: "pen",
            order: i,
            samples: [[0.5, 0.5, null, null]],
          })),
        }),
      ).success,
    ).toBe(false);
  });

  it("rejects out-of-range stroke samples and non-hex signatures", () => {
    expect(
      inkAttachmentSchema.safeParse({
        kind: "ink",
        snapshot: snapshot({
          strokes: [
            {
              id: "s",
              tool: "pen",
              order: 0,
              samples: [[1.5, 0.1, null, null]],
            },
          ],
        }),
      }).success,
    ).toBe(false);
    expect(
      inkAttachmentSchema.safeParse({
        kind: "ink",
        snapshot: snapshot({ signature: "xyz" }),
      }).success,
    ).toBe(false);
  });

  it("bounds the image crop fields", () => {
    expect(imageCropAttachmentSchema.safeParse(image).success).toBe(true);
    expect(
      imageCropAttachmentSchema.safeParse({ ...image, mime: "image/jpeg" })
        .success,
    ).toBe(false);
    expect(
      imageCropAttachmentSchema.safeParse({ ...image, width: 99_999 }).success,
    ).toBe(false);
    expect(
      imageCropAttachmentSchema.safeParse({
        ...image,
        dataBase64: "x".repeat(Math.ceil((MAX_ASK_IMAGE_BYTES * 4) / 3) + 2048),
      }).success,
    ).toBe(false);
    expect(
      transcriptionAttachmentSchema.safeParse({
        kind: "transcription",
        text: "x".repeat(4_001),
      }).success,
    ).toBe(false);
  });

  it("accepts attachment summaries and interaction/turn DTOs with attachments", () => {
    const summary = askAttachmentSummarySchema.parse({
      kind: "image",
      mime: "image/png",
      sha256: sha,
      sizeBytes: 1234,
      width: 640,
      height: 480,
    });
    expect(summary.kind).toBe("image");
    const turn = tutorTurnSchema.safeParse({
      runId: ids.key,
      question: "",
      answer: null,
      attachments: [
        { kind: "ink", mime: "application/json", sha256: sha, sizeBytes: 500 },
      ],
      status: "queued",
      errorCode: null,
      createdAt: new Date().toISOString(),
      completedAt: null,
    });
    expect(turn.success).toBe(true);
    // A turn with neither question nor attachments is invalid.
    expect(
      tutorTurnSchema.safeParse({
        runId: ids.key,
        question: "",
        answer: null,
        attachments: [],
        status: "queued",
        errorCode: null,
        createdAt: new Date().toISOString(),
        completedAt: null,
      }).success,
    ).toBe(false);
    const interaction = askInteractionSchema.safeParse({
      id: ids.key,
      documentId: ids.document,
      revisionId: ids.revision,
      blockId: ids.block,
      question: "Why?",
      attachments: [],
      status: "succeeded",
      answer: { text: "Because." },
      errorCode: null,
      createdAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
    });
    expect(interaction.success).toBe(true);
  });
});

describe("MAX_LEARNER_ANSWER_LENGTH boundary (P2.0 SVG live qualification remediation)", () => {
  const baseTurn = {
    runId: "70000000-0000-4000-8000-000000000001",
    question: "Question?",
    attachments: [],
    status: "succeeded" as const,
    errorCode: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:00:01.000Z",
  };

  it("accepts an answer at exactly MAX_LEARNER_ANSWER_LENGTH UTF-16 units", () => {
    const text = "a".repeat(MAX_LEARNER_ANSWER_LENGTH);
    const result = tutorTurnSchema.safeParse({
      ...baseTurn,
      answer: { text },
    });
    expect(result.success).toBe(true);
  });

  it("rejects an answer at MAX_LEARNER_ANSWER_LENGTH + 1 UTF-16 units", () => {
    const text = "a".repeat(MAX_LEARNER_ANSWER_LENGTH + 1);
    const result = tutorTurnSchema.safeParse({
      ...baseTurn,
      answer: { text },
    });
    expect(result.success).toBe(false);
  });

  it("counts Unicode code points (Zod .max() semantics), not UTF-16 units", () => {
    // Zod's .max() on strings counts Unicode code points, not UTF-16 code
    // units. An emoji like 😀 is 1 code point but 2 UTF-16 units.
    // This is consistent with the pre-existing 12_000 limit behavior.
    const emoji = "😀";
    expect(emoji.length).toBe(2); // UTF-16 units
    expect([...emoji].length).toBe(1); // code points

    // MAX_LEARNER_ANSWER_LENGTH emoji = MAX_LEARNER_ANSWER_LENGTH code points
    // = 2 * MAX_LEARNER_ANSWER_LENGTH UTF-16 units. Zod accepts this.
    const atLimit = emoji.repeat(MAX_LEARNER_ANSWER_LENGTH);
    expect([...atLimit].length).toBe(MAX_LEARNER_ANSWER_LENGTH);
    const result = tutorTurnSchema.safeParse({
      ...baseTurn,
      answer: { text: atLimit },
    });
    expect(result.success).toBe(true);

    const overLimit = atLimit + emoji;
    expect([...overLimit].length).toBe(MAX_LEARNER_ANSWER_LENGTH + 1);
    const resultOver = tutorTurnSchema.safeParse({
      ...baseTurn,
      answer: { text: overLimit },
    });
    expect(resultOver.success).toBe(false);
  });

  it("counts CJK characters as 1 UTF-16 unit each", () => {
    const cjk = "漢".repeat(MAX_LEARNER_ANSWER_LENGTH);
    expect(cjk.length).toBe(MAX_LEARNER_ANSWER_LENGTH);
    const result = tutorTurnSchema.safeParse({
      ...baseTurn,
      answer: { text: cjk },
    });
    expect(result.success).toBe(true);
  });

  it("applies the same limit to globalConversationTurnSchema", () => {
    const text = "a".repeat(MAX_LEARNER_ANSWER_LENGTH + 1);
    const result = globalConversationTurnSchema.safeParse({
      runId: "70000000-0000-4000-8000-000000000001",
      question: "Question?",
      attachments: [],
      status: "succeeded",
      answer: { text },
      errorCode: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      completedAt: "2026-01-01T00:00:01.000Z",
    });
    expect(result.success).toBe(false);
  });

  it("applies the same limit to askInteractionSchema", () => {
    const text = "a".repeat(MAX_LEARNER_ANSWER_LENGTH + 1);
    const result = askInteractionSchema.safeParse({
      id: "70000000-0000-4000-8000-000000000001",
      documentId: "70000000-0000-4000-8000-000000000002",
      revisionId: "70000000-0000-4000-8000-000000000003",
      blockId: "block-1",
      question: "Question?",
      attachments: [],
      status: "succeeded",
      answer: { text },
      errorCode: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      completedAt: "2026-01-01T00:00:01.000Z",
    });
    expect(result.success).toBe(false);
  });

  it("keeps the internal diagnostic limit independent at 12_000", () => {
    // Diagnostic results use MAX_INTERNAL_RUN_RESULT_LENGTH, not the learner limit.
    const text = "a".repeat(MAX_INTERNAL_RUN_RESULT_LENGTH + 1);
    const result = diagnosticResultSchema.safeParse({ text });
    expect(result.success).toBe(false);

    const atInternal = "a".repeat(MAX_INTERNAL_RUN_RESULT_LENGTH);
    expect(diagnosticResultSchema.safeParse({ text: atInternal }).success).toBe(
      true,
    );

    // But a learner-length answer would also fail the diagnostic schema.
    const learnerLength = "a".repeat(MAX_LEARNER_ANSWER_LENGTH);
    expect(
      diagnosticResultSchema.safeParse({ text: learnerLength }).success,
    ).toBe(false);
  });
});
