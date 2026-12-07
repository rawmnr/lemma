# P0 qualification report — BOOX Go 10.3

**Decision: PENDING HARDWARE VALIDATION.** The final builds were installed and exercised on the attached original Go103. On the final ONYX APK, TouchHelper initialized and raw drawing was enabled only after measured page geometry; session teardown/reattach worked across page changes, reader recreation, and activity pause/resume. No stylus stroke was made with that corrected build, so its raw callback, vector commit, and live ink remain unverified. An earlier ONYX APK did receive and persist one physical callback; the maintainer reported live, aligned, very fluid ink, without a measured latency.

## Device and environment

- Device: manufacturer `ONYX`, model `Go103` (original BOOX Go 10.3); Android 12 / API 32.
- Firmware/build: `2026-05-19_22-31_4.2-rel_0519_c76f35ce8`, incremental `9661`.
- Display: ADB reports `1860×2480`, `300 dpi`; portrait reader viewport `1378×1961` view px, `735×1046` CSS px, DPR `1.875`.
- Host: Windows 10 x64; JDK 17.0.21.1; Gradle Wrapper 8.11.1; AGP 8.9.2; Kotlin plugin 2.1.21; compile/build tools 35; AndroidX WebKit 1.16.0.
- Target SDK 34; minimum SDK 26. No Google Play Services requirement.
- No root, bootloader, firmware, or persistent global setting changes. Wi-Fi was disabled for a short offline reader smoke test and restored to its connected state. Both package enablement states were restored to their original disabled-user state after testing.

## Builds and APKs

Commands from repository root:

```sh
bash apps/android/gradlew --no-daemon -p apps/android testDebugUnitTest assembleDebug assembleDebugAndroidTest
bash apps/android/gradlew --no-daemon -p apps/android -PonyxSdk=true testDebugUnitTest assembleDebug assembleDebugAndroidTest
```

Both commands completed `BUILD SUCCESSFUL`: 12 JVM tests passed for each variant (3 capture-session + 9 ink-model tests). Each variant also built an AndroidTest APK; all 3 instrumentation tests passed on the physical Go103 (atomic interrupted-write recovery, malformed-file preservation, synthetic persistence benchmark).

Device instrumentation commands used after building:

```sh
adb install -r apps/android/app/build/outputs/apk/debug/app-debug.apk
adb install -t -r apps/android/app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk
adb shell am instrument -w -r org.lemma.hardwarelab.test/androidx.test.runner.AndroidJUnitRunner
adb install -r apps/android/app/build/onyx/outputs/apk/debug/app-debug.apk
adb install -t -r apps/android/app/build/onyx/outputs/apk/androidTest/debug/app-debug-androidTest.apk
adb shell am instrument -w -r org.lemma.hardwarelab.onyx.test/androidx.test.runner.AndroidJUnitRunner
```

| Variant | APK | Package | SHA-256 |
|---|---|---|---|
| Android baseline | `apps/android/app/build/outputs/apk/debug/app-debug.apk` | `org.lemma.hardwarelab` | `f30bd91c5b103a015bfc363b0b065576ccad8fa5020664171dbc666255fd1b95` |
| Optional ONYX | `apps/android/app/build/onyx/outputs/apk/debug/app-debug.apk` | `org.lemma.hardwarelab.onyx` | `cd7579b1728146dd333ba0f5b1764faa72ada4d455edbfe0c3072988b9a900fa` |

AAPT reports no Android permissions for the baseline and no Android system permissions for ONYX; the latter retains only its app-scoped AndroidX dynamic-receiver permission. The APKs are generated locally and are not committed.

The ONYX `Application` uses `HiddenApiBypass.addHiddenApiExemptions("")` as a process-local non-public API workaround. The empty prefix is broad; narrower class-signature prefixes are supported by the library, but the vendor-required hidden classes are undocumented and no narrower exemption was guessed or tested.

Pinned ONYX artifacts: `onyxsdk-pen:1.5.4.4`, `onyxsdk-device:1.3.5.3`, resolved `onyxsdk-base:1.8.5.5`, HiddenApiBypass 4.3. Vendor SDK POMs declare BSD-3-Clause, but AAR notices are absent and transitive binary license metadata is incomplete/conflicting. Keep this build local; do not redistribute until license obligations are resolved.

Host-only warnings did not block either build: the shell wrapper emitted an invalid `ulimit -n` query; Gradle warned that SDK `platform-tools` was not installed/accepted in the local SDK; the ONYX base AAR emitted malformed format-string resource warnings and native libraries were packaged unstripped. Kotlin also warns about deprecated system-bar APIs.

## Physical Go103 observations

- Both final APKs installed with `adb install -r`, launched, force-stopped, and relaunched on Go103 without clearing app data. Their packages had been disabled by the user; they were enabled only for testing and restored to `disabled-user` afterward.
- Both local HTML pages rendered on the actual device. Native page bounds remained `Bounds(0, 0, 1378.0001, 1960.9281)` across page changes and backend status; the page-local ONYX limit was consistently `Rect(0, 0 - 1378, 1960)`. Backend selector overlay did not change page geometry.
- Standard Android backend received real EMR stylus `PEN` events. One observed stroke contained 823 samples; event age was 7 ms and the first `onDraw` occurred 12 ms after app receipt. The stroke was captured and persisted. These values are application-side timings, not visible panel latency.
- Earlier baseline APK physical Ask test: ambiguous selection surfaced without an automatic block choice; explicit selection produced the deterministic answer. This was not repeated with the corrected build.
- **Earlier ONYX APK only** (SHA-256 `7257237442b3012fefb719f4403b87e0bc1db615bb4c477c76eeb129355c88ab`): the maintainer traced one circle around the fixture equation. Logcat recorded ONYX pen begin/end, a 249-sample point list, vector commit, and save. The maintainer reported live ink following the pen and finishing aligned; “no perceived lag” is subjective. This does not qualify the corrected build.
- **Final ONYX APK:** TouchHelper init and raw drawing enable succeeded on the exact device. Session 1 attached with geometry 1378×1961 and limit rect 0..1378×1960; a page switch closed it and attached session 2, home/reader recreation attached session 3, and pause/resume attached session 4. Every session reported “raw input not yet verified.” No final-build physical pen event occurred.
- Final diagnostic export showed requested ONYX, effective Android after reader closure, initialized ONYX session 1 (closed), and “no raw callback committed”; SDK process initialization succeeded and no init error was reported.

## Physical-device persistence benchmark

Instrumented on the Go103 in both APK variants. A synthetic full sheet of 500 strokes × 24 samples (341,331 serialized bytes) was saved 40 times after one warm-up. These are synchronous serialization/disk timings, not sustained handwriting or pen-to-photon measurements.

| Variant | Encode p50/p95 | Explicit fsync p50/p95 | Full save p50/p95 |
|---|---:|---:|---:|
| Android baseline | 54.244 / 63.816 ms | 7.881 / 12.051 ms | 63.219 / 74.160 ms |
| ONYX | 58.695 / 61.905 ms | 8.594 / 12.012 ms | 66.340 / 73.736 ms |

No asynchronous or multi-file persistence architecture was introduced. The synthetic benchmark does not establish performance during sustained physical writing.

## H01–H10 matrix

| ID | Status | Evidence / remaining work |
|---|---|---|
| H01 | PASS (both variants) | Both final APKs installed, launched, force-stopped, and relaunched. App data was retained. |
| H02 | PARTIAL | An earlier Android-baseline build received a physical EMR stroke (823 samples; first app `onDraw` 12 ms after app receipt) and persisted it. These are app-side timestamps, not panel latency; no final-build stylus stroke was possible. |
| H03 | PARTIAL | Earlier ONYX build: one physical callback/commit/live aligned ink. Final ONYX: SDK init, raw enable, geometry limit, page/recreation/pause-resume lifecycle verified; no physical raw callback or live ink with the final build. |
| H04 | NOT TESTED | No high-frame-rate camera, visible-latency samples, median/P95, panel stalls, or stock BOOX Notes comparison. Maintainer's “no perceived lag” on the earlier build is subjective only. |
| H05 | PARTIAL | Final ONYX issued GU partial and GC full refresh requests on-device without crashing. The panel-visible flash/ghosting effect was not observed or measured. |
| H06 | PARTIAL | Earlier physical baseline Ask exposed ambiguity and required explicit selection. Final JVM tests cover erased strokes, distant question groups, and ambiguous semantic candidates; no final-build physical annotation was made. |
| H07 | PASS (vector restore) | Existing ONYX vector history (22 strokes) loaded after final APK process restart; interrupted AtomicFile write restored the old sheet, malformed JSON was rejected without changing its bytes, and annotation serialization is unit-tested. The restored sheet had no saved answer. |
| H08 | PASS (short session) | Final reader rendered both pages; page geometry and ONYX drawing limits stayed constant across page change, dialog, reader recreation, and pause/resume. No crash observed. Answer-region resize was not physically exercised. |
| H09 | PASS (reader smoke) | With Wi-Fi disabled, final baseline APK remained open and rendered its local reader page. Wi-Fi was re-enabled and reconnected; both APK manifests have no `INTERNET` permission. |
| H10 | NOT TESTED | No person performed a ≥10-minute sustained read/write session. The repeated-save benchmark is not an H10 substitute. |

## Latency and refresh limits

No camera frame rate, measurement resolution, visible-latency sample count, median, P95, panel stalls, or BOOX Notes baseline exists. The suggested ≤50 ms median and ≤100 ms P95 targets remain unmeasured. User feedback on one earlier ONYX stroke was “no perceived lag” only. GU/GC requests were issued, but panel response/ghosting needs human observation. App event arrival, `onDraw`, and persistence timings do not establish pen-to-photon latency.

## Candidate decision and maintainer actions

Recommendation: keep WebView + native vector overlay, with Android MotionEvent as the dependable baseline and ONYX TouchHelper optional/experimental. One earlier ONYX stroke justifies continued qualification, not production selection. Final lifecycle and SDK initialization work on the Go103, but corrected raw input remains unverified; latency, panel refresh, palm/eraser, and sustained-use evidence are missing. Decision remains **PENDING HARDWARE VALIDATION**. See the [technical reconnaissance](research/p0-boox-technical-reconnaissance.md) and [decision record](decisions/p0-reader-and-ink-candidate.md).

On the Go103:

1. Connect/unlock over USB; confirm `adb devices -l` reports `device`, then check `adb shell getprop ro.product.model` is `Go103`. Record the current firmware before testing.
2. Install the baseline APK with `adb -s SERIAL install -r apps/android/app/build/outputs/apk/debug/app-debug.apk`. Install the optional experimental build with `adb -s SERIAL install -r apps/android/app/build/onyx/outputs/apk/debug/app-debug.apk`. If either package is disabled, temporarily enable it with `adb -s SERIAL shell pm enable --user 0 PACKAGE`; restore its prior enablement state after testing. Do not clear app data.
3. Launch the chosen package (`org.lemma.hardwarelab` or `org.lemma.hardwarelab.onyx`), open Document reader → Backend → ONYX TouchHelper candidate. Confirm status says raw input is awaiting verification. The final build has not yet received a physical stylus stroke. Draw around the equation; observe live ink and alignment; after pen-up inspect callback, committed vector, page navigation and process-restart persistence.
4. Repeat with the Android baseline and compare palm/finger interaction and the native eraser. Test a direct unambiguous paragraph and an ambiguous margin annotation; verify the latter does not auto-select.
5. Compare baseline, ONYX and stock BOOX Notes under the same conditions with external video ≥120 fps and ≥30 strokes per path. Record camera fps, frame-based measurement uncertainty, median, P95 and stalls. Do not use app event/onDraw timing as panel latency.
6. Observe GU/partial and GC/full refresh, page transitions, clearing and answer display in person. Run airplane mode and a ≥10-minute session; note crashes or lost ink.
7. Collect `adb -s SERIAL logcat -d -s LemmaLab:I AndroidRuntime:E` and Diagnostics → Copy device report. Review for personal handwriting before sharing; do not send screenshots or ink unless authorized.

Current decision remains **PENDING HARDWARE VALIDATION**. Do not advance to P1.
