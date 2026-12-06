# P0 — BOOX Go 10.3 hardware qualification

**Status: NOT TESTED.** A known open [SDK issue #129](https://github.com/onyx-intl/OnyxAndroidDemo/issues/129) reports missing raw drawing callbacks on this model. Treat accelerated ink and WebView integration as unknown until measured.

## Goal

Demonstrate the smallest representative reading interaction on an unmodified BOOX Go 10.3. No server, provider credentials, real LLM or learning engine.

## Prototype

Build a sideloadable Kotlin APK under apps/android. Include a local, fixed two-page HTML document with headings, paragraphs, one equation, one diagram and stable block IDs. Use one layout profile in portrait; test rotation separately if feasible.

Implement a thin pen/display adapter with a baseline Android MotionEvent path and a candidate Onyx TouchHelper/raw drawing path. Explore only documented or safely reversible APIs. Keep finger navigation separate from pen ink. Record whether pressure, eraser and palm rejection are available; do not assume support.

The app must allow the user to circle a passage, capture strokes, associate them with the semantic block, persist them locally, and tap an explicit Ask action that shows a canned reply. No live model needed. Avoid changing the original page geometry when replies arrive.

## Test matrix

| ID | Test | Evidence |
| --- | --- | --- |
| H01 | APK install, launch, restart | Device and firmware/build, SDK version, install log |
| H02 | Baseline Android stylus input | Event count, tool types, pressure availability |
| H03 | Onyx raw drawing | Initialization status, callbacks, visible strokes, failure logs |
| H04 | Ink latency | High-frame-rate external video if available; median and p95 pen-to-visible-ink estimates; disclose measurement resolution |
| H05 | E-ink redraw | Page turns, ink refresh, ghosting and full-refresh behavior; photos/video |
| H06 | Semantic anchor | Known target blocks selected by annotations, accuracy and ambiguous cases |
| H07 | Persistence | Draw, force-stop, reopen; compare saved strokes and placement |
| H08 | Reader interaction | Pen/finger distinction, no accidental turns, reply does not move ink |
| H09 | Offline | Airplane mode; repeat read/ink/reopen |
| H10 | Sustained use | At least 10 minutes of real reading/writing; crashes, missing strokes, subjective comfort |

## Initial acceptance targets

These are proposed engineering targets, not verified device specifications:

- Visible ink feels comparable to stock Notes during ordinary writing; measure latency against stock on the same device. Aim for median <= 50 ms and p95 <= 100 ms where measurement permits, with no frequent stalls.
- No missing persisted strokes in the scripted reopen test.
- All unambiguous fixture annotations resolve to the intended block; ambiguous selections are surfaced rather than silently misassigned.
- Page turns and canned replies do not misalign existing ink.
- No crashes in the sustained interaction test. No network dependence or firmware changes.

Measure pen-to-photon externally where possible; event timestamps alone cannot establish visible latency. Record camera frame rate and sample count. If measurements are unavailable, label subjective results explicitly and do not claim latency targets passed.

## Decision

- GO: a viable measured path meets acceptance criteria.
- CONDITIONAL GO: usable fallback with explicitly accepted compromises and remaining experiments.
- BLOCKED: no acceptable pen experience; investigate alternatives before building the production reader.

Use [decision template](p0-result-template.md) to record results. An emulator can verify layout and persistence logic, never actual e-ink behavior.
