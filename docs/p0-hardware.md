# P0 — BOOX Go 10.3 hardware qualification

**P0-H status: `P0_HARDWARE_CONDITIONAL`.** The [conditional decision](adr/0001-conditional-p1-0-transition.md) authorizes P1.0 backend and web work; physical qualification remains incomplete. P0-S is a separate gate recorded in the [qualification report](p0-result-template.md). Earlier physical observations remain build-specific and are not evidence for a new APK unless its exact hash is recorded.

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

- P0-H GO: a physical path meets the hardware acceptance criteria; this does not imply software readiness or global P0 completion.
- P0-H CONDITIONAL: evidence is incomplete or a specific physical limitation is accepted for further maintainer decision.
- P0-H BLOCKED: no acceptable physical pen experience; investigate alternatives before building the production reader.

Use [decision template](p0-result-template.md) to record results. An emulator can verify layout and persistence logic, never actual e-ink behavior.

## Final physical campaign

Use the final APK hashes listed in the report; record device model, Android version, firmware/build and test date. Do not clear app data or change firmware/security settings.

1. Install the exact final APKs. **LEMMA ONYX** (charcoal stylus icon; package `org.lemma.hardwarelab.onyx`) is the raw-callback test target. **LEMMA BASELINE** (blue book icon; package `org.lemma.hardwarelab`) is the Android-input comparison. In ONYX mode, confirm raw input is awaiting verification, then draw a fresh stroke and check callbacks, committed vectors and restart persistence.
2. Observe live ink during motion. Compare baseline and ONYX against stock BOOX Notes on the same device with external video (at least 120 fps, 30 strokes per path); record frame uncertainty, median/P95, stalls and alignment.
3. Request GU partial and GC full refresh; inspect panel-visible refresh and ghosting. These software requests are not panel evidence.
4. Make a fresh unambiguous annotation and an ambiguous margin annotation; verify anchoring and explicit choice. Test the native eraser and palm rejection.
5. Read and write continuously for at least ten minutes, then enable airplane mode and repeat reader, ink and reopen checks.

This campaign requires a person holding the tablet and pen. Do not substitute synthetic MotionEvents or emulator results for any physical item. Report each observation against the exact APK SHA-256.
