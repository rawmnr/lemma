/**
 * P1.2-D2 Checkpoint C — deterministic visual context for multimodal Ask.
 *
 * Produces a bounded, high-contrast PNG crop of exactly the selected semantic
 * blocks plus the selected original strokes, rendered from the frozen page
 * element (never a live screenshot, never application UI). The crop is a
 * derived representation: the original vectors travel independently in the
 * `ink` attachment.
 *
 * Rendering path: clone the page article into an off-viewport container at the
 * frozen page size and rasterize it with html2canvas (manual element
 * rendering — an SVG foreignObject image would taint the canvas in Chromium
 * and make the PNG unexportable, on desktop and on the BOOX WebView alike),
 * force monochrome, crop the selection region at a fixed scale, then draw the
 * original vector strokes on top. What is submitted and stored is the PNG.
 */

import type { SelectionSnapshotMsg } from "./inkBridge";

/** Fixed rendering environment: every crop uses these exact settings. */
export const CROP_SCALE = 2;
export const CROP_PADDING_PX = 24;
export const CROP_MAX_DIMENSION = 2048;
export const CROP_MAX_BYTES = 2 * 1024 * 1024;

export interface CropRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Page-normalized [left, top, right, bottom]. */
export type NormalizedBox = [number, number, number, number];

/** Union AABB of page-normalized strokes. */
export function strokeBounds(
  strokes: SelectionSnapshotMsg["strokes"],
): NormalizedBox | null {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const stroke of strokes) {
    for (const [x, y] of stroke.samples) {
      if (x < left) left = x;
      if (y < top) top = y;
      if (x > right) right = x;
      if (y > bottom) bottom = y;
    }
  }
  if (!Number.isFinite(left)) return null;
  return [left, top, right, bottom];
}

/**
 * Computes the crop region in page CSS pixels: union of the selected block
 * boxes and the stroke bounds, padded, clamped to the page. Pure and
 * deterministic — unit-tested directly.
 */
export function cropRegion(
  pageWidth: number,
  pageHeight: number,
  blockBoxes: NormalizedBox[],
  strokes: SelectionSnapshotMsg["strokes"],
  paddingPx = CROP_PADDING_PX,
): CropRegion {
  const boxes: NormalizedBox[] = [...blockBoxes];
  const ink = strokeBounds(strokes);
  if (ink) boxes.push(ink);
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const [l, t, r, b] of boxes) {
    left = Math.min(left, l);
    top = Math.min(top, t);
    right = Math.max(right, r);
    bottom = Math.max(bottom, b);
  }
  if (!Number.isFinite(left)) {
    // No geometry: fall back to a small centered square rather than nothing.
    return {
      x: Math.max(0, pageWidth / 2 - 100),
      y: Math.max(0, pageHeight / 2 - 100),
      width: 200,
      height: 200,
    };
  }
  const x = Math.max(0, Math.round(left * pageWidth - paddingPx));
  const y = Math.max(0, Math.round(top * pageHeight - paddingPx));
  const width = Math.min(
    pageWidth - x,
    Math.round((right - left) * pageWidth + 2 * paddingPx),
  );
  const height = Math.min(
    pageHeight - y,
    Math.round((bottom - top) * pageHeight + 2 * paddingPx),
  );
  return { x, y, width: Math.max(1, width), height: Math.max(1, height) };
}

/**
 * Monochrome override scoped to the crop container only (e-ink: black on
 * white, no shadows/accents), so the crop stays high-contrast regardless of
 * the app theme.
 */
const MONOCHROME_OVERRIDE = `
  .lemma-crop-root, .lemma-crop-root * {
    color: #000 !important;
    background: transparent !important;
    text-shadow: none !important;
    box-shadow: none !important;
  }
  .lemma-crop-root { background: #fff !important; }
`;

export interface CropResult {
  blob: Blob;
  width: number;
  height: number;
  dataBase64: string;
  sha256: string;
}

/**
 * Renders the crop. `article` is the visible page element; `pageRect` its
 * current viewport-relative CSS rect; `blockIds` the selected semantic blocks
 * (measured live from the article so the crop matches what the learner sees).
 */
export async function renderSelectionCrop(input: {
  article: HTMLElement;
  pageRect: { left: number; top: number; width: number; height: number };
  blockIds: string[];
  strokes: SelectionSnapshotMsg["strokes"];
}): Promise<CropResult> {
  const { article, pageRect, blockIds, strokes } = input;
  const pageWidth = Math.max(1, Math.round(pageRect.width));
  const pageHeight = Math.max(1, Math.round(pageRect.height));

  // Measure the selected blocks against the page rect (same reference the ink
  // overlay uses), page-normalized.
  const blockBoxes: NormalizedBox[] = [];
  const wanted = new Set(blockIds);
  for (const node of Array.from(
    article.querySelectorAll<HTMLElement>("[data-block-id]"),
  )) {
    const id = node.getAttribute("data-block-id") ?? "";
    if (!wanted.has(id)) continue;
    const r = node.getBoundingClientRect();
    const box: NormalizedBox = [
      (r.left - pageRect.left) / pageRect.width,
      (r.top - pageRect.top) / pageRect.height,
      (r.right - pageRect.left) / pageRect.width,
      (r.bottom - pageRect.top) / pageRect.height,
    ];
    if (box[2] > box[0] && box[3] > box[1]) blockBoxes.push(box);
  }

  const region = cropRegion(pageWidth, pageHeight, blockBoxes, strokes);

  // Wait for fonts so KaTeX math rasterizes identically on every run.
  await document.fonts.ready;

  // Off-viewport, fixed-size clone of the page only (no app chrome). Placed
  // far off-screen so it never appears in the UI; removed after rasterizing.
  const root = document.createElement("div");
  root.className = "lemma-crop-root";
  root.style.cssText = `position:fixed;left:-10000px;top:0;width:${pageWidth}px;height:${pageHeight}px;overflow:hidden;background:#fff;`;
  const style = document.createElement("style");
  style.textContent = MONOCHROME_OVERRIDE;
  root.appendChild(style);
  const clone = article.cloneNode(true) as HTMLElement;
  clone.style.cssText = `position:absolute;left:0;top:0;width:${pageRect.width}px;margin:0;height:auto;max-height:none;overflow:visible;`;
  root.appendChild(clone);
  document.body.appendChild(root);

  try {
    // Manual element rendering (no SVG foreignObject: Chromium taints canvases
    // drawn from it, making PNG export impossible). Same-origin content only.
    // Load only when a crop is actually rendered, not with reader startup.
    const { default: html2canvas } = await import("html2canvas");
    const pageCanvas = await html2canvas(root, {
      scale: CROP_SCALE,
      backgroundColor: "#ffffff",
      logging: false,
      width: pageWidth,
      height: pageHeight,
      windowWidth: pageWidth,
      windowHeight: pageHeight,
    });

    let scale = CROP_SCALE;
    let outWidth = Math.max(1, Math.round(region.width * scale));
    let outHeight = Math.max(1, Math.round(region.height * scale));
    const maxDim = Math.max(outWidth, outHeight);
    if (maxDim > CROP_MAX_DIMENSION) {
      scale *= CROP_MAX_DIMENSION / maxDim;
      outWidth = Math.max(1, Math.round(region.width * scale));
      outHeight = Math.max(1, Math.round(region.height * scale));
    }

    const canvas = document.createElement("canvas");
    canvas.width = outWidth;
    canvas.height = outHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("no 2d context");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, outWidth, outHeight);
    // Crop exactly the selection region out of the full-page render.
    ctx.drawImage(
      pageCanvas,
      region.x * CROP_SCALE,
      region.y * CROP_SCALE,
      region.width * CROP_SCALE,
      region.height * CROP_SCALE,
      0,
      0,
      outWidth,
      outHeight,
    );
    // Draw the original vector ink on top, preserving spatial relationships.
    ctx.strokeStyle = "#000";
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.lineWidth = Math.max(1.5, 2.5 * scale);
    for (const stroke of strokes) {
      if (stroke.tool !== "pen" || stroke.samples.length === 0) continue;
      ctx.beginPath();
      stroke.samples.forEach(([sx, sy], index) => {
        const px = ((sx * pageWidth - region.x) / region.width) * outWidth;
        const py = ((sy * pageHeight - region.y) / region.height) * outHeight;
        if (index === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.stroke();
    }

    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((value) => {
        if (value) resolve(value);
        else reject(new Error("png encoding failed"));
      }, "image/png");
    });
    if (blob.size > CROP_MAX_BYTES) throw new Error("crop too large");
    const buffer = await blob.arrayBuffer();
    const dataBase64 = bytesToBase64(new Uint8Array(buffer));
    const digest = await crypto.subtle.digest("SHA-256", buffer);
    return {
      blob,
      width: outWidth,
      height: outHeight,
      dataBase64,
      sha256: Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join(""),
    };
  } finally {
    root.remove();
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}
