# P1 physical BOOX Go 10.3 qualification — production reader + P1 interactions

Branch `p1/boox-qualification`, 2026-12-09. Autonomous ADB/CDP campaign against the real
device and a disposable HTTPS deployment. Classifications: `PASS_DEVICE`, `FAIL_DEVICE`,
`BLOCKED`, `MANUAL_REQUIRED`, `MOCK_ONLY`.

## Device and environment (recorded 2026-12-09)

| Fact | Value |
|---|---|
| Model / product | ONYX Go103 (`BOOX_Tab_EEA` / `BOOX_Tab`), original Go 10.3 |
| Android / SDK | 12 / API 32, security patch 2025-03-01, `arm64-v8a` |
| Firmware build | `2026-05-19_22-31_4.2-rel_0519_c76f35ce8` (fingerprint `ONYX/BOOX_Tab_EEA/BOOX_Tab:12/SP1A.210812.016/2212291810:user/release-keys`) |
| Display | 1860×2480 @ 300 dpi, 40 fps mode, `appVsyncOff` (no continuous vsync) |
| System WebView | `com.google.android.webview` **158.0.8127.92** (minSdk 32); service-worker feature present; CDP socket `webview_devtools_remote_<pid>` |
| Reader APK | `apps/android/reader/build/outputs/apk/debug/reader-debug.apk`, SHA-256 `c4664662c9f490b275035cee110a055f031de7d54d87f329661a37737b7b69f9` (mic coordinator + debug-only probe/flags; earlier builds `d275e529…`, `e0695997…`) |

Test deployment: `deploy/compose.yaml` + `compose.test.yaml` (PostgreSQL 18.6, app, worker,
deterministic fake provider incl. a deterministic `POST /v1/audio/transcriptions`) bound to
loopback, fronted by a local HTTPS proxy on `127.0.0.1:8443` with a throwaway CA
(`LEMMA Boox Qualification Test CA`, SAN `127.0.0.1`), reached from the device over
`adb reverse tcp:8443`. TLS was never bypassed: the CA was installed as a **user** certificate
(by the maintainer, via Settings) and only the **debug** build trusts user anchors
(`reader/src/debug/res/xml/network_security_config.xml`); release trusts system anchors only.
Disposable accounts `admin@boox-qual.test`, `learner-a/b-1796802332@boox-qual.test`.
WebView debugging was enabled in the **debug build only** (`DebugFlags.WEB_CONTENTS_DEBUGGING`,
release compiles `false`) and used locally over `adb forward`; it is not present in release
artifacts.

## Results

| # | Check | Classification | Evidence |
|---|---|---|---|
| 1 | Cold launch, server-URL config UI, HTTPS load of configured origin | PASS_DEVICE | `screenshots/boox-qualification/boox-qual-cold7.png`, `boox-qual-conn4.png` (sign-in page over `https://127.0.0.1:8443/`) |
| 2 | Real deployed-server authentication; wrong credentials rejected | PASS_DEVICE | `boox-qual-signin3.png` (signed in as Qual Learner A); invalid-password attempt shown rejected |
| 3 | Session cookie survives process kill (force-stop + relaunch) | PASS_DEVICE | still signed in after `am force-stop` + relaunch |
| 4 | Library + published scientific lesson rendering, KaTeX math, math-injection neutralized (`\href{…attacker.invalid…}` renders as text, 0 external links) | PASS_DEVICE | `boox-qual-reader1.png`; DOM probe: 6 math nodes, `a[href^="http"]` count 0 |
| 5 | Pagination (21-block lesson → 7 pages), page-local geometry stable (block width 586 px, x=202) | PASS_DEVICE | `boox-qual-page4.png` ("Page 4 of 7"); **after** fixing rAF starvation (root cause below) |
| 6 | Reading-position recovery after process kill | PASS_DEVICE | force-stop → relaunch → "Page 4 of 7" restored from localStorage |
| 7 | Contextual Ask on a selected block → queued run → fake margin tutor answer rendered | PASS_DEVICE | `boox-qual-ask1.png`; answer "Margin tutor answer: the total energy stays constant…" with KaTeX |
| 8 | Ask history persists across process restart | PASS_DEVICE | "Previous asks on this block — Why is energy conserved?" after relaunch |
| 9 | Download for offline → server link killed → cold offline reopen at `/` (OFFLINE shell + downloaded lesson, position kept) → reconnect revalidates session | PASS_DEVICE | DOM probes: "OFFLINE", "1 offline", "Page 4 of 7", then OFFLINE cleared on reconnect |
| 10 | Session revocation (admin disable) → 401 → sign-in page, private caches cleared (only `lemma-shell-v1` remains) | PASS_DEVICE | `boox-qual-revoked.png`; `caches.keys()` after revocation |
| 11 | Account isolation on-device: learner B signs in, empty library, 404 on A's document, A's offline caches gone | PASS_DEVICE | DOM/`/api/documents` probes as B; server-side 404 confirmed |
| 12 | Origin guard: cross-origin `location.href`, `fetch`, XHR to `attacker.invalid` all blocked | PASS_DEVICE | URL unchanged after nav attempt; fetch/XHR error; `LemmaReader` block logs |
| 13 | STT status + `POST /api/stt/transcribe` from the device WebView (synthetic WebM, authorized anchor) → fake Whisper answer | PASS_DEVICE | `200 {"text":"Pourquoi le ciel est-il bleu ?","model":"whisper-fake"}`; as learner B the same call is 404 (anchor authorization) |
| 14 | RECORD_AUDIO runtime dialog: explicit deny → `NotAllowedError`; grant → `granted=true` and WebView permission request granted | PASS_DEVICE | `boox-qual-permgrant2.png` (system dialog); `pm`/`dumpsys` state; GUM error names |
| 15 | Audio capture track start (`getUserMedia` → `NotReadableError: Could not start audio source`) on all constraint variants | **FAIL_DEVICE — root-caused, platform-side** | See "Microphone diagnosis" below: native capture works on this device; the WebView/Chromium audio path fails selecting a communication input device on this firmware |
| 15b | Native `AudioRecord` (6 standard configs) and `MediaRecorder` (AAC 16 kHz mono) captures via debug-only probe | PASS_DEVICE (native) | all configs `initState=1 recState=3`, thousands of samples read, non-zero RMS/max; probe logs aggregates only, no raw audio retained |
| 16 | Persistent tutor conversation follow-ups on the physical reader (ask → follow-up → reload → resume) | PASS_DEVICE | conversation `29bff5d2…` reopened after reload with both turns and 2 committed answers; `screenshots/boox-qualification/boox-qual-conversation.png` |
| 16 | Hardware Lab instrumented suites on-device: baseline 5/5, ONYX 5/5 | MOCK_ONLY | synthetic `MotionEvent`s; not physical pen evidence |
| 17 | ONYX SDK init on launch (lab app) | MOCK_ONLY / partial | app launches; no ONYX stroke callbacks without physical pen |
| 18 | Physical pen latency vs stock Notes, eraser, palm rejection, GU/GC panel-visible refresh, sustained 10-min session, airplane-mode reopen | MANUAL_REQUIRED | see checklist below; **not** claimed from ADB screenshots |

## Root causes found and fixed on this branch

1. **Reader crash on first microphone request (FAIL→fixed).** `LemmaWebChromeClient`'s
   override `onPermissionRequest` called itself (member shadowed the constructor property),
   causing `StackOverflowError` and a native WebView crash on the device. Constructor
   callbacks renamed (`onRequest`/`onRequestCanceled`). Reproduced twice on-device
   (logcat `FATAL EXCEPTION … StackOverflowError`), then verified fixed.
2. **Pagination stalled on the e-ink WebView (FAIL→fixed).** This panel has no continuous
   vsync, so Chromium never issued a `requestAnimationFrame`; `DocumentView` measured layout
   only inside rAF and stayed at "Page – of –" with all blocks hidden. Measurement now runs on
   the next frame when one arrives, otherwise after a 250 ms fallback, extracted into
   `apps/web/src/measureSchedule.ts` with a regression test proving measurement still happens
   when rAF never fires (`measureSchedule.test.ts`, 4 tests). Verified on-device: 7 pages
   render and navigate.
3. **Fake provider lacked a Whisper endpoint.** Added a deterministic
   `POST /v1/audio/transcriptions` to `deploy/fake-provider.mjs` (audio body read and
   discarded, fixed text) so on-device STT can be exercised end-to-end.

## Microphone integration implemented (`:reader`)

- `AndroidManifest`: `RECORD_AUDIO` declared, requested at runtime only.
- `MicPermissionGate` (pure, unit-tested): grant only audio-only capture, only for the exact
  configured HTTPS origin, only while the runtime permission is held; deny everything else.
- `MainActivity`: `WebChromeClient.onPermissionRequest` routed through `MicPermissionCoordinator`
  (pure, JVM-tested): audio-only + exact configured HTTPS origin via `MicPermissionGate`; at
  most **one** Android runtime request in flight — competing WebView requests are denied
  (`DENY_RUNTIME_BUSY`), never swapped in for the original, and the runtime request survives
  page cancellation. On the runtime callback the original request identity, its origin against
  the *current* configured origin, and the actual `checkSelfPermission` state are all
  revalidated before `grant()`. Server-settings changes/navigation invalidate the pending WebView
  request; `onPause`/`onDestroy` deny it (lifecycle-safe). Regression tests cover
  cancellation-A-then-B-before-A-callback and origin-change invalidation.
- Debug-only native `AudioProbe` (`src/debug`, intent extra `audio_probe=1`) for the bounded
  microphone diagnosis above: `READ_NON_BLOCKING` reads against a monotonic `nanoTime` deadline
  (500 ms per config, 10 s total), `finally`-based stop/release, stale probe file removed before
  and after each run; only aggregates are logged, no raw audio retained. Never compiled into
  release.
- Debug-only: user-CA trust anchor and CDP flag (see above); release artifacts unchanged.

## Microphone diagnosis (2026-12-09, bounded)

Symptom: `getUserMedia({audio:true})` in the reader WebView → `NotReadableError: Could not
start audio source` on every constraint variant, while the permission layer was demonstrably
working (denied → `NotAllowedError`; granted → NotReadable, and the system dialog plus
`dumpsys` showed `RECORD_AUDIO: granted=true`, appop `mode=foreground` after `pm grant`).

Evidence collected:

- Audio HAL/policy: input devices present (`primary input`, VOIP_TX, back mic…), sampling
  rates 8000–48000, PCM_16, channel masks mono/stereo; mic not muted (`mic mute … false`).
- AppOps: our app `RECORD_AUDIO: mode=ignore` right after `pm revoke` (vs `mode=foreground`
  for the stock recorder `com.onyx.voicerecorder`); `pm grant` restores `mode=foreground`.
  Not the blocker — NotReadableError persisted with mode=foreground.
- Chromium logcat during the failing GUM call:
  `ERROR:media/audio/android/audio_manager_android.cc:888] Unable to select communication device!`
- `dumpsys audio`: `Computed Preferred communication device: null` (active communication
  device is an *output*: earpiece).
- Debug-only native probe (`AudioProbe`, `src/debug` only, triggered by `--es audio_probe 1`):
  `AudioRecord` at 8000/16000/44100/48000 Hz mono and 16000/44100 Hz stereo all initialized
  (`state=1`), started (`recordingState=3`), and read real samples over 500 ms
  (e.g. 48 kHz mono: 21120 samples, rms 216, max 1004); `MediaRecorder` AAC 16 kHz mono
  completed (6304 bytes). Only init status, read counts and aggregate RMS/max were logged;
  the probe output file is deleted immediately and buffers are discarded.

Conclusion: the failure is **WebView-specific**. Native Android capture works on this device;
Chromium 158's audio manager aborts capture because this BOOX firmware's audio policy exposes
no selectable communication *input* device. There is no application-level fix inside the page;
the follow-up increment P1.3-B therefore captures audio natively in the shell and hands the bytes
to the page through an origin-restricted channel (report: [p1-3-b-native-audio.md](p1-3-b-native-audio.md)),
so this remains a platform limitation for WebView `getUserMedia` on firmware
`2026-05-19_22-31_4.2-rel_0519_c76f35ce8`, not for LEMMA dictation. The manual stock-recorder/Chrome
check below can confirm whether the vendor browser hits the same path.

## Manual checklist (one person, one session)

1. Stock BOOX voice recorder: record 5 s — does the mic work outside WebView? (isolates #15)
2. Chrome on the same HTTPS origin: Dictate/getUserMedia — WebView-specific or platform-wide?
3. LEMMA ONYX lab: draw 30 strokes vs stock Notes with ≥120 fps external video; record median/p95 pen-to-photon (disclose frame uncertainty).
4. Native eraser and palm rejection on fresh annotations; ambiguous margin annotation choice.
5. GU partial / GC full refresh panel observation (photos), ghosting after page turns.
6. Sustained read+ask session ≥10 min; then airplane mode: reopen downloaded lesson offline.
7. Native dictation with the local stack (P1.3-B): capture → transcription in the editable input →
   explicit Ask, cancel/background/navigation cleanup, permission deny-then-grant, and the
   automatic 120 s cap. Full checklist: [p1-3-b-native-audio.md](p1-3-b-native-audio.md#consolidated-manual-checklist-one-maintainer-session).

## Cleanup performed / required

`adb reverse`/`adb forward` removed at session end; throwaway CA removed from the device
user store; `/sdcard/lemma-qual-ca.der` and `/sdcard/Download/lemma-qual-ca.crt` deleted;
sideloaded packages returned to their initial disabled-user state; test stack stays loopback-only.
