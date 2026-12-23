import { Fragment, memo, type ReactNode } from "react";
import katex from "katex";
import { AnswerDiagram, IncompleteDiagramPlaceholder } from "../AnswerDiagram";
import { MAX_DIAGRAMS_PER_ANSWER } from "../svgPolicy";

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

export function MathExpression({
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
export const AnswerRenderer = memo(function AnswerRenderer({
  text,
}: {
  text: string;
}) {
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
});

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
