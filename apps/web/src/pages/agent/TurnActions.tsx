import { useCallback, useRef, useState, type RefObject } from "react";
import type { TurnUsage } from "@lemma/contracts";

/**
 * Block-level tags that produce a line break in the extracted plain text.
 * Mirrors the block structure AnswerRenderer emits (headings, paragraphs,
 * lists, code blocks, display math).
 */
const BLOCK_TAGS = new Set([
  "p",
  "div",
  "li",
  "ul",
  "ol",
  "pre",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "blockquote",
  "figure",
  "figcaption",
]);

/**
 * Extracts the displayed text from a rendered answer DOM subtree.
 *
 * The AnswerRenderer has already stripped Markdown/LaTeX markers — the DOM
 * contains only the visible characters. The one duplication source is KaTeX
 * with `output: "htmlAndMathml"`: each math span carries a hidden
 * `.katex-mathml` MathML tree alongside the visible `.katex-html` tree. We
 * clone the subtree, drop every `.katex-mathml`, then walk what remains,
 * emitting newlines at block boundaries so the copied text stays readable.
 *
 * SVG diagrams (ADR 0009/#76/#88, remediation R5) are rendered as `<img>`
 * inside a `<figure>`. The `<img>` contributes its `alt` text (from the SVG
 * `<title>`/`<desc>`) exactly once; the `<figcaption>` is skipped during
 * copy because its text is already contained in the alt. Fallback `<pre>`
 * blocks (rejected or over-limit diagrams, marked `data-diagram-fallback`)
 * are replaced with a placeholder — raw SVG markup is never copied.
 *
 * The clone means the live DOM (and any in-progress text selection) is never
 * touched.
 */
export function extractDisplayedText(root: HTMLElement): string {
  const clone = root.cloneNode(true) as HTMLElement;
  clone.querySelectorAll(".katex-mathml").forEach((el) => el.remove());

  const parts: string[] = [];
  const walk = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      parts.push(node.textContent ?? "");
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as HTMLElement;
    const tag = el.tagName.toLowerCase();

    if (tag === "br") {
      parts.push("\n");
      return;
    }

    // R5: SVG diagram fallback blocks — replace raw SVG markup with a
    // placeholder. Never copy XML from rejected or over-limit diagrams.
    if (el.getAttribute("data-diagram-fallback") === "true") {
      if (parts.length > 0 && !parts[parts.length - 1]!.endsWith("\n")) {
        parts.push("\n");
      }
      const placeholder = el.getAttribute("aria-label");
      parts.push(
        placeholder
          ? `[Diagram: ${placeholder}]`
          : "[Diagram: could not be rendered]",
      );
      parts.push("\n");
      return;
    }

    // R5: SVG diagram images — emit alt text once, never SVG markup.
    if (tag === "img") {
      const alt = el.getAttribute("alt");
      if (alt) {
        if (parts.length > 0 && !parts[parts.length - 1]!.endsWith("\n")) {
          parts.push("\n");
        }
        parts.push(`[Diagram: ${alt}]`);
        parts.push("\n");
      }
      return;
    }

    // R5: Skip figcaption inside diagram figures — the title is already
    // included in the img alt text. Avoids copying the title twice.
    if (tag === "figcaption" && el.closest("figure.answer-diagram") !== null) {
      return;
    }

    const isBlock = BLOCK_TAGS.has(tag);
    if (
      isBlock &&
      parts.length > 0 &&
      !parts[parts.length - 1]!.endsWith("\n")
    ) {
      parts.push("\n");
    }

    if (tag === "li") {
      const parentTag = el.parentElement?.tagName.toLowerCase();
      if (parentTag === "ul") parts.push("• ");
    }

    for (const child of Array.from(el.childNodes)) {
      walk(child);
    }

    if (isBlock) parts.push("\n");
  };

  walk(clone);
  return parts
    .join("")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/* ------------------------------------------------------------------ */
/* #87: turn stats formatting                                          */
/* ------------------------------------------------------------------ */

/** Formats a duration in milliseconds as a compact human string. */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes}m ${seconds}s`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return `${hours}h ${remainingMinutes}m`;
}

/** Formats a token count compactly: 464 → "464", 464000 → "464K". */
export function formatTokenCount(count: number): string {
  if (!Number.isFinite(count) || count < 0) return "";
  if (count >= 1_000_000) {
    const millions = count / 1_000_000;
    return `${millions % 1 === 0 ? millions : millions.toFixed(1)}M`;
  }
  if (count >= 1_000) {
    const thousands = count / 1_000;
    return `${thousands % 1 === 0 ? thousands : thousands.toFixed(1)}K`;
  }
  return String(count);
}

/** Formats a throughput as tok/s with one decimal place. */
export function formatThroughput(tokensPerSecond: number): string {
  if (!Number.isFinite(tokensPerSecond) || tokensPerSecond < 0) return "";
  return `${tokensPerSecond.toFixed(1)} tok/s`;
}

/** Formats an ISO timestamp as a local time string (e.g. "11:10 AM"). */
export function formatLocalTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
  });
}

export interface TurnStats {
  duration: string | null;
  totalTokens: string | null;
  throughput: string | null;
  completedAtLocal: string | null;
}

/**
 * Computes the display stats for one turn (#87).
 *
 * - Duration derives from `startedAt`/`completedAt`; absent or inverted
 *   timestamps yield no duration (never a negative or NaN value).
 * - Total tokens = input + output when both are present; when only one is
 *   present, that one is shown; when neither is present, no token count.
 * - Throughput = output tokens / duration seconds; requires both output
 *   tokens and a positive duration. Zero duration yields no throughput
 *   (never Infinity).
 * - Completion time is the `completedAt` timestamp in the user's local
 *   timezone.
 *
 * Every field is independently nullable: an unavailable metric is omitted
 * without affecting the others or the Copy action.
 */
export function computeTurnStats(
  startedAt: string | null,
  completedAt: string | null,
  usage: TurnUsage | null,
): TurnStats {
  // Duration from startedAt → completedAt.
  let durationMs: number | null = null;
  if (startedAt !== null && completedAt !== null) {
    const start = new Date(startedAt).getTime();
    const end = new Date(completedAt).getTime();
    if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
      durationMs = end - start;
    }
  }

  // Total tokens: sum when both present, single value when only one present.
  let totalTokens: number | null = null;
  if (usage !== null) {
    const { inputTokens, outputTokens } = usage;
    if (inputTokens !== null && outputTokens !== null) {
      totalTokens = inputTokens + outputTokens;
    } else if (inputTokens !== null) {
      totalTokens = inputTokens;
    } else if (outputTokens !== null) {
      totalTokens = outputTokens;
    }
  }

  // Throughput: output tokens / duration seconds. Requires positive duration.
  let throughput: number | null = null;
  if (
    usage !== null &&
    usage.outputTokens !== null &&
    durationMs !== null &&
    durationMs > 0
  ) {
    throughput = usage.outputTokens / (durationMs / 1000);
  }

  return {
    duration: durationMs !== null ? formatDuration(durationMs) || null : null,
    totalTokens:
      totalTokens !== null ? formatTokenCount(totalTokens) || null : null,
    throughput:
      throughput !== null ? formatThroughput(throughput) || null : null,
    completedAtLocal:
      completedAt !== null ? formatLocalTime(completedAt) || null : null,
  };
}

/**
 * Renders the stats parts joined by " · ", skipping null fields. Returns
 * null when every metric is unavailable so nothing is rendered.
 */
export function formatStatsLine(stats: TurnStats): string | null {
  const parts = [
    stats.duration,
    stats.totalTokens !== null ? `${stats.totalTokens} tok` : null,
    stats.throughput,
    stats.completedAtLocal,
  ].filter((part): part is string => part !== null && part !== "");
  return parts.length > 0 ? parts.join(" · ") : null;
}

type CopyFeedback = "idle" | "success" | "error";

/**
 * Discreet action bar for a succeeded Agent transcript answer (#86, #87).
 *
 * Desktop: hidden until the surrounding `.turn` is hovered or contains
 * keyboard focus (`:focus-within`), so it never interferes with text
 * selection, scrolling, or the stylus. Touch / Android shell: always visible
 * in compact form with 48px touch targets (enforced in agent.css).
 *
 * Copies the displayed text (no Markdown/LaTeX markers, no KaTeX/MathML
 * duplication) via the async clipboard API. Success and failure both surface
 * as readable status text; a clipboard failure never affects the answer
 * rendering itself.
 *
 * #87: a compact stats line (duration · tokens · throughput · completion
 * time) sits alongside the Copy button. Each metric is independently
 * optional — missing data is omitted, never invented.
 */
export function TurnActions({
  answerRef,
  startedAt,
  completedAt,
  usage,
}: {
  answerRef: RefObject<HTMLDivElement | null>;
  startedAt: string | null;
  completedAt: string | null;
  usage: TurnUsage | null;
}) {
  const [feedback, setFeedback] = useState<CopyFeedback>("idle");
  const resetTimer = useRef<number | null>(null);

  const handleCopy = useCallback(async () => {
    const el = answerRef.current;
    if (!el) return;
    const text = extractDisplayedText(el);
    if (resetTimer.current !== null) {
      window.clearTimeout(resetTimer.current);
      resetTimer.current = null;
    }
    try {
      await navigator.clipboard.writeText(text);
      setFeedback("success");
    } catch {
      setFeedback("error");
    }
    resetTimer.current = window.setTimeout(() => {
      setFeedback("idle");
      resetTimer.current = null;
    }, 2500);
  }, [answerRef]);

  const label =
    feedback === "success"
      ? "Copied"
      : feedback === "error"
        ? "Copy failed"
        : "Copy";

  const statsLine = formatStatsLine(
    computeTurnStats(startedAt, completedAt, usage),
  );

  return (
    <div className="turn-actions" data-testid="turn-actions">
      <button
        type="button"
        className="turn-copy-button"
        onClick={() => void handleCopy()}
        aria-label="Copy answer text to clipboard"
        data-testid="turn-copy"
      >
        {label}
      </button>
      {statsLine !== null && (
        <span className="turn-stats" data-testid="turn-stats">
          {statsLine}
        </span>
      )}
      {feedback !== "idle" && (
        <span
          role="status"
          className={`turn-copy-feedback${feedback === "error" ? " is-error" : ""}`}
          data-testid="turn-copy-feedback"
        >
          {feedback === "success"
            ? "Answer copied to clipboard."
            : "Could not access the clipboard. Select the text and copy manually."}
        </span>
      )}
    </div>
  );
}
