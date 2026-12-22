// @vitest-environment jsdom
/**
 * #86: TurnActions copy bar — displayed-text extraction (no Markdown/LaTeX
 * markers, no KaTeX/MathML duplication) and clipboard success/failure
 * feedback. The extraction tests render real AnswerRenderer output so the
 * KaTeX htmlAndMathml duplication is exercised end to end.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react";
import { flushSync } from "react-dom";

(globalThis as Record<string, unknown>)["IS_REACT_ACT_ENVIRONMENT"] = true;

import { AnswerRenderer } from "../../DocumentView";
import { TurnActions, extractDisplayedText } from "./TurnActions";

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

/** Renders answer markdown into a detached div and returns it. */
function renderAnswer(text: string): HTMLDivElement {
  const el = document.createElement("div");
  const r = createRoot(el);
  flushSync(() => r.render(<AnswerRenderer text={text} />));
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
    // No $ delimiters from the source.
    expect(out).not.toContain("$");
    // No LaTeX commands like \frac or ^ from the source.
    expect(out).not.toContain("^");
    // The visible characters are present.
    expect(out).toContain("E");
    expect(out).toContain("m");
    expect(out).toContain("c");
    // No MathML duplication: the MathML <math> element text (which includes
    // the annotation with the raw TeX) must not appear.
    expect(out).not.toContain("mc^2");
  });

  it("copies display math without $$ delimiters or MathML duplication", () => {
    const el = renderAnswer("$$E = mc^2$$");
    const out = extractDisplayedText(el);
    expect(out).not.toContain("$$");
    expect(out).not.toContain("^");
    // MathML annotation would contain the raw TeX source "E = mc^2".
    expect(out).not.toContain("mc^2");
  });

  it("does not duplicate content when math is present (htmlAndMathml)", () => {
    const el = renderAnswer("See $x^2$ and $y^2$ here.");
    const out = extractDisplayedText(el);
    // Each math expression should appear exactly once (from .katex-html,
    // not twice from .katex-html + .katex-mathml).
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
});

describe("TurnActions", () => {
  function renderActions(answerText: string) {
    const answerEl = document.createElement("div");
    document.body.appendChild(answerEl);
    const answerRoot = createRoot(answerEl);
    flushSync(() => answerRoot.render(<AnswerRenderer text={answerText} />));

    const ref = { current: answerEl };
    act(() => {
      root.render(<TurnActions answerRef={ref} />);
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
    // The answer DOM is untouched by the failure.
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
});
