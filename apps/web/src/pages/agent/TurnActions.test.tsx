// @vitest-environment jsdom
/**
 * #86/#87: TurnActions copy bar + turn stats — displayed-text extraction
 * (no Markdown/LaTeX markers, no KaTeX/MathML duplication), clipboard
 * success/failure feedback, and stats formatting (duration, tokens,
 * throughput, completion time) with known-data formula verification.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react";
import { flushSync } from "react-dom";

(globalThis as Record<string, unknown>)["IS_REACT_ACT_ENVIRONMENT"] = true;

import { AnswerRenderer } from "../../rendering/answerRendering";
import {
  TurnActions,
  computeTurnStats,
  extractDisplayedText,
  formatDuration,
  formatLocalTime,
  formatStatsLine,
  formatThroughput,
  formatTokenCount,
} from "./TurnActions";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

/** Renders answer markdown into a detached div and returns it.
 *  Uses act() so useEffect (Blob URL creation in AnswerDiagram, R1) is
 *  flushed before extractDisplayedText runs. */
function renderAnswer(text: string): HTMLDivElement {
  const el = document.createElement("div");
  const r = createRoot(el);
  act(() => r.render(<AnswerRenderer text={text} />));
  return el;
}

describe("extractDisplayedText", () => {
  it("strips markdown heading markers", () => {
    const el = renderAnswer("## Bernoulli\n\nSome text.");
    const out = extractDisplayedText(el);
    expect(out).not.toContain("##");
    expect(out).toContain("Bernoulli");
    expect(out).toContain("Some text.");
  });

  it("strips bold and italic markers", () => {
    const el = renderAnswer("A **bold** and *italic* claim.");
    const out = extractDisplayedText(el);
    expect(out).not.toContain("**");
    expect(out).toContain("bold");
    expect(out).toContain("italic");
  });

  it("strips inline code backticks", () => {
    const el = renderAnswer("Use `bernoulli()` here.");
    const out = extractDisplayedText(el);
    expect(out).not.toContain("`");
    expect(out).toContain("bernoulli()");
  });

  it("separates paragraphs with newlines", () => {
    const el = renderAnswer("First paragraph.\n\nSecond paragraph.");
    const out = extractDisplayedText(el);
    expect(out).toContain("First paragraph.");
    expect(out).toContain("Second paragraph.");
    expect(out.indexOf("First")).toBeLessThan(out.indexOf("Second"));
  });

  it("renders unordered list items as separate lines with bullets", () => {
    const el = renderAnswer("- Alpha\n- Beta\n- Gamma");
    const out = extractDisplayedText(el);
    expect(out).toContain("Alpha");
    expect(out).toContain("Beta");
    expect(out).toContain("Gamma");
    expect(out).not.toContain("- Alpha");
  });

  it("preserves code block content without fence markers", () => {
    const el = renderAnswer("```\ndef f():\n    return 42\n```");
    const out = extractDisplayedText(el);
    expect(out).not.toContain("```");
    expect(out).toContain("def f():");
    expect(out).toContain("return 42");
  });

  it("copies math as displayed text without LaTeX delimiters or MathML duplication", () => {
    const el = renderAnswer("Energy: $E = mc^2$ is famous.");
    const out = extractDisplayedText(el);
    expect(out).not.toContain("$");
    expect(out).not.toContain("^");
    expect(out).toContain("E");
    expect(out).toContain("m");
    expect(out).toContain("c");
    expect(out).not.toContain("mc^2");
  });

  it("copies display math without $$ delimiters or MathML duplication", () => {
    const el = renderAnswer("$$E = mc^2$$");
    const out = extractDisplayedText(el);
    expect(out).not.toContain("$$");
    expect(out).not.toContain("^");
    expect(out).not.toContain("mc^2");
  });

  it("does not duplicate content when math is present (htmlAndMathml)", () => {
    const el = renderAnswer("See $x^2$ and $y^2$ here.");
    const out = extractDisplayedText(el);
    const xCount = (out.match(/x/g) ?? []).length;
    const yCount = (out.match(/y/g) ?? []).length;
    expect(xCount).toBe(1);
    expect(yCount).toBe(1);
  });

  it("does not modify the live DOM", () => {
    const el = renderAnswer("Hello $x$ world.");
    const before = el.innerHTML;
    extractDisplayedText(el);
    expect(el.innerHTML).toBe(before);
  });

  // R5: SVG diagram copy behavior (#76/#88, #86)
  it("copies diagram alt text exactly once, not figcaption duplicate (R5)", () => {
    const el = renderAnswer(
      '```svg\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><title>My Diagram</title><desc>A description</desc><circle cx="50" cy="50" r="40"/></svg>\n```',
    );
    const out = extractDisplayedText(el);
    // The alt text contains both title and description
    expect(out).toContain("[Diagram:");
    expect(out).toContain("My Diagram");
    // The title should appear exactly once (in the alt, not duplicated by figcaption)
    const titleCount = (out.match(/My Diagram/g) ?? []).length;
    expect(titleCount).toBe(1);
  });

  it("never copies raw SVG markup from diagram fallbacks (R5)", () => {
    const el = renderAnswer("```svg\nthis is not valid svg at all\n```");
    const out = extractDisplayedText(el);
    // Fallback is replaced with a placeholder, not raw source
    expect(out).toContain("[Diagram: could not be rendered]");
    expect(out).not.toContain("this is not valid svg");
    expect(out).not.toContain("<svg");
  });

  it("copies the accessible placeholder, never XML, for incomplete SVG", () => {
    const el = renderAnswer(
      '```svg\n<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0 L5"/></svg>\n```',
    );
    const accessiblePlaceholder = el
      .querySelector(".answer-diagram-incomplete")
      ?.getAttribute("aria-label");
    const out = extractDisplayedText(el);
    expect(accessiblePlaceholder).not.toBeNull();
    expect(out).toContain(`[Diagram: ${accessiblePlaceholder}]`);
    expect(out).not.toContain("<svg");
    expect(out).not.toContain("M0 0");
  });

  it("never copies raw SVG markup from over-limit diagrams (R5)", () => {
    const svg = (n: number) =>
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><title>D${n}</title><rect width="10" height="10"/></svg>`;
    const text = [1, 2, 3, 4]
      .map((n) => `\`\`\`svg\n${svg(n)}\n\`\`\``)
      .join("\n\n");
    const el = renderAnswer(text);
    const out = extractDisplayedText(el);
    // The 4th diagram exceeds the max-3 limit → fallback → placeholder
    expect(out).not.toContain("<svg");
    expect(out).not.toContain("xmlns");
  });

  it("preserves normal code block copying alongside diagrams (R5)", () => {
    const el = renderAnswer(
      '```python\nprint("hello")\n```\n\n```svg\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>\n```',
    );
    const out = extractDisplayedText(el);
    // Normal code block content is preserved
    expect(out).toContain('print("hello")');
    // Diagram is represented as alt text
    expect(out).toContain("[Diagram:");
    // No SVG markup leaked
    expect(out).not.toContain("<svg");
    expect(out).not.toContain("xmlns");
  });
});

/* ------------------------------------------------------------------ */
/* #87: stats formatting                                               */
/* ------------------------------------------------------------------ */

describe("formatDuration", () => {
  it("formats sub-minute durations as seconds", () => {
    expect(formatDuration(0)).toBe("0s");
    expect(formatDuration(5_000)).toBe("5s");
    expect(formatDuration(59_000)).toBe("59s");
  });

  it("formats minute-range durations as minutes and seconds", () => {
    expect(formatDuration(60_000)).toBe("1m 0s");
    expect(formatDuration(148_000)).toBe("2m 28s");
    expect(formatDuration(3_599_000)).toBe("59m 59s");
  });

  it("formats hour-range durations as hours and minutes", () => {
    expect(formatDuration(3_600_000)).toBe("1h 0m");
    expect(formatDuration(7_320_000)).toBe("2h 2m");
  });

  it("returns empty for invalid input", () => {
    expect(formatDuration(-1)).toBe("");
    expect(formatDuration(NaN)).toBe("");
    expect(formatDuration(Infinity)).toBe("");
  });
});

describe("formatTokenCount", () => {
  it("formats small counts as plain numbers", () => {
    expect(formatTokenCount(0)).toBe("0");
    expect(formatTokenCount(464)).toBe("464");
    expect(formatTokenCount(999)).toBe("999");
  });

  it("formats thousands with K suffix", () => {
    expect(formatTokenCount(1_000)).toBe("1K");
    expect(formatTokenCount(464_000)).toBe("464K");
    expect(formatTokenCount(1_500)).toBe("1.5K");
  });

  it("formats millions with M suffix", () => {
    expect(formatTokenCount(1_000_000)).toBe("1M");
    expect(formatTokenCount(2_500_000)).toBe("2.5M");
  });

  it("returns empty for invalid input", () => {
    expect(formatTokenCount(-1)).toBe("");
    expect(formatTokenCount(NaN)).toBe("");
  });
});

describe("formatThroughput", () => {
  it("formats with one decimal place", () => {
    expect(formatThroughput(54.9)).toBe("54.9 tok/s");
    expect(formatThroughput(0)).toBe("0.0 tok/s");
    expect(formatThroughput(123.456)).toBe("123.5 tok/s");
  });

  it("returns empty for invalid input", () => {
    expect(formatThroughput(-1)).toBe("");
    expect(formatThroughput(NaN)).toBe("");
    expect(formatThroughput(Infinity)).toBe("");
  });
});

describe("formatLocalTime", () => {
  it("formats a valid ISO timestamp", () => {
    const result = formatLocalTime("2026-12-22T11:10:00.000Z");
    expect(result).not.toBe("");
    expect(result.length).toBeGreaterThan(0);
  });

  it("returns empty for invalid input", () => {
    expect(formatLocalTime("not-a-date")).toBe("");
  });
});

describe("computeTurnStats", () => {
  const START = "2026-12-22T10:00:00.000Z";
  const END = "2026-12-22T10:02:28.000Z"; // 148 seconds later

  it("computes all metrics from complete data", () => {
    const stats = computeTurnStats(START, END, {
      inputTokens: 200_000,
      outputTokens: 264_000,
    });
    expect(stats.duration).toBe("2m 28s");
    expect(stats.totalTokens).toBe("464K");
    // 264000 output tokens / 148 seconds = 1783.78... tok/s
    expect(stats.throughput).toBe("1783.8 tok/s");
    expect(stats.completedAtLocal).not.toBeNull();
  });

  it("omits duration when startedAt is absent", () => {
    const stats = computeTurnStats(null, END, {
      inputTokens: 100,
      outputTokens: 200,
    });
    expect(stats.duration).toBeNull();
    expect(stats.totalTokens).toBe("300");
    // No duration → no throughput (would be division by zero / Infinity).
    expect(stats.throughput).toBeNull();
    expect(stats.completedAtLocal).not.toBeNull();
  });

  it("omits duration when completedAt is absent", () => {
    const stats = computeTurnStats(START, null, {
      inputTokens: 100,
      outputTokens: 200,
    });
    expect(stats.duration).toBeNull();
    expect(stats.throughput).toBeNull();
    expect(stats.completedAtLocal).toBeNull();
  });

  it("omits throughput when duration is zero (no Infinity)", () => {
    const stats = computeTurnStats(START, START, {
      inputTokens: 100,
      outputTokens: 200,
    });
    expect(stats.duration).toBe("0s");
    expect(stats.throughput).toBeNull();
  });

  it("omits throughput when outputTokens is absent", () => {
    const stats = computeTurnStats(START, END, {
      inputTokens: 100,
      outputTokens: null,
    });
    expect(stats.duration).toBe("2m 28s");
    expect(stats.totalTokens).toBe("100");
    expect(stats.throughput).toBeNull();
  });

  it("shows single token count when only one direction is present", () => {
    const inputOnly = computeTurnStats(START, END, {
      inputTokens: 5_000,
      outputTokens: null,
    });
    expect(inputOnly.totalTokens).toBe("5K");

    const outputOnly = computeTurnStats(START, END, {
      inputTokens: null,
      outputTokens: 3_000,
    });
    expect(outputOnly.totalTokens).toBe("3K");
  });

  it("omits all token metrics when usage is absent", () => {
    const stats = computeTurnStats(START, END, null);
    expect(stats.duration).toBe("2m 28s");
    expect(stats.totalTokens).toBeNull();
    expect(stats.throughput).toBeNull();
    expect(stats.completedAtLocal).not.toBeNull();
  });

  it("omits everything when all data is absent", () => {
    const stats = computeTurnStats(null, null, null);
    expect(stats.duration).toBeNull();
    expect(stats.totalTokens).toBeNull();
    expect(stats.throughput).toBeNull();
    expect(stats.completedAtLocal).toBeNull();
  });

  it("handles inverted timestamps (end before start) without negative duration", () => {
    const stats = computeTurnStats(END, START, {
      inputTokens: 100,
      outputTokens: 200,
    });
    expect(stats.duration).toBeNull();
    expect(stats.throughput).toBeNull();
  });

  it("handles invalid timestamps without NaN", () => {
    const stats = computeTurnStats("invalid", "also-invalid", {
      inputTokens: 100,
      outputTokens: 200,
    });
    expect(stats.duration).toBeNull();
    expect(stats.throughput).toBeNull();
    expect(stats.completedAtLocal).toBeNull();
  });

  it("handles null usage fields without inventing data", () => {
    const stats = computeTurnStats(START, END, {
      inputTokens: null,
      outputTokens: null,
    });
    expect(stats.totalTokens).toBeNull();
    expect(stats.throughput).toBeNull();
    expect(stats.duration).toBe("2m 28s");
  });
});

describe("formatStatsLine", () => {
  it("joins available metrics with separators", () => {
    const line = formatStatsLine({
      duration: "2m 28s",
      totalTokens: "464K",
      throughput: "54.9 tok/s",
      completedAtLocal: "11:10 AM",
    });
    expect(line).toBe("2m 28s · 464K tok · 54.9 tok/s · 11:10 AM");
  });

  it("omits null fields without leaving dangling separators", () => {
    const line = formatStatsLine({
      duration: "2m 28s",
      totalTokens: null,
      throughput: null,
      completedAtLocal: "11:10 AM",
    });
    expect(line).toBe("2m 28s · 11:10 AM");
  });

  it("returns null when all metrics are absent", () => {
    const line = formatStatsLine({
      duration: null,
      totalTokens: null,
      throughput: null,
      completedAtLocal: null,
    });
    expect(line).toBeNull();
  });

  it("adds 'tok' suffix to token count", () => {
    const line = formatStatsLine({
      duration: null,
      totalTokens: "464K",
      throughput: null,
      completedAtLocal: null,
    });
    expect(line).toBe("464K tok");
  });
});

/* ------------------------------------------------------------------ */
/* TurnActions component                                               */
/* ------------------------------------------------------------------ */

describe("TurnActions", () => {
  function renderActions(
    answerText: string,
    props: {
      startedAt?: string | null;
      completedAt?: string | null;
      usage?: {
        inputTokens: number | null;
        outputTokens: number | null;
      } | null;
    } = {},
  ) {
    const answerEl = document.createElement("div");
    document.body.appendChild(answerEl);
    const answerRoot = createRoot(answerEl);
    flushSync(() => answerRoot.render(<AnswerRenderer text={answerText} />));

    const ref = { current: answerEl };
    act(() => {
      root.render(
        <TurnActions
          answerRef={ref}
          startedAt={props.startedAt ?? null}
          completedAt={props.completedAt ?? null}
          usage={props.usage ?? null}
        />,
      );
    });
    return { answerEl, answerRoot };
  }

  it("renders a copy button with an accessible name", () => {
    renderActions("Hello world.");
    const button = container.querySelector(
      '[data-testid="turn-copy"]',
    ) as HTMLButtonElement;
    expect(button).not.toBeNull();
    expect(button.getAttribute("aria-label")).toBe(
      "Copy answer text to clipboard",
    );
    expect(button.textContent).toBe("Copy");
  });

  it("copies the displayed text on success and shows feedback", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    renderActions("Hello **bold** world.");
    const button = container.querySelector(
      '[data-testid="turn-copy"]',
    ) as HTMLButtonElement;

    await act(async () => {
      button.click();
    });

    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = writeText.mock.calls[0]![0] as string;
    expect(copied).toContain("Hello");
    expect(copied).toContain("bold");
    expect(copied).toContain("world");
    expect(copied).not.toContain("**");

    expect(button.textContent).toBe("Copied");
    const feedback = container.querySelector(
      '[data-testid="turn-copy-feedback"]',
    );
    expect(feedback).not.toBeNull();
    expect(feedback!.textContent).toContain("copied");
  });

  it("shows error feedback when the clipboard write fails", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    renderActions("Hello world.");
    const button = container.querySelector(
      '[data-testid="turn-copy"]',
    ) as HTMLButtonElement;

    await act(async () => {
      button.click();
    });

    expect(button.textContent).toBe("Copy failed");
    const feedback = container.querySelector(
      '[data-testid="turn-copy-feedback"]',
    );
    expect(feedback).not.toBeNull();
    expect(feedback!.textContent).toContain("Could not access");
    expect(
      container.querySelector('[data-testid="turn-actions"]'),
    ).not.toBeNull();
  });

  it("shows error feedback when the clipboard API is unavailable", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: undefined,
      configurable: true,
    });

    renderActions("Hello world.");
    const button = container.querySelector(
      '[data-testid="turn-copy"]',
    ) as HTMLButtonElement;

    await act(async () => {
      button.click();
    });

    expect(button.textContent).toBe("Copy failed");
  });

  it("copies math answers without LaTeX markers or MathML duplication", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    renderActions("The formula $E = mc^2$ matters.");
    const button = container.querySelector(
      '[data-testid="turn-copy"]',
    ) as HTMLButtonElement;

    await act(async () => {
      button.click();
    });

    const copied = writeText.mock.calls[0]![0] as string;
    expect(copied).not.toContain("$");
    expect(copied).not.toContain("^");
    expect(copied).toContain("The formula");
    expect(copied).toContain("matters");
  });

  it("resets feedback to idle after the timeout", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    renderActions("Hello world.");
    const button = container.querySelector(
      '[data-testid="turn-copy"]',
    ) as HTMLButtonElement;

    await act(async () => {
      button.click();
    });
    expect(button.textContent).toBe("Copied");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(button.textContent).toBe("Copy");
    vi.useRealTimers();
  });

  // ---- #87: stats line display ----

  it("shows the stats line when metadata is present", () => {
    renderActions("Hello world.", {
      startedAt: "2026-12-22T10:00:00.000Z",
      completedAt: "2026-12-22T10:02:28.000Z",
      usage: { inputTokens: 200_000, outputTokens: 264_000 },
    });
    const stats = container.querySelector('[data-testid="turn-stats"]');
    expect(stats).not.toBeNull();
    const text = stats!.textContent ?? "";
    expect(text).toContain("2m 28s");
    expect(text).toContain("464K tok");
    expect(text).toContain("tok/s");
  });

  it("hides the stats line when all metadata is absent", () => {
    renderActions("Hello world.");
    const stats = container.querySelector('[data-testid="turn-stats"]');
    expect(stats).toBeNull();
  });

  it("shows partial stats when only some metadata is present", () => {
    renderActions("Hello world.", {
      completedAt: "2026-12-22T10:02:28.000Z",
    });
    const stats = container.querySelector('[data-testid="turn-stats"]');
    expect(stats).not.toBeNull();
    // Only completion time is available — no duration, tokens, or throughput.
    const text = stats!.textContent ?? "";
    expect(text).not.toContain("tok");
    expect(text).not.toContain("m ");
    expect(text.length).toBeGreaterThan(0);
  });

  it("shows duration and tokens but no throughput when outputTokens is null", () => {
    renderActions("Hello world.", {
      startedAt: "2026-12-22T10:00:00.000Z",
      completedAt: "2026-12-22T10:02:28.000Z",
      usage: { inputTokens: 5_000, outputTokens: null },
    });
    const stats = container.querySelector('[data-testid="turn-stats"]');
    expect(stats).not.toBeNull();
    const text = stats!.textContent ?? "";
    expect(text).toContain("2m 28s");
    expect(text).toContain("5K tok");
    expect(text).not.toContain("tok/s");
  });

  it("does not show Infinity throughput for zero-duration turns", () => {
    renderActions("Hello world.", {
      startedAt: "2026-12-22T10:00:00.000Z",
      completedAt: "2026-12-22T10:00:00.000Z",
      usage: { inputTokens: 100, outputTokens: 200 },
    });
    const stats = container.querySelector('[data-testid="turn-stats"]');
    expect(stats).not.toBeNull();
    const text = stats!.textContent ?? "";
    expect(text).not.toContain("Infinity");
    expect(text).not.toContain("NaN");
    expect(text).toContain("0s");
    expect(text).toContain("300 tok");
  });
});
