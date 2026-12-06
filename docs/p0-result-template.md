# P0 qualification report template

Status: PENDING HARDWARE VALIDATION — the identified target accepted APK installation, but launch failed; ADB then lost the USB device.

- Date: 2026-12-06
- Commit: `fab24a3846f3108656e68d8909bf70c239f59905` (`feat(android): add P0 hardware lab prototype`)
- Device model and Android version: ADB reports manufacturer `ONYX`, model/device `Go103`, Android 12 / API 32.
- BOOX firmware/build: `2026-05-19_22-31_4.2-rel_0519_c76f35ce8`; incremental `9661`.
- Display (ADB): physical size `1860×2480`, density `300 dpi`.
- Toolchain: JDK 17.0.21.1; Gradle 8.11.1; AGP 8.9.2; Kotlin plugin 2.1.21; compile/build tools 35; WebKit 1.16.0.
- Baseline APK: `apps/android/app/build/outputs/apk/debug/app-debug.apk`; SHA-256 `0258f6d318988cd1c0db9ea40f136b33a3b0eb126e3f13f642b4eadf5b157580`.
- Build/tests: `bash apps/android/gradlew --no-daemon -p apps/android testDebugUnitTest assembleDebug` — BUILD SUCCESSFUL; 6 unit tests passed.
- APK inspect/install: AAPT reported application `org.lemma.hardwarelab`, launcher activity `org.lemma.hardwarelab.MainActivity`, SDK 26 / target 34; `aapt dump permissions` showed no permissions. `adb -s C1084226 install -r ...` returned `Success`.
- ONYX attempt: `bash apps/android/gradlew --no-daemon -p apps/android -PonyxSdk=true testDebugUnitTest assembleDebug` — FAILED dependency resolution: `pub.devrel:easypermissions:0.2.1`, `com.tencent:mmkv:1.0.19`, and `com.jakewharton.hugo.fix:hugo-annotations:1.2.3` unavailable in configured Google/Maven Central repositories.
- Measurement setup: no external camera/video; no stock BOOX Notes comparison. No visible-latency measurement.

Device identity was read from the USB-attached target using serial-scoped, non-root `adb shell getprop` and `wm` commands. It is the original Go 10.3 model string (`Go103`), not inferred from manufacturer alone. Baseline ADB-tools version: 37.0.3. The device was initially `unauthorized`; the user accepted the USB debugging prompt. No root, system setting, or firmware action was performed. After installation, package-manager query reported `No activity found`; explicit `am start -W -n org.lemma.hardwarelab/.MainActivity` returned `Error type 3: Activity class ... does not exist`. A `dumpsys package` excerpt showed `installed=true`, `stopped=true`, `notLaunched=true`, `enabled=3`; cause remains unverified. ADB then showed no connected device, so the launch failure could not be further traced.

| ID | Status (PASS / FAIL / NOT TESTED) | Observations / evidence |
| --- | --- | --- |
| H01 | FAIL | APK install returned `Success`; launcher and direct component start both failed on the Go103. Reconnect device and inspect package state before retrying. |
| H02 | NOT TESTED | Standard stylus path implemented; no pen input observed. |
| H03 | NOT TESTED | ONYX source candidate exists but optional build is blocked on three unresolved transitive artifacts; no callbacks were tested. #129 is a report, not this device's result. |
| H04 | NOT TESTED | No high-frame-rate video or stock comparison. |
| H05 | NOT TESTED | No panel refresh/ghosting observation. Software invalidation is not evidence. |
| H06 | NOT TESTED | Six deterministic unit tests passed, including intersection/ambiguity; no physical annotation checked. |
| H07 | NOT TESTED | Codec round-trip and revision rejection are unit-tested; device force-stop/reopen not checked. |
| H08 | NOT TESTED | UI did not launch; reader interaction not checked. |
| H09 | NOT TESTED | No airplane-mode test. Baseline APK manifest requests no permissions. |
| H10 | NOT TESTED | No sustained use test. |

## Latency and usability

No latency sample count, camera frame rate, median, P95 or stock Notes comparison exists. Acceptance targets remain unmeasured. Software event arrival and `onDraw` timing do not measure ink visible on the panel.

## Findings and architecture decision

Target identity/display geometry are verified via ADB, and the baseline APK builds, passes unit tests, has no manifest permissions, and installed successfully. It did **not** launch on the connected Go103; physical UX, input, persistence and refresh behavior are therefore unverified. ONYX cannot currently be reproducibly built from the resolved POM graph, and its AAR licensing remains undocumented. See `docs/research/p0-boox-technical-reconnaissance.md`.

Decision: PENDING HARDWARE VALIDATION. Do not advance to P1.

Next: reconnect and unlock the Go103 so ADB reports `device`; inspect whether the package is disabled, uninstall only this prototype if needed, reinstall the baseline APK, and capture launcher/log evidence. Do not disable system security or change global settings. If launch succeeds, collect H02 and H05–H10 as possible; resolve the ONYX artifact/license blocker before H03. H04, H09 and H10 require maintainer observation/equipment.

