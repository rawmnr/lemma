# P1.2-C — Native ink in the production reader (experimental)

Status: `P1_2_C_IN_PROGRESS` on `p1/native-ink`. Software-qualified only; physical pen
qualification is pending and this feature stays experimental until it is accepted.

## What was built

The P0 Hardware Lab capture, persistence and ONYX adapter code is reused verbatim: the
`:reader` Gradle module compiles `apps/android/app/src/main/java/org/lemma/hardwarelab`
plus the same `src/baseline` / `src/onyx` switch as `:app` (only the lab's own
`MainActivity`/`LabApplication` are excluded). The ink engine was not rewritten. The
Hardware Lab `:app` is untouched except for making `AtomicPageWriter`'s directory
constructor non-private, and still builds and passes its 41 JVM tests independently.

New production wiring in `:reader` (`org.lemma.app`):

- `InkStage` — a FrameLayout stacking the WebView below and the lab `InkView` above.
  Touch routing separates pen from finger by pointer **tool type** (`TOOL_TYPE_STYLUS` /
  `TOOL_TYPE_ERASER` → ink when the overlay is visible/eligible and the gesture starts
  inside the page rect; everything else — including pen taps on page controls, the
  ambiguity chooser and the Ask panel — → WebView). Source bits are not used for
  this: on the Go103 digitizer `SOURCE_TOUCHSCREEN & SOURCE_STYLUS != 0`, which the
  on-device instrumentation caught.
- `InkBridge` — the only page→native channel: one `WebMessageListener` port
  (`window.lemmaInk`) injected solely for frames whose origin is exactly the configured
  server origin (allowed-origin-rules, main frame only, source origin re-checked).
  No `@JavascriptInterface` exists; every envelope is parsed by `InkMessages.parseIn`,
  which rejects unknown versions/types, oversize payloads, non-finite numbers,
  non-ordered rects, non-page-normalized block boxes and oversized block lists.
- `ReaderInk` — the controller: immutable `PageKey` identity
  (document/revision/layout/page, sanitized to the engine charset), capture-session
  lifecycle via the lab `Backend`/`CaptureSessions` (stale vendor callbacks sealed and
  rejected on page switches; async restores guarded by a generation counter),
  persistence through the lab `PageStore` rooted at
  `filesDir/ink/<sha256(origin)>/<sha256(accountId)>/` (`InkScope`), restore after
  navigation and process restart, and stroke→block resolution via the lab `select()`
  with explicit ambiguity (0 / 1 / many) reported to the web app. Logout, account
  switch and 401 revocation send a `logout` envelope; the shell wipes only the scoped
  account directory (canonical-path guard in `InkScope.wipeUnder`).
- Optional ONYX raw-drawing build: `-PonyxSdk=true :reader:assembleDebug` produces
  `org.lemma.app.onyx` ("LEMMA READER ONYX") with the same ONYX adapter sources and a
  reader-side `OnyxReaderApplication` doing the process-local hidden-API exemption.
  The baseline APK has no ONYX dependency and uses the Android MotionEvent path.

Web side (`apps/web/src/inkBridge.ts`, wired into `DocumentView.tsx` and `auth.tsx`):
the reader sends `hello` (account + document/revision) and `page` (layout/page id,
viewport CSS size, page element rect in viewport-relative CSS px — scroll already
included — and page-normalized block boxes) on layout, page, scroll (rAF-throttled)
and resize; it receives `selection` envelopes and opens the existing contextual Ask
panel for a single resolved block, shows an explicit chooser for ambiguous matches,
and a dismissible note when nothing matches. Outside the Android shell
`window.lemmaInk` is absent and everything is a no-op. Document geometry is untouched:
the Ask panel remains a separate overlay and block selection stays visual-only.

## Coordinate contract

`view px = css px × viewSize / clientSize` per axis (`PageGeometry.cssToView`); density
cancels in the ratio. Stored strokes are page-normalized (0..1 of the page rect), so
they survive scroll, relayout and restarts. `getBoundingClientRect()` already includes
scroll offsets; native never adds `scrollX/Y` again (both are covered by
`InkGeometryTest`, including a scrolled-page case). Block boxes are measured by the web
reader directly against the visible page element (`<article class="reader-page">`), i.e.
**the same reference frame as the ink rect** — the layout's hidden measure flow
(`ReaderLayout`) uses a different origin and must not be used for the bridge, otherwise
selection matching is offset from the ink (device-found defect, fixed). The page
message is re-sent on page/layout/scroll/resize and on article resize (ResizeObserver).

## Verification record (this branch)

Automated, deterministic:

- `:reader:testDebugUnitTest` — 53 JVM tests, 0 failures (message validation, geometry
  transforms incl. scroll/density, scope isolation and wipe guard, selection
  resolution incl. ambiguity and eraser, plus the pre-existing reader tests).
- `:app:testDebugUnitTest` — 41 JVM tests, 0 failures (lab unchanged and green).
- Both Gradle variants build fully: baseline and `-PonyxSdk=true`
  `testDebugUnitTest assembleDebug assembleDebugAndroidTest`.
- Web: `vitest` 59 tests pass (10 new `inkBridge.test.ts`), `tsc --noEmit`, eslint,
  prettier clean.

ADB-driven checks against the connected physical BOOX Go 10.3 (`C1084226`, model
`Go103`, firmware `2026-05-19_22-31_4.2-rel_0519_c76f35ce8`, served over
`https://192.168.1.196:8443` with a test-CA cert covering the LAN/Tailscale IPs):

- `:reader:connectedDebugAndroidTest` — **9/9 tests pass on-device on both variants**
  (baseline `org.lemma.app` and `-PonyxSdk=true` `org.lemma.app.onyx`):
  - `InkStageTouchTest` (7/7): pen-inside-page routing & commit, finger-to-WebView routing,
    combined-source/eraser tool-type routing, plus pen-tap passthrough to WebView when the
    overlay is hidden or when touching controls outside the page rect.
  - `ReaderInkIntegrationTest` (2/2): CSS→view→normalized coordinate transforms with 2×
    density scaling and scroll offset, persistence across page navigation and simulated
    process restart, stale async `loadAsync` rejection on rapid page switch, panel
    hide/restore, origin & account isolation, explicit Clear, scoped logout wipe after
    `leave`, and real-`WebView` `window.lemmaInk` origin restriction (`https://a.example`
    accepted vs `https://evil.example` undefined). On the ONYX variant on the Go 10.3,
    `TouchHelper` initializes raw drawing (`backend ONYX`), suppresses duplicate
    `MotionEvent` capture (`nativeCandidate == true`), and commits via `commitRaw`.
  **These are synthetic / software-driven checks, not physical EMR/ONYX pen validation.**
- Both reader APKs (`org.lemma.app`, `org.lemma.app.onyx`) install and verify cleanly via
  `dumpsys package` (the ONYX manifest merger bug where `src/onyx/AndroidManifest.xml`
  previously dropped `MainActivity` and `INTERNET` was fixed using `appClass` manifest
  placeholder + `tools:replace` + permission removal; extraneous ONYX SDK permissions are
  stripped so only `INTERNET` and `RECORD_AUDIO` remain).
- **Real pen input (maintainer-driven, baseline APK `org.lemma.app`)**: the bridge
  attaches for the configured origin, `hello`/`page` envelopes are accepted
  (`Page … accepted: N blocks`), and pen strokes commit through the Android
  MotionEvent backend with live draw (`Android event: PEN start/end … samples`,
  `Android first draw: onDraw N ms after app receipt — not panel latency`) and persist
  (`Persistence … rN queued`). Logcat: `/c/tmp/lemma-qual/pen-live.log`.
- Two device-found defects fixed on this branch (plus two more caught in live
  audit/validation): (1) the ink controller was created after the window already had focus
  on first launch, so `onWindowFocusChanged` never re-fired and capture stayed
  `interactive=false` — focus is now re-seeded from `window.decorView.hasWindowFocus()`
  on controller creation and `onResume`; (2) when `ReaderInk` was created after the
  initial server-config screen, `onResume()` had already fired so `resumed` stayed `false`
  until a background/foreground cycle — `MainActivity` now tracks `activityResumed` and
  seeds `readerInk.onResume()` on creation; (3) the deployed web bundle predated the
  bridge — image rebuilt; (4) `src/onyx/AndroidManifest.xml` replaced the main manifest
  and dropped `MainActivity`/`INTERNET` — replaced by `${appClass}` placeholder +
  `tools:replace` + stripping extraneous ONYX SDK permissions. Also added the missing
  explicit **Clear ink** action (web control in the shell only with 2-step confirmation →
  `clear` envelope → engine `resetCapture`: drain+seal the capture session, clear the
  sheet, persist).
- Live ADB/CDP validation on the connected Go 10.3 (`org.lemma.app` and
  `org.lemma.app.onyx` against `https://192.168.1.196:8443`):
  - Full `676×962` scientific page fits inside the `1860×2298` (`992×1225` CSS px,
    `dpr=1.875`) tablet WebView with zero vertical scroll (`scrollHeight === clientHeight`).
  - Both APKs pass cold setup → sign-in → lesson render → page navigation (`Next page` /
    `ArrowRight`) → `Clear ink` 2-step → `Download for offline` → `Library` `OFFLINE`
    badge → `Home` `Continue reading` (`Resume reading`) → live Ask answer with untouched
    page geometry (`[158, 162.5, 676, 962]`).
  - On `org.lemma.app.onyx`, `OnyxReaderApplication` (`ResManager + RxBaseAction`) and
    `ONYX session` `TouchHelper` (`limitRect Rect(297, 305 - 1563, 2109)`) initialize
    immediately on lesson entry, tear down cleanly when the Ask panel opens, and reopen
    cleanly when it closes.
  - **Maintainer physical pen test (`org.lemma.app.onyx`, 2026-12-09)** — steps 1, 2
    (palm rejection + stylus button taps), 4 (single-block Ask, one-shot multi-block
    ambiguity, out-of-block no-match), 5 (2-step Clear ink), 6 (navigation + force-stop
    restore), and 7 (offline reopen + account isolation) PASS; step 3 (physical eraser)
    skipped (stylus has no eraser). Two maintainer-reported defects fixed and verified
    afterwards:
    1. **Last-stroke selection**: drawing a second stroke on a different block previously
       resolved the union of all page strokes (`select(sheet, blocks, MARGIN_LEFT)`),
       triggering false ambiguity; `ReaderInk.onStroke` now passes `setOf(stroke.id)` so
       only the newly committed stroke resolves (`SelectionResolveTest` 7/7,
       `ReaderInkIntegrationTest` 3/3 -> 10/10 total on-device tests pass on both APKs).
    2. **Finger swipe page turns**: added horizontal touch-swipe navigation on
       `article.reader-page` (`DocumentView.tsx`, ignoring stylus/multi-touch/scrollable
       blocks/text selection), verified live on `org.lemma.app.onyx` (`Page 1 of 9` →
       swipe left → `Page 2 of 9` → swipe right → `Page 1 of 9`).
- Observation: newly installed third-party APKs on this BOOX firmware start frozen
  (`enabled=3`, `DISABLED_UNTIL_USED`), causing `am start` from the shell to report
  `Error type 3` until launched from the launcher icon or enabled via `pm enable`.

Not claimed: objective 120-fps latency vs stock Notes, physical eraser behavior, or
sustained panel ghosting observations — these remain open; the branch stays experimental
until the two follow-up fixes are re-checked with physical pen & finger on-device.

## Guided physical pen test (for the maintainer, with the device connected)

Detailed French hardware test guide for `LEMMA READER ONYX` (`org.lemma.app.onyx`):
[docs/p1-2-c-onyx-hardware-test.md](p1-2-c-onyx-hardware-test.md).

Prereqs: a deployed LEMMA server URL configured in the reader, one learner account,
one published lesson; install the baseline APK first, then optionally the ONYX APK
(`org.lemma.app.onyx`). With `apps/android/prefill.local` present (gitignored), debug
builds open straight into the prefilled server already signed in — no manual setup
(see `apps/android/README.md`). Run with `adb` from `platform-tools` on the host.

1. Cold-launch from the launcher icon; (with prefill: already signed in) open a lesson. Expect the page to render
   and no ink overlay artifacts. (`adb logcat -s LemmaReader LemmaLab` shows
   `Ink channel 'lemmaInk' attached for origin …` once the page posts `hello`.)
2. Draw one stroke with the pen on a text block. Expect: visible ink stroke on the page;
   the Ask panel opens for the resolved block (single match). In logcat: a committed
   `PEN end` event and a `selection` post. Ambiguous circle across two blocks → the web
   ambiguity chooser appears; circle in empty space → "No text block matched" note.
   Tap **Clear ink** in the page controls → all strokes on the page disappear and the
   cleared sheet is persisted (logcat `Explicit Clear`). While the Ask panel is open the
   native ink overlay hides itself (`panel` envelope) so ink never covers the panel, and
   the page geometry is re-reported on any page-rect movement (scroll incl. nested
   scrollers, resize, article resize, plus a 300 ms poll because e-ink WebViews may never
   issue a BeginFrame) so annotations follow the page.
3. Navigate to another page and back; force-stop and relaunch the app
   (`adb shell am force-stop org.lemma.app`). Expect the stroke restored from
   `files/ink/<origin>/<account>/…` after relaunch (logcat `Page … accepted: N restored
   strokes`).
4. Sign out, sign in as a second learner, open the same lesson: expect an empty ink
   page (account isolation) and, after sign-out, the first account's ink directory gone.
5. With the ONYX APK (`org.lemma.app.onyx`), repeat step 2 and record raw ONYX callbacks
   and committed strokes from logcat (`ONYX session … callback #…`, `pen point-list
   committed`). Compare visible latency against stock BOOX Notes with 120-fps video if
   measuring; software logs alone are not panel-latency evidence.
6. Switch the configured server URL in the reader settings; expect the ink channel to
   retarget and the old origin's ink to remain isolated on disk.

Record per step: device/firmware, APK hash, PASS/FAIL, screenshots, and the raw logcat
excerpt. Do not mark P1.2-C physically qualified until steps 2–5 pass with real pen
input on both APK variants.

## Boundaries

No handwriting recognition, vision inference, remote annotation sync, firmware
modifications or ONYX redistribution. The ONYX reader APK is experimental and must not
be redistributed (same unresolved licensing as the lab). Production ink stays
experimental until the physical pen test above is accepted. The Hardware Lab remains
functional and independently buildable.
