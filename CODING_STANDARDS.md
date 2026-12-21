# LEMMA — Coding Standards

Rules enforced during code review. Implementation agents should read these
before writing code; review agents enforce them.

## Shared Renderer Components

**Do not modify shared renderer components used by the scientific reader to add
new behavior for a different surface.** The scientific reader (`DocumentView.tsx`,
`TextWithMath`, reader pagination, block geometry, ink geometry) has strict
contracts that must not change.

When adding rendering behavior for a new surface (e.g., Agent answers, RunPanel,
Ask panel), create a **separate component** for that surface. Do not add props,
flags, or conditional branches to shared components.

**Example (correct)**:
```
// Shared reader component — unchanged
TextWithMath({ text }) // original regex-based implementation

// New surface — separate component
AnswerInline({ text }) // tokenizer-based, code span support
AnswerRenderer({ text }) // block-level markdown for answers
```

**Example (incorrect)**:
```
// DON'T add enableCode prop to shared TextWithMath
TextWithMath({ text, enableCode = false }) // changes reader behavior
```

The scientific reader contract includes:
- Fixed pagination (BOOX viewport 676×962 CSS px)
- Stable block identifiers and page geometry
- Original ink preservation
- Reader layout measurement contracts

Any change to shared renderer components requires explicit maintainer approval
and full reader regression testing.

## Markdown and Math Rendering

This repo uses **custom parsers** for markdown and math rendering. Do not add
markdown parsing libraries (react-markdown, remark, marked, etc.). The constraints
require custom parsing:

- HTML in markdown must render as literal text (readable fallback), never as HTML
- Unclosed code fences must preserve all source content
- Code block content must be preserved exactly (no trailing newlines added)
- Display math (`$$...$$`, `\[...\]`) must work as atomic blocks, including
  multi-line equations
- Scientific notation (`5x10^6` → `5 × 10^6`) must be supported
- All rendering must use controlled React elements (no `dangerouslySetInnerHTML`
  for markdown, no `rehype-raw`)
- KaTeX must use `trust: false`

If you find yourself considering a markdown library, stop and use the existing
custom parser infrastructure instead.

## Learner-facing output contracts

When reviewing changes to `INVARIANT_AGENT_INSTRUCTIONS` or `skills/**/SKILL.md`:

- Required prohibitions and supported syntax are mechanical: cover them with
  deterministic contract tests rather than prose-only review.
- Preserve task-specific pedagogy. Do not introduce contradictory directives
  (for example, requiring Socratic questioning while banning all questions), and
  do not weaken a task's questioning policy without explicit authorization.
- Tests must describe desired behavior. Do not assert that known-corrupt
  learner-facing text is correct merely to preserve an extraction boundary; use
  a separate reproduction fixture or comment instead.
