import { describe, expect, it } from "vitest";
import {
  BOOX_VIEWPORT,
  layoutId,
  mapBlockIdsToPages,
  mapHeadingsToPages,
  measureLayout,
  type ReaderLayout,
} from "./readerLayout";

const layout: ReaderLayout = {
  id: "layout",
  baseId: "base",
  pages: [
    {
      id: "p1",
      start: 0,
      end: 4,
      oversized: false,
      blocks: { heading1: null, paragraph1: null, heading2: null },
    },
    {
      id: "p2",
      start: 4,
      end: 5,
      oversized: true,
      blocks: { heading3: null, oversizedExercise: null },
    },
    {
      id: "p3",
      start: 5,
      end: 6,
      oversized: false,
      blocks: { paragraph2: null },
    },
  ],
};

describe("measured heading and block page mapping", () => {
  it("maps AST heading text in source order and keeps null-geometry membership", () => {
    expect(
      mapHeadingsToPages(
        [
          { id: "heading1", text: "Introduction" },
          { id: "heading2", text: "Method" },
          { id: "heading3", text: "Results" },
          { id: "missing", text: "Not in this revision" },
        ],
        layout,
      ),
    ).toEqual([
      { id: "heading1", text: "Introduction", page: 1 },
      { id: "heading2", text: "Method", page: 1 },
      { id: "heading3", text: "Results", page: 2 },
    ]);
  });

  it("marks every measured page containing an Ask block, including oversized blocks", () => {
    expect(
      mapBlockIdsToPages(["heading2", "oversizedExercise", "absent"], layout),
    ).toEqual([1, 2]);
  });
});

describe("measured heading grouping", () => {
  it("maps headings through real page grouping and retains oversized page membership", () => {
    const items = [
      ["heading1", "h1", 0, 20, true],
      ["paragraph1", "p1", 25, 100, false],
      ["heading2", "h2", 120, 140, true],
      ["paragraph2", "p2", 150, 220, false],
      ["heading3", "h3", 230, 250, true],
      ["exercise1", "ex1", 260, 500, false],
      ["heading4", "h4", 510, 530, true],
      ["paragraph3", "p3", 540, 600, false],
    ] as const;
    const elements = items.map(([id, key, top, bottom, heading]) => {
      const rect = {
        left: 0,
        right: 100,
        top,
        bottom,
        width: 100,
        height: bottom - top,
      };
      return {
        getAttribute: (name: string) =>
          name === "data-block-id"
            ? id
            : name === "data-layout-item"
              ? key
              : null,
        hasAttribute: (name: string) => name === "data-heading" && heading,
        getBoundingClientRect: () => rect,
      };
    });
    const flow = {
      children: elements,
      getBoundingClientRect: () => ({
        left: 0,
        right: 100,
        top: 0,
        bottom: 0,
        width: 100,
        height: 0,
      }),
    } as unknown as HTMLElement;
    const layout = measureLayout(flow, "revision", {
      id: "test",
      width: 100,
      height: 200,
      inset: 10,
    });

    expect(layout.pages.map((page) => page.oversized)).toEqual([
      false,
      false,
      true,
      false,
    ]);
    expect(
      mapHeadingsToPages(
        [
          { id: "heading1", text: "Introduction" },
          { id: "heading2", text: "Method" },
          { id: "heading3", text: "Results" },
          { id: "heading4", text: "Conclusion" },
        ],
        layout,
      ),
    ).toEqual([
      { id: "heading1", text: "Introduction", page: 1 },
      { id: "heading2", text: "Method", page: 2 },
      { id: "heading3", text: "Results", page: 2 },
      { id: "heading4", text: "Conclusion", page: 4 },
    ]);
    expect(mapBlockIdsToPages(["exercise1"], layout)).toEqual([3]);
    expect(layout.pages[2]?.blocks["exercise1"]).toBeNull();
  });
});

describe("reader layout identity", () => {
  it("keeps viewport profiles in different layouts for the same revision", () => {
    const otherProfile = {
      ...BOOX_VIEWPORT,
      id: "boox-go103-v2",
      width: BOOX_VIEWPORT.width - 1,
    };
    expect(layoutId("revision-1", otherProfile)).not.toBe(
      layoutId("revision-1", BOOX_VIEWPORT),
    );
  });

  it("keeps renderer versions and revisions in the layout address", () => {
    expect(layoutId("revision-2", BOOX_VIEWPORT)).not.toBe(
      layoutId("revision-1", BOOX_VIEWPORT),
    );
    expect(
      layoutId("revision-1", {
        ...BOOX_VIEWPORT,
        height: BOOX_VIEWPORT.height - 1,
      }),
    ).not.toBe(layoutId("revision-1", BOOX_VIEWPORT));
  });
});
