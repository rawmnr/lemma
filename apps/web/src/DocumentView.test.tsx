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
import { createRoot, type Root } from "react-dom/client";

import { TextWithMath } from "./DocumentView";

// Drive React synchronously by hand (flushSync) instead of via act().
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
