# LEMMA Android

Two Gradle modules share the pinned toolchain (Gradle Wrapper 8.11.1, AGP 8.9.2, Kotlin 2.1.21, JDK 17, compile SDK/build tools 35/35.0.0, target SDK 34, min SDK 26, AndroidX WebKit 1.16.0):

- `:app` — the **Hardware Lab** (`org.lemma.hardwarelab`), the P0 standalone hardware-qualification prototype described below. Not the production client. The baseline uses Android APIs only, remains offline, and requests no Android system permissions. ONYX support is an opt-in experimental build. Do not redistribute the ONYX APK.
- `:reader` — the **production reader shell** (`org.lemma.app`, P1.1-C). One persistent HTTPS server URL setting (Tailscale Serve compatible), one WebView loading the deployed web app same-origin with Better Auth cookie sessions, navigation and network restricted to the configured origin, TLS never bypassed, no file access or JavaScript bridges, third-party cookies off. Offline lessons live only in WebView browser storage (Cache API + service worker), partitioned by server origin and account, cleared on logout/account switch and revoked sessions. **Microphone (P1.3-A):** `RECORD_AUDIO` is requested at runtime, and `WebChromeClient.onPermissionRequest` is gated by `MicPermissionGate` — audio-only capture, exact configured HTTPS origin only, only while the runtime permission is held; everything else is denied, and outstanding requests are denied on pause/destroy/cancel. **Debug-only flags** (`src/debug`, never in release): user-installed CA trust anchors for isolated test deployments, and `WebView.setWebContentsDebuggingEnabled(true)` for local CDP inspection. Remaining WebView limitations (redirect/SW traffic not covered by `shouldInterceptRequest`, same-origin page trust) are documented in `reader/src/main/java/org/lemma/app/MainActivity.kt`. Physical Go 10.3 results (including the on-device WebView audio-source failure on firmware `2026-05-19_22-31_4.2-rel_0519_c76f35ce8`) are in [docs/p1-boox-qualification.md](../../docs/p1-boox-qualification.md). Build: `bash ./gradlew :reader:testDebugUnitTest :reader:assembleDebug`; APK at `reader/build/outputs/apk/debug/reader-debug.apk`.

**Native ink (P1.2-C, experimental, `p1/native-ink`):** the reader reuses the Hardware Lab engine sources verbatim (`app/src/main/java/org/lemma/hardwarelab` plus the same baseline/ONYX source-set switch; only the lab's `MainActivity`/`LabApplication` are excluded) — see [docs/p1-2-c-native-ink.md](../../docs/p1-2-c-native-ink.md). A native `InkView` overlays the WebView in an `InkStage` that routes pen (tool type stylus/eraser) to the ink surface and finger to the WebView. The only page→native channel is one origin-restricted typed `WebMessageListener` port (`window.lemmaInk`, allowed-origin-rules = the configured origin, validated envelopes; no JavaScript bridge). Sheets persist under `filesDir/ink/<sha256(origin)>/<sha256(accountId)>/` and restore after navigation/restart; sign-out, account switch and revocation wipe the scoped directory. Optional ONYX build: `bash ./gradlew -PonyxSdk=true :reader:assembleDebug` → `org.lemma.app.onyx` ("LEMMA READER ONYX", APK at `reader/build/onyx/outputs/apk/debug/reader-debug.apk`, do not redistribute). Production ink stays experimental until the physical pen test in the P1.2-C notes passes.

## Hardware Lab

**Current gates:** `P0_SOFTWARE_READY` — baseline and ONYX builds, JVM tests, synthetic Android instrumentation, and hosted CI pass. `P0_HARDWARE_CONDITIONAL` — see the [qualification report](../../docs/p0-result-template.md) for positive physical observations and outstanding evidence. The [conditional P1.0 transition](../../docs/adr/0001-conditional-p1-0-transition.md) does not approve production Android or change this lab.

## Build and verification

Pinned toolchain: Gradle Wrapper 8.11.1, Android Gradle Plugin 8.9.2, Kotlin plugin 2.1.21, JDK 17, compile SDK/build tools 35/35.0.0, target SDK 34, min SDK 26, AndroidX WebKit 1.16.0. The wrapper JAR SHA-256 is `2db75c40782f5e8ba1fc278a5574bab070adccb2d21ca5a6e5ed840888448046`; the Gradle distribution SHA-256 is pinned in `gradle-wrapper.properties`. `gradle/verification-metadata.xml` contains SHA-256 checks for resolved build, baseline, test and optional ONYX dependencies.

From the repository root with JDK 17 and Android SDK 35 installed:

```sh
bash apps/android/gradlew --no-daemon -p apps/android testDebugUnitTest assembleDebug assembleDebugAndroidTest
bash apps/android/gradlew --no-daemon -p apps/android -PonyxSdk=true testDebugUnitTest assembleDebug assembleDebugAndroidTest
```
The installed variants are deliberately easy to distinguish: **LEMMA BASELINE** has a blue open-book icon (`org.lemma.hardwarelab`); **LEMMA ONYX** has a charcoal stylus icon (`org.lemma.hardwarelab.onyx`). Both can stay installed; their app data is separate.

The first command builds the Android-only baseline. The second opts into ONYX. APKs are generated locally, not committed. CI runs both variants on pull requests and relevant pushes with JDK 17, pinned Android SDK packages, wrapper integrity verification, and read-only `contents` permission. It publishes no APKs. Both matrix jobs passed on `dabef3ed0f1c27002cd0e03d1e68b1a4bad82ce8` (workflow run [47889908634](https://github.com/rawmnr/lemma/actions/runs/47889908634)).

On Windows, Gradle completed successfully with the checked-in wrapper and a local Android SDK. That SDK lacked an accepted `platform-tools` package; a separately installed local `adb.exe` drove device tests. The wrapper printed a non-fatal `ulimit -n` query warning under Git Bash. These host warnings did not affect Gradle task results.

## Debug-only prefill for hardware validation

Debug builds of `:reader` (both variants) can open straight into the test backend, already signed in, so on-device qualification needs no manual server URL or credentials:

1. Copy `apps/android/prefill.example` to `apps/android/prefill.local` and fill in `serverUrl`, `email`, `password` (any disposable account provisioned on that server).
2. Build as usual: `bash ./gradlew -PonyxSdk=true :reader:assembleDebug`.

`prefill.local` is gitignored (root `.gitignore` `*.local` plus an explicit entry) and only ever baked into **debug** `BuildConfig` fields — release compiles them as empty strings and CI never has the file, so no credential can reach the repo, CI artifacts or a release APK. On launch with no stored server URL, the reader adopts the prefilled origin; when no session cookie exists for it, it signs in once via `POST /api/auth/sign-in/email` and injects the returned cookies into the shared `CookieManager` before the first page load (logcat: `LemmaReader: Prefill sign-in HTTP 200`). An existing valid cookie is reused as-is. See [docs/p1-2-c-onyx-hardware-test.md](../../docs/p1-2-c-onyx-hardware-test.md).

## Persistence contract

The UI makes an immutable page snapshot before queueing work. A single process-owned sequential writer performs encoding, file I/O and sync off the main thread. Revisions are scoped to immutable `PageKey`s; queued revisions coalesce without allowing an older write to replace a newer request. Pending snapshots remain available across in-process page navigation and after a failed write; the UI exposes pending/saving/saved/failed and explicit retry states. Page reads and restoration decoding also run off-main. A saved state is reported only after explicit file-descriptor `sync()`, `AtomicFile.finishWrite()`, and verification that the base file contains the expected bytes and neither `.new` nor `.bak` remains.

Android `AtomicFile` recovery is part of the contract: `readFully()` recovers a stale `.bak` and removes a stale `.new` when a base file exists. A lone `.new` is not a recoverable saved page; if there was no base, an interrupted first write has no prior durable contents. Android 12+ `finishWrite()` can log and swallow sync/close/rename failures, so the writer explicitly syncs and verifies replacement; failures call `failWrite()` and remain observable. The directory entry itself is not fsynced, so abrupt power loss may still lose a just-replaced name. Pause, activity destruction and navigation enqueue pending work but do not wait. A process kill before completion can lose any pending in-memory snapshot; there is no process-death queue. This is intentional and documented, not a durability guarantee.

## P0-S verification record

App behavior and test code remain from `5055fb498b876cac56e440f7d4356d8765c9da84`; launcher identity was added at `dabef3ed0f1c27002cd0e03d1e68b1a4bad82ce8`. Both build commands passed on that revision. Each variant passed 41 JVM tests (11 capture-session, 13 ink-model/codec, 17 persistence), all passing, and compiled its AndroidTest APK. The 5/5 synthetic Go103 instrumentation runs were on the preceding APKs (`f3b7523c3deae7efc9cca1395e90d6f98dc121b7651516a8775f10fbb67418d4`, `0ac34b1f63f7752ef469f1be3c7d1b55f34230f047641764629788a9023fbfb9`) and were not repeated after the label/icon-only change. Synthetic `MotionEvent`s are not physical EMR or ONYX input.

| Variant | APK | SHA-256 |
|---|---|---|
| Android baseline — **LEMMA BASELINE** | `app/build/outputs/apk/debug/app-debug.apk` | `58273bd33196add5da183258b5103f189b84ce1fdcafd35ed68c51f9e69c6621` |
| Optional ONYX — **LEMMA ONYX** | `app/build/onyx/outputs/apk/debug/app-debug.apk` | `187ef7d877023b823dee9c10ed9bd4ddad0e00d40e5711c0ee8ddf53a94e4035` |

AAPT reports no requested Android system permissions for baseline. ONYX has no Android system permissions; its only declared permission is the app-scoped AndroidX dynamic-receiver permission. Synthetic integration details and separate benchmark stages are in [`docs/p0-result-template.md`](../../docs/p0-result-template.md).

## Prototype boundaries

- **Reader:** bundled fixed-layout two-page HTML in WebView; semantic block geometry is measured after layout. Native vector overlay uses measured page-local geometry. Network loads, local file access, and navigation are disabled.
- **Ink:** Android `MotionEvent` baseline, pressure/time where available, and optional ONYX raw path. Original vector history and immutable document/layout/page identity are preserved. Format 3 supports independent answer annotations and migrates formats 1 and 2.
- **Capture:** activity, reader, geometry and interactive focus must all be eligible. Blocking dialogs suspend capture. Callbacks are session/page-owned; sealed/stale callbacks are rejected, safely attributable completed strokes are drained, and unfinished strokes are canceled. Uncertain vendor teardown blocks a second ONYX session; no undocumented recovery is attempted.
- **Erase/refresh:** ONYX eraser is disabled pending a verified supported path. Native eraser and palm rejection remain physical tests. Android invalidation and ONYX GU/GC calls describe software requests, not panel response.
- **Ask:** canned deterministic response only. Ask is disabled until valid semantic geometry exists.

## Dependencies and licensing

Resolved baseline runtime dependencies: Kotlin stdlib 2.1.21 (`org.jetbrains:annotations` 13.0) and `androidx.webkit:webkit` 1.16.0; transitives include AndroidX annotation/annotation-jvm 1.8.1, annotation-experimental 1.3.0, core 1.1.0, collection 1.0.0, lifecycle-runtime/common 2.0.0, versionedparcelable 1.1.0, and `org.jspecify:jspecify` 1.0.0. Their declared POM licenses are Apache-2.0. Test-only direct dependencies include JUnit 4.13.2, `org.json:json:20250107`, and AndroidX test runner 1.6.2.

ONYX adds `com.onyx.android.sdk:onyxsdk-pen:1.5.4.4`, `onyxsdk-device:1.3.5.3`, HiddenApiBypass 4.3, and AndroidX vector-drawable/animated 1.2.0. Resolved vendor transitives include ONYX base 1.8.5.5, baselite 1.1.1.3, penbrush 1.1.1.2, pennative 1.0.5, geometry 1.1.3.4 and commons-io 2.5; Fastjson2 2.0.48.android8; Retrofit 2.1.0; OkHttp/logging 4.10.0; Okio 3.0.0; Commons IO 2.13.0, Text 1.4, Lang 3.7 and Codec 1.13; RxJava 2.2.0/RxAndroid 2.1.0; EventBus 3.0.0; MMKV 1.0.19; Zip4j 2.11.5; FST 2.56 with Jackson Core 2.8.8/Javassist 3.21.0-GA/Objenesis 2.5.1; Joda-Time 2.10.14; UUID generator 4.1.0; SLF4J 1.7.36; EasyPermissions 0.2.1; AndroidX core 1.13.0, lifecycle 2.6.2, coroutines 1.6.4 and data binding 4.1.3, plus native pen/MMKV libraries. Gradle checksum verification covers resolved artifacts.

The ONYX POMs declare BSD-3-Clause and HiddenApiBypass declares Apache-2.0. Vendor AARs have no complete embedded license/NOTICE bundle. `com.jakewharton.hugo.fix:hugo-annotations:1.2.3` is packaged and declares GPL-3.0. Several transitive vendor artifacts have missing or conflicting license declarations (including ONYX commons-io/pennative, MMKV, Retrofit, Commons IO/Text/Codec and SLF4J). **Redistribution and legal clearance remain unresolved; do not publish or redistribute the ONYX APK.**

ONYX startup invokes broad process-local `HiddenApiBypass.addHiddenApiExemptions("")`. Required hidden classes and supported firmware ranges are undocumented. No exemption scope or global device security setting was changed. SDK/firmware compatibility remains a physical-device risk.

## Final P0-H physical campaign

Use the exact final APK hashes in the qualification report and record model, firmware, date and result per build:

1. On the original Go103, draw with ONYX enabled. Verify raw callbacks, committed vectors, live ink during motion, navigation and restart persistence.
2. Compare baseline and ONYX against stock BOOX Notes on the same display using at least 120-fps video and 30 strokes per path; record uncertainty, median/p95 visible latency, stalls and alignment.
3. Observe panel-visible GU/GC refresh and ghosting; software requests alone are not evidence.
4. Make a fresh unambiguous and ambiguous physical annotation; test native eraser and palm rejection.
5. Read/write for at least ten minutes, then use airplane mode and verify reader, ink and reopen behavior.

No server, firmware change, additional permission or hardware workaround is included in this lab.
