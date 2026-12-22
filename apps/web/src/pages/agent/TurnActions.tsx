import { useCallback, useRef, useState, type RefObject } from "react";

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

type CopyFeedback = "idle" | "success" | "error";

/**
 * Discreet action bar for a succeeded Agent transcript answer (#86).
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
 */
export function TurnActions({
  answerRef,
}: {
  answerRef: RefObject<HTMLDivElement | null>;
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
