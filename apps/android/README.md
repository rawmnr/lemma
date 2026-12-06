# LEMMA Hardware Lab

Standalone Android qualification prototype. It is not the production client. The baseline uses only Android SDK APIs, makes no network requests and requests no permissions. The separate `+onyx` variant is experimental: an accepted SDK license is not yet documented in the AARs (see [reconnaissance](../../docs/research/p0-boox-technical-reconnaissance.md)).

## Build and install

Pinned: Gradle 8.11.1, Gradle Wrapper JAR SHA-256 `2db75c40782f5e8ba1fc278a5574bab070adccb2d21ca5a6e5ed840888448046`; Android Gradle Plugin 8.9.2, Kotlin Gradle Plugin 2.1.21, AndroidX WebKit 1.16.0, compile SDK/build tools 35, min SDK 26, JDK 17. On a networked Windows machine install JDK 17 and Android command-line tools, then run from the project root:

```powershell
$env:JAVA_HOME = "C:\Path\To\JDK17"
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
& "$env:ANDROID_HOME\cmdline-tools\latest\bin\sdkmanager.bat" "platform-tools" "platforms;android-35" "build-tools;35.0.0"
cd apps\android
.\gradlew.bat testDebugUnitTest assembleDebug
```

Verified in this workspace: `testDebugUnitTest assembleDebug` — BUILD SUCCESSFUL, 6 unit tests passed. APK SHA-256 `0258f6d318988cd1c0db9ea40f136b33a3b0eb126e3f13f642b4eadf5b157580`. Output is not committed.

The debug APK is `app/build/outputs/apk/debug/app-debug.apk`. SHA-256: `Get-FileHash .\app\build\outputs\apk\debug\app-debug.apk -Algorithm SHA256`.

Install and launch (no root, no system changes):

```powershell
adb devices -l                         # unlock device and allow USB debugging first
adb -s SERIAL install -r apps/android/app/build/outputs/apk/debug/app-debug.apk
adb -s SERIAL shell am start -W -n org.lemma.hardwarelab/.MainActivity
adb -s SERIAL logcat -s LemmaLab:I AndroidRuntime:E
```

Collect the device report from Diagnostics → Copy device report. It contains device model/firmware, display geometry, enumerated input sources, app-side sample counts, errors and event timing; it excludes serial number. Android `onDraw` timing is not pen-to-photon timing. Copying needs no clipboard permission. Confirm the package ID with `adb devices -l`; never install onto an unverified target.

## Screens

- **Reader:** offline two-page fixed-layout local HTML, semantic block geometry gathered from live DOM after layout. Overlay samples are normalized to page-local layout coordinates; the source view and page rectangle are measured in the shared parent, not assumed from density. Circle a paragraph, then Ask. Exactly one touched block yields a deterministic local response; zero or multiple candidates are surfaced instead. Answer stays in controls, away from page geometry. Restart restores strokes and answer for each revision/layout/page key.
- **Pen test:** standard stylus `MotionEvent` baseline, pressure where advertised, historical samples, event time and explicit eraser tool. Finger is not written. External latency measurement is necessary.
- **Refresh test:** Android view invalidation versus ONYX `GC` request (only in ONYX build); neither claim about actual panel completion is implied by a method return.
- **Diagnostics:** copyable capability snapshot and bounded event log.

The WebView loads only bundled HTML/CSS and an inline geometry program for this fixed trusted fixture. Network loads, local file access, and navigation are disabled. The baseline manifest merger strips all permissions contributed by optional SDKs. Check merged APK manifest before redistribution.

## Optional ONYX candidate — blocked

The SDK binaries have no included license/notice and redistribution permission is unknown. The source set under `app/src/onyx` is an unverified TouchHelper/EPD candidate; it is **not part of the baseline APK**.

The tested command `.\gradlew.bat -PonyxSdk=true testDebugUnitTest assembleDebug` failed while resolving the official SDK's published transitive graph: `pub.devrel:easypermissions:0.2.1`, `com.tencent:mmkv:1.0.19`, and `com.jakewharton.hugo.fix:hugo-annotations:1.2.3` are unavailable from configured Google/Maven Central. No stubs or unverified repositories were added. Thus the ONYX path is neither compiled nor runnable from a clean checkout yet. Resolve the artifacts and licensing before building or distributing an ONYX variant; do not copy firmware-derived libraries/classes from third-party repositories.

Official demo source at revision `ec512c79c0d3` documents `TouchHelper` raw callbacks/lifecycle and EPD refresh. Issue #129 remains an unanswered Go 10.3 callback report. A successful SDK initializer would not prove pen callbacks or visible panel ink. Keep the standard Android baseline independently selectable and report actual backend status.

## BOOX sideload and handoff

1. On the tablet, enable developer options by tapping Settings → About → Build number repeatedly; turn on USB debugging. Unlock tablet and accept the RSA prompt on the tablet.
2. Connect USB; `adb devices -l` should show `device`, not `unauthorized`. Confirm `getprop ro.product.model` is `Go103` before installation.
3. Build the baseline APK as above. Confirm the SHA-256. Install with serial-qualified `adb -s SERIAL install -r ...`; start from launcher.
4. Copy the device report. Pen test: draw separate slow/fast lines, keep fingers on the screen, try available eraser, save, force-stop, reopen. Reader: circle equation and a margin note, use Ask, switch pages, force-stop/reopen, then inspect placement and ambiguity handling. Refresh: run page changes, clear and draw again.
5. For H04 record stock BOOX Notes vs APK on the **same screen and date** using a high-speed phone camera. Film contact and first dark frame; estimate with uncertainty, at least 30 strokes per path; compute median/p95. Input timestamps/onDraw are app diagnostics only. Photograph ordinary partial updates and the GC control for ghosting. These external observations are essential.
6. Run airplane-mode check on the device, then at least 10 minutes of real reading/writing; report missing ink/crashes. Airplane-mode and sustained-use results are manual observations, not guessed from build logs.
7. Collect app log without user files: `adb -s SERIAL logcat -d -s LemmaLab:I AndroidRuntime:E > lemma-lab-log.txt`. Send the device report, APK SHA, firmware/build, H01–H10 notes, images/video, and stock comparison. Do not send ink/photos unless reviewed and authorized.

## Status / limits

- Physical device identity is read from attached hardware; results are reported in `docs/p0-result-template.md`.
- Pen input is not a real-device pass until stylus callbacks and visible ink are observed by a person. Pointer tool type and eraser availability vary by hardware.
- No e-ink latency or ghosting metric is inferred from an event timestamp or software invalidation.
- No P1, network, authentication, user data or server dependency.
