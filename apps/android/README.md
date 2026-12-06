# LEMMA Hardware Lab

Standalone Android qualification prototype. It is not the production client. The baseline uses Android APIs only, works locally, and requests no permissions. The opt-in `+onyx` variant includes experimental ONYX pen/device SDKs and HiddenApiBypass; pinned SDK POMs declare BSD-3-Clause, but transitive license/notice review is incomplete, so keep it local and experimental.

## Build and install

Pinned: Gradle 8.11.1, Gradle Wrapper JAR SHA-256 `2db75c40782f5e8ba1fc278a5574bab070adccb2d21ca5a6e5ed840888448046`; Android Gradle Plugin 8.9.2, Kotlin Gradle Plugin 2.1.21, AndroidX WebKit 1.16.0, compile SDK/build tools 35, min SDK 26, JDK 17. On a networked Windows machine install JDK 17 and Android command-line tools, then run from the project root:

```powershell
$env:JAVA_HOME = "C:\Path\To\JDK17"
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
& "$env:ANDROID_HOME\cmdline-tools\latest\bin\sdkmanager.bat" "platform-tools" "platforms;android-35" "build-tools;35.0.0"
cd apps\android
.\gradlew.bat testDebugUnitTest assembleDebug
```

Verified in this workspace: `testDebugUnitTest assembleDebug` — BUILD SUCCESSFUL, 6 unit tests passed. Baseline APK SHA-256 `1b98360e710550349cf815221390ed132c708b80010b408326e4408a6812e5fa`. Output is not committed.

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

The WebView loads only bundled HTML/CSS and an inline geometry program for this fixed trusted fixture. Network loads, local file access, and navigation are disabled. The baseline APK requests no permissions. The ONYX APK requests no Android system permissions; AAPT shows only the app-scoped AndroidX dynamic-receiver permission.

## Optional ONYX candidate — experimental

Build the variant with `.\gradlew.bat -PonyxSdk=true testDebugUnitTest assembleDebug`. It pins `onyxsdk-pen:1.5.4.4` and `onyxsdk-device:1.3.5.3` (resolved `onyxsdk-base:1.8.5.5`), plus HiddenApiBypass 4.3; the vendor Maven `proxy-public` repository supplies POM transitives. The APK is `app\build\onyx\outputs\apk\debug\app-debug.apk`, package `org.lemma.hardwarelab.onyx`. Its SHA-256 is `7257237442b3012fefb719f4403b87e0bc1db615bb4c477c76eeb129355c88ab`. `LabApplication` performs process-local HiddenApiBypass setup, `ResManager.init`, and `RxBaseAction.init` before activities load. The app reports initialization and explicitly reports fallback; it never labels Android fallback as ONYX.

On the attached original Go103 (Android 12/API 32, firmware `2026-05-19_22-31_4.2-rel_0519_c76f35ce8`), this exact optional APK compiled, installed and launched. After choosing ONYX, TouchHelper initialized/opened and `isRawDrawingInputEnabled()` verified enabled. No real stylus callback, committed stroke, or physical live-ink preview was observed in this run. A separate exact-model/exact-firmware probe reports five raw strokes with this startup sequence ([reconnaissance](../../docs/research/p0-boox-technical-reconnaissance.md)); that is corroborating external evidence, not proof for this app.

Pinned SDK POMs declare BSD-3-Clause, while AARs have no embedded notices; some transitive license metadata is missing or conflicting. Do not redistribute the ONYX build until its full dependency/license obligations are resolved. It is not needed to build or use the baseline.

## BOOX sideload and handoff

1. On the tablet, enable developer options by tapping Settings → About → Build number repeatedly; turn on USB debugging. Unlock tablet and accept the RSA prompt on the tablet.
2. Connect USB; `adb devices -l` should show `device`, not `unauthorized`. Confirm `getprop ro.product.model` is `Go103` before installation.
3. Build the baseline APK; verify its SHA-256. Install with serial-qualified `adb -s SERIAL install -r ...`; if Android reports this app package disabled, enable only it with `adb -s SERIAL shell pm enable --user 0 org.lemma.hardwarelab`. Launch using the command above. To test ONYX instead, install its separately built APK, enable only `org.lemma.hardwarelab.onyx` if disabled, and select **ONYX TouchHelper candidate** in the reader's Backend control.
4. Copy the device report. Pen test: draw separate slow/fast lines, keep fingers on the screen, try available eraser, save, force-stop, reopen. Reader: circle equation and a margin note, use Ask, switch pages, force-stop/reopen, then inspect placement and ambiguity handling. Refresh: run page changes, clear and draw again.
5. For H04 record stock BOOX Notes vs APK on the **same screen and date** using a high-speed phone camera. Film contact and first dark frame; estimate with uncertainty, at least 30 strokes per path; compute median/p95. Input timestamps/onDraw are app diagnostics only. Photograph ordinary partial updates and the GC control for ghosting. These external observations are essential.
6. Run airplane-mode check on the device, then at least 10 minutes of real reading/writing; report missing ink/crashes. Airplane-mode and sustained-use results are manual observations, not guessed from build logs.
7. Collect app log without user files: `adb -s SERIAL logcat -d -s LemmaLab:I AndroidRuntime:E > lemma-lab-log.txt`. Send the device report, APK SHA, firmware/build, H01–H10 notes, images/video, and stock comparison. Do not send ink/photos unless reviewed and authorized.

## Status / limits

- Physical Go103 identity, reader, baseline stylus, annotation flow, persistence and optional SDK initialization have been observed; detailed scope/status is in `docs/p0-result-template.md`.
- The ONYX raw callback/live-preview path, e-ink ghosting, and visible latency are not qualified yet.
- No e-ink latency or ghosting metric is inferred from an event timestamp or software invalidation.
- No P1, network, authentication, user data or server dependency.
