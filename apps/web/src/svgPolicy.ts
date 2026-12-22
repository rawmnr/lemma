/**
 * SVG sanitization policy for agent-generated diagrams (ADR 0009, #76/#88).
 *
 * Wide but controlled SVG subset: shapes, paths, markers, gradients, text,
 * clipPath. No scripts, no event handlers, no foreignObject, no external
 * references, no CSS, no animation elements, no filters.
 */

/** Allowed SVG elements. */
export const SVG_ALLOWED_TAGS = [
  "svg",
  "g",
  "defs",
  "path",
  "line",
  "polyline",
  "polygon",
  "rect",
  "circle",
  "ellipse",
  "text",
  "tspan",
  "title",
  "desc",
  "marker",
  "linearGradient",
  "radialGradient",
  "stop",
  "clipPath",
] as const;

/** Allowed SVG attributes. */
export const SVG_ALLOWED_ATTRS = [
  // Geometry
  "x",
  "y",
  "x1",
  "y1",
  "x2",
  "y2",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "width",
  "height",
  "d",
  "points",
  "transform",
  "viewBox",
  "preserveAspectRatio",
  // Paint
  "fill",
  "stroke",
  "stroke-width",
  "stroke-dasharray",
  "stroke-linecap",
  "stroke-linejoin",
  "opacity",
  "fill-opacity",
  "stroke-opacity",
  "offset",
  "stop-color",
  "stop-opacity",
  // Text
  "font-family",
  "font-size",
  "font-weight",
  "text-anchor",
  "dominant-baseline",
  // Markers / gradients / clips
  "marker-start",
  "marker-mid",
  "marker-end",
  "markerWidth",
  "markerHeight",
  "refX",
  "refY",
  "orient",
  "gradientUnits",
  "gradientTransform",
  "spreadMethod",
  "fx",
  "fy",
  "fr",
  "clip-path",
  // Structural
  "xmlns",
  "id",
  "class",
] as const;

/** Maximum SVG source size in UTF-8 bytes (64 KiB). */
export const MAX_SVG_BYTES = 64 * 1024;

/** Maximum number of elements in the sanitized SVG. */
export const MAX_SVG_ELEMENTS = 500;

/** Maximum DOM nesting depth. */
export const MAX_SVG_DEPTH = 16;

/** Maximum number of SVG diagrams per answer. */
export const MAX_DIAGRAMS_PER_ANSWER = 3;

/** Maximum cumulative path commands (M, L, C, Q, A, etc.) across all paths. */
export const MAX_PATH_COMMANDS = 5000;

/** Maximum absolute viewBox dimension in user units. */
export const MAX_VIEWBOX_DIMENSION = 10000;
