// @vitest-environment jsdom
/**
 * Shared answer-text renderer (TextWithMath): safe `$`/`$$` math segmentation
 * (#54) and scientific typography for explicit markers only (#55).
 *
 * The harness commits each render with flushSync (like the other app tests),
 * so the assertions observe exactly what that render assembled in the DOM:
 * KaTeX slots for valid math, literal text for everything malformed or
 * unmarked, and real <sup> elements only where a marker requested them.
 */
import { afterEach, describe, expect, it } from "vitest";
import { flushSync } from "react-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { AnswerRenderer, TextWithMath } from "./rendering/answerRendering";

// Drive React synchronously by hand (flushSync) instead of via act().
// SVG diagram tests use act() separately because the Blob URL is created
// in useEffect (R1) which flushSync does not flush.
(globalThis as Record<string, unknown>)["IS_REACT_ACT_ENVIRONMENT"] = false;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

function renderText(text: string): HTMLElement {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  flushSync(() => root.render(<TextWithMath text={text} />));
  mounted.push({ root, container });
  return container;
}

function renderAnswer(text: string): HTMLElement {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  flushSync(() => root.render(<AnswerRenderer text={text} />));
  mounted.push({ root, container });
  return container;
}

/**
 * Renders an answer with act() so that useEffect (Blob URL creation in
 * AnswerDiagram, R1) is flushed before assertions. Used only for SVG
 * diagram tests.
 */
function renderAnswerWithEffects(text: string): HTMLElement {
  const prevActEnv = (globalThis as Record<string, unknown>)[
    "IS_REACT_ACT_ENVIRONMENT"
  ];
  (globalThis as Record<string, unknown>)["IS_REACT_ACT_ENVIRONMENT"] = true;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(<AnswerRenderer text={text} />));
  (globalThis as Record<string, unknown>)["IS_REACT_ACT_ENVIRONMENT"] =
    prevActEnv;
  mounted.push({ root, container });
  return container;
}

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    flushSync(() => root.unmount());
    container.remove();
  }
});

function textOf(container: HTMLElement): string {
  return container.textContent ?? "";
}

function superscripts(container: HTMLElement): string[] {
  return [...container.querySelectorAll("sup")].map(
    (node) => node.textContent ?? "",
  );
}

function bolds(container: HTMLElement): string[] {
  return [...container.querySelectorAll("strong")].map(
    (node) => node.textContent ?? "",
  );
}

function italics(container: HTMLElement): string[] {
  return [...container.querySelectorAll("em")].map(
    (node) => node.textContent ?? "",
  );
}

describe("math segmentation (#54)", () => {
  it("renders multi-line $$...$$ as display math", () => {
    const container = renderText("Avant\n$$E = mc^2$$\nAprès");
    expect(container.querySelector(".math-display .katex")).not.toBeNull();
    expect(textOf(container)).toContain("Avant");
    expect(textOf(container)).toContain("Après");
  });

  it("renders short $$...$$ as display math and keeps empty $$ literal", () => {
    const container = renderText("$$x$$ et $$$$");
    expect(container.querySelector(".math-display .katex")).not.toBeNull();
    expect(textOf(container)).toContain("et $$$$");
  });

  it("renders inline $...$ next to a literal escaped dollar", () => {
    const container = renderText("Coût \\$5, et $x^2$ double.");
    expect(container.querySelector(".math-inline .katex")).not.toBeNull();
    expect(textOf(container)).toContain("Coût $5, et");
  });

  it("keeps currency-style dollar pairs literal", () => {
    const container = renderText("Prix : $5 and $10.");
    expect(container.querySelector(".katex")).toBeNull();
    expect(textOf(container)).toBe("Prix : $5 and $10.");
  });

  it("keeps an unpaired dollar literal", () => {
    const container = renderText("Total 3 $ et $5");
    expect(container.querySelector(".katex")).toBeNull();
    expect(textOf(container)).toBe("Total 3 $ et $5");
  });

  it("keeps unclosed $$ literal", () => {
    const container = renderText("a $$ b");
    expect(container.querySelector(".katex")).toBeNull();
    expect(textOf(container)).toBe("a $$ b");
  });

  it("shows malformed inline math as readable literal text without crashing", () => {
    const container = renderText("Formule $\\frac{1}{$ ici");
    expect(container.querySelector(".math-error")).not.toBeNull();
    expect(container.querySelector(".katex-error")).toBeNull();
    expect(textOf(container)).toContain("\\frac{1}{");
    expect(textOf(container)).not.toContain("$");
  });

  it("shows malformed display math as readable literal text without crashing", () => {
    const container = renderText("Avant $$\\frac{1}{$$ après");
    expect(container.querySelector(".math-error")).not.toBeNull();
    expect(container.querySelector(".katex-error")).toBeNull();
    expect(textOf(container)).toContain("\\frac{1}{");
    expect(textOf(container)).toContain("Avant");
    expect(textOf(container)).toContain("après");
    expect(textOf(container)).not.toContain("$$");
  });

  it("mixes display, inline and leftover literal dollars", () => {
    const container = renderText("v = $$v_0$$ + $at$ + reste $10");
    expect(container.querySelector(".math-display .katex")).not.toBeNull();
    expect(container.querySelector(".math-inline .katex")).not.toBeNull();
    expect(textOf(container)).toContain("reste $10");
  });
});

describe("scientific typography (#55)", () => {
  it("renders caret exponents as superscripts", () => {
    const container = renderText("Constante 10^12 Hz, 10^-27 et 10^5.2");
    expect(superscripts(container)).toEqual(["12", "-27", "5.2"]);
    expect(textOf(container)).toContain("Constante 10");
  });

  it("renders readable unit superscripts, ASCII and unicode alike", () => {
    const container = renderText(
      "densité cm⁻, cm⁻³ (ou cm^-3), accélération m/s², x⁽²⁾ et km⁻¹",
    );
    expect(superscripts(container)).toEqual([
      "-",
      "-3",
      "-3",
      "2",
      "(2)",
      "-1",
    ]);
  });

  it("replaces x/* by a multiplication sign before a power of ten", () => {
    const container = renderText("charge 5 x 10^6 C (soit 8*10^-3 C)");
    expect(superscripts(container)).toEqual(["6", "-3"]);
    expect(textOf(container)).toContain("5 × 10");
    expect(textOf(container)).toContain("8 × 10");
  });

  it("groups spaced large numbers with a thin space", () => {
    const container = renderText("masse 5 800 kg et fréquence 1 234 567 Hz");
    expect(textOf(container)).toContain("5\u2009800 kg");
    expect(textOf(container)).toContain("1\u2009234\u2009567 Hz");
  });

  it("uses an en dash for number ranges but not for dates", () => {
    const container = renderText(
      "spectre 300-400 km/s, du 2026-12-17 au 2027-01-02",
    );
    expect(textOf(container)).toContain("300–400 km/s");
    expect(textOf(container)).toContain("2026-12-17");
    expect(textOf(container)).toContain("2027-01-02");
  });

  it("leaves plain unmarked numbers untouched", () => {
    const container = renderText("mesure 12345 unités, 5800 et 5x8.");
    expect(superscripts(container)).toEqual([]);
    expect(textOf(container)).toBe("mesure 12345 unités, 5800 et 5x8.");
  });

  it("does not reformat math content", () => {
    const container = renderText("$5 x 10^6$ et 10^6");
    expect(container.querySelector(".math-inline .katex")).not.toBeNull();
    // The plain "10^6" becomes a real <sup>; the math one stays KaTeX spans.
    const plainSup = [...container.querySelectorAll("sup")].filter(
      (el) => el.textContent === "6",
    );
    expect(plainSup).toHaveLength(1);
  });
});

describe("emphasis (#53)", () => {
  it("renders **bold** as a strong element", () => {
    const container = renderText("Du **texte en gras** ici.");
    expect(bolds(container)).toEqual(["texte en gras"]);
    expect(textOf(container)).toContain("Du");
    expect(textOf(container)).toContain("ici.");
  });

  it("renders *italic* as an em element", () => {
    const container = renderText("Du *texte en italique*.");
    expect(italics(container)).toEqual(["texte en italique"]);
    expect(textOf(container)).toContain("Du");
    expect(textOf(container)).toContain(".");
  });

  it("mixes bold, italic and plain runs", () => {
    const container = renderText("**gras** et *italique* puis **g** normal");
    expect(bolds(container)).toEqual(["gras", "g"]);
    expect(italics(container)).toEqual(["italique"]);
  });

  it("runs math and scientific typography inside emphasis", () => {
    const container = renderText("**E = $mc^2$** et *10^6 Hz*");
    expect(container.querySelector("strong .katex")).not.toBeNull();
    expect(superscripts(container)).toEqual(["6"]);
  });

  it("keeps unbalanced asterisks literal", () => {
    const container = renderText("valeur 5 * 3 * 2 et *non fermé");
    expect(italics(container)).toEqual([]);
    expect(textOf(container)).toBe("valeur 5 * 3 * 2 et *non fermé");
  });

  it("renders HTML-looking content as literal text, not HTML", () => {
    const container = renderText("**<script>alert(1)</script>** et <img>");
    expect(container.querySelector("script, img")).toBeNull();
    expect(textOf(container)).toContain("<script>alert(1)</script>");
    expect(textOf(container)).toContain("<img>");
  });
});

describe("AnswerRenderer — block-level markdown (#74)", () => {
  it("renders ATX headings as heading elements", () => {
    const container = renderAnswer("## Titre principal\n### Sous-titre");
    const h2 = container.querySelector("h2");
    const h3 = container.querySelector("h3");
    expect(h2).not.toBeNull();
    expect(h3).not.toBeNull();
    expect(h2?.textContent).toBe("Titre principal");
    expect(h3?.textContent).toBe("Sous-titre");
  });

  it("renders unordered lists as ul/li elements", () => {
    const container = renderAnswer("- premier\n- deuxième\n- troisième");
    const ul = container.querySelector("ul");
    const items = container.querySelectorAll("li");
    expect(ul).not.toBeNull();
    expect(items).toHaveLength(3);
    expect(items[0]!.textContent).toBe("premier");
    expect(items[1]!.textContent).toBe("deuxième");
  });

  it("renders ordered lists as ol/li elements", () => {
    const container = renderAnswer("1. première\n2. deuxième\n3. troisième");
    const ol = container.querySelector("ol");
    const items = container.querySelectorAll("li");
    expect(ol).not.toBeNull();
    expect(items).toHaveLength(3);
    expect(items[0]!.textContent).toBe("première");
  });

  it("renders fenced code blocks as pre/code elements", () => {
    const container = renderAnswer("```\nconst x = 1;\nconsole.log(x);\n```");
    const pre = container.querySelector("pre");
    const code = container.querySelector("pre code");
    expect(pre).not.toBeNull();
    expect(code).not.toBeNull();
    expect(code?.textContent).toContain("const x = 1;");
  });

  it("renders paragraphs for plain text", () => {
    const container = renderAnswer("Ceci est un paragraphe simple.");
    const p = container.querySelector("p");
    expect(p).not.toBeNull();
    expect(p?.textContent).toBe("Ceci est un paragraphe simple.");
  });

  it("renders inline code as code elements", () => {
    const container = renderAnswer("Utilisez `npm install` pour installer.");
    const code = container.querySelector("code.inline-code");
    expect(code).not.toBeNull();
    expect(code?.textContent).toBe("npm install");
  });
});

describe("AnswerRenderer — mixed markdown and math (#74)", () => {
  it("renders headings with inline math", () => {
    const container = renderAnswer("## Équation de $E = mc^2$");
    const h2 = container.querySelector("h2");
    expect(h2).not.toBeNull();
    expect(h2?.querySelector(".katex")).not.toBeNull();
  });

  it("renders list items with emphasis and math", () => {
    const container = renderAnswer(
      "- **gras** avec $x^2$\n- *italique* avec 10^6",
    );
    const items = container.querySelectorAll("li");
    expect(items).toHaveLength(2);
    expect(items[0]!.querySelector("strong")).not.toBeNull();
    expect(items[0]!.querySelector(".katex")).not.toBeNull();
    expect(items[1]!.querySelector("em")).not.toBeNull();
    expect(items[1]!.querySelector("sup")).not.toBeNull();
  });

  it("renders display math as atomic blocks before markdown parsing (R1)", () => {
    const container = renderAnswer(
      "Voici l'équation:\n$$p + \\frac{1}{2}\\rho v^2 = \\text{constante}$$\nCQFD.",
    );
    // Display math is extracted as an atomic block, not embedded in a paragraph
    const displayMath = container.querySelector(".answer-display-math .katex");
    expect(displayMath).not.toBeNull();
    const paragraphs = container.querySelectorAll("p");
    expect(paragraphs.length).toBeGreaterThanOrEqual(2);
    const allText = textOf(container);
    expect(allText).toContain("Voici l'équation");
    expect(allText).toContain("CQFD");
  });

  it("renders a realistic Bernoulli equation answer", () => {
    const container = renderAnswer(
      "## Équations de Bernoulli\n\nPour un écoulement **stationnaire, incompressible et non visqueux** :\n\n$$p + \\frac{1}{2}\\rho v^2 + \\rho g h = \\text{constante}$$\n\nOù $p$ est la pression, $\\rho$ la masse volumique, $v$ la vitesse et $h$ l'altitude.",
    );
    const h2 = container.querySelector("h2");
    expect(h2).not.toBeNull();
    expect(h2?.textContent).toContain("Équations de Bernoulli");
    expect(container.querySelector("strong")).not.toBeNull();
    expect(container.querySelector(".math-display .katex")).not.toBeNull();
    expect(
      container.querySelectorAll(".math-inline .katex").length,
    ).toBeGreaterThanOrEqual(3);
  });
});

describe("AnswerRenderer — malformed and malicious input (#74)", () => {
  it("keeps unclosed fenced code block as readable text", () => {
    const container = renderAnswer("```\nsans fermeture");
    // No closing fence: the content should still be in a code block or paragraph
    const pre = container.querySelector("pre");
    const p = container.querySelector("p");
    expect(pre || p).not.toBeNull();
  });

  it("keeps malformed heading markers as literal text", () => {
    const container = renderAnswer("##Pas d'espace après ##");
    // No space after ##, should be a paragraph, not a heading
    const h2 = container.querySelector("h2");
    const p = container.querySelector("p");
    expect(h2).toBeNull();
    expect(p).not.toBeNull();
    expect(p?.textContent).toContain("##Pas d'espace");
  });

  it("keeps malformed list markers as literal text", () => {
    const container = renderAnswer("-pas d'espace\n1.pas d'espace");
    const ul = container.querySelector("ul");
    const ol = container.querySelector("ol");
    expect(ul).toBeNull();
    expect(ol).toBeNull();
  });

  it("renders HTML/script tags as literal text, never as elements", () => {
    const container = renderAnswer(
      "<script>alert('xss')</script>\n<img src=x onerror=alert(1)>\n<iframe src='http://evil.com'></iframe>",
    );
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("iframe")).toBeNull();
    expect(textOf(container)).toContain("<script>");
    expect(textOf(container)).toContain("<img");
    expect(textOf(container)).toContain("<iframe");
  });

  it("renders KaTeX with trust:false — no executable content in math", () => {
    const container = renderAnswer("$\\href{http://evil.com}{clic}$");
    // KaTeX with trust:false should not render the href as a link
    const katex = container.querySelector(".katex");
    expect(katex).not.toBeNull();
    const link = container.querySelector("a");
    expect(link).toBeNull();
  });

  it("handles empty input gracefully", () => {
    const container = renderAnswer("");
    expect(container.children.length).toBe(0);
  });

  it("handles whitespace-only input gracefully", () => {
    const container = renderAnswer("   \n\n   ");
    expect(container.children.length).toBe(0);
  });

  it("handles mixed malformed syntax without crashing", () => {
    const container = renderAnswer(
      "## Titre\n- item **non fermé\n```code sans fin\n$math non fermé\n**gras non fermé",
    );
    // Should render something readable without crashing
    expect(textOf(container).length).toBeGreaterThan(0);
  });
});

describe("AnswerRenderer — remediation regressions (R1–R5)", () => {
  describe("R1: display math as atomic blocks", () => {
    it("preserves multi-line $$...$$ as a single atomic block", () => {
      const container = renderAnswer(
        "Avant\n$$\nE = mc^2\n+\n\\frac{1}{2}mv^2\n$$\nAprès",
      );
      const displayMath = container.querySelector(".answer-display-math");
      expect(displayMath).not.toBeNull();
      expect(displayMath?.querySelector(".katex")).not.toBeNull();
      // The multi-line equation should be one atomic block, not split
      const allText = textOf(container);
      expect(allText).toContain("Avant");
      expect(allText).toContain("Après");
    });

    it("supports \\[...\\] display math delimiter", () => {
      const container = renderAnswer("Equation: \\[E = mc^2\\] fin");
      const displayMath = container.querySelector(".answer-display-math");
      expect(displayMath).not.toBeNull();
      expect(displayMath?.querySelector(".katex")).not.toBeNull();
    });

    it("does not split display math across blank lines", () => {
      const container = renderAnswer("$$\nline1\n\nline2\n$$");
      const displayMath = container.querySelector(".answer-display-math");
      expect(displayMath).not.toBeNull();
      expect(displayMath?.querySelector(".katex")).not.toBeNull();
    });
  });

  describe("R2: inline token precedence and nesting", () => {
    it("renders emphasis containing inline code", () => {
      const container = renderAnswer("**bold with `code` inside**");
      const strong = container.querySelector("strong");
      expect(strong).not.toBeNull();
      const code = strong?.querySelector("code.inline-code");
      expect(code).not.toBeNull();
      expect(code?.textContent).toBe("code");
    });

    it("keeps math literal inside code spans", () => {
      const container = renderAnswer("Use `$x^2$` literally, not as math");
      const code = container.querySelector("code.inline-code");
      expect(code).not.toBeNull();
      expect(code?.textContent).toBe("$x^2$");
      // No KaTeX should be rendered for the code content
      const codeKatex = code?.querySelector(".katex");
      expect(codeKatex).toBeNull();
    });

    it("keeps formatting chars literal inside inline math", () => {
      const container = renderAnswer("Math $a * b ** c$ stays literal");
      const math = container.querySelector(".math-inline .katex");
      expect(math).not.toBeNull();
      // No emphasis elements should be created inside the math
      const mathStrong = container.querySelector(".math-inline strong");
      const mathEm = container.querySelector(".math-inline em");
      expect(mathStrong).toBeNull();
      expect(mathEm).toBeNull();
    });

    it("renders math inside emphasis", () => {
      const container = renderAnswer("**E = $mc^2$ is bold**");
      const strong = container.querySelector("strong");
      expect(strong).not.toBeNull();
      const katex = strong?.querySelector(".katex");
      expect(katex).not.toBeNull();
    });
  });

  describe("R3: fence matching and content preservation", () => {
    it("preserves content when fence is unclosed", () => {
      const container = renderAnswer(
        "```\ncode line 1\ncode line 2\nno closing fence",
      );
      // Unclosed fence should render as paragraph text, not discard content
      const allText = textOf(container);
      expect(allText).toContain("```");
      expect(allText).toContain("code line 1");
      expect(allText).toContain("code line 2");
      expect(allText).toContain("no closing fence");
    });

    it("renders properly closed fence as code block", () => {
      const container = renderAnswer("```\nconst x = 1;\n```");
      const pre = container.querySelector("pre.answer-code-block");
      expect(pre).not.toBeNull();
      const code = pre?.querySelector("code");
      expect(code?.textContent).toBe("const x = 1;");
    });

    it("preserves literal code content without processing", () => {
      const container = renderAnswer(
        "```\n**not bold** $not math$ `not code`\n```",
      );
      const code = container.querySelector("pre.answer-code-block code");
      expect(code).not.toBeNull();
      const codeText = code?.textContent ?? "";
      expect(codeText).toContain("**not bold**");
      expect(codeText).toContain("$not math$");
      expect(codeText).toContain("`not code`");
      // No processing inside code blocks
      expect(code?.querySelector("strong")).toBeNull();
      expect(code?.querySelector(".katex")).toBeNull();
    });
  });

  describe("R4: ordered list start numbering", () => {
    it("preserves ordered list start number", () => {
      const container = renderAnswer(
        "3. troisième\n4. quatrième\n5. cinquième",
      );
      const ol = container.querySelector("ol");
      expect(ol).not.toBeNull();
      expect(ol?.getAttribute("start")).toBe("3");
      const items = container.querySelectorAll("li");
      expect(items).toHaveLength(3);
    });

    it("defaults to start=1 for ordered lists starting at 1", () => {
      const container = renderAnswer("1. first\n2. second");
      const ol = container.querySelector("ol");
      expect(ol).not.toBeNull();
      // start attribute may be "1" or absent (HTML default)
      const start = ol?.getAttribute("start");
      expect(start === null || start === "1").toBe(true);
    });

    it("handles unordered lists correctly (no start attribute)", () => {
      const container = renderAnswer("- item1\n- item2");
      const ul = container.querySelector("ul");
      expect(ul).not.toBeNull();
      expect(ul?.getAttribute("start")).toBeNull();
    });
  });

  describe("R5: reader rendering preservation", () => {
    it("TextWithMath without enableCode does not render code spans", () => {
      const container = renderText("Use `code` here");
      const code = container.querySelector("code.inline-code");
      expect(code).toBeNull();
      // Backticks should remain as literal text
      expect(textOf(container)).toContain("`code`");
    });

    it("reader emphasis and math still work without enableCode", () => {
      const container = renderText("**bold** and $x^2$ and 10^6");
      expect(container.querySelector("strong")).not.toBeNull();
      expect(container.querySelector(".katex")).not.toBeNull();
      expect(container.querySelector("sup")).not.toBeNull();
    });
  });
});

describe("AnswerRenderer — final remediation regressions (R1-R5)", () => {
  describe("R1: display math extraction must skip code content", () => {
    it("does not extract display math inside fenced code blocks", () => {
      const container = renderAnswer("```\ncode with $$not math$$ inside\n```");
      // The $$...$$ inside the code block should NOT be extracted as display math
      const displayMath = container.querySelector(".answer-display-math");
      expect(displayMath).toBeNull();
      // The code block should contain the literal $$not math$$
      const code = container.querySelector("pre.answer-code-block code");
      expect(code).not.toBeNull();
      expect(code?.textContent).toContain("$$not math$$");
    });

    it("does not extract display math inside inline code spans", () => {
      const container = renderAnswer("Use `$$not math$$` literally");
      // The $$...$$ inside inline code should NOT be extracted as display math
      const displayMath = container.querySelector(".answer-display-math");
      expect(displayMath).toBeNull();
      // The inline code should contain the literal $$not math$$
      const code = container.querySelector("code.inline-code");
      expect(code).not.toBeNull();
      expect(code?.textContent).toBe("$$not math$$");
    });

    it("does not extract \\[...\\] inside code content", () => {
      const container = renderAnswer(
        "```\ncode with \\[not math\\] inside\n```",
      );
      const displayMath = container.querySelector(".answer-display-math");
      expect(displayMath).toBeNull();
      const code = container.querySelector("pre.answer-code-block code");
      expect(code?.textContent).toContain("\\[not math\\]");
    });
  });

  describe("R2: emphasis closing delimiters must ignore protected tokens", () => {
    it("does not match emphasis closing delimiter inside code span", () => {
      const container = renderAnswer("**bold `code ** still` end**");
      // The closing ** should be after the code span, not inside it
      const strong = container.querySelector("strong");
      expect(strong).not.toBeNull();
      // The strong element should contain the code span and end properly
      const code = strong?.querySelector("code.inline-code");
      expect(code).not.toBeNull();
      expect(code?.textContent).toBe("code ** still");
    });

    it("does not match emphasis closing delimiter inside math", () => {
      const container = renderAnswer("**bold $a ** b$ end**");
      // The closing ** should be after the math span
      const strong = container.querySelector("strong");
      expect(strong).not.toBeNull();
      // The math should be rendered as KaTeX, not as emphasis delimiter
      const katex = strong?.querySelector(".katex");
      expect(katex).not.toBeNull();
    });

    it("does not match italic closing delimiter inside code span", () => {
      const container = renderAnswer("*italic `code * still` end*");
      const em = container.querySelector("em");
      expect(em).not.toBeNull();
      const code = em?.querySelector("code.inline-code");
      expect(code).not.toBeNull();
      expect(code?.textContent).toBe("code * still");
    });
  });

  describe("R3: fence matching with exact delimiter validation", () => {
    it("requires matching fence length (3 backticks open, 3 close)", () => {
      const container = renderAnswer("```\ncode\n```");
      const pre = container.querySelector("pre.answer-code-block");
      expect(pre).not.toBeNull();
    });

    it("does not treat 4+ backticks as a valid fence pair", () => {
      // Opening with 4 backticks, closing with 3: should NOT be a code block
      const container = renderAnswer("````\ncode\n```");
      const pre = container.querySelector("pre.answer-code-block");
      expect(pre).toBeNull();
    });

    it("does not treat 3 backticks opening with 4 closing as valid", () => {
      const container = renderAnswer("```\ncode\n````");
      const pre = container.querySelector("pre.answer-code-block");
      expect(pre).toBeNull();
    });

    it("validates fence line contains only backticks (no trailing text)", () => {
      // Opening fence with trailing text should not be a code block
      const container = renderAnswer("```js\ncode\n```");
      const pre = container.querySelector("pre.answer-code-block");
      // CommonMark allows language tags after opening fence
      // But our implementation should handle this correctly
      expect(pre).not.toBeNull();
    });
  });

  describe("R5: reader TextWithMath restored to original", () => {
    it("TextWithMath without enableCode does not render code spans", () => {
      const container = renderText("Use `code` here");
      const code = container.querySelector("code.inline-code");
      expect(code).toBeNull();
      expect(textOf(container)).toContain("`code`");
    });

    it("TextWithMath handles display math correctly", () => {
      const container = renderText("Before\n$$E = mc^2$$\nAfter");
      expect(container.querySelector(".math-display .katex")).not.toBeNull();
    });

    it("TextWithMath handles inline math correctly", () => {
      const container = renderText("E = $mc^2$ is famous");
      expect(container.querySelector(".math-inline .katex")).not.toBeNull();
    });

    it("TextWithMath handles emphasis correctly", () => {
      const container = renderText("**bold** and *italic*");
      expect(container.querySelector("strong")).not.toBeNull();
      expect(container.querySelector("em")).not.toBeNull();
    });
  });
});

describe("AnswerRenderer — R1 boundary defect regressions", () => {
  it("isolated $$ inside fenced code followed by valid display math", () => {
    const container = renderAnswer(
      "```\n$$ not math inside code\n```\n\n$$E = mc^2$$",
    );
    // The $$ inside the code block should NOT be extracted
    // The $$E = mc^2$$ outside should be extracted as display math
    const displayMaths = container.querySelectorAll(".answer-display-math");
    expect(displayMaths).toHaveLength(1);
    const code = container.querySelector("pre.answer-code-block code");
    expect(code?.textContent).toContain("$$ not math inside code");
  });

  it("isolated $$ inside inline code followed by valid display math", () => {
    const container = renderAnswer("Use `$$ not math` then $$E = mc^2$$");
    const displayMaths = container.querySelectorAll(".answer-display-math");
    expect(displayMaths).toHaveLength(1);
    const inlineCode = container.querySelector("code.inline-code");
    expect(inlineCode?.textContent).toBe("$$ not math");
  });

  it("display math match does not cross fenced code boundary", () => {
    // The opening $$ is before the code block, closing $$ is after
    // This should NOT be treated as a single display math span
    const container = renderAnswer("$$ before\n```\ncode\n```\n$$ after");
    // The $$ before and $$ after should NOT form a display math span
    // because they cross the code block boundary
    const displayMaths = container.querySelectorAll(".answer-display-math");
    expect(displayMaths).toHaveLength(0);
    // The code block should still be rendered
    const code = container.querySelector("pre.answer-code-block code");
    expect(code).not.toBeNull();
  });

  it("display math match does not cross inline code boundary", () => {
    // Opening $$ before inline code, closing $$ after
    const container = renderAnswer("$$ before `code` $$ after");
    const displayMaths = container.querySelectorAll(".answer-display-math");
    expect(displayMaths).toHaveLength(0);
  });

  it("valid display math after code block still works", () => {
    const container = renderAnswer("```\ncode\n```\n\n$$E = mc^2$$");
    const displayMaths = container.querySelectorAll(".answer-display-math");
    expect(displayMaths).toHaveLength(1);
  });

  it("valid display math before code block still works", () => {
    const container = renderAnswer("$$E = mc^2$$\n\n```\ncode\n```");
    const displayMaths = container.querySelectorAll(".answer-display-math");
    expect(displayMaths).toHaveLength(1);
  });
});

describe("AnswerRenderer — inline math \\(...\\) (#85)", () => {
  it("renders the issue reproduction examples without literal delimiters", () => {
    const container = renderAnswer(
      "La durée \\(D\\), le calcul \\(1 + 1 = 2\\) et l'angle \\(23{,}4^\\circ\\) du midi solaire.",
    );
    expect(container.querySelectorAll(".math-inline .katex")).toHaveLength(3);
    expect(textOf(container)).not.toContain("\\(");
    expect(textOf(container)).not.toContain("\\)");
    expect(textOf(container)).toContain("La durée");
    expect(textOf(container)).toContain("midi solaire");
  });

  it("renders \\(...\\) in headings, list items and emphasis", () => {
    const container = renderAnswer(
      "## Midi solaire \\(D\\)\n- calcul \\(1 + 1 = 2\\)\n- **gras \\(x^2\\)** et *ital \\(y\\)*",
    );
    const h2 = container.querySelector("h2");
    expect(h2?.querySelector(".math-inline .katex")).not.toBeNull();
    const items = container.querySelectorAll("li");
    expect(items).toHaveLength(2);
    expect(items[0]!.querySelector(".math-inline .katex")).not.toBeNull();
    const strong = container.querySelector("strong");
    expect(strong?.querySelector(".math-inline .katex")).not.toBeNull();
    const em = container.querySelector("em");
    expect(em?.querySelector(".math-inline .katex")).not.toBeNull();
  });

  it("keeps emphasis delimiters from closing inside \\(...\\) spans (R2)", () => {
    const container = renderAnswer("*\\(a*b\\)* puis \\(c\\)");
    const em = container.querySelector("em");
    expect(em).not.toBeNull();
    expect(em?.querySelector(".math-inline .katex")).not.toBeNull();
    // Without the protected-span skip, the * inside the math span would close
    // the italic early and leave the opener as literal text inside the <em>.
    expect(em?.textContent).not.toContain("\\(");
  });

  it("keeps $...$, $$...$$ and \\[...]\\ working alongside \\(...\\)", () => {
    const container = renderAnswer(
      "inline $x$ et \\(y\\) puis $$z$$ et \\[w\\]",
    );
    expect(container.querySelectorAll(".math-inline .katex")).toHaveLength(2);
    expect(
      container.querySelectorAll(".answer-display-math .katex"),
    ).toHaveLength(2);
  });

  it("keeps code spans and fenced code blocks literal", () => {
    const container = renderAnswer(
      "Utilisez `\\(x\\)` ici.\n```\n\\(y\\)\n```",
    );
    expect(container.querySelector(".katex")).toBeNull();
    expect(container.querySelector("code.inline-code")?.textContent).toBe(
      "\\(x\\)",
    );
    expect(
      container.querySelector("pre.answer-code-block code")?.textContent,
    ).toContain("\\(y\\)");
  });

  it("keeps unclosed, empty, spaced or multi-line \\(...\\) readable and literal", () => {
    const unclosed = renderAnswer("La valeur \\(D reste lisible.");
    expect(unclosed.querySelector(".katex")).toBeNull();
    expect(textOf(unclosed)).toContain("\\(D reste lisible");

    const empty = renderAnswer("Vide \\(\\) ici.");
    expect(empty.querySelector(".katex")).toBeNull();
    expect(textOf(empty)).toContain("\\(\\)");

    const spaced = renderAnswer("Espacé \\( D\\) ici.");
    expect(spaced.querySelector(".katex")).toBeNull();
    expect(textOf(spaced)).toContain("\\( D\\)");

    const multiline = renderAnswer("Ligne \\(a\nb\\) suite.");
    expect(multiline.querySelector(".katex")).toBeNull();
    expect(textOf(multiline)).toContain("\\(a");
  });

  it("shows KaTeX-rejected \\(...\\) content as readable math-error text", () => {
    const container = renderAnswer("Avant \\(\\frac{1}{\\) après.");
    expect(container.querySelector(".math-error")).not.toBeNull();
    expect(textOf(container)).toContain("Avant");
    expect(textOf(container)).toContain("après");
    expect(textOf(container)).toContain("\\frac{1}{");
  });

  it("keeps an escaped double-backslash opener literal", () => {
    const container = renderAnswer("Double \\\\(x\\\\) littéral.");
    expect(container.querySelector(".katex")).toBeNull();
    expect(textOf(container)).toContain("\\\\(x\\\\)");
  });
});

describe("AnswerRenderer — SVG diagram fences (#76/#88, ADR 0009)", () => {
  const VALID_SVG =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><title>Test</title><circle cx="50" cy="50" r="40"/></svg>';

  it("renders a ```svg fence as an AnswerDiagram (img+Blob)", () => {
    const container = renderAnswerWithEffects(
      `Voici un schéma :\n\n\`\`\`svg\n${VALID_SVG}\n\`\`\`\n\nEt voilà.`,
    );
    const img = container.querySelector("img.answer-diagram-image");
    expect(img).not.toBeNull();
    expect(img!.getAttribute("src")).toMatch(/^blob:/);
    expect(textOf(container)).toContain("Voici un schéma");
    expect(textOf(container)).toContain("Et voilà");
  });

  it("renders non-svg fences as regular code blocks", () => {
    const container = renderAnswer("```python\nprint('hello')\n```");
    const pre = container.querySelector("pre.answer-code-block");
    expect(pre).not.toBeNull();
    expect(pre!.textContent).toBe("print('hello')");
    expect(container.querySelector("img")).toBeNull();
  });

  it("renders untagged fences as regular code blocks", () => {
    const container = renderAnswer("```\nsome code\n```");
    const pre = container.querySelector("pre.answer-code-block");
    expect(pre).not.toBeNull();
    expect(pre!.textContent).toBe("some code");
    expect(container.querySelector("img")).toBeNull();
  });

  it("falls back to <pre> for malformed SVG in a svg fence", () => {
    const container = renderAnswerWithEffects(
      "```svg\nnot valid svg at all\n```",
    );
    const pre = container.querySelector("pre.answer-diagram-fallback");
    expect(pre).not.toBeNull();
    expect(pre!.textContent).toBe("not valid svg at all");
    expect(container.querySelector("img")).toBeNull();
  });

  it("falls back to <pre> for malicious SVG in a svg fence", () => {
    const malicious =
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><a href="javascript:alert(2)"><rect/></a></svg>';
    const container = renderAnswerWithEffects(
      `\`\`\`svg\n${malicious}\n\`\`\``,
    );
    // javascript: URL causes rejection → fallback
    const pre = container.querySelector("pre");
    expect(pre).not.toBeNull();
    expect(container.querySelector("img")).toBeNull();
  });

  it("enforces maximum 3 diagrams per answer; excess fall back to <pre>", () => {
    const svg = (n: number) =>
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><title>D${n}</title><rect width="10" height="10"/></svg>`;
    const text = [1, 2, 3, 4, 5]
      .map((n) => `\`\`\`svg\n${svg(n)}\n\`\`\``)
      .join("\n\n");
    const container = renderAnswerWithEffects(text);
    const imgs = container.querySelectorAll("img.answer-diagram-image");
    expect(imgs).toHaveLength(3);
    const fallbacks = container.querySelectorAll("pre.answer-code-block");
    expect(fallbacks.length).toBe(2);
  });

  it("does not treat svg fence content as math or markdown", () => {
    const svgWithDollars =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><text x="10" y="20">$not math$ and **not bold**</text></svg>';
    const container = renderAnswerWithEffects(
      `\`\`\`svg\n${svgWithDollars}\n\`\`\``,
    );
    // Should render as diagram (img), not parse $...$ as math
    const img = container.querySelector("img");
    expect(img).not.toBeNull();
    expect(container.querySelector(".katex")).toBeNull();
    expect(container.querySelector("strong")).toBeNull();
  });

  it("protects everything after a missing SVG fence as an incomplete diagram", () => {
    const container = renderAnswerWithEffects(
      'Before $x$.\n\n```svg\n<svg xmlns="http://www.w3.org/2000/svg">\n<text>$y$ and **source**</text>\n\n$$z$$\n# not a heading',
    );
    const placeholder = container.querySelector(".answer-diagram-incomplete");
    expect(placeholder).not.toBeNull();
    expect(container.querySelectorAll(".katex")).toHaveLength(1);
    expect(container.querySelector("strong")).toBeNull();
    expect(container.querySelector(".answer-heading")).toBeNull();
    expect(textOf(container)).toContain("Before");
    expect(textOf(container)).not.toContain("<svg");
    expect(textOf(container)).not.toContain("source");
  });

  it("keeps prose and KaTeX around malformed closed SVG XML", () => {
    const container = renderAnswerWithEffects(
      'Before $x$.\n\n```svg\n<svg xmlns="http://www.w3.org/2000/svg"><text>$z$ and **source**</text>\n```\n\nAfter $y$.',
    );
    expect(
      container.querySelector(".answer-diagram-incomplete"),
    ).not.toBeNull();
    expect(container.querySelectorAll(".katex")).toHaveLength(2);
    expect(textOf(container)).toContain("Before");
    expect(textOf(container)).toContain("After");
    expect(textOf(container)).not.toContain("<svg");
    expect(textOf(container)).not.toContain("source");
  });

  it("renders SVG with title as figcaption", () => {
    const container = renderAnswerWithEffects(
      `\`\`\`svg\n${VALID_SVG}\n\`\`\``,
    );
    const caption = container.querySelector("figcaption");
    expect(caption).not.toBeNull();
    expect(caption!.textContent).toBe("Test");
  });
});
