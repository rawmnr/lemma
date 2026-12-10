import { describe, expect, it } from "vitest";
import {
  MAX_ANNOTATION_BYTES,
  inkAnnotationOpSchema,
  inkAnnotationOpRequestSchema,
  inkAnnotationPayloadSchema,
} from "./ink.js";

const page = {
  documentId: "11111111-1111-4111-8111-111111111111",
  revisionId: "22222222-2222-4222-8222-222222222222",
  layoutId: "layout-a",
  pageId: "page-1",
  annotationId: "33333333-3333-4333-8333-333333333333",
};

function payload(overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    anchor: { kind: "block", blockId: "44444444-4444-4444-8444-444444444444" },
    strokes: [
      {
        id: "stroke-1",
        tool: "pen",
        order: 0,
        samples: [
          [0.1, 0.2, 0, 0.5],
          [0.2, 0.3, 8, 0.6],
          [0.3, 0.35, 16, null],
        ],
      },
      {
        id: "stroke-2",
        tool: "eraser",
        order: 1,
        samples: [
          [0.25, 0.3, 0, null],
          [0.35, 0.4, 8, null],
        ],
      },
    ],
    createdAtMs: 1_000,
    updatedAtMs: 2_000,
    ...overrides,
  };
}

describe("ink annotation payload", () => {
  it("accepts vector samples, eraser operations and a block anchor", () => {
    const parsed = inkAnnotationPayloadSchema.parse(payload());
    expect(parsed.strokes).toHaveLength(2);
    expect(parsed.anchor).toEqual({
      kind: "block",
      blockId: "44444444-4444-4444-8444-444444444444",
    });
  });

  it("accepts the page anchor", () => {
    expect(
      inkAnnotationPayloadSchema.parse(payload({ anchor: { kind: "page" } }))
        .anchor,
    ).toEqual({ kind: "page" });
  });

  it("rejects a version it does not know", () => {
    expect(
      inkAnnotationPayloadSchema.safeParse(payload({ version: 2 })).success,
    ).toBe(false);
  });

  it("rejects duplicate stroke ids", () => {
    const strokes = [
      { id: "a", tool: "pen", order: 0, samples: [[0.1, 0.1, null, null]] },
      { id: "a", tool: "pen", order: 1, samples: [[0.2, 0.2, null, null]] },
    ];
    expect(
      inkAnnotationPayloadSchema.safeParse(payload({ strokes })).success,
    ).toBe(false);
  });

  it("rejects samples outside the page-normalized unit square", () => {
    const strokes = [
      { id: "a", tool: "pen", order: 0, samples: [[1.4, 0.1, null, null]] },
    ];
    expect(
      inkAnnotationPayloadSchema.safeParse(payload({ strokes })).success,
    ).toBe(false);
  });

  it("rejects non-finite samples", () => {
    const strokes = [
      { id: "a", tool: "pen", samples: [[Number.NaN, 0.1, null, null]] },
    ];
    expect(
      inkAnnotationPayloadSchema.safeParse(payload({ strokes })).success,
    ).toBe(false);
  });

  it("accepts an eraser stroke as ordered history without a second erase model", () => {
    const strokes = [
      { id: "a", tool: "pen", order: 0, samples: [[0.1, 0.1, null, null]] },
      { id: "b", tool: "eraser", order: 1, samples: [[0.1, 0.1, null, null]] },
    ];
    expect(
      inkAnnotationPayloadSchema.safeParse(payload({ strokes })).success,
    ).toBe(true);
    const unknownTool = [
      { id: "a", tool: "brush", order: 0, samples: [[0.1, 0.1, null, null]] },
    ];
    expect(
      inkAnnotationPayloadSchema.safeParse(payload({ strokes: unknownTool }))
        .success,
    ).toBe(false);
  });

  it("rejects a payload larger than the byte ceiling", () => {
    const strokes = Array.from({ length: 200 }, (_, index) => ({
      id: `s-${index}`,
      tool: "pen" as const,
      order: index,
      samples: Array.from({ length: 120 }, (_, sample) => [
        (sample % 100) / 100,
        (index % 100) / 100,
        123_456_789 + sample,
        null,
      ]),
    }));
    const oversized = payload({ strokes });
    const bytes = JSON.stringify(oversized).length;
    expect(bytes).toBeGreaterThan(MAX_ANNOTATION_BYTES);
    expect(inkAnnotationPayloadSchema.safeParse(oversized).success).toBe(false);
  });
});

describe("ink annotation operations", () => {
  it("accepts a put with a base sequence and an explicit delete", () => {
    const put = inkAnnotationOpSchema.parse({
      opId: "55555555-5555-4555-8555-555555555555",
      kind: "put",
      ...page,
      baseSeq: 0,
      payload: payload(),
    });
    expect(put.kind).toBe("put");
    const remove = inkAnnotationOpSchema.parse({
      opId: "66666666-6666-4666-8666-666666666666",
      kind: "delete",
      ...page,
      baseSeq: 3,
      deletedAtMs: 9_000,
    });
    expect(remove.kind).toBe("delete");
  });

  it("rejects a put without a payload and a delete that carries one", () => {
    expect(
      inkAnnotationOpSchema.safeParse({
        opId: "55555555-5555-4555-8555-555555555555",
        kind: "put",
        ...page,
        baseSeq: 0,
      }).success,
    ).toBe(false);
    expect(
      inkAnnotationOpSchema.safeParse({
        opId: "55555555-5555-4555-8555-555555555555",
        kind: "delete",
        ...page,
        baseSeq: 0,
        deletedAtMs: 1,
        payload: payload(),
      }).success,
    ).toBe(false);
  });

  it("bounds one batch", () => {
    const op = {
      opId: "55555555-5555-4555-8555-555555555555",
      kind: "delete" as const,
      ...page,
      baseSeq: 0,
      deletedAtMs: 1,
    };
    expect(inkAnnotationOpRequestSchema.safeParse({ ops: [op] }).success).toBe(
      true,
    );
    expect(inkAnnotationOpRequestSchema.safeParse({ ops: [] }).success).toBe(
      false,
    );
    expect(
      inkAnnotationOpRequestSchema.safeParse({
        ops: Array.from({ length: 33 }, (_, index) => ({
          ...op,
          opId: `5555${index.toString(16).padStart(4, "0")}-5555-4555-8555-555555555555`,
        })),
      }).success,
    ).toBe(false);
  });

  it("requires a uuid operation id", () => {
    expect(
      inkAnnotationOpSchema.safeParse({
        opId: "not-a-uuid",
        kind: "delete",
        ...page,
        baseSeq: 0,
        deletedAtMs: 1,
      }).success,
    ).toBe(false);
  });
});
