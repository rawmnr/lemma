# P0 qualification report — BOOX Go 10.3

**Decision: PENDING HARDWARE VALIDATION.** The standalone reader and Android stylus baseline were exercised on the attached original Go103. The optional ONYX SDK initializes and enables raw drawing on that exact device, but no LEMMA raw callback or physical live-ink stroke was observed. Latency, ghosting, and sustained-use gates remain open.

## Device and environment

- Device: manufacturer `ONYX`, model `Go103` (original BOOX Go 10.3); Android 12 / API 32.
- Firmware/build: `2026-05-19_22-31_4.2-rel_0519_c76f35ce8`, incremental `9661`.
- Display: ADB reports `1860×2480`, `300 dpi`; portrait reader viewport `1378×1961` view px, `735×1046` CSS px, DPR `1.875`.
- Host: Windows 10 x64; JDK 17.0.21.1; Gradle Wrapper 8.11.1; AGP 8.9.2; Kotlin plugin 2.1.21; compile/build tools 35; AndroidX WebKit 1.16.0.
- Target SDK 34; minimum SDK 26. No Google Play Services requirement.
- No root, bootloader, firmware, or global system-setting changes. Android package state was enabled only for the two lab packages where needed.

## Builds and APKs

Commands from repository root:

```sh
bash apps/android/gradlew --no-daemon -p apps/android testDebugUnitTest assembleDebug
bash apps/android/gradlew --no-daemon -p apps/android -PonyxSdk=true testDebugUnitTest assembleDebug
```

Both completed `BUILD SUCCESSFUL`; `testDebugUnitTest` passed (6 tests) for each build.

| Variant | APK | Package | SHA-256 |
|---|---|---|---|
| Android baseline | `apps/android/app/build/outputs/apk/debug/app-debug.apk` | `org.lemma.hardwarelab` | `1b98360e710550349cf815221390ed132c708b80010b408326e4408a6812e5fa` |
| Optional ONYX | `apps/android/app/build/onyx/outputs/apk/debug/app-debug.apk` | `org.lemma.hardwarelab.onyx` | `7257237442b3012fefb719f4403b87e0bc1db615bb4c477c76eeb129355c88ab` |

AAPT reports no Android permissions for the baseline and no Android system permissions for ONYX; the latter retains only its app-scoped AndroidX dynamic-receiver permission. The APKs are generated locally and are not committed.

Pinned ONYX artifacts: `onyxsdk-pen:1.5.4.4`, `onyxsdk-device:1.3.5.3`, resolved `onyxsdk-base:1.8.5.5`, HiddenApiBypass 4.3. Vendor SDK POMs declare BSD-3-Clause, but AAR notices are absent and transitive binary license metadata is incomplete/conflicting. Keep this build local; do not redistribute until license obligations are resolved.

Host-only warnings did not block either build: the shell wrapper emitted an invalid `ulimit -n` query; Gradle warned that SDK `platform-tools` was not installed/accepted in the local SDK; the ONYX base AAR emitted malformed format-string resource warnings and native libraries were packaged unstripped. Kotlin also warns about deprecated system-bar APIs.

## Physical Go103 observations

- Both APKs installed with `adb install -r` and launched by explicit activity. Launch required enabling only the relevant app package with `pm enable --user 0`; no system-wide changes. Baseline was force-stopped/relaunched; ONYX was installed and cold-launched but not independently restart-tested.
- The fixed two-page local WebView reader rendered both pages; page geometry and semantic block layout appeared stable during navigation. Reader test used only bundled HTML/CSS and an inline geometry script.
- Standard Android backend received real EMR stylus `PEN` events. One observed stroke contained 823 samples; event age was 7 ms and the first `onDraw` occurred 12 ms after app receipt. The stroke was captured and persisted. These values are application-side timings, not visible panel latency.
- Asking on an annotation produced “ambiguous (3 candidates)” and selected no block automatically. Explicitly choosing the intended `example` block produced the deterministic offline answer. Annotation and answer were restored after page navigation and force-stop/relaunch.
- Final optional ONYX APK was reinstalled on the Go103. After choosing **Backend → ONYX TouchHelper candidate**, logs confirmed initialization/open and `ONYX raw drawing enabled`; UI displayed “waiting for callbacks.” Returning to Home logged disable and close. No physical pen stroke was made while ONYX was selected, so callbacks, committed point-list conversion, and live preview are unverified.
- Independent corroboration, not LEMMA validation: [`draw-in-boox` reports five strokes on Go103 with the same firmware and pen SDK 1.5.4.4](research/p0-boox-technical-reconnaissance.md).
- Maintainer feedback: “c'est super responsive.” The backend and measured endpoint were unspecified; this is subjective and is not an H04 result.

## H01–H10 matrix

| ID | Status | Evidence / remaining work |
|---|---|---|
| H01 | PASS (baseline) | Baseline APK installed, launched, force-stopped and relaunched on Go103. ONYX APK installed and launched; app-scoped enable was needed. |
| H02 | PASS (baseline capture) | Real stylus event, sample count and persisted vector ink observed. Pressure range, eraser, palm rejection and finger/stylus edge cases not qualified. |
| H03 | PARTIAL | Optional SDK built; on Go103 TouchHelper initialized, raw drawing opened and input-enabled state verified. No physical raw callback or live ink observed. |
| H04 | NOT TESTED | No high-frame-rate video, visible-latency sample, stock BOOX Notes comparison, median or P95. |
| H05 | NOT TESTED | No human-observed partial/full-refresh ghosting or flash comparison. API return is not panel evidence. |
| H06 | PARTIAL | Physical ambiguous selection was surfaced correctly and explicit block selection returned the answer; deterministic anchoring/ambiguity cases pass JVM tests. A clear unambiguous physical target remains to be demonstrated. |
| H07 | PASS | Annotation and answer survived navigation and app force-stop/relaunch. Serialization/revision checks also pass JVM tests. |
| H08 | PASS (short session) | Reader page navigation, Ask, answer display and reopen exercised without observed crash. Sustained stability is not implied. |
| H09 | PARTIAL | Local-only content and absence of network permissions verified in APK manifests. Airplane-mode device test not performed. |
| H10 | NOT TESTED | No formal ≥10-minute sustained read/write session. |

## Latency and refresh limits

No camera frame rate, measurement resolution, sample count for visible latency, median, P95, observed panel stalls, or BOOX Notes baseline exists. Targets of median ≤50 ms and P95 ≤100 ms remain unmeasured. Use external high-frame-rate video; event arrival and `onDraw` timestamps cannot establish pen-to-photon timing. No e-ink ghosting conclusion is available.

## Candidate decision and maintainer actions

WebView plus a native vector overlay remains the reader candidate: it rendered on the actual device and provides semantic DOM geometry. Android MotionEvent is the demonstrated ink baseline. Keep ONYX TouchHelper as an opt-in experimental backend with explicit Android fallback. Same-firmware external success plus LEMMA initialization/input-enable evidence justify continuing H03; absent LEMMA callbacks and live ink prevent a GO decision. See the [technical reconnaissance](research/p0-boox-technical-reconnaissance.md) and [decision record](decisions/p0-reader-and-ink-candidate.md).

On the Go103:

1. Connect/unlock over USB; confirm `adb devices -l` reports `device`, then check `adb shell getprop ro.product.model` is `Go103`. Record the current firmware before testing.
2. Baseline APK is currently installed. For ONYX, install the optional APK with `adb -s SERIAL install -r apps/android/app/build/onyx/outputs/apk/debug/app-debug.apk`; enable only `org.lemma.hardwarelab.onyx` if disabled; launch the app.
3. Open Document reader → Backend → ONYX TouchHelper candidate. Confirm the status says **ONYX raw drawing enabled; waiting for callbacks**. Draw around the equation with the physical stylus. Observe live ink during motion; after pen-up inspect for callback, committed point-list, visible vector ink and persistence. Record failures without treating SDK initialization alone as success.
4. Navigate away/back, force-stop/relaunch, and repeat after activity pause/resume. Test an unambiguous paragraph and an ambiguous margin annotation; verify the latter does not auto-select.
5. Compare baseline, ONYX and stock BOOX Notes under the same conditions with external video ≥120 fps and ≥30 strokes per path. Record camera fps, frame-based measurement uncertainty, median, P95 and stalls. Do not use app event/onDraw timing as panel latency.
6. Observe GU/partial and GC/full refresh, page transitions, clearing and answer display in person. Run airplane mode and a ≥10-minute session; note crashes or lost ink.
7. Collect `adb -s SERIAL logcat -d -s LemmaLab:I AndroidRuntime:E` and Diagnostics → Copy device report. Review for personal handwriting before sharing; do not send screenshots or ink unless authorized.

Current decision remains **PENDING HARDWARE VALIDATION**. Do not advance to P1.
