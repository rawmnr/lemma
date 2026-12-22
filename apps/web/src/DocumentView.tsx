import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type TouchEvent,
} from "react";
import type { DocumentAst } from "@lemma/contracts";
import katex from "katex";
import {
  BOOX_VIEWPORT,
  measureLayout,
  type ReaderLayout,
} from "./readerLayout";
import { scheduleMeasurement } from "./measureSchedule";

import { AskPanel, blockExcerpt } from "./AskPanel";
import { useAuth } from "./auth";
import {
  inkBridgeAvailable,
  onInkOut,
  resolveSelection,
  sendClear,
  sendHello,
  sendPanel,
  sendLeave,
  sendPage,
  sendSelectionMode,
  sendSyncRetry,
  type SelectionSnapshotMsg,
} from "./inkBridge";
import { startInkSyncTransport } from "./inkSyncTransport";
import { renderSelectionCrop, type CropResult } from "./selectionCrop";
import { fencePageKey, sanitizePageKeyComponent } from "./attachmentPrep";
import { AnswerDiagram, IncompleteDiagramPlaceholder } from "./AnswerDiagram";
import { MAX_DIAGRAMS_PER_ANSWER } from "./svgPolicy";

/** Experimental remote annotation sync (P1.2-D1 v2), disabled by default. */
const INK_SYNC_ENABLED = import.meta.env["VITE_INK_SYNC"] === "true";

type Block = DocumentAst["blocks"][number];

/** Superscript glyphs (¹²³ and ⁰⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾) mapped to ASCII. */
const SUPERSCRIPT_ASCII: Record<string, string> = {
  "\u00B9": "1",
  "\u00B2": "2",
  "\u00B3": "3",
  "\u2070": "0",
  "\u2074": "4",
  "\u2075": "5",
  "\u2076": "6",
  "\u2077": "7",
  "\u2078": "8",
  "\u2079": "9",
  "\u207A": "+",
  "\u207B": "-",
  "\u207C": "=",
  "\u207D": "(",
  "\u207E": ")",
};
const SUPERSCRIPT_GLYPH_RE = /[\u00B9\u00B2\u00B3\u2070-\u207E]/g;
function superscriptText(token: string): string {
  const body = token.startsWith("^") ? token.slice(1) : token;
  return body.replace(
    SUPERSCRIPT_GLYPH_RE,
    (glyph) => SUPERSCRIPT_ASCII[glyph] ?? glyph,
  );
}

/**
 * Number ranges "300-400" gain an en dash; hyphen-chained digit groups
 * (2026-12-17, 1.2.3-4) keep their hyphens.
 */
function enDashRanges(text: string): string {
  return text.replace(/(\d+)-(\d+)/g, (match, a, b, offset) => {
    const before = /-?\d+$/.exec(text.slice(0, offset))?.[0];
    const after = /^-?\d+/.exec(text.slice(offset + match.length))?.[0];
    const chained =
      (before ? before.split("-").filter(Boolean).length : 0) +
      2 +
      (after ? after.split("-").filter(Boolean).length : 0);
    return chained > 2 ? match : `${a}\u2013${b}`;
  });
}

/**
 * Scientific typography for explicit markers only: "5x10^6" → "5 × 10" plus a
 * superscript exponent, "cm^-3"/"cm⁻³" → "cm" plus a superscript, "5 800" →
 * thin-space grouped, "300-400" → "300–400". Plain unmarked numbers pass
 * through unchanged.
 */
function formatScientificText(text: string): ReactNode[] {
  const typographic = enDashRanges(text)
    .replace(
      /(\d)\s*[xX*]\s*10(?=\^|[\u00B9\u00B2\u00B3\u2070-\u2079])/g,
      "$1 × 10",
    )
    .replace(/(?<=\d) (?=\d{3}(?!\d))/g, "\u2009");
  const parts = typographic.split(
    /(\^[-+]?\d+(?:\.\d+)?|[\u00B9\u00B2\u00B3\u2070-\u207E]+)/g,
  );
  return parts.map((part, index) =>
    index % 2 === 1 ? <sup key={index}>{superscriptText(part)}</sup> : part,
  );
}

function MathExpression({
  source,
  display = false,
}: {
  source: string;
  display?: boolean;
}) {
  try {
    const html = katex.renderToString(source, {
      displayMode: display,
      throwOnError: true,
      errorColor: "var(--muted)",
      trust: false,
      strict: "error",
      output: "htmlAndMathml",
    });
    return (
      <span
        className={display ? "math-display" : "math-inline"}
        dangerouslySetInnerHTML={{ __html: html }}
      />
    );
  } catch {
    return <span className="math-error">{source}</span>;
  }
}

/**
 * Inline math `$…$`: one line, escaped `\$` never opens or closes, content has
 * no leading or trailing space, and the closing `$` neither starts a `$$` pair
 * nor precedes a digit (so "$5 and $10" stays literal). Single capture group:
 * split() emits the math content at odd indexes.
 */
const INLINE_MATH_RE = /(?<!\\)\$(?!\s)([^$\n]+?)(?<!\s)\$(?!\$)(?!\d)/g;
/**
 * Emphasis (#53): `**bold**` then `*italic*`, rendered as React elements, never
 * as raw HTML. Bold's longer marker is tried first. Italic content must be
 * non-empty and not whitespace-padded, so "5 * 3 * 2" stays literal instead of
 * formatting multiplication.
 */
const EMPHASIS_RE = /(\*\*[^*]+\*\*|\*[^*\s](?:[^*]*[^*\s])?\*)/g;

export function TextWithMath({ text }: { text: string }) {
  // Display math $$...$$ is extracted first (it may span line breaks); inline
  // $...$ is then resolved within the remaining plain-text segments. A display
  // segment needs at least one real char: "$$x$$" renders, degenerate "$$\n$$"
  // and "$$$$" stay literal, and anything malformed falls back safely.
  const segments = text.split(/(\$\$[\s\S]+?\$\$)/g);
  return (
    <>
      {segments.map((segment, index) =>
        segment.length >= 5 &&
        segment.startsWith("$$") &&
        segment.endsWith("$$") &&
        /[^\s$]/.test(segment.slice(2, -2)) ? (
          <MathExpression key={index} source={segment.slice(2, -2)} display />
        ) : (
          <InlineTextWithMath key={index} text={segment} />
        ),
      )}
    </>
  );
}

function InlineTextWithMath({ text }: { text: string }) {
  // Emphasis (#53) first, so math (#54) and scientific (#55) markers can sit
  // inside bold/italic runs; the plain runs between markers fall through to
  // math. Everything renders as React nodes, so any HTML-looking source text
  // stays literal.
  const emphasized = text.split(EMPHASIS_RE);
  return (
    <>
      {emphasized.map((part, index) => {
        if (part.startsWith("**") && part.endsWith("**") && part.length >= 4) {
          return (
            <strong key={index}>
              <InlineMathText text={part.slice(2, -2)} />
            </strong>
          );
        }
        if (part.startsWith("*") && part.endsWith("*") && part.length >= 2) {
          return (
            <em key={index}>
              <InlineMathText text={part.slice(1, -1)} />
            </em>
          );
        }
        return <InlineMathText key={index} text={part} />;
      })}
    </>
  );
}

/** Inline math `$…$` plus scientific typography for the remaining text. */
function InlineMathText({ text }: { text: string }) {
  const parts = text.split(INLINE_MATH_RE);
  return (
    <>
      {parts.map((part, index) =>
        index % 2 === 1 ? (
          <MathExpression key={index} source={part} />
        ) : (
          <Fragment key={index}>
            {formatScientificText(part.replace(/\\\$/g, "$"))}
          </Fragment>
        ),
      )}
    </>
  );
}

/**
 * AnswerInline: inline renderer for answer text with code span support.
 * Uses a single-pass tokenizer with correct precedence: code > math > emphasis
 * > scientific. Emphasis closing delimiters skip over protected code/math
 * tokens (R2 fix). Content within code and math is literal, never re-processed.
 */
type AnswerToken =
  | { kind: "code"; content: string }
  | { kind: "math"; content: string }
  | { kind: "bold"; content: string }
  | { kind: "italic"; content: string }
  | { kind: "text"; content: string };

/**
 * Inline math `\(...\)` (#85): single line, an escaped `\\(` never opens,
 * content is non-empty with no leading or trailing space. The closing
 * delimiter is the backslash-paren pair `\)`, so a bare `)` inside the
 * content stays literal. Single capture group: the math content.
 */
const ANSWER_PAREN_MATH_RE = /^\\\((?!\s)([^\n]+?)(?<!\s)\\\)/;

/**
 * Finds the closing delimiter for emphasis, skipping over protected code and
 * math spans (R2). A delimiter inside a code span or math span is ignored.
 */
function findEmphasisClose(
  text: string,
  start: number,
  delimiter: "**" | "*",
): number {
  let i = start;
  while (i < text.length) {
    // Skip code spans
    if (text[i] === "`") {
      const codeClose = text.indexOf("`", i + 1);
      if (codeClose !== -1) {
        i = codeClose + 1;
        continue;
      }
    }
    // Skip inline math spans
    if (text[i] === "$" && text[i - 1] !== "\\" && !text.startsWith("$$", i)) {
      const mathMatch = /^\$(?!\s)([^$\n]+?)(?<!\s)\$(?!\$)(?!\d)/.exec(
        text.slice(i),
      );
      if (mathMatch) {
        i += mathMatch[0].length;
        continue;
      }
    }
    // Skip inline math spans \(...\)
    if (text.startsWith("\\(", i) && text[i - 1] !== "\\") {
      const mathMatch = ANSWER_PAREN_MATH_RE.exec(text.slice(i));
      if (mathMatch) {
        i += mathMatch[0].length;
        continue;
      }
    }
    // Check for the delimiter
    if (text.startsWith(delimiter, i)) {
      return i;
    }
    i++;
  }
  return -1;
}

function tokenizeAnswerInline(text: string): AnswerToken[] {
  const tokens: AnswerToken[] = [];
  let i = 0;
  let textStart = 0;

  const flushText = (end: number) => {
    if (end > textStart) {
      tokens.push({ kind: "text", content: text.slice(textStart, end) });
    }
  };

  while (i < text.length) {
    // Code span: `...` (highest priority, content is literal)
    if (text[i] === "`") {
      const close = text.indexOf("`", i + 1);
      if (close !== -1 && close > i + 1) {
        flushText(i);
        tokens.push({ kind: "code", content: text.slice(i + 1, close) });
        i = close + 1;
        textStart = i;
        continue;
      }
    }

    // Inline math: $...$ (escaped \$ never opens; no leading/trailing space)
    if (text[i] === "$" && text[i - 1] !== "\\" && !text.startsWith("$$", i)) {
      const match = /^\$(?!\s)([^$\n]+?)(?<!\s)\$(?!\$)(?!\d)/.exec(
        text.slice(i),
      );
      if (match) {
        flushText(i);
        tokens.push({ kind: "math", content: match[1]! });
        i += match[0].length;
        textStart = i;
        continue;
      }
    }

    // Inline math: \(...\) (escaped \\( never opens; single line, no
    // leading/trailing space, non-empty content)
    if (text.startsWith("\\(", i) && text[i - 1] !== "\\") {
      const match = ANSWER_PAREN_MATH_RE.exec(text.slice(i));
      if (match) {
        flushText(i);
        tokens.push({ kind: "math", content: match[1]! });
        i += match[0].length;
        textStart = i;
        continue;
      }
    }

    // Bold: **...** (closing delimiter skips protected tokens — R2)
    if (text.startsWith("**", i)) {
      const close = findEmphasisClose(text, i + 2, "**");
      if (close !== -1 && close > i + 2) {
        const inner = text.slice(i + 2, close);
        if (
          inner.trim() !== "" &&
          !inner.startsWith(" ") &&
          !inner.endsWith(" ")
        ) {
          flushText(i);
          tokens.push({ kind: "bold", content: inner });
          i = close + 2;
          textStart = i;
          continue;
        }
      }
    }

    // Italic: *...* (closing delimiter skips protected tokens — R2).
    // No inner.includes("*") check needed: findEmphasisClose already skips
    // over code/math spans, so a * inside a code span won't match as closing.
    if (text[i] === "*" && !text.startsWith("**", i)) {
      const close = findEmphasisClose(text, i + 1, "*");
      if (close !== -1 && close > i + 1) {
        const inner = text.slice(i + 1, close);
        if (
          inner.trim() !== "" &&
          !inner.startsWith(" ") &&
          !inner.endsWith(" ")
        ) {
          flushText(i);
          tokens.push({ kind: "italic", content: inner });
          i = close + 1;
          textStart = i;
          continue;
        }
      }
    }

    i++;
  }
  flushText(text.length);
  return tokens;
}

function renderAnswerTokens(
  tokens: AnswerToken[],
  keyPrefix: string,
): ReactNode[] {
  return tokens.map((token, index) => {
    const key = `${keyPrefix}-${index}`;
    switch (token.kind) {
      case "code":
        return (
          <code key={key} className="inline-code">
            {token.content}
          </code>
        );
      case "math":
        return <MathExpression key={key} source={token.content} />;
      case "bold":
        return (
          <strong key={key}>
            {renderAnswerTokens(
              tokenizeAnswerInline(token.content),
              `${key}-b`,
            )}
          </strong>
        );
      case "italic":
        return (
          <em key={key}>
            {renderAnswerTokens(
              tokenizeAnswerInline(token.content),
              `${key}-i`,
            )}
          </em>
        );
      case "text":
        return (
          <Fragment key={key}>
            {formatScientificText(token.content.replace(/\\\$/g, "$"))}
          </Fragment>
        );
    }
  });
}

function AnswerInline({ text }: { text: string }) {
  return <>{renderAnswerTokens(tokenizeAnswerInline(text), "a")}</>;
}

/**
 * AnswerRenderer (#74): block-level markdown renderer for agent answers.
 * Parses headings (`#`–`######`), ordered/unordered lists, fenced code blocks
 * (``` … ```, with ```svg fences rendered as sanitized SVG diagrams per
 * ADR 0009/#76/#88), display math (`$$…$$`, `\[…\]`) and inline math (`$…$`,
 * `\(…\)` #85), and paragraphs from raw model output. Display math is
 * extracted as atomic blocks BEFORE markdown block
 * parsing (R1) so multi-line equations are never split by block boundaries,
 * and display math extraction never inspects code content (R1 fix).
 * Inline content uses AnswerInline with correct token precedence and
 * protected-token-aware emphasis delimiters (R2 fix). Everything renders as
 * controlled React elements — no raw HTML injection, no executable SVG, no
 * remote resources. Malformed or unsupported syntax falls back to readable
 * text.
 *
 * Known limitations (documented, R4): nested lists are not supported —
 * indented list items are rendered as separate top-level items.
 */
export function AnswerRenderer({ text }: { text: string }) {
  const blocks = parseAnswerBlocksWithMath(text);
  // Enforce maximum diagrams per answer (ADR 0009); excess svg blocks
  // fall back to readable code blocks.
  let diagramCount = 0;
  return (
    <>
      {blocks.map((block, index) => {
        switch (block.type) {
          case "heading": {
            const Tag = `h${block.level}` as
              "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
            return (
              <Tag key={index} className="answer-heading">
                <AnswerInline text={block.content} />
              </Tag>
            );
          }
          case "ordered-list":
            return (
              <ol key={index} className="answer-list" start={block.start}>
                {block.items.map((item, itemIndex) => (
                  <li key={itemIndex}>
                    <AnswerInline text={item} />
                  </li>
                ))}
              </ol>
            );
          case "unordered-list":
            return (
              <ul key={index} className="answer-list">
                {block.items.map((item, itemIndex) => (
                  <li key={itemIndex}>
                    <AnswerInline text={item} />
                  </li>
                ))}
              </ul>
            );
          case "code-block":
            return (
              <pre key={index} className="answer-code-block">
                <code>{block.content}</code>
              </pre>
            );
          case "incomplete-diagram":
            return <IncompleteDiagramPlaceholder key={index} />;
          case "svg-diagram": {
            diagramCount++;
            return (
              <AnswerDiagram
                key={index}
                source={block.content}
                allowImage={diagramCount <= MAX_DIAGRAMS_PER_ANSWER}
              />
            );
          }
          case "display-math":
            return (
              <div key={index} className="answer-display-math">
                <MathExpression source={block.content} display />
              </div>
            );
          case "paragraph":
          default:
            return (
              <p key={index} className="answer-paragraph">
                <AnswerInline text={block.content} />
              </p>
            );
        }
      })}
    </>
  );
}

type AnswerBlock =
  | { type: "heading"; level: number; content: string }
  | { type: "ordered-list"; start: number; items: string[] }
  | { type: "unordered-list"; items: string[] }
  | { type: "code-block"; content: string; language: string }
  | { type: "svg-diagram"; content: string }
  | { type: "incomplete-diagram" }
  | { type: "display-math"; content: string }
  | { type: "paragraph"; content: string };

/**
 * Extracts display math spans ($$…$$ and \[…\], including multi-line) as
 * atomic blocks BEFORE markdown block parsing (R1). Returns a list of
 * segments: plain text segments are parsed into markdown blocks, display math
 * segments become dedicated display-math blocks. This prevents multi-line
 * equations from being split by blank lines or markdown block boundaries.
 *
 * R1 fix: display math extraction never inspects fenced code block content.
 * Fenced code block ranges are identified first, and display math matches
 * that fall within those ranges are ignored.
 */
function parseAnswerBlocksWithMath(text: string): AnswerBlock[] {
  // First, identify fenced code block character ranges (R1).
  // We scan line by line to find code block boundaries.
  const lines = text.split("\n");
  const codeRanges: Array<{ start: number; end: number }> = [];
  let charOffset = 0;
  let inCodeBlock = false;
  let codeBlockStart = 0;
  let openFenceLength = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = parseFenceDelimiter(line);
    if (!inCodeBlock && fence) {
      // Potential opening fence — check if there's a matching closing fence
      let hasClose = false;
      for (let j = i + 1; j < lines.length; j++) {
        const closeFence = parseFenceDelimiter(lines[j]!);
        if (
          closeFence &&
          closeFence.length === fence.length &&
          closeFence.language === ""
        ) {
          hasClose = true;
          break;
        }
      }
      if (hasClose) {
        inCodeBlock = true;
        codeBlockStart = charOffset;
        openFenceLength = fence.length;
      } else if (fence.language === "svg") {
        codeRanges.push({ start: charOffset, end: text.length });
      }
    } else if (
      inCodeBlock &&
      fence &&
      fence.length === openFenceLength &&
      fence.language === ""
    ) {
      // Closing fence found — record the code block range
      const lineEnd = charOffset + line.length + 1; // +1 for newline
      codeRanges.push({ start: codeBlockStart, end: lineEnd });
      inCodeBlock = false;
      openFenceLength = 0;
    }
    charOffset += line.length + 1; // +1 for newline
  }
  // If still in a code block at end of input, the range extends to end
  if (inCodeBlock) {
    codeRanges.push({ start: codeBlockStart, end: text.length });
  }

  // R1 boundary fix: check if a match range [start, end) overlaps ANY
  // protected range (fenced code block or inline code span). A match is
  // rejected if any part of it crosses into protected content.
  const overlapsProtected = (start: number, end: number): boolean => {
    // Check fenced code block ranges
    for (const range of codeRanges) {
      if (start < range.end && end > range.start) return true;
    }
    // Check inline code spans
    let i = 0;
    while (i < text.length) {
      if (text[i] === "`") {
        const close = text.indexOf("`", i + 1);
        if (close !== -1) {
          if (start < close + 1 && end > i) return true;
          i = close + 1;
          continue;
        }
      }
      i++;
    }
    return false;
  };

  // Second pass: extract display math spans using manual scanning (R1).
  // On rejection (overlap with protected range), advance by 1 character
  // instead of consuming the full match, so delimiters are not lost.
  const segments: Array<
    | { kind: "text"; content: string }
    | { kind: "display-math"; content: string }
  > = [];
  let lastIndex = 0;
  let i = 0;

  while (i < text.length) {
    // Try to find a display math opener at position i
    let openLen = 0;
    let closeDelim = "";
    if (text.startsWith("$$", i)) {
      openLen = 2;
      closeDelim = "$$";
    } else if (text.startsWith("\\[", i)) {
      openLen = 2;
      closeDelim = "\\]";
    }

    if (openLen === 0) {
      i++;
      continue;
    }

    // Find the closing delimiter
    const closeStart = text.indexOf(closeDelim, i + openLen);
    if (closeStart === -1) {
      i += openLen;
      continue;
    }
    const end = closeStart + closeDelim.length;
    const content = text.slice(i + openLen, closeStart);

    // Only treat as display math if it has real content and doesn't overlap
    // protected ranges
    const hasContent = content.trim() !== "" && /[^\s$\]\\]/.test(content);
    if (hasContent && !overlapsProtected(i, end)) {
      if (i > lastIndex) {
        segments.push({ kind: "text", content: text.slice(lastIndex, i) });
      }
      segments.push({ kind: "display-math", content });
      lastIndex = end;
      i = end;
    } else {
      // Rejected: advance by 1 character to avoid consuming delimiters
      i++;
    }
  }
  if (lastIndex < text.length) {
    segments.push({ kind: "text", content: text.slice(lastIndex) });
  }

  // Third pass: parse each text segment into markdown blocks.
  const blocks: AnswerBlock[] = [];
  for (const segment of segments) {
    if (segment.kind === "display-math") {
      blocks.push({ type: "display-math", content: segment.content });
    } else {
      blocks.push(...parseAnswerBlocks(segment.content));
    }
  }
  return blocks;
}

/**
 * Counts leading backticks on a line and validates it as a fence delimiter.
 * Returns the fence length (number of backticks) if the line is a valid fence
 * (only backticks, optionally followed by a language tag), or 0 if not.
 * R3: exact delimiter validation — opening and closing fences must match in
 * length, and the fence line must contain only backticks (plus optional
 * language tag for opening fences).
 */
function parseFenceDelimiter(
  line: string,
): { length: number; language: string } | null {
  const trimmed = line.trim();
  const match = /^(`{3,})([^`]*)$/.exec(trimmed);
  if (!match) return null;
  const backticks = match[1]!;
  const rest = match[2]!.trim();
  // Closing fence: only backticks, no other content
  // Opening fence: backticks followed by optional language tag
  // For simplicity, we accept both forms; the caller validates matching length
  return { length: backticks.length, language: rest };
}

/**
 * Splits plain text into block-level markdown constructs. Lines are processed
 * sequentially: fenced code blocks are extracted first, then headings, then
 * list items (consecutive list lines group into one list, preserving start
 * number — R4), and remaining non-empty lines become paragraphs. Blank lines
 * separate blocks. Unclosed non-SVG fences remain literal paragraph text;
 * unclosed SVG fences become protected incomplete-diagram blocks (R3).
 */
function parseAnswerBlocks(text: string): AnswerBlock[] {
  const lines = text.split("\n");
  const blocks: AnswerBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    // Blank line: skip (acts as a block separator).
    if (trimmed === "") {
      i++;
      continue;
    }

    // Fenced code block — exact delimiter validation (R3).
    const openFence = parseFenceDelimiter(line);
    if (openFence) {
      // Look ahead for a closing fence with matching length
      let closeIndex = -1;
      for (let j = i + 1; j < lines.length; j++) {
        const closeFence = parseFenceDelimiter(lines[j]!);
        if (
          closeFence &&
          closeFence.length === openFence.length &&
          closeFence.language === ""
        ) {
          closeIndex = j;
          break;
        }
      }
      if (closeIndex !== -1) {
        const codeLines = lines.slice(i + 1, closeIndex);
        const content = codeLines.join("\n");
        if (openFence.language === "svg") {
          blocks.push({ type: "svg-diagram", content });
        } else {
          blocks.push({
            type: "code-block",
            content,
            language: openFence.language,
          });
        }
        i = closeIndex + 1;
        continue;
      }
      // An unclosed SVG fence protects the rest of the answer as an
      // incomplete diagram; ordinary unclosed fences remain literal text.
      if (openFence.language === "svg") {
        blocks.push({ type: "incomplete-diagram" });
        i = lines.length;
      } else {
        blocks.push({ type: "paragraph", content: line });
        i++;
      }
      continue;
    }

    // Heading: # .. ######
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      blocks.push({
        type: "heading",
        level: headingMatch[1]!.length,
        content: headingMatch[2]!,
      });
      i++;
      continue;
    }

    // Ordered list item: "N. " — capture start number (R4)
    const orderedMatch = /^(\d+)\.\s+(.+)$/.exec(trimmed);
    if (orderedMatch) {
      const start = parseInt(orderedMatch[1]!, 10);
      const items: string[] = [orderedMatch[2]!];
      i++;
      while (i < lines.length) {
        const itemLine = lines[i]!.trim();
        const m = /^\d+\.\s+(.+)$/.exec(itemLine);
        if (!m) break;
        items.push(m[1]!);
        i++;
      }
      blocks.push({ type: "ordered-list", start, items });
      continue;
    }

    // Unordered list item: "- ", "* ", "+ "
    const unorderedMatch = /^[-*+]\s+(.+)$/.exec(trimmed);
    if (unorderedMatch) {
      const items: string[] = [unorderedMatch[1]!];
      i++;
      while (i < lines.length) {
        const itemLine = lines[i]!.trim();
        const m = /^[-*+]\s+(.+)$/.exec(itemLine);
        if (!m) break;
        items.push(m[1]!);
        i++;
      }
      blocks.push({ type: "unordered-list", items });
      continue;
    }

    // Paragraph: accumulate consecutive non-blank, non-special lines.
    const paraLines: string[] = [];
    while (i < lines.length) {
      const paraLine = lines[i]!;
      const paraTrimmed = paraLine.trim();
      if (
        paraTrimmed === "" ||
        parseFenceDelimiter(paraLine) !== null ||
        /^(#{1,6})\s+/.test(paraTrimmed) ||
        /^\d+\.\s+/.test(paraTrimmed) ||
        /^[-*+]\s+/.test(paraTrimmed)
      ) {
        break;
      }
      paraLines.push(paraLine);
      i++;
    }
    if (paraLines.length > 0) {
      blocks.push({ type: "paragraph", content: paraLines.join("\n") });
    } else {
      // Safety: if no progress was made, skip this line to avoid infinite loop.
      i++;
    }
  }

  return blocks;
}

function BlockView({ block }: { block: Block }) {
  switch (block.type) {
    case "heading":
      return block.level === 2 ? <h2>{block.text}</h2> : <h3>{block.text}</h3>;
    case "paragraph":
      return (
        <p>
          <TextWithMath text={block.text} />
        </p>
      );
    case "equation":
      return (
        <div className="block-equation">
          <MathExpression source={block.latex} display />
        </div>
      );
    case "code":
      return (
        <div className="block-code">
          {block.language && (
            <span className="block-code-lang">{block.language}</span>
          )}
          <pre>
            <code>{block.code}</code>
          </pre>
        </div>
      );
    case "example":
      return (
        <section className="block-example">
          <h4>{block.title}</h4>
          <p>
            <TextWithMath text={block.text} />
          </p>
        </section>
      );
    case "exercise":
      return (
        <section className="block-exercise">
          <h4>Exercise</h4>
          <p>
            <TextWithMath text={block.prompt} />
          </p>
        </section>
      );
  }
}

function Reader({
  ast,
  revisionId,
  byline,
  documentId,
  offline,
}: {
  ast: DocumentAst;
  revisionId: string;
  byline?: string;
  documentId?: string;
  offline?: boolean;
}) {
  const flow = useRef<HTMLDivElement>(null);
  const [measurement, setMeasurement] = useState<{
    ast: DocumentAst;
    revisionId: string;
    byline?: string;
    layout: ReaderLayout;
  } | null>(null);
  const layout =
    measurement?.ast === ast &&
    measurement.revisionId === revisionId &&
    measurement.byline === byline
      ? measurement.layout
      : null;
  const [position, setPosition] = useState({ layoutId: "", page: 0 });
  // Semantic block selection for contextual Ask. Selection is a pure visual
  // state: it never touches the measure flow, pagination, layout id or block
  // geometry.
  const [selectedBlockId, setSelectedBlockId] = useState<string | null>(null);
  const { me } = useAuth();
  const articleRef = useRef<HTMLElement | null>(null);
  // Ink-driven Ask state (Android shell only; every bridge call is a no-op
  // in a desktop browser because window.lemmaInk does not exist there).
  const [inkCandidates, setInkCandidates] = useState<string[] | null>(null);
  const [inkNote, setInkNote] = useState<string | null>(null);
  // P1.2-D2: the immutable snapshot of the selected strokes, fenced to the
  // current document/revision (cleared on any anchor or page change).
  const [inkSnapshot, setInkSnapshot] = useState<SelectionSnapshotMsg | null>(
    null,
  );
  // P1.2-D2 review fix: an ambiguous (multi-block) selection keeps its snapshot
  // pending until the learner explicitly confirms the primary anchor block.
  const [pendingInkSnapshot, setPendingInkSnapshot] =
    useState<SelectionSnapshotMsg | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  // P1.2-D2 explicit multi-stroke selection mode (native marquee selection).
  const [selectMode, setSelectMode] = useState(false);
  const [syncStatus, setSyncStatus] = useState<{
    state: string;
    message: string | null;
  } | null>(null);
  const swipeStartRef = useRef<{ x: number; y: number; time: number } | null>(
    null,
  );
  const suppressClickUntilRef = useRef(0);
  const blocksById = useMemo(
    () => new Map(ast.blocks.map((block) => [block.id, block])),
    [ast.blocks],
  );
  // A different document or revision is a different reading anchor: drop any
  // stale selection so Ask state can never leak across anchors.
  useEffect(() => {
    setSelectedBlockId(null);
    setInkSnapshot(null);
  }, [documentId, revisionId]);
  const page = layout && position.layoutId === layout.id ? position.page : 0;
  const readingKey = layout ? `lemma-reading:${layout.id}` : "";
  const items = [
    ...(byline
      ? [
          {
            id: null,
            key: "byline",
            heading: false,
            element: <p className="muted small">{byline}</p>,
          },
        ]
      : []),
    { id: null, key: "title", heading: true, element: <h1>{ast.title}</h1> },
    ...(ast.summary
      ? [
          {
            id: null,
            key: "summary",
            heading: false,
            element: <p className="lede">{ast.summary}</p>,
          },
        ]
      : []),
    ...ast.blocks.map((block) => ({
      id: block.id,
      key: block.id,
      heading: block.type === "heading",
      element: <BlockView block={block} />,
    })),
  ];

  useEffect(() => {
    // E-ink WebViews may never issue a BeginFrame (no vsync); the scheduler
    // falls back to a timer so pagination never stalls on a missing frame.
    return scheduleMeasurement(() => {
      if (flow.current) {
        setMeasurement({
          ast,
          revisionId,
          ...(byline === undefined ? {} : { byline }),
          layout: measureLayout(flow.current, revisionId, BOOX_VIEWPORT),
        });
      }
    });
  }, [ast, byline, revisionId]);

  useEffect(() => {
    if (!layout) return;
    const resolvedKey = `lemma-reading:${layout.id}`;
    const previousKey = `lemma-reading:${layout.baseId}`;
    try {
      const saved = window.localStorage.getItem(resolvedKey);
      const previous =
        saved === null ? window.localStorage.getItem(previousKey) : null;
      const stored = saved ?? previous;
      const value = stored === null ? 0 : Number(stored);
      const restored =
        Number.isSafeInteger(value) && value >= 0
          ? Math.min(value, Math.max(0, layout.pages.length - 1))
          : 0;
      setPosition({ layoutId: layout.id, page: restored });
      if (saved === null && previous !== null && restored === value) {
        window.localStorage.setItem(resolvedKey, String(restored));
        window.localStorage.removeItem(previousKey);
      }
    } catch {
      setPosition({ layoutId: layout.id, page: 0 });
    }
  }, [layout]);

  useEffect(() => {
    if (!layout || position.layoutId !== layout.id) return;
    try {
      window.localStorage.setItem(readingKey, String(page));
    } catch {
      /* Keep the current position in memory. */
    }
  }, [layout, page, position.layoutId, readingKey]);

  const current = layout?.pages[page];
  const visible = current ? items.slice(current.start, current.end) : [];
  const askEnabled = documentId !== undefined;
  const shellInk = inkBridgeAvailable() && askEnabled && !!me?.id;

  // Announce the reading scope (account + immutable document identity) to the
  // native ink overlay so it can key local persistence, and send `leave` only
  // when leaving the document view or switching anchor (not on page flips).
  useEffect(() => {
    if (!shellInk || !documentId || !revisionId) return;
    sendHello(me?.id ?? null, documentId, revisionId, INK_SYNC_ENABLED);
    return () => sendLeave();
  }, [shellInk, documentId, revisionId, me?.id]);

  // Stateless relay for native-owned sync requests (P1.2-D1 v2). Holds no
  // durable state; cancelled on unmount/navigation.
  useEffect(() => {
    if (!shellInk || !INK_SYNC_ENABLED) return;
    return startInkSyncTransport();
  }, [shellInk]);

  // Report page geometry (CSS px, viewport-relative so scroll is included)
  // and the page-normalized block boxes whenever the page, layout, scroll or article
  // size changes. Block boxes are measured directly against the visible page element
  // so the ink frame and the block frame are the SAME reference (the layout's hidden
  // measure flow would be a different frame and offset the selection matching).
  useEffect(() => {
    if (!shellInk || !layout || !current || !documentId || !revisionId) return;
    let raf = 0;
    let lastKey = "";
    const send = () => {
      const el = articleRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      lastKey = `${rect.left.toFixed(1)},${rect.top.toFixed(1)},${rect.width.toFixed(1)},${rect.height.toFixed(1)}`;
      const clamp01 = (value: number) => Math.min(1, Math.max(0, value));
      const blocks = Array.from(
        el.querySelectorAll<HTMLElement>("[data-block-id]"),
      )
        .map((node) => {
          const id = node.getAttribute("data-block-id") ?? "";
          const r = node.getBoundingClientRect();
          const block = blocksById.get(id);
          return {
            id,
            text: block ? blockExcerpt(block) : "",
            box: [
              clamp01((r.left - rect.left) / rect.width),
              clamp01((r.top - rect.top) / rect.height),
              clamp01((r.right - rect.left) / rect.width),
              clamp01((r.bottom - rect.top) / rect.height),
            ] as [number, number, number, number],
          };
        })
        .filter((b) => b.id && b.box[2] > b.box[0] && b.box[3] > b.box[1]);
      sendPage({
        layoutId: layout.id,
        pageId: current.id,
        viewportW: document.documentElement.clientWidth,
        viewportH: document.documentElement.clientHeight,
        pageRect: [rect.left, rect.top, rect.right, rect.bottom],
        scrollX: window.scrollX,
        scrollY: window.scrollY,
        blocks,
      });
    };
    send();
    // Re-send whenever the page rect actually moves: scroll (capture phase also catches
    // nested scrollers), resize, article resize — plus a timer poll, because e-ink
    // WebViews may never issue a BeginFrame, so rAF alone can stall on the BOOX.
    const sendIfMoved = () => {
      if (document.hidden) return;
      const el = articleRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const key = `${rect.left.toFixed(1)},${rect.top.toFixed(1)},${rect.width.toFixed(1)},${rect.height.toFixed(1)}`;
      if (key === lastKey) return;
      lastKey = key;
      send();
    };
    const queued = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(sendIfMoved);
      sendIfMoved();
    };
    window.addEventListener("scroll", queued, { passive: true, capture: true });
    window.addEventListener("resize", queued);
    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(queued) : null;
    if (observer && articleRef.current) observer.observe(articleRef.current);
    const timer = window.setInterval(sendIfMoved, 300);
    return () => {
      cancelAnimationFrame(raf);
      window.clearInterval(timer);
      window.removeEventListener("scroll", queued, { capture: true });
      window.removeEventListener("resize", queued);
      observer?.disconnect();
    };
  }, [shellInk, layout, current, blocksById, documentId, revisionId]);

  // Native selection results: exactly one block opens the existing Ask panel;
  // several are an explicit ambiguity the learner resolves; zero is a note.
  // P1.2-D2 review fix: a selection event may carry the immutable stroke
  // snapshot; it is accepted only when its FULL PageKey (document, revision,
  // layout, page) matches the currently displayed page — a late event from
  // another page/layout of the same revision is rejected. An ambiguous
  // primary anchor keeps the snapshot pending until the learner explicitly
  // confirms a block; only then is the attachment attached.
  // Compare PageKey components in the same sanitized form the native shell
  // reports back in selection snapshots (slashes in the web layout id become
  // dashes natively).
  const layoutId = layout ? sanitizePageKeyComponent(layout.id) : undefined;
  const pageId = current ? sanitizePageKeyComponent(current.id) : undefined;
  useEffect(() => {
    if (!shellInk) return;
    return onInkOut((message) => {
      if (message.type === "selection") {
        // P1.2-D2 review fix: a snapshot-bearing event whose FULL PageKey
        // does not match the active page is stale — discard the ENTIRE
        // envelope. A delayed invalid event must not change the selected
        // block, clear the live attachment or open ambiguous candidates.
        // Bare legacy selection events (no snapshot) are processed as before.
        if (
          message.snapshot &&
          !fencePageKey(message.snapshot.pageKey, {
            documentId,
            revisionId,
            layoutId,
            pageId,
          })
        ) {
          return;
        }
        const snapshot = message.snapshot ?? null;
        const valid = new Set(ast.blocks.map((block) => block.id));
        const resolution = resolveSelection(message.blocks, valid);
        if (resolution.kind === "single") {
          setInkCandidates(null);
          setInkNote(null);
          setPendingInkSnapshot(null);
          setInkSnapshot(
            snapshot && snapshot.blocks.includes(resolution.blockId)
              ? snapshot
              : null,
          );
          setSelectedBlockId(resolution.blockId);
        } else if (resolution.kind === "ambiguous") {
          setInkCandidates(resolution.blockIds);
          setInkNote(null);
          setInkSnapshot(null);
          setPendingInkSnapshot(snapshot);
        } else {
          setInkCandidates(null);
          setInkSnapshot(null);
          setPendingInkSnapshot(null);
          setInkNote("No text block matched that ink selection.");
        }
      } else if (message.type === "inkState") {
        if (!message.enabled) {
          setInkNote(
            `Ink paused${message.reason ? `: ${message.reason}` : ""}`,
          );
        } else {
          setInkNote((prev) => (prev?.startsWith("Ink paused") ? null : prev));
        }
      } else if (message.type === "error") {
        setInkNote(message.message);
      } else if (message.type === "syncStatus") {
        setSyncStatus({ state: message.state, message: message.message });
        if (message.state === "conflict" || message.state === "error") {
          setInkNote(
            message.message ?? "Annotation synchronization needs attention.",
          );
        }
      }
    });
  }, [shellInk, ast, documentId, revisionId, layoutId, pageId]);

  // Stale ink results, snapshots (attached or pending confirmation) and
  // pending Clear confirmation must never survive a page, layout or anchor
  // switch — this also invalidates any in-flight crop preparation upstream.
  useEffect(() => {
    setInkCandidates(null);
    setInkNote(null);
    setInkSnapshot(null);
    setPendingInkSnapshot(null);
    setConfirmClear(false);
    // Selection mode is page-scoped: leaving the page/anchor turns it off
    // natively too (the marquee set is cleared on suspend).
    setSelectMode((prev) => {
      if (prev) sendSelectionMode(false);
      return false;
    });
  }, [documentId, revisionId, layoutId, page]);

  // Auto-reset the Clear ink confirmation after 4 seconds so an accidental first tap fades away.
  useEffect(() => {
    if (!confirmClear) return;
    const timer = window.setTimeout(() => setConfirmClear(false), 4000);
    return () => window.clearTimeout(timer);
  }, [confirmClear]);

  // Hardware keyboard & BOOX page-turner shortcuts (when not typing in a field).
  useEffect(() => {
    if (!layout) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        if (event.key === "Escape" && (selectedBlockId || inkCandidates)) {
          setSelectedBlockId(null);
          setInkCandidates(null);
        }
        return;
      }
      if (event.key === "Escape") {
        setSelectedBlockId(null);
        setInkCandidates(null);
      } else if (
        (event.key === "ArrowLeft" || event.key === "PageUp") &&
        page > 0
      ) {
        event.preventDefault();
        setPosition({ layoutId: layout.id, page: page - 1 });
      } else if (
        (event.key === "ArrowRight" || event.key === "PageDown") &&
        page < layout.pages.length - 1
      ) {
        event.preventDefault();
        setPosition({ layoutId: layout.id, page: page + 1 });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [layout, page, selectedBlockId, inkCandidates]);

  // While the Ask panel or ambiguity chooser is open, tell the native overlay to
  // hide itself so ink never covers it and pen taps reach the dialog (strokes are
  // stored page-normalized and reappear on close).
  const overlayDialogOpen =
    !!selectedBlockId || (inkCandidates !== null && inkCandidates.length > 0);
  useEffect(() => {
    if (shellInk) sendPanel(overlayDialogOpen);
  }, [shellInk, overlayDialogOpen]);
  const selectedBlock = selectedBlockId
    ? (ast.blocks.find((block) => block.id === selectedBlockId) ?? null)
    : null;

  // P1.2-D2: renders the deterministic crop for a selection snapshot from the
  // frozen page element (the visible article), never a live screenshot.
  // Review fix: the crop is fenced to the FULL current PageKey — a snapshot
  // from another page or layout of the same revision is never rasterized
  // over the page the learner is looking at.
  const renderSelectionCropCallback = useCallback(
    async (snapshot: SelectionSnapshotMsg): Promise<CropResult | null> => {
      const el = articleRef.current;
      if (!el || !documentId || !revisionId) {
        throw new Error("The active page is not ready for attachment crop.");
      }
      if (
        !fencePageKey(snapshot.pageKey, {
          documentId,
          revisionId,
          layoutId,
          pageId,
        })
      ) {
        throw new Error("Selection belongs to another page or layout.");
      }
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        throw new Error("Visible page bounds are empty.");
      }
      return await renderSelectionCrop({
        article: el,
        pageRect: {
          left: rect.left,
          top: rect.top,
          width: rect.width,
          height: rect.height,
        },
        blockIds: snapshot.blocks.filter((id) => blocksById.has(id)),
        strokes: snapshot.strokes,
      });
    },
    [blocksById, documentId, revisionId, layoutId, pageId],
  );

  const hasScrollableXAncestor = (target: EventTarget | null): boolean => {
    let node = target instanceof HTMLElement ? target : null;
    while (node && node !== articleRef.current) {
      if (node.scrollWidth > node.clientWidth + 2) return true;
      node = node.parentElement;
    }
    return false;
  };

  const onPageTouchStart = (event: TouchEvent<HTMLElement>) => {
    if (
      !layout ||
      selectedBlockId ||
      (inkCandidates && inkCandidates.length > 0)
    ) {
      swipeStartRef.current = null;
      return;
    }
    if (event.touches.length !== 1) {
      swipeStartRef.current = null;
      return;
    }
    const touch = event.touches[0] as
      ((typeof event.touches)[number] & { touchType?: string }) | undefined;
    if (!touch || touch.touchType === "stylus") {
      swipeStartRef.current = null;
      return;
    }
    if (hasScrollableXAncestor(event.target)) {
      swipeStartRef.current = null;
      return;
    }
    swipeStartRef.current = {
      x: touch.clientX,
      y: touch.clientY,
      time: Date.now(),
    };
  };

  const onPageTouchMove = (event: TouchEvent<HTMLElement>) => {
    if (event.touches.length > 1) swipeStartRef.current = null;
  };

  const onPageTouchEnd = (event: TouchEvent<HTMLElement>) => {
    const start = swipeStartRef.current;
    swipeStartRef.current = null;
    if (!start || !layout) return;
    if (window.getSelection()?.toString()) return;
    const touch = event.changedTouches[0];
    if (!touch) return;
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    const dt = Date.now() - start.time;
    if (dt > 700 || Math.abs(dx) < 60 || Math.abs(dx) <= Math.abs(dy) * 1.5) {
      return;
    }
    if (dx < 0 && page < layout.pages.length - 1) {
      suppressClickUntilRef.current = Date.now() + 350;
      setPosition({ layoutId: layout.id, page: page + 1 });
    } else if (dx > 0 && page > 0) {
      suppressClickUntilRef.current = Date.now() + 350;
      setPosition({ layoutId: layout.id, page: page - 1 });
    }
  };

  return (
    <>
      <nav
        className="reader-controls"
        aria-label="Page navigation"
        aria-busy={!layout}
      >
        <button
          className="secondary"
          onClick={() =>
            layout &&
            setPosition({ layoutId: layout.id, page: Math.max(0, page - 1) })
          }
          disabled={!layout || page === 0}
        >
          Previous page
        </button>
        <span aria-live="polite">
          Page {layout ? page + 1 : "–"} of {layout?.pages.length ?? "–"}
        </span>
        <button
          className="secondary"
          onClick={() =>
            layout &&
            setPosition({
              layoutId: layout.id,
              page: Math.min(layout.pages.length - 1, page + 1),
            })
          }
          disabled={!layout || page >= layout.pages.length - 1}
        >
          Next page
        </button>
        {shellInk &&
          (confirmClear ? (
            <div className="ink-clear-group">
              <button
                className="danger"
                onClick={() => {
                  sendClear();
                  setConfirmClear(false);
                }}
              >
                Confirm clear
              </button>
              <button
                className="secondary"
                onClick={() => setConfirmClear(false)}
              >
                Cancel
              </button>
            </div>
          ) : (
            <button className="secondary" onClick={() => setConfirmClear(true)}>
              Clear ink
            </button>
          ))}
        {shellInk && (
          <button
            className="secondary"
            data-testid="ink-select-mode"
            aria-pressed={selectMode}
            onClick={() => {
              const next = !selectMode;
              setSelectMode(next);
              sendSelectionMode(next);
              if (!next) {
                setInkSnapshot(null);
                setPendingInkSnapshot(null);
                setInkCandidates(null);
              }
            }}
          >
            {selectMode ? "Done selecting" : "Select ink"}
          </button>
        )}
        {shellInk && selectMode && (
          <span className="muted small" role="status">
            Draw a loop around the ink you want to ask about.
          </span>
        )}
        {shellInk && INK_SYNC_ENABLED && syncStatus && (
          <span className="ink-sync-status" aria-live="polite">
            Sync: {syncStatus.state}
            {(syncStatus.state === "conflict" ||
              syncStatus.state === "error") && (
              <button className="secondary" onClick={() => sendSyncRetry()}>
                Retry sync
              </button>
            )}
          </span>
        )}
      </nav>
      <div className="reader-measure" aria-hidden="true" inert>
        <div className="reader-flow document" ref={flow}>
          {items.map(({ id, element, heading, key }) => (
            <div
              className="reader-page-block"
              data-block-id={id ?? undefined}
              data-layout-item={key}
              data-heading={heading || undefined}
              key={key}
            >
              {element}
            </div>
          ))}
        </div>
      </div>
      {inkCandidates && inkCandidates.length > 0 && (
        <div
          className="ink-candidates"
          role="dialog"
          aria-label="Ink selection matched multiple blocks"
        >
          <span>
            Ink matched {inkCandidates.length} blocks — choose one to ask about.
          </span>
          {inkCandidates.map((id) => {
            const block = ast.blocks.find((candidate) => candidate.id === id);
            return (
              <button
                key={id}
                className="secondary"
                onClick={() => {
                  setSelectedBlockId(id);
                  setInkCandidates(null);
                  // Explicit confirmation of the ambiguous primary anchor:
                  // only now is the pending snapshot attached, and only if it
                  // covers the chosen block.
                  setInkSnapshot(
                    pendingInkSnapshot && pendingInkSnapshot.blocks.includes(id)
                      ? pendingInkSnapshot
                      : null,
                  );
                  setPendingInkSnapshot(null);
                }}
              >
                {block ? blockExcerpt(block) : id}
              </button>
            );
          })}
          <button
            className="secondary"
            onClick={() => {
              setInkCandidates(null);
              setPendingInkSnapshot(null);
            }}
          >
            Dismiss
          </button>
        </div>
      )}
      {inkNote && (
        <div className="ink-note" role="status">
          <span>{inkNote}</span>
          <button className="secondary" onClick={() => setInkNote(null)}>
            Dismiss
          </button>
        </div>
      )}
      <article
        ref={articleRef}
        className={`document reader-page${current?.oversized ? " is-oversized" : ""}`}
        data-layout-id={layout?.id}
        data-page-id={current?.id}
        aria-label={`Page ${page + 1} of ${layout?.pages.length ?? "…"}`}
        onTouchStart={onPageTouchStart}
        onTouchMove={onPageTouchMove}
        onTouchEnd={onPageTouchEnd}
        onTouchCancel={() => {
          swipeStartRef.current = null;
        }}
      >
        {visible.map(({ id, element, key }) => (
          <div
            className={
              id && askEnabled
                ? `reader-page-block is-selectable${selectedBlockId === id ? " is-selected" : ""}`
                : "reader-page-block"
            }
            data-block-id={id ?? undefined}
            data-layout-item={key}
            data-geometry={id ? JSON.stringify(current?.blocks[id]) : undefined}
            onClick={
              id && askEnabled
                ? () => {
                    if (Date.now() < suppressClickUntilRef.current) return;
                    setSelectedBlockId(selectedBlockId === id ? null : id);
                  }
                : undefined
            }
            key={key}
          >
            {element}
          </div>
        ))}
      </article>
      {askEnabled && selectedBlock && (
        <AskPanel
          key={`${documentId}/${revisionId}/${selectedBlock.id}`}
          documentId={documentId}
          revisionId={revisionId}
          block={selectedBlock}
          {...(offline === undefined ? {} : { offline })}
          inkSnapshot={
            inkSnapshot &&
            fencePageKey(inkSnapshot.pageKey, {
              documentId,
              revisionId,
              layoutId,
              pageId,
            }) &&
            inkSnapshot.blocks.includes(selectedBlock.id)
              ? inkSnapshot
              : null
          }
          renderCrop={renderSelectionCropCallback}
          onClose={() => {
            setSelectedBlockId(null);
            setInkSnapshot(null);
          }}
        />
      )}
    </>
  );
}

export function DocumentView({
  ast,
  byline,
  revisionId,
  documentId,
  offline,
}: {
  ast: DocumentAst;
  byline?: string;
  revisionId?: string;
  documentId?: string;
  offline?: boolean;
}) {
  if (revisionId)
    return (
      <Reader
        ast={ast}
        revisionId={revisionId}
        {...(byline === undefined ? {} : { byline })}
        {...(documentId === undefined ? {} : { documentId })}
        {...(offline === undefined ? {} : { offline })}
      />
    );
  return (
    <article className="document">
      {byline && <p className="muted small">{byline}</p>}
      <h1>{ast.title}</h1>
      {ast.summary && <p className="lede">{ast.summary}</p>}
      {ast.blocks.map((block) => (
        <div data-block-id={block.id} key={block.id}>
          <BlockView block={block} />
        </div>
      ))}
    </article>
  );
}
