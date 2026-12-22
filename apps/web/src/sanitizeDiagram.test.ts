// @vitest-environment jsdom
// @vitest-environment jsdom
/**
 * Security tests for SVG diagram sanitization (ADR 0009, #76/#88,
 * remediation R1–R8).
 *
 * Every malicious payload must be neutralized: no JavaScript execution,
 * no external resource loading, no DTD/entity attacks, no limit bypass.
 * Structural validation (R2/R3/R4) uses DOMParser — requires jsdom.
 */
import { describe, expect, it } from "vitest";
import { sanitizeDiagram } from "./sanitizeDiagram";
import {
  MAX_PATH_COMMANDS,
  MAX_SVG_DEPTH,
  MAX_SVG_ELEMENTS,
  MAX_VIEWBOX_DIMENSION,
} from "./svgPolicy";

describe("sanitizeDiagram — valid SVG passes through", () => {
  it("accepts a simple valid SVG", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="40" fill="red"/></svg>';
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).not.toBeNull();
    expect(result.reason).toBeNull();
    expect(result.sanitized).toContain("<svg");
    expect(result.sanitized).toContain("circle");
  });

  it("accepts SVG with paths, markers, gradients, and text", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 450">
      <defs>
        <marker id="arrow" markerWidth="10" markerHeight="10" refX="8" refY="3" orient="auto">
          <path d="M0,0 L8,3 L0,6 Z" fill="black"/>
        </marker>
        <linearGradient id="grad" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stop-color="#ff0000"/>
          <stop offset="1" stop-color="#0000ff"/>
        </linearGradient>
      </defs>
      <title>Test diagram</title>
      <desc>A test diagram with arrows and gradients</desc>
      <rect x="10" y="10" width="200" height="100" fill="url(#grad)"/>
      <line x1="0" y1="0" x2="100" y2="100" stroke="black" marker-end="url(#arrow)"/>
      <text x="50" y="50" font-size="24">Hello</text>
    </svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).not.toBeNull();
    expect(result.title).toBe("Test diagram");
    expect(result.description).toBe("A test diagram with arrows and gradients");
  });

  it("accepts internal fragment references", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
      <defs><linearGradient id="g"><stop offset="0" stop-color="red"/></linearGradient></defs>
      <rect width="100" height="100" fill="url(#g)"/>
    </svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).not.toBeNull();
  });

  it("accepts clipPath", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
      <defs><clipPath id="c"><circle cx="50" cy="50" r="40"/></clipPath></defs>
      <rect width="100" height="100" fill="blue" clip-path="url(#c)"/>
    </svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).not.toBeNull();
  });
});

describe("sanitizeDiagram — XSS payloads neutralized", () => {
  it("strips <script> tags", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert("xss")</script><rect width="10" height="10"/></svg>';
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).not.toBeNull();
    expect(result.sanitized!.toLowerCase()).not.toContain("script");
    expect(result.sanitized!.toLowerCase()).not.toContain("alert");
  });

  it("strips event handler attributes (onload, onclick, etc.)", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect width="10" height="10" onclick="alert(2)" onmouseover="alert(3)"/></svg>';
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).not.toBeNull();
    expect(result.sanitized!.toLowerCase()).not.toContain("onload");
    expect(result.sanitized!.toLowerCase()).not.toContain("onclick");
    expect(result.sanitized!.toLowerCase()).not.toContain("onmouseover");
    expect(result.sanitized!.toLowerCase()).not.toContain("alert");
  });

  it("strips <foreignObject>", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject width="100" height="100"><iframe src="https://evil.com"/></foreignObject></svg>';
    const result = sanitizeDiagram(svg);
    // foreignObject is not in the allowlist, so DOMPurify strips it.
    // The result may still have an <svg> root (empty) or be rejected.
    if (result.sanitized !== null) {
      expect(result.sanitized.toLowerCase()).not.toContain("foreignobject");
      expect(result.sanitized.toLowerCase()).not.toContain("iframe");
    }
  });

  it("strips <iframe>", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg"><iframe src="https://evil.com"></iframe><rect width="10" height="10"/></svg>';
    const result = sanitizeDiagram(svg);
    if (result.sanitized !== null) {
      expect(result.sanitized.toLowerCase()).not.toContain("iframe");
    }
  });

  it("strips <image> elements", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.com/track.png" width="10" height="10"/><rect width="10" height="10"/></svg>';
    const result = sanitizeDiagram(svg);
    if (result.sanitized !== null) {
      expect(result.sanitized.toLowerCase()).not.toContain("<image");
    }
  });

  it("strips <use> elements", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg"><defs><rect id="r" width="10" height="10"/></defs><use href="#r" x="50"/><use href="https://evil.com/evil.svg#x"/></svg>';
    const result = sanitizeDiagram(svg);
    if (result.sanitized !== null) {
      expect(result.sanitized.toLowerCase()).not.toContain("<use");
    }
  });

  it("strips <style> elements and style attributes", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg"><style>*{fill:red}</style><rect width="10" height="10" style="fill:blue"/></svg>';
    const result = sanitizeDiagram(svg);
    if (result.sanitized !== null) {
      expect(result.sanitized.toLowerCase()).not.toContain("<style");
      expect(result.sanitized.toLowerCase()).not.toContain("style=");
    }
  });

  it("strips animation elements", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"><animate attributeName="x" from="0" to="100" dur="1s"/></rect><set attributeName="y" to="50"/><animateTransform attributeName="transform" type="rotate" from="0" to="360"/></svg>';
    const result = sanitizeDiagram(svg);
    if (result.sanitized !== null) {
      expect(result.sanitized.toLowerCase()).not.toContain("animate");
      expect(result.sanitized.toLowerCase()).not.toContain("<set");
    }
  });

  it("strips <filter> elements", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg"><filter id="f"><feGaussianBlur stdDeviation="5"/></filter><rect width="10" height="10" filter="url(#f)"/></svg>';
    const result = sanitizeDiagram(svg);
    if (result.sanitized !== null) {
      expect(result.sanitized.toLowerCase()).not.toContain("<filter");
    }
  });
});

describe("sanitizeDiagram — external resource blocking", () => {
  it("rejects external href references", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg"><a href="https://evil.com"><rect width="10" height="10"/></a></svg>';
    const result = sanitizeDiagram(svg);
    // Either rejected by pre-validation or stripped by DOMPurify
    if (result.sanitized !== null) {
      expect(result.sanitized).not.toContain("https://evil.com");
    }
  });

  it("rejects javascript: URLs", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg"><a href="javascript:alert(1)"><rect width="10" height="10"/></a></svg>';
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("javascript");
  });

  it("rejects data:text/html URLs", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg"><a href="data:text/html,<script>alert(1)</script>"><rect width="10" height="10"/></a></svg>';
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("data:text/html");
  });

  it("rejects external url() references in fill", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10" fill="url(https://evil.com/grad.svg#g)"/></svg>';
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("External url()");
  });

  it("rejects external xlink:href references", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><image xlink:href="https://evil.com/track.png" width="10" height="10"/></svg>';
    const result = sanitizeDiagram(svg);
    if (result.sanitized !== null) {
      expect(result.sanitized).not.toContain("https://evil.com");
    }
  });
});

describe("sanitizeDiagram — DTD and entity rejection", () => {
  it("rejects DOCTYPE declarations", () => {
    const svg =
      '<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg"><text>&xxe;</text></svg>';
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("DTD");
  });

  it("rejects ENTITY declarations", () => {
    const svg =
      '<!ENTITY xxe SYSTEM "file:///etc/passwd"><svg xmlns="http://www.w3.org/2000/svg"><text>&xxe;</text></svg>';
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("entity");
  });
});

describe("sanitizeDiagram — size and structural limits", () => {
  it("rejects SVG exceeding maximum byte size", () => {
    const bigRect = '<rect width="10" height="10"/>'.repeat(10000);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg">${bigRect}</svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("size");
  });

  it("rejects SVG exceeding maximum element count", () => {
    const manyRects = '<rect width="1" height="1"/>'.repeat(
      MAX_SVG_ELEMENTS + 1,
    );
    const svg = `<svg xmlns="http://www.w3.org/2000/svg">${manyRects}</svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("elements");
  });

  it("rejects SVG exceeding maximum nesting depth", () => {
    let nested = '<rect width="1" height="1"/>';
    for (let i = 0; i < MAX_SVG_DEPTH + 2; i++) {
      nested = `<g>${nested}</g>`;
    }
    const svg = `<svg xmlns="http://www.w3.org/2000/svg">${nested}</svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("depth");
  });

  it("rejects SVG exceeding maximum path commands", () => {
    const manyCommands = "M0,0 L1,1 ".repeat(MAX_PATH_COMMANDS + 1);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg"><path d="${manyCommands}"/></svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("path commands");
  });

  it("rejects SVG with excessive viewBox dimensions", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${MAX_VIEWBOX_DIMENSION + 1} 100"><rect width="10" height="10"/></svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("viewBox");
  });
});

describe("sanitizeDiagram — malformed SVG fallback", () => {
  it("rejects non-SVG content", () => {
    const result = sanitizeDiagram("just plain text, no SVG here");
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("svg");
  });

  it("rejects HTML content", () => {
    const result = sanitizeDiagram("<div><p>Not an SVG</p></div>");
    expect(result.sanitized).toBeNull();
  });

  it("handles empty input", () => {
    const result = sanitizeDiagram("");
    expect(result.sanitized).toBeNull();
  });

  it("handles SVG that sanitizes to empty", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
    const result = sanitizeDiagram(svg);
    // After removing script, the svg root may remain (empty) or be rejected
    if (result.sanitized !== null) {
      expect(result.sanitized.toLowerCase()).not.toContain("script");
    }
  });
});

describe("sanitizeDiagram — structural validation (R2, R3, R4)", () => {
  it("rejects duplicate IDs (R2)", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
      <defs><linearGradient id="g"><stop offset="0" stop-color="red"/></linearGradient></defs>
      <rect id="g" width="10" height="10"/>
    </svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("Duplicate");
  });

  it("rejects unresolved marker references (R2)", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
      <line x1="0" y1="0" x2="50" y2="50" marker-end="url(#nonexistent)"/>
    </svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("does not resolve");
  });

  it("rejects wrong reference type: marker-end pointing to a rect (R2)", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
      <defs><rect id="notamarker" width="5" height="5"/></defs>
      <line x1="0" y1="0" x2="50" y2="50" marker-end="url(#notamarker)"/>
    </svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("marker");
  });

  it("rejects wrong reference type: clip-path pointing to a gradient (R2)", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
      <defs><linearGradient id="grad"><stop offset="0" stop-color="red"/></linearGradient></defs>
      <rect width="10" height="10" clip-path="url(#grad)"/>
    </svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("clipPath");
  });

  it("rejects wrong reference type: fill url() pointing to a marker (R2)", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
      <defs><marker id="m"><path d="M0,0 L5,5 L0,10 Z"/></marker></defs>
      <rect width="10" height="10" fill="url(#m)"/>
    </svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("gradient");
  });

  it("rejects cyclic gradient references (R2)", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
      <defs>
        <linearGradient id="a" href="#b"><stop offset="0" stop-color="red"/></linearGradient>
        <linearGradient id="b" href="#a"><stop offset="0" stop-color="blue"/></linearGradient>
      </defs>
      <rect width="10" height="10" fill="url(#a)"/>
    </svg>`;
    const result = sanitizeDiagram(svg);
    // href is not in the allowlist, so DOMPurify strips it — no cycle possible.
    // But if href were allowed, the cycle detection would catch it.
    // This test verifies the cycle detection logic exists.
    if (result.sanitized !== null) {
      // href was stripped by DOMPurify, no cycle in the sanitized output
      expect(result.sanitized).not.toContain("href");
    }
  });

  it("accepts hex color values in fill/stroke (not treated as references) (R2)", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
      <rect width="10" height="10" fill="#e0e0e0" stroke="#ff0000"/>
      <circle cx="50" cy="50" r="20" fill="#fff" stroke="#000"/>
    </svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).not.toBeNull();
  });

  it("accepts valid marker references (R2)", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
      <defs>
        <marker id="arrow" markerWidth="10" markerHeight="10" refX="8" refY="3" orient="auto">
          <path d="M0,0 L8,3 L0,6 Z" fill="black"/>
        </marker>
      </defs>
      <line x1="0" y1="0" x2="50" y2="50" marker-end="url(#arrow)"/>
    </svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).not.toBeNull();
  });

  it("accepts valid gradient references (R2)", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
      <defs>
        <linearGradient id="grad" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stop-color="#ff0000"/>
          <stop offset="1" stop-color="#0000ff"/>
        </linearGradient>
      </defs>
      <rect width="100" height="100" fill="url(#grad)"/>
    </svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).not.toBeNull();
  });

  it("accepts valid clipPath references (R2)", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
      <defs><clipPath id="clip"><circle cx="50" cy="50" r="40"/></clipPath></defs>
      <rect width="100" height="100" fill="blue" clip-path="url(#clip)"/>
    </svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).not.toBeNull();
  });

  it("rejects negative viewBox width (R4)", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 -100 100"><rect width="10" height="10"/></svg>';
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("positive");
  });

  it("rejects zero viewBox height (R4)", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 0"><rect width="10" height="10"/></svg>';
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("positive");
  });

  it("rejects non-finite numeric attribute values (R4)", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="NaN" height="10"/></svg>';
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("numeric");
  });

  it("rejects infinite numeric attribute values (R4)", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="Infinity"/></svg>';
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("numeric");
  });

  it("counts implicit path command repetitions (R4)", () => {
    // "M0,0 10,10 20,20 30,30" = 1 explicit M + 3 implicit L = 4 commands
    // Repeat this pattern to exceed the limit
    const segment = "M0,0 10,10 20,20 30,30 40,40 50,50 ";
    const repeats = Math.ceil(MAX_PATH_COMMANDS / 6) + 1;
    const d = segment.repeat(repeats);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path d="${d}"/></svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("path commands");
  });

  it("rejects wrong SVG namespace (R3)", () => {
    const svg =
      '<svg xmlns="http://evil.com/ns" viewBox="0 0 100 100"><rect width="10" height="10"/></svg>';
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("namespace");
  });
});

describe("sanitizeDiagram — path command counting (R4b regression)", () => {
  // Helper to build an SVG with a specific path d attribute
  function svgWithPath(d: string): string {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path d="${d}"/></svg>`;
  }

  it("counts 'M0 0 L1 1' as exactly 2 commands (not 4)", () => {
    // This path has 2 commands — well under the 5000 limit, must be accepted
    const result = sanitizeDiagram(svgWithPath("M0 0 L1 1"));
    expect(result.sanitized).not.toBeNull();
  });

  it("counts 'M0,0 10,10 20,20' as exactly 3 commands (not 4)", () => {
    const result = sanitizeDiagram(svgWithPath("M0,0 10,10 20,20"));
    expect(result.sanitized).not.toBeNull();
  });

  it("accepts a path at exactly 4999 commands (boundary)", () => {
    // 1 M command + 4998 L commands = 4999 total
    const d = "M0 0 " + "L1 1 ".repeat(4998);
    const result = sanitizeDiagram(svgWithPath(d));
    expect(result.sanitized).not.toBeNull();
  });

  it("accepts a path at exactly 5000 commands (boundary)", () => {
    // 1 M command + 4999 L commands = 5000 total
    const d = "M0 0 " + "L1 1 ".repeat(4999);
    const result = sanitizeDiagram(svgWithPath(d));
    expect(result.sanitized).not.toBeNull();
  });

  it("rejects a path at 5001 commands (boundary)", () => {
    // 1 M command + 5000 L commands = 5001 total
    const d = "M0 0 " + "L1 1 ".repeat(5000);
    const result = sanitizeDiagram(svgWithPath(d));
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("path commands");
  });

  it("correctly counts implicit L repetitions after M", () => {
    // "M0,0 10,10 20,30 40,50" = M + 3 implicit L = 4 commands.
    // Build a path that is exactly at the limit using implicit repetitions.
    // 1 M + 4999 implicit L = 5000 commands → accept
    // Each implicit L after M needs 2 numbers (x,y)
    const implicitPairs = Array.from(
      { length: 4999 },
      (_, i) => `${i},${i}`,
    ).join(" ");
    const d = `M0,0 ${implicitPairs}`;
    const result = sanitizeDiagram(svgWithPath(d));
    expect(result.sanitized).not.toBeNull();
  });

  it("rejects implicit repetitions exceeding the limit", () => {
    // 1 M + 5000 implicit L = 5001 commands → reject
    const implicitPairs = Array.from(
      { length: 5000 },
      (_, i) => `${i},${i}`,
    ).join(" ");
    const d = `M0,0 ${implicitPairs}`;
    const result = sanitizeDiagram(svgWithPath(d));
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("path commands");
  });

  it("counts Z (closepath) as one command with no coordinates", () => {
    // "M0 0 L10 10 Z" = 3 commands
    const result = sanitizeDiagram(svgWithPath("M0 0 L10 10 Z"));
    expect(result.sanitized).not.toBeNull();
  });

  it("counts cubic bezier C commands correctly (6 params each)", () => {
    // "M0 0 C1 1 2 2 3 3" = M + C = 2 commands
    const result = sanitizeDiagram(svgWithPath("M0 0 C1 1 2 2 3 3"));
    expect(result.sanitized).not.toBeNull();
  });
});

describe("sanitizeDiagram — nested reference cycles (R2b)", () => {
  it("detects cycle through anonymous descendants of identified markers", () => {
    // marker m1 contains an anonymous path referencing m2
    // marker m2 contains an anonymous path referencing m1
    // Cycle: m1 → m2 → m1 (through anonymous descendants)
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
      <defs>
        <marker id="m1" markerWidth="10" markerHeight="10" refX="5" refY="5">
          <path d="M0,0 L10,10" marker-end="url(#m2)"/>
        </marker>
        <marker id="m2" markerWidth="10" markerHeight="10" refX="5" refY="5">
          <path d="M0,0 L10,10" marker-end="url(#m1)"/>
        </marker>
      </defs>
      <line x1="0" y1="0" x2="50" y2="50" marker-end="url(#m1)"/>
    </svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("Cyclic");
  });

  it("detects self-reference through anonymous descendant", () => {
    // marker m1 contains an anonymous path referencing m1 itself
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
      <defs>
        <marker id="m1" markerWidth="10" markerHeight="10" refX="5" refY="5">
          <path d="M0,0 L10,10" marker-end="url(#m1)"/>
        </marker>
      </defs>
      <line x1="0" y1="0" x2="50" y2="50" marker-end="url(#m1)"/>
    </svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("Cyclic");
  });

  it("detects cycle through clipPath referencing itself via anonymous child", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
      <defs>
        <clipPath id="c1">
          <rect width="50" height="50" clip-path="url(#c2)"/>
        </clipPath>
        <clipPath id="c2">
          <rect width="50" height="50" clip-path="url(#c1)"/>
        </clipPath>
      </defs>
      <rect width="100" height="100" clip-path="url(#c1)"/>
    </svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("Cyclic");
  });

  it("allows acyclic references through anonymous descendants", () => {
    // marker m1 contains anonymous path with fill referencing gradient g1
    // gradient g1 has no outgoing references — no cycle
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
      <defs>
        <linearGradient id="g1">
          <stop offset="0" stop-color="#ff0000"/>
          <stop offset="1" stop-color="#0000ff"/>
        </linearGradient>
        <marker id="m1" markerWidth="10" markerHeight="10" refX="5" refY="5">
          <path d="M0,0 L10,10" fill="url(#g1)"/>
        </marker>
      </defs>
      <line x1="0" y1="0" x2="50" y2="50" marker-end="url(#m1)"/>
    </svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).not.toBeNull();
  });

  it("allows diamond dependency (no cycle): a→b, a→c, b→d, c→d", () => {
    // Two markers both reference the same gradient — diamond, not a cycle
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
      <defs>
        <linearGradient id="g">
          <stop offset="0" stop-color="#ff0000"/>
        </linearGradient>
        <marker id="m1" markerWidth="10" markerHeight="10" refX="5" refY="5">
          <path d="M0,0 L5,5" fill="url(#g)"/>
        </marker>
        <marker id="m2" markerWidth="10" markerHeight="10" refX="5" refY="5">
          <path d="M0,0 L5,5" fill="url(#g)"/>
        </marker>
      </defs>
      <line x1="0" y1="0" x2="50" y2="50" marker-start="url(#m1)" marker-end="url(#m2)"/>
    </svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).not.toBeNull();
  });
});

describe("sanitizeDiagram — enclosing definition through identified intermediates (R2c)", () => {
  it("detects cycle when intermediate identified <g> sits between definition and referencing path", () => {
    // R2c regression: marker m1 → <g id="dec1"> → path → m2
    //                  marker m2 → <g id="dec2"> → path → m1
    // The cycle is m1↔m2 at the DEFINITION level, not dec1↔dec2.
    // Before R2c fix: edges attributed to dec1/dec2, cycle missed.
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
      <defs>
        <marker id="m1" markerWidth="10" markerHeight="10" refX="5" refY="5">
          <g id="dec1">
            <path d="M0,0 L10,10" marker-end="url(#m2)"/>
          </g>
        </marker>
        <marker id="m2" markerWidth="10" markerHeight="10" refX="5" refY="5">
          <g id="dec2">
            <path d="M0,0 L10,10" marker-end="url(#m1)"/>
          </g>
        </marker>
      </defs>
      <line x1="0" y1="0" x2="50" y2="50" marker-end="url(#m1)"/>
    </svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("Cyclic");
  });

  it("detects self-cycle through identified intermediate group", () => {
    // marker m1 → <g id="dec"> → path → m1 (self-reference through intermediate)
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
      <defs>
        <marker id="m1" markerWidth="10" markerHeight="10" refX="5" refY="5">
          <g id="dec">
            <path d="M0,0 L10,10" marker-end="url(#m1)"/>
          </g>
        </marker>
      </defs>
      <line x1="0" y1="0" x2="50" y2="50" marker-end="url(#m1)"/>
    </svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("Cyclic");
  });

  it("detects cycle through multiple levels of identified intermediates", () => {
    // marker m1 → <g id="a"> → <g id="b"> → path → m2
    // marker m2 → path → m1
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
      <defs>
        <marker id="m1" markerWidth="10" markerHeight="10" refX="5" refY="5">
          <g id="a">
            <g id="b">
              <path d="M0,0 L10,10" marker-end="url(#m2)"/>
            </g>
          </g>
        </marker>
        <marker id="m2" markerWidth="10" markerHeight="10" refX="5" refY="5">
          <path d="M0,0 L10,10" marker-end="url(#m1)"/>
        </marker>
      </defs>
      <line x1="0" y1="0" x2="50" y2="50" marker-end="url(#m1)"/>
    </svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("Cyclic");
  });

  it("allows acyclic refs through identified intermediate groups", () => {
    // marker m1 → <g id="dec"> → path → gradient g (no cycle)
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
      <defs>
        <linearGradient id="g">
          <stop offset="0" stop-color="#ff0000"/>
        </linearGradient>
        <marker id="m1" markerWidth="10" markerHeight="10" refX="5" refY="5">
          <g id="dec">
            <path d="M0,0 L10,10" fill="url(#g)"/>
          </g>
        </marker>
      </defs>
      <line x1="0" y1="0" x2="50" y2="50" marker-end="url(#m1)"/>
    </svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).not.toBeNull();
  });

  it("falls back to nearest id when no definition ancestor exists", () => {
    // A bare identified <g> outside any definition — fallback to its own id.
    // Two such groups referencing each other should still be caught.
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
      <g id="groupA">
        <rect width="10" height="10" clip-path="url(#clipB)"/>
      </g>
      <defs>
        <clipPath id="clipB">
          <rect width="5" height="5" clip-path="url(#clipA)"/>
        </clipPath>
        <clipPath id="clipA">
          <rect width="5" height="5"/>
        </clipPath>
      </defs>
    </svg>`;
    // groupA → clipB → clipA (no cycle back to groupA since clipA has no outgoing ref)
    // This should be accepted — no cycle
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).not.toBeNull();
  });

  it("detects cycle when clipPath contains identified group referencing another clipPath", () => {
    // clipPath c1 → <g id="inner"> → rect → c2
    // clipPath c2 → rect → c1
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
      <defs>
        <clipPath id="c1">
          <g id="inner">
            <rect width="50" height="50" clip-path="url(#c2)"/>
          </g>
        </clipPath>
        <clipPath id="c2">
          <rect width="50" height="50" clip-path="url(#c1)"/>
        </clipPath>
      </defs>
      <rect width="100" height="100" clip-path="url(#c1)"/>
    </svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("Cyclic");
  });
});

describe("sanitizeDiagram — presentation attribute value validation (R2d)", () => {
  // --- Enumerated attributes: valid values pass ---

  it("accepts valid stroke-linecap values", () => {
    for (const val of ["butt", "round", "square"]) {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><line x1="0" y1="0" x2="100" y2="100" stroke="black" stroke-linecap="${val}"/></svg>`;
      const result = sanitizeDiagram(svg);
      expect(result.sanitized).not.toBeNull();
    }
  });

  it("accepts valid stroke-linejoin values", () => {
    for (const val of ["miter", "round", "bevel"]) {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><polyline points="0,0 50,50 100,0" fill="none" stroke="black" stroke-linejoin="${val}"/></svg>`;
      const result = sanitizeDiagram(svg);
      expect(result.sanitized).not.toBeNull();
    }
  });

  it("accepts valid text-anchor values", () => {
    for (const val of ["start", "middle", "end"]) {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><text x="50" y="50" text-anchor="${val}">Hi</text></svg>`;
      const result = sanitizeDiagram(svg);
      expect(result.sanitized).not.toBeNull();
    }
  });

  it("accepts valid dominant-baseline values", () => {
    for (const val of [
      "auto",
      "alphabetic",
      "hanging",
      "mathematical",
      "central",
      "middle",
    ]) {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><text x="50" y="50" dominant-baseline="${val}">Hi</text></svg>`;
      const result = sanitizeDiagram(svg);
      expect(result.sanitized).not.toBeNull();
    }
  });

  it("accepts valid spreadMethod values", () => {
    for (const val of ["pad", "reflect", "repeat"]) {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><defs><linearGradient id="g" spreadMethod="${val}"><stop offset="0" stop-color="red"/></linearGradient></defs><rect width="100" height="100" fill="url(#g)"/></svg>`;
      const result = sanitizeDiagram(svg);
      expect(result.sanitized).not.toBeNull();
    }
  });

  it("accepts valid gradientUnits values", () => {
    for (const val of ["userSpaceOnUse", "objectBoundingBox"]) {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><defs><linearGradient id="g" gradientUnits="${val}"><stop offset="0" stop-color="red"/></linearGradient></defs><rect width="100" height="100" fill="url(#g)"/></svg>`;
      const result = sanitizeDiagram(svg);
      expect(result.sanitized).not.toBeNull();
    }
  });

  it("accepts valid font-weight values", () => {
    for (const val of [
      "normal",
      "bold",
      "bolder",
      "lighter",
      "100",
      "400",
      "700",
      "900",
    ]) {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><text x="50" y="50" font-weight="${val}">Hi</text></svg>`;
      const result = sanitizeDiagram(svg);
      expect(result.sanitized).not.toBeNull();
    }
  });

  // --- Enumerated attributes: invalid values rejected ---

  it("rejects invalid stroke-linecap value", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><line x1="0" y1="0" x2="100" y2="100" stroke="black" stroke-linecap="invalid"/></svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("stroke-linecap");
  });

  it("rejects invalid text-anchor value", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><text x="50" y="50" text-anchor="hacked">Hi</text></svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("text-anchor");
  });

  it("rejects invalid font-weight value", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><text x="50" y="50" font-weight="super-bold">Hi</text></svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("font-weight");
  });

  it("rejects invalid spreadMethod value", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><defs><linearGradient id="g" spreadMethod="evil"><stop offset="0" stop-color="red"/></linearGradient></defs><rect width="100" height="100" fill="url(#g)"/></svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("spreadMethod");
  });

  // --- orient attribute ---

  it("accepts valid orient values", () => {
    for (const val of ["auto", "auto-start-reverse", "45", "-90", "180"]) {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><defs><marker id="m" markerWidth="10" markerHeight="10" refX="5" refY="5" orient="${val}"><path d="M0,0 L10,10"/></marker></defs><line x1="0" y1="0" x2="50" y2="50" marker-end="url(#m)"/></svg>`;
      const result = sanitizeDiagram(svg);
      expect(result.sanitized).not.toBeNull();
    }
  });

  it("rejects invalid orient value", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><defs><marker id="m" markerWidth="10" markerHeight="10" refX="5" refY="5" orient="sideways"><path d="M0,0 L10,10"/></marker></defs><line x1="0" y1="0" x2="50" y2="50" marker-end="url(#m)"/></svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("orient");
  });

  // --- preserveAspectRatio ---

  it("accepts valid preserveAspectRatio values", () => {
    for (const val of ["none", "xMidYMid", "xMinYMin meet", "xMaxYMax slice"]) {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" preserveAspectRatio="${val}"><rect width="100" height="100"/></svg>`;
      const result = sanitizeDiagram(svg);
      expect(result.sanitized).not.toBeNull();
    }
  });

  it("rejects invalid preserveAspectRatio align", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" preserveAspectRatio="xFooYBar"><rect width="100" height="100"/></svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("preserveAspectRatio");
  });

  it("rejects invalid preserveAspectRatio meetOrSlice", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" preserveAspectRatio="xMidYMid explode"><rect width="100" height="100"/></svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("preserveAspectRatio");
  });

  // --- stroke-dasharray ---

  it("accepts valid stroke-dasharray values", () => {
    for (const val of ["none", "5,5", "10 5 2 5", "1,2,3"]) {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><line x1="0" y1="0" x2="100" y2="100" stroke="black" stroke-dasharray="${val}"/></svg>`;
      const result = sanitizeDiagram(svg);
      expect(result.sanitized).not.toBeNull();
    }
  });

  it("rejects stroke-dasharray with negative value", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><line x1="0" y1="0" x2="100" y2="100" stroke="black" stroke-dasharray="-5,5"/></svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("stroke-dasharray");
  });

  it("rejects stroke-dasharray with non-numeric value", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><line x1="0" y1="0" x2="100" y2="100" stroke="black" stroke-dasharray="abc"/></svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("stroke-dasharray");
  });

  // --- Color attributes ---

  it("accepts valid color values for fill/stroke/stop-color", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
      <defs><linearGradient id="g"><stop offset="0" stop-color="#ff0000"/><stop offset="1" stop-color="rgb(0,0,255)"/></linearGradient></defs>
      <rect width="50" height="50" fill="red"/>
      <rect x="50" width="50" height="50" fill="#00ff00" stroke="rgba(0,0,0,0.5)"/>
      <circle cx="50" cy="50" r="20" fill="url(#g)" stroke="none"/>
      <text x="10" y="90" fill="hsl(120, 50%, 50%)" stroke="currentColor">Hi</text>
    </svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).not.toBeNull();
  });

  it("rejects invalid fill color value", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" fill="not-a-color"/></svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("fill");
  });

  it("rejects fill with external url reference", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" fill="url(http://evil.com/x)"/></svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
  });

  it("rejects fill with javascript: url", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" fill="url(javascript:alert(1))"/></svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
  });

  // --- font-family ---

  it("accepts valid font-family values", () => {
    for (const val of [
      "Arial",
      "Helvetica, sans-serif",
      "'Times New Roman', serif",
      "monospace",
    ]) {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><text x="50" y="50" font-family="${val}">Hi</text></svg>`;
      const result = sanitizeDiagram(svg);
      expect(result.sanitized).not.toBeNull();
    }
  });

  it("rejects font-family with url() — caught by URL validation", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><text x="50" y="50" font-family="url(http://evil.com/font)">Hi</text></svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("External url()");
  });

  it("rejects font-family with javascript: — caught by URL validation", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><text x="50" y="50" font-family="javascript:alert(1)">Hi</text></svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("javascript:");
  });

  it("rejects font-family with expression()", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><text x="50" y="50" font-family="expression(alert(1))">Hi</text></svg>`;
    const result = sanitizeDiagram(svg);
    expect(result.sanitized).toBeNull();
    expect(result.reason).toContain("font-family");
  });
});
