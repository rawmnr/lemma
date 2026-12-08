interface ViewportProfile {
  id: string;
  width: number;
  height: number;
  inset: number;
}

export const BOOX_VIEWPORT = {
  id: "boox-go103-v1",
  width: 676,
  height: 962,
  inset: 45,
} as const satisfies ViewportProfile;

const RENDERER_VERSION = "scientific-v1";

interface BlockBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

interface ReaderPage {
  id: string;
  start: number;
  end: number;
  oversized: boolean;
  blocks: Record<string, BlockBounds | null>;
}

export interface ReaderLayout {
  id: string;
  pages: ReaderPage[];
}

export function layoutId(revisionId: string, profile: ViewportProfile): string {
  const { id, width, height, inset } = profile;
  return `${revisionId}/${RENDERER_VERSION}/${id}/${width}x${height}+${inset}`;
}

export function measureLayout(
  flow: HTMLElement,
  revisionId: string,
  profile: ViewportProfile,
): ReaderLayout {
  const id = layoutId(revisionId, profile);
  const pages: ReaderPage[] = [];
  const { width, height, inset } = profile;
  const origin = flow.getBoundingClientRect();
  const capacity = height - 2 * inset;
  const items = Array.from(flow.children, (element) => ({
    id: element.getAttribute("data-block-id"),
    heading: element.hasAttribute("data-heading"),
    rect: element.getBoundingClientRect(),
  }));
  let start = 0;
  let top = origin.top;

  function finish(end: number, oversized: boolean) {
    const blocks: ReaderPage["blocks"] = {};
    for (const { id: blockId, rect } of items.slice(start, end)) {
      if (!blockId) continue;
      blocks[blockId] = oversized
        ? null
        : {
            left: (rect.left - origin.left + inset) / width,
            top: (rect.top - top + inset) / height,
            right: (rect.right - origin.left + inset) / width,
            bottom: (rect.bottom - top + inset) / height,
          };
    }
    pages.push({
      id: `${id}/page-${pages.length + 1}`,
      start,
      end,
      oversized,
      blocks,
    });
    start = end;
    top = items[end]?.rect.top ?? top;
  }

  for (const [index, { heading, rect }] of items.entries()) {
    const next = items[index + 1]?.rect;
    const bottom =
      heading && next && next.bottom - rect.top <= capacity
        ? next.bottom
        : rect.bottom;
    if (index > start && bottom - (top + inset) > capacity)
      finish(index, false);
    if (rect.height > capacity) finish(index + 1, true);
  }
  if (start < items.length) finish(items.length, false);
  return { id, pages };
}
