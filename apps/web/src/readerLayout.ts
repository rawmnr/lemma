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
  baseId: string;
  pages: ReaderPage[];
}

export function layoutId(revisionId: string, profile: ViewportProfile): string {
  const { id, width, height, inset } = profile;
  return `${revisionId}/${RENDERER_VERSION}/${id}/${width}x${height}+${inset}`;
}

function fingerprint(value: string): string {
  const hashes: [number, number, number, number] = [
    0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35,
  ];
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    hashes[0] = Math.imul(hashes[0] ^ code, 0x01000193);
    hashes[1] = Math.imul(hashes[1] ^ code, 0x01000193);
    hashes[2] = Math.imul(hashes[2] ^ code, 0x01000193);
    hashes[3] = Math.imul(hashes[3] ^ code, 0x01000193);
  }
  return hashes
    .map((hash) => (hash >>> 0).toString(16).padStart(8, "0"))
    .join("");
}

export function measureLayout(
  flow: HTMLElement,
  revisionId: string,
  profile: ViewportProfile,
): ReaderLayout {
  const baseId = layoutId(revisionId, profile);
  const pages: ReaderPage[] = [];
  const realizedPages: unknown[] = [];
  const { width, height, inset } = profile;
  const origin = flow.getBoundingClientRect();
  const capacity = height - 2 * inset;
  const items = Array.from(flow.children, (element, index) => ({
    id: element.getAttribute("data-block-id"),
    key: element.getAttribute("data-layout-item") ?? String(index),
    heading: element.hasAttribute("data-heading"),
    rect: element.getBoundingClientRect(),
  }));
  let start = 0;

  function finish(end: number, oversized: boolean) {
    const blocks: ReaderPage["blocks"] = {};
    const realizedItems = [];
    const pageTop = items[start]?.rect.top ?? origin.top;
    for (let index = start; index < end; index += 1) {
      const item = items[index]!;
      const { rect } = item;
      const left = Math.round(
        ((rect.left - origin.left + inset) / width) * 1000,
      );
      const top = Math.round(((rect.top - pageTop + inset) / height) * 1000);
      const right = Math.round(
        ((rect.right - origin.left + inset) / width) * 1000,
      );
      const bottom = Math.round(
        ((rect.bottom - pageTop + inset) / height) * 1000,
      );
      realizedItems.push([item.key, left, top, right, bottom]);
      if (item.id) {
        blocks[item.id] = oversized
          ? null
          : {
              left: left / 1000,
              top: top / 1000,
              right: right / 1000,
              bottom: bottom / 1000,
            };
      }
    }
    realizedPages.push([start, end, oversized, realizedItems]);
    pages.push({
      id: "",
      start,
      end,
      oversized,
      blocks,
    });
    start = end;
  }

  for (const [index, { heading, rect }] of items.entries()) {
    const next = items[index + 1]?.rect;
    const bottom =
      heading && next && next.bottom - rect.top <= capacity
        ? next.bottom
        : rect.bottom;
    const pageTop = items[start]?.rect.top ?? origin.top;
    if (index > start && bottom - pageTop > capacity) finish(index, false);
    if (rect.height > capacity) finish(index + 1, true);
  }
  if (start < items.length) finish(items.length, false);

  const id = `${baseId}/${fingerprint(JSON.stringify(realizedPages))}`;
  pages.forEach((page, index) => {
    page.id = `${id}/page-${index + 1}`;
  });
  return { id, baseId, pages };
}
