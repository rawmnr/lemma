import { describe, expect, it } from "vitest";

import { cropRegion, strokeBounds } from "./selectionCrop";

const strokes = [
  {
    id: "s1",
    tool: "pen" as const,
    order: 0,
    samples: [
      [0.1, 0.2, 0, 0.5],
      [0.3, 0.4, 8, null],
    ] as [number, number, number | null, number | null][],
  },
];

describe("strokeBounds", () => {
  it("computes the page-normalized union AABB", () => {
    expect(strokeBounds(strokes)).toEqual([0.1, 0.2, 0.3, 0.4]);
  });
  it("returns null for no samples", () => {
    expect(strokeBounds([])).toBeNull();
  });
});

describe("cropRegion", () => {
  it("unions block boxes and strokes with padding, in page px", () => {
    const region = cropRegion(1000, 2000, [[0.2, 0.5, 0.8, 0.6]], strokes, 24);
    // union: x 0.1..0.8 of 1000 → 100..800; y 0.2..0.6 of 2000 → 400..1200
    // padded: x 76..824 → clamped width 748; y 376..1224 → height 848
    expect(region).toEqual({ x: 76, y: 376, width: 748, height: 848 });
  });

  it("clamps to the page boundaries (page-boundary case)", () => {
    const region = cropRegion(
      1000,
      2000,
      [[0, 0, 1, 1]],
      [
        {
          id: "s",
          tool: "pen" as const,
          order: 0,
          samples: [[0, 0, null, null]] as [
            number,
            number,
            number | null,
            number | null,
          ][],
        },
      ],
      24,
    );
    expect(region).toEqual({ x: 0, y: 0, width: 1000, height: 2000 });
  });

  it("falls back to a centered square when no geometry exists", () => {
    const region = cropRegion(1000, 2000, [], [], 24);
    expect(region).toEqual({ x: 400, y: 900, width: 200, height: 200 });
  });
});
