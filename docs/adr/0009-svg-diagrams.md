# ADR 0009: Sanitized SVG diagrams in agent answers (P2.0, issues #76/#88)

- **Status:** Accepted (remediation R1–R8 applied)
- **Date:** 2026-12-22
- **Remediation:** 2026-12-22 (PR #92 review findings R1–R8)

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

`href` and `xlink:href` are **not** in the allowed attribute list — DOMPurify
strips them entirely. The only reference mechanism is `url(#id)` in `fill`,
`stroke`, `marker-start`, `marker-mid`, `marker-end`, and `clip-path`.
All `url()` values must be internal (`url(#...)`). External URLs, `javascript:`,
and `data:text/html` are rejected before and after DOMPurify. Structural
validation ensures every `url(#id)` resolves to an element of the correct type
(marker → `<marker>`, gradient → `<linearGradient>`/`<radialGradient>`,
clip → `<clipPath>`), IDs are unique, and no reference cycles exist.

### Limits (V1)

| Parameter                   | Limit                |
| --------------------------- | -------------------- |
| SVG source size             | 64 KiB (UTF-8 bytes) |
| Element count               | 500                  |
| DOM nesting depth           | 16                   |
| Diagrams per answer         | 3                    |
| Cumulative path commands    | 5,000                |
| viewBox absolute dimensions | 10,000 units         |

Size checks run **before** parsing. DTD and XML entity declarations are
rejected outright. Exceeding any limit produces the fallback.

**Rendering component.** `AnswerDiagram.tsx` — separate from the scientific
reader renderers per CODING_STANDARDS.md. Creates a Blob URL from the
sanitized SVG string, renders an `<img>` with `alt` text extracted from the
SVG's `<title>`/`<desc>` elements, and revokes the Blob URL on unmount.
A complete SVG falls back to a readable `<pre>` block when it exceeds limits,
is rejected by sanitization, or loses the root `<svg>` element. Incomplete
output is never repaired, partially drawn, or shown as XML: an unclosed `svg`
fence, malformed XML, or path data ending mid-command instead renders an
accessible, localized diagram-incomplete placeholder. XML is checked before
DOMPurify so its parser cannot normalize an unclosed element into a drawable
diagram.

**File structure.**

| File                 | Responsibility                                               |
| -------------------- | ------------------------------------------------------------ |
| `svgPolicy.ts`       | Allowed elements, attributes, limits                         |
| `sanitizeDiagram.ts` | DTD rejection, DOMPurify sanitization, structural validation |
| `AnswerDiagram.tsx`  | `<img>`+Blob rendering, accessibility, fallback, cleanup     |
| `DocumentView.tsx`   | Dispatch `svg` fence blocks to `AnswerDiagram`               |

**AnswerRenderer integration.** The block parser captures the fence language
tag. A fence tagged `svg` produces an `svg-diagram` block rendered by
`AnswerDiagram`; an unclosed SVG fence becomes an incomplete-diagram placeholder
and its remaining source is not parsed as Markdown or math. All other fence
languages render as before (monospace `<pre>`), including the existing
unclosed-code-fence contract. The scientific reader's `BlockView` is unchanged.
Maximum 3 SVG diagrams per answer; additional ones fall back to `<pre>`.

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
is included in the copied text, but no SVG markup is copied. Incomplete
diagrams copy only their accessible placeholder, never their XML source.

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
  unmount; incomplete SVG produces an accessible placeholder without source
  markup, and ordinary unclosed code fences remain unchanged.
- Contract tests: the updated invariant instructions and skills allow `svg`
  fences and maintain all existing prohibitions.
- Full unit/integration suites, lint, typecheck, formatting and EOL checks
  pass on the final HEAD.

---

## Remediation Ledger (R1–R8, PR #92 review)

### R1 — Blob URL lifecycle under StrictMode (High)

**Finding:** Blob URL created in `useMemo` (during render) — React StrictMode
double-invokes render, creating orphaned URLs and risking premature revocation.

**Fix:** Blob URL creation and revocation moved into the SAME `useEffect`.
Each effect run creates a fresh URL; cleanup revokes exactly that URL.
`useMemo` is used only for the pure sanitization computation. Tests use
`act()` (React 19) which flushes effects. StrictMode simulation test verifies
the displayed URL is never revoked while displayed.

**Evidence:** `AnswerDiagram.test.tsx` — "Blob URL lifecycle (R1)" (3 tests:
create+revoke in same effect, source change, StrictMode double-effect).

### R2 — Structural SVG reference validation (High)

**Finding:** Regex-only reference validation (`startsWith("#")`) — no unique
ID checks, no reference resolution, no type compatibility, no cycle detection.
Hex colors like `#e0e0e0` were mistaken for fragment references.

**Fix:** Post-sanitization structural validation on the parsed XML tree
(`DOMParser`):

- Unique ID enforcement (duplicate IDs rejected)
- Reference resolution: every `url(#id)` must resolve to an existing element
- Type compatibility: `marker-end` → `<marker>`, `clip-path` → `<clipPath>`,
  `fill`/`stroke` `url(#)` → `<linearGradient>`/`<radialGradient>`
- Cycle detection: DFS on the reference graph
- Hex color detection: bare `#rrggbb` in `fill`/`stroke` is a color, not a ref

**Evidence:** `sanitizeDiagram.test.ts` — "structural validation (R2, R3, R4)"
(16 tests covering duplicates, unresolved refs, wrong types, hex colors,
valid refs, cycles, viewBox, numeric attributes, implicit path commands,
namespace).

### R3 — Well-formed XML validation + decode fallback (High)

**Finding:** Only checked for `<svg>` tag presence — no XML well-formedness,
no single-root check, no namespace validation, no `onError` on `<img>`.

**Fix:**

- `DOMParser` parse with `image/svg+xml` — `parsererror` check
- Single `<svg>` root element enforcement
- Namespace validation (`http://www.w3.org/2000/svg`)
- `onError` handler on `<img>` → switches to `<pre>` fallback on decode failure
- Element count and depth measured from the parsed DOM tree (not regex)

**Evidence:** `AnswerDiagram.test.tsx` — decode failure test, wrong namespace
test; `sanitizeDiagram.test.ts` — namespace rejection test.

### R4 — Geometric limits (Medium)

**Finding:** viewBox accepted zero/negative dimensions; path command counting
missed implicit segment repetitions; no numeric attribute validation.

**Fix:**

- viewBox: width and height must be positive and finite
- Path commands: counts implicit repetitions (e.g. "M0,0 10,10 20,20" = 3 commands)
- Numeric attribute validation: all geometry attributes must have finite values
  (rejects `NaN`, `Infinity`)

**Evidence:** `sanitizeDiagram.test.ts` — negative/zero viewBox, NaN/Infinity
numeric attributes, implicit path command counting tests.

### R5 — Copy behavior (Medium)

**Finding:** Title copied twice (alt + figcaption); rejected/over-limit SVGs
in `<pre>` had their raw XML copied.

**Fix:**

- `figcaption` inside `figure.answer-diagram` is skipped during copy (alt
  already contains the title)
- Fallback `<pre>` blocks carry `data-diagram-fallback="true"` — copy replaces
  them with `[Diagram: could not be rendered]`
- Over-limit diagrams in AnswerRenderer also get `data-diagram-fallback`

**Evidence:** `TurnActions.test.tsx` — 4 R5 tests (alt once, no raw SVG from
fallback, no raw SVG from over-limit, normal code blocks preserved).
E2E: `svg-diagrams.spec.ts` — copy tests with clipboard verification.

### R6 — Contract consistency (Medium)

**Finding:** Skills said `href="#id"` is allowed but `href` is not in
`SVG_ALLOWED_ATTRS`. Invariant instructions allowed SVG blocks while
generically prohibiting "diagram syntax".

**Fix:**

- Skills: removed `href="#id"` mentions; clarified that `url(#id)` is the only
  reference mechanism; stated svg fence is the "only permitted diagram format"
- Invariant instructions: same clarification — svg fence is the only exception
  to the diagram syntax prohibition
- Contract test verifies: no `href="#` in skills, `url(#id)` documented,
  "only permitted diagram format" present in both skills and invariant

**Evidence:** `instructions.test.ts` — "aligns contract: no href in skills,
url(#id) only (R6)" test.

### R7 — Browser qualification (High)

**Finding:** Unit tests only verified DOM presence of `<img>` — not actual
browser decode, no E2E tests.

**Fix:** Created `apps/web/e2e/svg-diagrams.spec.ts` with Playwright tests:

- `img.decode()` + `naturalWidth`/`naturalHeight` > 0 verification
- Venturi diagram (markers, gradients, dashed lines) on desktop + BOOX viewports
- Invalid SVG fallback
- Malicious SVG neutralization (no dialogs, no external requests)
- Max 3 diagrams + 1 fallback
- Reload persistence with decode re-verification
- Copy behavior (clipboard read: alt once, no SVG markup, fallback placeholder)
- Network request tracking (zero external requests)
- Screenshot capture (via `LEMMA_SVG_CAPTURE_DIR` env var)

**Evidence:** `apps/web/e2e/svg-diagrams.spec.ts` — 14 E2E tests (7 scenarios
× 2 viewports). Requires running dev server + Playwright.

### R8 — Pedagogical contract tests (Medium)

**Finding:** Contract test only checked for two string presences — no
verification of pedagogical discernment.

**Fix:** Added `instructions.test.ts` tests:

- "encodes pedagogical discernment" — verifies skills contain: explicit
  request guidance, proactive generation, decorative diagram avoidance,
  grayscale/e-ink constraints, no color-only distinctions, max 3 diagrams,
  `<title>`/`<desc>` requirements
- "aligns contract" — verifies no `href="#` in skills, `url(#id)` documented,
  "only permitted diagram format" in both skills and invariant

**Evidence:** `instructions.test.ts` — 2 new R8/R6 tests (16 total passing).

---

## Remediation Ledger (R2b/R4b/R7b, PR #92 re-review)

### R4b — Path command double-counting (High)

**Finding:** `countCommandsInPathData` counted both the explicit command
letter AND its first coordinate group. "M0 0 L1 1" returned 4 instead of 2.
"M0,0 10,10 20,20" returned 4 instead of 3. A valid diagram could be rejected
at half the advertised budget.

**Fix:** Rewrote the counting algorithm with a "pending command" model:

- A command letter sets a pending command (not counted yet)
- The first coordinate group completes the pending command (count 1)
- Additional coordinate groups in the same token are implicit repetitions
  (count 1 each)
- Commands with no coordinates (Z) are counted when the next command letter
  appears or at end of input

Verified: "M0 0 L1 1" → 2, "M0,0 10,10 20,20" → 3, "M0 0"+2500×"L1 1" → 2501.

**Evidence:** `sanitizeDiagram.test.ts` — "path command counting (R4b
regression)" (9 tests including exact boundaries at 4999/5000/5001, implicit
L repetitions, Z closepath, cubic bezier).

### R2b — Reference graph incomplete for anonymous descendants (High)

**Finding:** Reference graph edges were only added when the element carrying
the reference had its own `id`. Anonymous descendants of identified
definitions (e.g. a `<path>` inside a `<marker id="m1">`) were ignored,
making cycle detection partial.

**Fix:** Added `findEnclosingDefId()` — walks up the ancestor chain to find
the nearest ancestor-or-self with an `id`. All reference graph edges are now
attributed to the enclosing identified definition via `addRefEdge()`.

**Evidence:** `sanitizeDiagram.test.ts` — "nested reference cycles (R2b)"
(5 tests: cycle through anonymous marker descendants, self-reference through
anonymous descendant, clipPath cycle, acyclic references allowed, diamond
dependency allowed).

### R7b — Playwright qualification fixes and execution (High)

**Finding:** (a) Clipboard test expected "Effet Venturi" once, but the fixture
had it in both the Markdown heading and SVG `<title>` — correct copy contains
both. (b) `trackRequests` filter only checked `127.0.0.1`, missing `localhost`
(Vite dev server binds to IPv6 localhost). (c) Copy button is CSS-hidden until
`.turn:hover` — click timed out. (d) Venturi fixture used overlapping rects
instead of a genuine converging-diverging pipe. (e) Tests were written but
never executed.

**Fix:**

- Distinct fixture strings: `HEADING_TEXT = "Le théorème de Bernoulli"` vs
  `DIAGRAM_TITLE = "Schéma de l'effet Venturi"` — clipboard asserts each
  independently
- `trackRequests` filters both `127.0.0.1` and `localhost`
- `hoverTurn()` helper hovers over `.turn` before clicking copy button
- Venturi fixture redrawn as a genuine converging-diverging pipe using
  `<path>` elements with non-overlapping labels (above/below the pipe)
- Added lazy-loading-after-scroll test
- **Actually executed**: 16/16 Playwright tests passed (27.4s) on both
  desktop (1440×1000) and BOOX (992×1225) viewports against a local Vite dev
  server. 12 screenshots captured and visually inspected.

**Evidence:** `apps/web/e2e/svg-diagrams.spec.ts` — 16 E2E tests passing.
Screenshots in `scratchpad/svg-captures/` (not committed): svg-venturi-{boox,
desktop}.png, svg-fallback-_, svg-malicious-_, svg-max-diagrams-_,
svg-reload-_, svg-lazy-load-*.

---

## Remediation Ledger (R2c/R2d, PR #92 final re-review)

### R2c — findEnclosingDefId stops at nearest arbitrary identified descendant (High)

**Finding:** `findEnclosingDefId` (added in R2b) walked up the ancestor
chain and stopped at the FIRST ancestor with any `id`. A reference inside
`<marker id="m1"><g id="dec"><path marker-end="url(#m2)"/></g></marker>`
was attributed to `"dec"` instead of `"m1"`, losing the dependency edge
for cycle detection at the definition level.

**Fix:** `findEnclosingDefId` now prefers DEFINITION elements (`marker`,
`linearGradient`, `radialGradient`, `clipPath`) over arbitrary identified
groups. It walks the full ancestor chain, returning the nearest definition
ancestor's id; falls back to the nearest non-definition id only when no
definition ancestor exists.

**Evidence:** `sanitizeDiagram.test.ts` — "enclosing definition through
identified intermediates (R2c)" (6 tests: cycle through identified
intermediate group, self-cycle through intermediate, multi-level
intermediates, acyclic through intermediates, fallback to nearest id,
clipPath cycle through identified group).

### R2d — Complete presentation attribute value validation (Medium)

**Finding:** The ADR documents which attributes are allowed, but attribute
VALUES were not validated against the SVG specification. Enumerated
attributes (e.g. `stroke-linecap="invalid"`) and malformed color values
passed through sanitization unchecked.

**Fix:** Added `validatePresentationAttributeValues()` — pre-sanitization
validation of presentation attribute values:

- Enumerated attributes validated against spec-defined keywords:
  `stroke-linecap`, `stroke-linejoin`, `text-anchor`, `dominant-baseline`,
  `spreadMethod`, `gradientUnits`, `font-weight`
- `orient`: `auto`, `auto-start-reverse`, or finite angle
- `preserveAspectRatio`: valid align keyword + optional `meet`/`slice`
- `stroke-dasharray`: `none` or non-negative finite numbers
- Color attributes (`fill`, `stroke`, `stop-color`): named colors, hex,
  `rgb()`/`rgba()`/`hsl()`/`hsla()`, `none`, `currentColor`, or internal
  `url(#...)` (external URLs already rejected by `validateInternalRefsOnly`)
- `font-family`: rejects `url()`, `expression()`, `javascript:`, `data:`

**Evidence:** `sanitizeDiagram.test.ts` — "presentation attribute value
validation (R2d)" (27 tests covering valid/invalid values for each
attribute category).
