import DOMPurify from "dompurify";
import {
  MAX_PATH_COMMANDS,
  MAX_SVG_BYTES,
  MAX_SVG_DEPTH,
  MAX_SVG_ELEMENTS,
  MAX_VIEWBOX_DIMENSION,
  SVG_ALLOWED_ATTRS,
  SVG_ALLOWED_TAGS,
} from "./svgPolicy";

/**
 * SVG sanitization and structural validation for agent-generated diagrams
 * (ADR 0009, #76/#88).
 *
 * Defense in depth, in order:
 * 1. DTD / XML entity rejection (before any parsing)
 * 2. Size limit check (before parsing)
 * 3. Pre-sanitization URL validation (internal refs only)
 * 4. DOMPurify with explicit allowlist (no USE_PROFILES — it overrides
 *    ALLOWED_TAGS per DOMPurify docs)
 * 5. Post-sanitization URL re-validation
 * 6. Structural limits: element count, nesting depth, path commands, viewBox
 */

export interface SvgSanitizeResult {
  /** Sanitized SVG markup safe for Blob URL creation, or null if unusable. */
  sanitized: string | null;
  /** Reason the SVG was rejected, when sanitized is null. */
  reason: string | null;
  /** Extracted title text for alt attribute / copy, when available. */
  title: string | null;
  /** Extracted description text for alt attribute / copy, when available. */
  description: string | null;
}

/**
 * Rejects DTD declarations and XML entity definitions before any parsing.
 * These can cause billion-laughs style denial of service.
 */
function rejectDtd(source: string): string | null {
  if (/<!DOCTYPE/i.test(source)) {
    return "DTD declarations are not allowed in SVG diagrams";
  }
  if (/<!ENTITY/i.test(source)) {
    return "XML entity declarations are not allowed in SVG diagrams";
  }
  return null;
}

/**
 * Validates that all href/xlink:href values are internal fragment references
 * (#...) and that url() references are internal only.
 * Returns an error string if any external reference is found, null otherwise.
 */
function validateInternalRefsOnly(svg: string): string | null {
  // Check href and xlink:href attributes
  const hrefRe = /\s(?:href|xlink:href)\s*=\s*["']([^"']*)/gi;
  let match: RegExpExecArray | null;
  while ((match = hrefRe.exec(svg)) !== null) {
    const value = match[1]!.trim();
    if (value !== "" && !value.startsWith("#")) {
      return `External href reference not allowed: ${value.slice(0, 80)}`;
    }
  }

  // Check url() references in any attribute
  const urlRe = /url\(\s*["']?([^"')]+)/gi;
  while ((match = urlRe.exec(svg)) !== null) {
    const value = match[1]!.trim();
    if (!value.startsWith("#")) {
      return `External url() reference not allowed: ${value.slice(0, 80)}`;
    }
  }

  // Check for javascript: and data: URLs anywhere
  if (/javascript:/i.test(svg)) {
    return "javascript: URLs are not allowed";
  }
  if (/data:text\/html/i.test(svg)) {
    return "data:text/html URLs are not allowed";
  }

  return null;
}

/**
 * Counts path commands (M, L, H, V, C, S, Q, T, A, Z and lowercase) across
 * all `d` attributes in an SVG string. Used for pre-sanitization limit
 * enforcement on the raw source.
 */
function countPathCommands(svg: string): number {
  let count = 0;
  const dRe = /\sd\s*=\s*["']([^"']*)["']/gi;
  let match: RegExpExecArray | null;
  while ((match = dRe.exec(svg)) !== null) {
    const commands = match[1]!.match(/[MmLlHhVvCcSsQqTtAaZz]/g);
    if (commands) count += commands.length;
  }
  return count;
}

/**
 * Counts elements and computes maximum nesting depth in an SVG string.
 * Uses a regex-based scanner — sufficient for limit enforcement
 * since DOMPurify has already parsed and re-serialized the content.
 */
function measureSvg(svg: string): {
  elements: number;
  maxDepth: number;
} {
  let elements = 0;
  let depth = 0;
  let maxDepth = 0;

  const tagRe = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(svg)) !== null) {
    const isClosing = match[1] === "/";
    const attrs = match[3] ?? "";
    const isSelfClosing = attrs.trimEnd().endsWith("/");

    if (isClosing) {
      depth = Math.max(0, depth - 1);
    } else {
      elements++;
      if (!isSelfClosing) {
        depth++;
        maxDepth = Math.max(maxDepth, depth);
      }
    }
  }

  return { elements, maxDepth };
}

/**
 * Validates viewBox dimensions are within limits.
 */
function validateViewBox(svg: string): string | null {
  const viewBoxRe = /viewBox\s*=\s*["']([^"']*)["']/i;
  const match = viewBoxRe.exec(svg);
  if (!match) return null;

  const parts = match[1]!
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
    return "Invalid viewBox format";
  }
  const [, , width, height] = parts;
  if (
    Math.abs(width!) > MAX_VIEWBOX_DIMENSION ||
    Math.abs(height!) > MAX_VIEWBOX_DIMENSION
  ) {
    return `viewBox dimensions exceed maximum of ${MAX_VIEWBOX_DIMENSION} units`;
  }
  return null;
}

/**
 * Extracts text content from <title> and <desc> elements for accessibility.
 */
function extractAccessibilityText(svg: string): {
  title: string | null;
  description: string | null;
} {
  const titleMatch = /<title[^>]*>([^<]*)<\/title>/i.exec(svg);
  const descMatch = /<desc[^>]*>([^<]*)<\/desc>/i.exec(svg);
  return {
    title: titleMatch ? titleMatch[1]!.trim() || null : null,
    description: descMatch ? descMatch[1]!.trim() || null : null,
  };
}

/**
 * Sanitizes an SVG string from model output. Returns the sanitized markup
 * or null with a reason. No model output is ever rendered without passing
 * through this function.
 */
export function sanitizeDiagram(source: string): SvgSanitizeResult {
  const empty = { sanitized: null, title: null, description: null };

  // 1. DTD / entity rejection (before parsing)
  const dtdError = rejectDtd(source);
  if (dtdError) return { ...empty, reason: dtdError };

  // 2. Size limit (before parsing)
  const byteLength = new TextEncoder().encode(source).length;
  if (byteLength > MAX_SVG_BYTES) {
    return {
      ...empty,
      reason: `SVG exceeds maximum size of ${MAX_SVG_BYTES} bytes`,
    };
  }

  // 3. Pre-sanitization URL validation
  const preRefError = validateInternalRefsOnly(source);
  if (preRefError) return { ...empty, reason: preRefError };

  // 3b. Pre-sanitization structural validation on the SOURCE.
  // Path commands and viewBox are checked before DOMPurify because
  // DOMPurify may strip very long attribute values (e.g. huge `d`
  // attributes), which would hide the excess from post-checks.
  const prePathCommands = countPathCommands(source);
  if (prePathCommands > MAX_PATH_COMMANDS) {
    return {
      ...empty,
      reason: `SVG exceeds maximum of ${MAX_PATH_COMMANDS} path commands (got ${prePathCommands})`,
    };
  }

  const preViewBoxError = validateViewBox(source);
  if (preViewBoxError) return { ...empty, reason: preViewBoxError };

  // 4. DOMPurify with explicit allowlist (no USE_PROFILES — it would
  //    override ALLOWED_TAGS per DOMPurify documentation).
  //    NOTE: No ALLOWED_URI_REGEXP here — it would strip xmlns="http://..."
  //    which doesn't match /^#/. URL safety is enforced by pre/post
  //    validation (validateInternalRefsOnly) instead.
  const sanitized = DOMPurify.sanitize(source, {
    ALLOWED_TAGS: [...SVG_ALLOWED_TAGS],
    ALLOWED_ATTR: [...SVG_ALLOWED_ATTRS],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
  });

  const trimmed = sanitized.trim();

  // Must contain an <svg> root element
  if (!/<svg[\s>]/.test(trimmed)) {
    return {
      ...empty,
      reason: "Sanitized output does not contain an <svg> root element",
    };
  }

  // 5. Post-sanitization URL re-validation
  const postRefError = validateInternalRefsOnly(trimmed);
  if (postRefError) return { ...empty, reason: postRefError };

  // 6. Post-sanitization structural limits: element count and depth.
  // (Path commands and viewBox were already validated pre-sanitization.)
  const { elements, maxDepth } = measureSvg(trimmed);
  if (elements > MAX_SVG_ELEMENTS) {
    return {
      ...empty,
      reason: `SVG exceeds maximum of ${MAX_SVG_ELEMENTS} elements (got ${elements})`,
    };
  }
  if (maxDepth > MAX_SVG_DEPTH) {
    return {
      ...empty,
      reason: `SVG exceeds maximum nesting depth of ${MAX_SVG_DEPTH} (got ${maxDepth})`,
    };
  }

  // Extract accessibility text
  const { title, description } = extractAccessibilityText(trimmed);

  return { sanitized: trimmed, reason: null, title, description };
}
