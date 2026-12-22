# ADR 0009: Sanitized SVG diagrams in agent answers (P2.0, issues #76/#88)

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

Issue #76 reported that when a learner asks for a schema/diagram, the agent
falls back to ASCII art inside a code fence, displayed as raw monospace text.
For learning (fluid mechanics, circuit schemas, graphs, geometry), the absence
of real diagrams is a pedagogical blocker. Issue #88 (child of #76, ready-for-agent)
specifies the chosen approach: a **wide sanitized SVG** profile using DOMPurify
pinned to a verified version, rendered by a component separate from the
scientific reader.

The hard constraint (AGENTS.md, docs/mvp-spec.md): model output must **never**
execute arbitrary HTML/JS. KaTeX stays `trust: false`. Any diagram solution must
go through sanitized/controlled rendering, never raw markup injection.

## Decision

**Format.** The model emits a fenced code block with the `svg` language tag:

    ```svg
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 450">...</svg>
    ```

**Rendering isolation.** The sanitized SVG is rendered via an **`<img>` element
with a Blob URL** (`image/svg+xml`), NOT via inline `dangerouslySetInnerHTML`.
In the image context, browsers disable JavaScript execution and external
resource loading for SVG documents — this provides a second layer of protection
beyond sanitization. Additional benefits: CSS isolation from the host page,
no ID collisions between multiple diagrams, and support for internal fragment
references (markers, gradients). Blob URLs are revoked on component unmount.

**Sanitizer.** DOMPurify pinned at **3.5.2** with a custom SVG profile.
Note: DOMPurify's `USE_PROFILES` takes precedence over `ALLOWED_TAGS`, so
we use explicit `ALLOWED_TAGS`/`ALLOWED_ATTR` without profiles, plus
independent post-sanitization validation.

### Allowed elements

`svg`, `g`, `defs`, `path`, `line`, `polyline`, `polygon`, `rect`, `circle`,
`ellipse`, `text`, `tspan`, `title`, `desc`, `marker`, `linearGradient`,
`radialGradient`, `stop`, `clipPath`

### Allowed attributes

Geometry: `x`, `y`, `x1`, `y1`, `x2`, `y2`, `cx`, `cy`, `r`, `rx`, `ry`,
`width`, `height`, `d`, `points`, `transform`, `viewBox`, `preserveAspectRatio`

Paint: `fill`, `stroke`, `stroke-width`, `stroke-dasharray`, `stroke-linecap`,
`stroke-linejoin`, `opacity`, `fill-opacity`, `stroke-opacity`, `offset`,
`stop-color`, `stop-opacity`

Text: `font-family`, `font-size`, `font-weight`, `text-anchor`,
`dominant-baseline`

Markers/gradients: `marker-start`, `marker-mid`, `marker-end`, `markerWidth`,
`markerHeight`, `refX`, `refY`, `orient`, `gradientUnits`, `gradientTransform`,
`spreadMethod`, `fx`, `fy`, `fr`

Structural: `xmlns`, `id`, `class`, `clip-path`

### Forbidden (always stripped)

`<script>`, all `on*` event handlers, `<foreignObject>`, `<iframe>`, `<image>`,
`<use>`, `<style>`, `<animate>`, `<set>`, `<animateTransform>`, `<filter>`,
external `href`/`xlink:href` references, `javascript:` URLs, `data:text/html`
URLs, `url()` references to external resources, `style` attribute (no CSS).

### URL policy

`href` and `xlink:href` are only allowed when they start with `#` (internal
fragment references for markers/gradients/clips). `url()` function values in
`fill`/`stroke`/`clip-path` are only allowed as `url(#...)` internal references.
All other URL values are stripped. Validated both before and after DOMPurify.

### Limits (V1)

| Parameter | Limit |
|---|---|
| SVG source size | 64 KiB (UTF-8 bytes) |
| Element count | 500 |
| DOM nesting depth | 16 |
| Diagrams per answer | 3 |
| Cumulative path commands | 5,000 |
| viewBox absolute dimensions | 10,000 units |

Size checks run **before** parsing. DTD and XML entity declarations are
rejected outright. Exceeding any limit produces the fallback.

**Rendering component.** `AnswerDiagram.tsx` — separate from the scientific
reader renderers per CODING_STANDARDS.md. Creates a Blob URL from the
sanitized SVG string, renders an `<img>` with `alt` text extracted from the
SVG's `<title>`/`<desc>` elements, and revokes the Blob URL on unmount.
Falls back to a readable `<pre>` block when the SVG is malformed, exceeds
limits, or sanitization removes the root `<svg>` element.

**File structure.**

| File | Responsibility |
|---|---|
| `svgPolicy.ts` | Allowed elements, attributes, limits |
| `sanitizeDiagram.ts` | DTD rejection, DOMPurify sanitization, structural validation |
| `AnswerDiagram.tsx` | `<img>`+Blob rendering, accessibility, fallback, cleanup |
| `DocumentView.tsx` | Dispatch `svg` fence blocks to `AnswerDiagram` |

**AnswerRenderer integration.** The block parser captures the fence language
tag. A fence tagged `svg` produces an `svg-diagram` block rendered by
`AnswerDiagram`. All other fence languages render as before (monospace
`<pre>`). The scientific reader's `BlockView` is unchanged. Maximum 3 SVG
diagrams per answer; additional ones fall back to `<pre>`.

**Output contract.** The invariant agent instructions and all learner-facing
SKILL.md files are updated to:

- Allow `svg` fenced code blocks for diagrams
- Encourage proactive SVG generation when a diagram conveys spatial,
  temporal, causal, mechanical or comparative structure that text alone
  makes hard to grasp
- Discourage decorative or systematic SVG when text suffices
- Provide design guidance: viewBox ~800×450, white background, high-contrast
  strokes, readable labels (22–26 units), no color-only distinctions,
  concise `<title>` and `<desc>`
- Continue to forbid raw HTML, Mermaid, external resources, and active content

**Copy behavior (#86).** The `extractDisplayedText` function treats the
diagram container as a block boundary; the SVG's `<title>`/`<desc>` text
is included in the copied text, but no SVG markup is copied.

## Consequences

- DOMPurify 3.5.2 becomes a pinned dependency of `@lemma/web`.
- The `AnswerRenderer` block parser gains fence-language awareness; existing
  code-fence behavior is unchanged for non-`svg` languages.
- The instruction contract fingerprint changes (invariant text + skill
  content), so runs admitted before this change fail closed on the
  fingerprint mismatch — this is the intended fail-closed behavior.
- No changes to the scientific reader, KaTeX configuration, or JSON
  schema-defined tasks. No database migration, no new service.

## Verification

- Security tests: malicious SVG payloads (`<script>`, `onload=`,
  `<foreignObject>`, `href="javascript:..."`, external resources,
  `data:text/html`, CSS `url()` external, DTD/entities) are neutralized.
- Rendering tests: a representative SVG (shapes, paths, arrows/markers,
  dashed lines, text, colors, gradients, clipPath) renders responsively
  via `<img>`+Blob without horizontal overflow; Blob URLs are revoked on
  unmount; malformed SVG produces a readable fallback.
- Contract tests: the updated invariant instructions and skills allow `svg`
  fences and maintain all existing prohibitions.
- Full unit/integration suites, lint, typecheck, formatting and EOL checks
  pass on the final HEAD.
