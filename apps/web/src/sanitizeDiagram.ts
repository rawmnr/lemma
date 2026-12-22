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
 * (ADR 0009, #76/#88, remediation R1–R8).
 *
 * Defense in depth, in order:
 * 1. DTD / XML entity rejection (before any parsing)
 * 2. Size limit check (before parsing)
 * 3. Raw XML and path-data completeness checks (before DOMPurify can repair)
 * 4. Pre-sanitization URL validation (internal refs only)
 * 5. Pre-sanitization geometric validation (path commands, viewBox)
 * 6. DOMPurify with explicit allowlist (no USE_PROFILES — it overrides
 *    ALLOWED_TAGS per DOMPurify docs)
 * 7. Post-sanitization URL re-validation
 * 8. Well-formed XML and structural validation on the parsed XML tree:
 *    single svg root, correct namespace, unique IDs, resolved + correctly-typed
 *    local references, and no cycles
 * 9. Structural limits: element count, nesting depth
 */

export interface SvgSanitizeResult {
  /** Sanitized SVG markup safe for Blob URL creation, or null if unusable. */
  sanitized: string | null;
  /** Reason the SVG was rejected, when sanitized is null. */
  reason: string | null;
  /** Whether malformed XML or path data indicates a truncated diagram. */
  incomplete: boolean;
  /** Extracted title text for alt attribute / copy, when available. */
  title: string | null;
  /** Extracted description text for alt attribute / copy, when available. */
  description: string | null;
}

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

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

function parseSourceSvg(source: string): {
  doc: Document | null;
  incomplete: boolean;
} {
  if (!/<\s*svg\b/i.test(source)) return { doc: null, incomplete: false };

  const doc = new DOMParser().parseFromString(source, "image/svg+xml");
  if (doc.querySelector("parsererror")) return { doc: null, incomplete: true };
  return { doc, incomplete: false };
}

function hasIncompletePathData(doc: Document): boolean {
  const commandParams: Record<string, number> = {
    M: 2,
    L: 2,
    H: 1,
    V: 1,
    C: 6,
    S: 4,
    Q: 4,
    T: 2,
    A: 7,
    Z: 0,
  };
  const commands = /([MmLlHhVvCcSsQqTtAaZz])([^MmLlHhVvCcSsQqTtAaZz]*)/g;
  const numberPattern = /[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g;

  for (const path of Array.from(doc.querySelectorAll("path"))) {
    const data = path.getAttribute("d");
    if (data === null) continue;

    commands.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = commands.exec(data)) !== null) {
      const count = commandParams[match[1]!.toUpperCase()]!;
      const numbers = match[2]!.match(numberPattern) ?? [];
      if (
        (count === 0 && match[2]!.trim() !== "") ||
        (count > 0 && (numbers.length === 0 || numbers.length % count !== 0))
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Validates that all href/xlink:href values are internal fragment references
 * (#...) and that url() references are internal only.
 * Returns an error string if any external reference is found, null otherwise.
 */
function validateInternalRefsOnly(svg: string): string | null {
  const hrefRe = /\s(?:href|xlink:href)\s*=\s*["']([^"']*)/gi;
  let match: RegExpExecArray | null;
  while ((match = hrefRe.exec(svg)) !== null) {
    const value = match[1]!.trim();
    if (value !== "" && !value.startsWith("#")) {
      return `External href reference not allowed: ${value.slice(0, 80)}`;
    }
  }

  const urlRe = /url\(\s*["']?([^"')]+)/gi;
  while ((match = urlRe.exec(svg)) !== null) {
    const value = match[1]!.trim();
    if (!value.startsWith("#")) {
      return `External url() reference not allowed: ${value.slice(0, 80)}`;
    }
  }

  if (/javascript:/i.test(svg)) {
    return "javascript: URLs are not allowed";
  }
  if (/data:text\/html/i.test(svg)) {
    return "data:text/html URLs are not allowed";
  }

  return null;
}

/**
 * Counts path commands including implicit segment repetitions (R4).
 * In SVG path syntax, after an explicit command letter, subsequent coordinate
 * sets are implicit repetitions of that command (except after M/m where they
 * become implicit L/l). For limit enforcement we count each coordinate group
 * as one command.
 *
 * Example: "M0,0 10,10 20,20" = 1 explicit M + 2 implicit L = 3 commands.
 * Example: "L0,0 10,10" = 1 explicit L + 1 implicit L = 2 commands.
 */
function countPathCommands(svg: string): number {
  let count = 0;
  const dRe = /\sd\s*=\s*["']([^"']*)["']/gi;
  let match: RegExpExecArray | null;
  while ((match = dRe.exec(svg)) !== null) {
    count += countCommandsInPathData(match[1]!);
  }
  return count;
}

/**
 * Counts commands in a single path `d` attribute value, including implicit
 * repetitions. (R4b — fixes double-counting of explicit command + first
 * coordinate group.)
 *
 * Algorithm: a command letter sets a "pending" command. The first coordinate
 * group after it completes that command (count 1). Additional coordinate
 * groups in the same token are implicit repetitions (count 1 each). A command
 * letter with no following coordinates (e.g. Z) is counted when the next
 * command letter appears or at end of input.
 *
 * Examples:
 *   "M0 0 L1 1"           → 2  (M + L)
 *   "M0,0 10,10 20,20"    → 3  (M + 2 implicit L)
 *   "M0 0" + 2500×"L1 1"  → 2501
 *   "M0,0 Z"              → 2  (M + Z)
 */
function countCommandsInPathData(d: string): number {
  const tokens = d.split(/([MmLlHhVvCcSsQqTtAaZz])/);
  let count = 0;
  let pendingCmd: string | null = null;

  for (const token of tokens) {
    const trimmed = token.trim();
    if (trimmed === "") continue;

    if (/^[MmLlHhVvCcSsQqTtAaZz]$/.test(trimmed)) {
      // A previous pending command with no coordinates is counted now
      // (e.g. "Z" or a bare command letter before another letter)
      if (pendingCmd !== null) {
        count++;
      }
      pendingCmd = trimmed;
      continue;
    }

    // Coordinate group(s) following a command letter
    const numbers = trimmed.match(/-?\d*\.?\d+(?:e[-+]?\d+)?/gi);
    if (!numbers || pendingCmd === null) continue;

    const cmd = pendingCmd.toUpperCase();
    let paramsPerSegment: number;
    switch (cmd) {
      case "M":
      case "L":
      case "T":
        paramsPerSegment = 2;
        break;
      case "H":
      case "V":
        paramsPerSegment = 1;
        break;
      case "C":
        paramsPerSegment = 6;
        break;
      case "S":
      case "Q":
        paramsPerSegment = 4;
        break;
      case "A":
        paramsPerSegment = 7;
        break;
      case "Z":
        paramsPerSegment = 0;
        break;
      default:
        paramsPerSegment = 2;
    }

    if (paramsPerSegment === 0) {
      // Z takes no parameters — count it and clear pending
      count++;
      pendingCmd = null;
      continue;
    }

    // Each complete parameter group = one command segment.
    // The first group completes the pending explicit command;
    // subsequent groups are implicit repetitions of the same command.
    const segments = Math.floor(numbers.length / paramsPerSegment);
    count += segments;
    pendingCmd = null;
  }

  // Count any trailing pending command (e.g. trailing "Z")
  if (pendingCmd !== null) {
    count++;
  }

  return count;
}

/**
 * Validates viewBox dimensions: must have exactly 4 finite numeric parts,
 * with positive width and height (R4), within the maximum dimension.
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
    return "Invalid viewBox format: expected 4 finite numbers";
  }
  const [, , width, height] = parts;
  if (width! <= 0 || height! <= 0) {
    return "viewBox width and height must be positive";
  }
  if (width! > MAX_VIEWBOX_DIMENSION || height! > MAX_VIEWBOX_DIMENSION) {
    return `viewBox dimensions exceed maximum of ${MAX_VIEWBOX_DIMENSION} units`;
  }
  return null;
}

/**
 * Validates that numeric geometry attributes have finite values (R4).
 * Checks common numeric attributes on the raw source string.
 */
function validateNumericAttributes(svg: string): string | null {
  const numericAttrs = [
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
    "stroke-width",
    "opacity",
    "fill-opacity",
    "stroke-opacity",
    "font-size",
    "offset",
    "refX",
    "refY",
    "markerWidth",
    "markerHeight",
    "fx",
    "fy",
    "fr",
  ];

  for (const attr of numericAttrs) {
    const re = new RegExp(
      `\\s${attr.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&")}\\s*=\\s*["']([^"']*)["']`,
      "gi",
    );
    let match: RegExpExecArray | null;
    while ((match = re.exec(svg)) !== null) {
      const value = match[1]!.trim();
      // Allow percentages for some attributes
      if (value.endsWith("%")) {
        const num = parseFloat(value);
        if (!Number.isFinite(num)) {
          return `Invalid numeric value for ${attr}: ${value.slice(0, 40)}`;
        }
        continue;
      }
      // Allow unit suffixes (px, em, etc.)
      const numericPart = value.replace(
        /(px|em|ex|pt|pc|cm|mm|in|rem|vh|vw)$/,
        "",
      );
      const num = Number(numericPart);
      if (!Number.isFinite(num)) {
        return `Invalid numeric value for ${attr}: ${value.slice(0, 40)}`;
      }
    }
  }
  return null;
}

/**
 * Validates presentation attribute values against the SVG specification
 * (R2d — complete presentation attribute value validation).
 *
 * The ADR documents which attributes are allowed; this function ensures
 * their VALUES conform to the documented policy. Enumerated attributes
 * must use spec-defined keywords; color attributes must be valid colors,
 * `none`, or internal `url(#...)` references; list attributes must have
 * well-formed values.
 *
 * Defense in depth: DOMPurify strips unknown attributes, but a allowed
 * attribute with a malformed value could still confuse downstream
 * parsers or enable injection through unexpected value formats.
 */
function validatePresentationAttributeValues(svg: string): string | null {
  // Enumerated attributes: value must be one of the spec-defined keywords.
  const enumAttrs: Record<string, Set<string>> = {
    "stroke-linecap": new Set(["butt", "round", "square", "inherit"]),
    "stroke-linejoin": new Set(["miter", "round", "bevel", "inherit"]),
    "text-anchor": new Set(["start", "middle", "end", "inherit"]),
    "dominant-baseline": new Set([
      "auto",
      "use-script",
      "no-change",
      "reset-size",
      "ideographic",
      "alphabetic",
      "hanging",
      "mathematical",
      "central",
      "middle",
      "text-after-edge",
      "text-before-edge",
      "inherit",
    ]),
    spreadMethod: new Set(["pad", "reflect", "repeat"]),
    gradientUnits: new Set(["userSpaceOnUse", "objectBoundingBox"]),
    "font-weight": new Set([
      "normal",
      "bold",
      "bolder",
      "lighter",
      "100",
      "200",
      "300",
      "400",
      "500",
      "600",
      "700",
      "800",
      "900",
      "inherit",
    ]),
  };

  for (const [attr, allowed] of Object.entries(enumAttrs)) {
    const re = new RegExp(
      `\\s${attr.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&")}\\s*=\\s*["']([^"']*)["']`,
      "gi",
    );
    let match: RegExpExecArray | null;
    while ((match = re.exec(svg)) !== null) {
      const value = match[1]!.trim();
      if (!allowed.has(value)) {
        return `Invalid value for ${attr}: ${value.slice(0, 40)} (expected one of: ${[...allowed].join(", ")})`;
      }
    }
  }

  // orient: "auto", "auto-start-reverse", or a finite angle in degrees.
  const orientRe = /\sorient\s*=\s*["']([^"']*)["']/gi;
  let orientMatch: RegExpExecArray | null;
  while ((orientMatch = orientRe.exec(svg)) !== null) {
    const value = orientMatch[1]!.trim().toLowerCase();
    if (value === "auto" || value === "auto-start-reverse") continue;
    const angle = Number(value);
    if (!Number.isFinite(angle)) {
      return `Invalid value for orient: ${orientMatch[1]!.trim().slice(0, 40)} (expected "auto", "auto-start-reverse", or a number)`;
    }
  }

  // preserveAspectRatio: "none" or "<align> [<meetOrSlice>]".
  const parRe = /\spreserveAspectRatio\s*=\s*["']([^"']*)["']/gi;
  let parMatch: RegExpExecArray | null;
  while ((parMatch = parRe.exec(svg)) !== null) {
    const value = parMatch[1]!.trim();
    if (value === "none") continue;
    const parts = value.split(/\s+/);
    const align = parts[0]!;
    const validAligns = new Set([
      "xMinYMin",
      "xMidYMin",
      "xMaxYMin",
      "xMinYMid",
      "xMidYMid",
      "xMaxYMid",
      "xMinYMax",
      "xMidYMax",
      "xMaxYMax",
    ]);
    if (!validAligns.has(align)) {
      return `Invalid preserveAspectRatio align: ${align.slice(0, 40)}`;
    }
    if (parts.length > 1) {
      const meetOrSlice = parts[1]!;
      if (meetOrSlice !== "meet" && meetOrSlice !== "slice") {
        return `Invalid preserveAspectRatio meetOrSlice: ${meetOrSlice.slice(0, 40)} (expected "meet" or "slice")`;
      }
    }
    if (parts.length > 2) {
      return `Invalid preserveAspectRatio: too many parts in ${value.slice(0, 40)}`;
    }
  }

  // stroke-dasharray: "none" or a list of finite non-negative numbers.
  const dashRe = /\sstroke-dasharray\s*=\s*["']([^"']*)["']/gi;
  let dashMatch: RegExpExecArray | null;
  while ((dashMatch = dashRe.exec(svg)) !== null) {
    const value = dashMatch[1]!.trim();
    if (value.toLowerCase() === "none" || value.toLowerCase() === "inherit") {
      continue;
    }
    const parts = value.split(/[\s,]+/).filter((p) => p !== "");
    for (const part of parts) {
      const num = Number(part);
      if (!Number.isFinite(num) || num < 0) {
        return `Invalid stroke-dasharray value: ${part.slice(0, 40)} (expected non-negative numbers or "none")`;
      }
    }
  }

  // Color attributes: fill, stroke, stop-color.
  // Valid: named colors, hex (#rgb/#rrggbb/#rrggbbaa), rgb()/rgba(),
  // hsl()/hsla(), "none", "context-fill", "context-stroke", "inherit",
  // or internal url(#...) references (already validated by
  // validateInternalRefsOnly).
  const colorAttrs = ["fill", "stroke", "stop-color"];
  const namedColors = new Set([
    "none",
    "inherit",
    "context-fill",
    "context-stroke",
    "black",
    "silver",
    "gray",
    "white",
    "maroon",
    "red",
    "purple",
    "fuchsia",
    "green",
    "lime",
    "olive",
    "yellow",
    "navy",
    "blue",
    "teal",
    "aqua",
    "orange",
    "aliceblue",
    "antiquewhite",
    "aquamarine",
    "azure",
    "beige",
    "bisque",
    "blanchedalmond",
    "blueviolet",
    "brown",
    "burlywood",
    "cadetblue",
    "chartreuse",
    "chocolate",
    "coral",
    "cornflowerblue",
    "cornsilk",
    "crimson",
    "cyan",
    "darkblue",
    "darkcyan",
    "darkgoldenrod",
    "darkgray",
    "darkgreen",
    "darkgrey",
    "darkkhaki",
    "darkmagenta",
    "darkolivegreen",
    "darkorange",
    "darkorchid",
    "darkred",
    "darksalmon",
    "darkseagreen",
    "darkslateblue",
    "darkslategray",
    "darkslategrey",
    "darkturquoise",
    "darkviolet",
    "deeppink",
    "deepskyblue",
    "dimgray",
    "dimgrey",
    "dodgerblue",
    "firebrick",
    "floralwhite",
    "forestgreen",
    "gainsboro",
    "ghostwhite",
    "gold",
    "goldenrod",
    "greenyellow",
    "grey",
    "honeydew",
    "hotpink",
    "indianred",
    "indigo",
    "ivory",
    "khaki",
    "lavender",
    "lavenderblush",
    "lawngreen",
    "lemonchiffon",
    "lightblue",
    "lightcoral",
    "lightcyan",
    "lightgoldenrodyellow",
    "lightgray",
    "lightgreen",
    "lightgrey",
    "lightpink",
    "lightsalmon",
    "lightseagreen",
    "lightskyblue",
    "lightslategray",
    "lightslategrey",
    "lightsteelblue",
    "lightyellow",
    "limegreen",
    "linen",
    "magenta",
    "mediumaquamarine",
    "mediumblue",
    "mediumorchid",
    "mediumpurple",
    "mediumseagreen",
    "mediumslateblue",
    "mediumspringgreen",
    "mediumturquoise",
    "mediumvioletred",
    "midnightblue",
    "mintcream",
    "mistyrose",
    "moccasin",
    "navajowhite",
    "oldlace",
    "olivedrab",
    "orangered",
    "orchid",
    "palegoldenrod",
    "palegreen",
    "paleturquoise",
    "palevioletred",
    "papayawhip",
    "peachpuff",
    "peru",
    "pink",
    "plum",
    "powderblue",
    "rosybrown",
    "royalblue",
    "saddlebrown",
    "salmon",
    "sandybrown",
    "seagreen",
    "seashell",
    "sienna",
    "skyblue",
    "slateblue",
    "slategray",
    "slategrey",
    "snow",
    "springgreen",
    "steelblue",
    "tan",
    "thistle",
    "tomato",
    "turquoise",
    "violet",
    "wheat",
    "whitesmoke",
    "yellowgreen",
    "rebeccapurple",
    "transparent",
    "currentcolor",
  ]);

  for (const attr of colorAttrs) {
    const re = new RegExp(
      `\\s${attr.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&")}\\s*=\\s*["']([^"']*)["']`,
      "gi",
    );
    let match: RegExpExecArray | null;
    while ((match = re.exec(svg)) !== null) {
      const rawValue = match[1]!.trim();
      const value = rawValue.toLowerCase();

      // Internal url(#...) reference — already validated elsewhere.
      if (/^url\(\s*["']?#/.test(value)) continue;

      // Named color or keyword.
      if (namedColors.has(value)) continue;

      // Hex color: #rgb, #rgba, #rrggbb, #rrggbbaa.
      if (/^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(rawValue)) {
        continue;
      }

      // Functional notation: rgb(), rgba(), hsl(), hsla().
      if (/^(rgb|rgba|hsl|hsla)\([\d\s.,%+/-]+\)$/i.test(rawValue)) {
        continue;
      }

      return `Invalid color value for ${attr}: ${rawValue.slice(0, 40)}`;
    }
  }

  // font-family: must not contain url(), expression(), or other
  // functional notations that could enable injection. Only font names
  // and generic families are allowed.
  const fontFamilyRe = /\sfont-family\s*=\s*["']([^"']*)["']/gi;
  let ffMatch: RegExpExecArray | null;
  while ((ffMatch = fontFamilyRe.exec(svg)) !== null) {
    const value = ffMatch[1]!.trim();
    if (/url\(|expression\(|javascript:|data:/i.test(value)) {
      return `Invalid font-family value: ${value.slice(0, 40)}`;
    }
  }

  return null;
}

/**
 * Parses the sanitized SVG string as XML and validates structural integrity
 * (R2, R3): well-formed document, single svg root, correct namespace,
 * unique IDs, resolved and correctly-typed local references, no cycles.
 *
 * Returns an error string if any check fails, null otherwise.
 * Also returns the parsed Document for reuse by the caller.
 */
function validateStructuralSvg(svg: string): {
  error: string | null;
  doc: Document | null;
} {
  const parser = new DOMParser();
  const doc = parser.parseFromString(svg, "image/svg+xml");

  // R3: Check for XML parse errors
  const parseError = doc.querySelector("parsererror");
  if (parseError) {
    return {
      error: "SVG is not well-formed XML",
      doc: null,
    };
  }

  // R3: Single root element, must be <svg>
  const root = doc.documentElement;
  if (!root || root.tagName !== "svg") {
    return {
      error: "SVG document root must be a single <svg> element",
      doc: null,
    };
  }

  // R3: Correct namespace
  if (root.namespaceURI !== SVG_NAMESPACE) {
    return {
      error: `SVG root must have namespace ${SVG_NAMESPACE}`,
      doc: null,
    };
  }

  // R2: Collect all elements and their IDs
  const allElements = Array.from(doc.querySelectorAll("*"));
  const idToElement = new Map<string, Element>();
  const duplicates: string[] = [];

  for (const el of allElements) {
    const id = el.getAttribute("id");
    if (id) {
      if (idToElement.has(id)) {
        duplicates.push(id);
      } else {
        idToElement.set(id, el);
      }
    }
  }

  if (duplicates.length > 0) {
    return {
      error: `Duplicate IDs in SVG: ${duplicates.slice(0, 5).join(", ")}`,
      doc: null,
    };
  }

  // R2: Validate local references — resolved and correctly typed.
  // Reference types and their expected target element types.
  // NOTE: For fill/stroke, only url(#...) is a reference — a bare #rrggbb
  // value is a hex color, not a fragment reference.
  const refTypeMap: Record<string, Set<string>> = {
    "marker-start": new Set(["marker"]),
    "marker-mid": new Set(["marker"]),
    "marker-end": new Set(["marker"]),
    "clip-path": new Set(["clipPath"]),
  };

  // Build a reference graph for cycle detection
  const refGraph = new Map<string, Set<string>>();

  // Helper: check if a value is a hex color (not a fragment reference)
  function isHexColor(value: string): boolean {
    return /^#([0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(value);
  }

  /**
   * R2b/R2c: Finds the ID of the enclosing SVG definition for cycle
   * detection. Walks up the ancestor chain preferring DEFINITION elements
   * (marker, linearGradient, radialGradient, clipPath) over arbitrary
   * identified groups. This ensures that a reference carried by a descendant
   * — even through an intermediate identified <g id="..."> — is attributed
   * to the enclosing definition, not to the intermediate group.
   *
   * Examples:
   *   <marker id="m1"><path marker-end="url(#m2)"/></marker>
   *     → "m1" (path is anonymous, marker is the definition)
   *   <marker id="m1"><g id="dec"><path marker-end="url(#m2)"/></g></marker>
   *     → "m1" (R2c: skip intermediate identified group, find definition)
   *   <rect id="r" fill="url(#g)"/>
   *     → "r" (no definition ancestor, fall back to nearest id)
   *
   * Returns null if no ancestor has an id.
   */
  const DEFINITION_TAGS = new Set([
    "marker",
    "linearGradient",
    "radialGradient",
    "clipPath",
  ]);

  function findEnclosingDefId(el: Element): string | null {
    let current: Element | null = el;
    let fallbackId: string | null = null;
    while (current) {
      const id = current.getAttribute("id");
      if (id) {
        // Prefer definition elements — they own the dependency semantics
        if (DEFINITION_TAGS.has(current.tagName)) {
          return id;
        }
        // Remember the first non-definition id as fallback
        if (fallbackId === null) {
          fallbackId = id;
        }
      }
      current = current.parentElement;
    }
    return fallbackId;
  }

  /** Adds a graph edge from the enclosing definition to the reference target. */
  function addRefEdge(el: Element, refId: string): void {
    const sourceId = findEnclosingDefId(el);
    if (sourceId) {
      if (!refGraph.has(sourceId)) refGraph.set(sourceId, new Set());
      refGraph.get(sourceId)!.add(refId);
    }
  }

  for (const el of allElements) {
    const elTag = el.tagName;

    // Check marker-* and clip-path references (always url(#...))
    for (const [attr, expectedTags] of Object.entries(refTypeMap)) {
      const value = el.getAttribute(attr);
      if (!value) continue;

      const urlMatch = /url\(\s*["']?#([^"')]+)/.exec(value);
      if (!urlMatch) continue;

      const refId = urlMatch[1]!;
      const target = idToElement.get(refId);
      if (!target) {
        return {
          error: `Reference #${refId} in ${attr} does not resolve to any element`,
          doc: null,
        };
      }

      if (!expectedTags.has(target.tagName)) {
        return {
          error: `Reference #${refId} in ${attr} must point to ${[...expectedTags].join(" or ")}, got <${target.tagName}>`,
          doc: null,
        };
      }

      addRefEdge(el, refId);
    }

    // Check fill/stroke for url(#...) references (bare #rrggbb is a color)
    for (const attr of ["fill", "stroke"]) {
      const value = el.getAttribute(attr);
      if (!value) continue;

      const urlMatch = /url\(\s*["']?#([^"')]+)/.exec(value);
      if (!urlMatch) continue;

      const refId = urlMatch[1]!;
      const target = idToElement.get(refId);
      if (!target) {
        return {
          error: `Reference #${refId} in ${attr} does not resolve`,
          doc: null,
        };
      }
      if (
        target.tagName !== "linearGradient" &&
        target.tagName !== "radialGradient"
      ) {
        return {
          error: `Reference #${refId} in ${attr} must point to a gradient, got <${target.tagName}>`,
          doc: null,
        };
      }
      addRefEdge(el, refId);
    }

    // Check gradient href references (gradient inheritance)
    if (elTag === "linearGradient" || elTag === "radialGradient") {
      const href = el.getAttribute("href") || el.getAttribute("xlink:href");
      if (href && href.startsWith("#") && !isHexColor(href)) {
        const refId = href.slice(1);
        const target = idToElement.get(refId);
        if (!target) {
          return {
            error: `Gradient reference #${refId} does not resolve`,
            doc: null,
          };
        }
        if (
          target.tagName !== "linearGradient" &&
          target.tagName !== "radialGradient"
        ) {
          return {
            error: `Gradient reference #${refId} must point to a gradient`,
            doc: null,
          };
        }
        addRefEdge(el, refId);
      }
    }
  }

  // R2: Cycle detection in the reference graph (DFS)
  const visited = new Set<string>();
  const inStack = new Set<string>();

  function hasCycle(nodeId: string): boolean {
    visited.add(nodeId);
    inStack.add(nodeId);

    const neighbors = refGraph.get(nodeId);
    if (neighbors) {
      for (const neighbor of neighbors) {
        if (!visited.has(neighbor)) {
          if (hasCycle(neighbor)) return true;
        } else if (inStack.has(neighbor)) {
          return true;
        }
      }
    }

    inStack.delete(nodeId);
    return false;
  }

  for (const nodeId of refGraph.keys()) {
    if (!visited.has(nodeId)) {
      if (hasCycle(nodeId)) {
        return {
          error: "Cyclic reference detected in SVG definitions",
          doc: null,
        };
      }
    }
  }

  return { error: null, doc };
}

/**
 * Counts elements and computes maximum nesting depth from a parsed XML
 * document (R2/R3 — uses the real DOM tree, not regex).
 */
function measureSvgDom(doc: Document): {
  elements: number;
  maxDepth: number;
} {
  let maxDepth = 0;

  function walk(el: Element, depth: number): number {
    const count = 1;
    maxDepth = Math.max(maxDepth, depth);
    let total = count;
    for (const child of Array.from(el.children)) {
      total += walk(child, depth + 1);
    }
    return total;
  }

  const root = doc.documentElement;
  const elements = root ? walk(root, 1) : 0;
  return { elements, maxDepth };
}

/**
 * Extracts text content from <title> and <desc> elements for accessibility.
 */
function extractAccessibilityText(doc: Document): {
  title: string | null;
  description: string | null;
} {
  const titleEl = doc.querySelector("title");
  const descEl = doc.querySelector("desc");
  return {
    title: titleEl?.textContent?.trim() || null,
    description: descEl?.textContent?.trim() || null,
  };
}

/**
 * Sanitizes an SVG string from model output. Returns the sanitized markup
 * or null with a reason. No model output is ever rendered without passing
 * through this function.
 */
export function sanitizeDiagram(source: string): SvgSanitizeResult {
  const empty = {
    sanitized: null,
    title: null,
    description: null,
    reason: null,
    incomplete: false,
  };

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

  // Check URLs before XML parsing so malformed hostile values still fail the
  // URL policy instead of being classified only as incomplete markup.
  const preRefError = validateInternalRefsOnly(source);
  if (preRefError) return { ...empty, reason: preRefError };

  // Reject malformed XML before DOMPurify can normalize it.
  const sourceSvg = parseSourceSvg(source);
  if (sourceSvg.incomplete) {
    return {
      ...empty,
      incomplete: true,
      reason: "SVG XML is incomplete or malformed",
    };
  }
  if (sourceSvg.doc && hasIncompletePathData(sourceSvg.doc)) {
    return {
      ...empty,
      incomplete: true,
      reason: "SVG path data is incomplete",
    };
  }

  // 4. Pre-sanitization geometric validation on the SOURCE (R4).
  // Path commands and viewBox are checked before DOMPurify because
  // DOMPurify may strip very long attribute values.
  const prePathCommands = countPathCommands(source);
  if (prePathCommands > MAX_PATH_COMMANDS) {
    return {
      ...empty,
      reason: `SVG exceeds maximum of ${MAX_PATH_COMMANDS} path commands (got ${prePathCommands})`,
    };
  }

  const preViewBoxError = validateViewBox(source);
  if (preViewBoxError) return { ...empty, reason: preViewBoxError };

  const preNumericError = validateNumericAttributes(source);
  if (preNumericError) return { ...empty, reason: preNumericError };

  const prePresentationError = validatePresentationAttributeValues(source);
  if (prePresentationError) return { ...empty, reason: prePresentationError };

  // 5. DOMPurify with explicit allowlist (no USE_PROFILES — it would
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

  // 6. Post-sanitization URL re-validation
  const postRefError = validateInternalRefsOnly(trimmed);
  if (postRefError) return { ...empty, reason: postRefError };

  // 7. Well-formed XML + structural validation (R2, R3)
  const structural = validateStructuralSvg(trimmed);
  if (structural.error || !structural.doc) {
    return { ...empty, reason: structural.error ?? "Invalid SVG structure" };
  }

  // 8. Structural limits from the parsed DOM (R2/R3)
  const { elements, maxDepth } = measureSvgDom(structural.doc);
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

  // Extract accessibility text from the parsed DOM
  const { title, description } = extractAccessibilityText(structural.doc);

  return {
    sanitized: trimmed,
    reason: null,
    title,
    description,
    incomplete: false,
  };
}
