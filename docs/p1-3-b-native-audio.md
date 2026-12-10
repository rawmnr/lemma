# P1.3-B — Native audio capture (BOOX push-to-talk)

**Status:** `P1_3_B_SOFTWARE_READY`, `BOOX_HARDWARE_PARTIAL` (capture verified on device, end-to-end delivery not run in this session)
**Branch:** `p1/native-audio`
**Device / firmware under test:** BOOX Go 10.3 (`Go103`), `2026-05-19_22-31_4.2-rel_0519_c76f35ce8`
**Session date:** 2026-12-10

## Why

P1.3-A gated the WebView microphone correctly but the microphone itself is unusable in this
firmware's WebView: every `getUserMedia` variant fails with `NotReadableError: Could not start
audio source` while native capture works (root cause and evidence in
[p1-boox-qualification.md](p1-boox-qualification.md#microphone-diagnosis-2026-12-09-bounded)).
P1.3-B replaces only the capture source and keeps the rest of the pipeline:

```
native MediaRecorder (AAC/m4a, 16 kHz, mono, 64 kbps)
  → origin-restricted typed channel `window.lemmaAudio` (chunked base64)
  → existing POST /api/stt/transcribe (unchanged: auth, admission, bounds, provider routing)
  → editable question input (never auto-submitted)
```

## What was implemented

| Layer | Change |
| --- | --- |
| Shell capture | `NativeAudioCapture` — one `MediaRecorder` capture at a time, exact configuration proven by the on-device probe, temporary file in `cacheDir/stt/`, deleted on every termination path |
| Shell channel | `AudioBridge` (`window.lemmaAudio`) plus `OriginChannel`, the shared narrow channel both typed ports are now built on (`InkBridge` keeps its API and lost its duplicated plumbing) |
| Shell permission | `MicPermissionCoordinator` gained a native branch so the WebView flow and native capture share the single in-flight runtime `RECORD_AUDIO` slot |
| Shell lifecycle | `MainActivity` cancels capture on pause, navigation, server switch and destroy; deletes stale recordings at startup |
| Page capture | `nativeAudio.ts` (`NativeAudioRecorder`) implements the same `VoiceRecorder` surface as the browser recorder; `voice.ts` picks native capture inside the shell and the browser `MediaRecorder` everywhere else |
| Page flow | `AskPanel` unchanged apart from `createVoiceRecorder()`: same operation tokens, same anchor/conversation scoping, same stale-result fencing, same editable transcription, same explicit Ask |

Envelope contract (`AudioMessages`): page → shell `start`/`stop`/`cancel` with a `[A-Za-z0-9_-]`
operation token; shell → page `started`, ordered `chunk` (≤ 64 KiB base64) and one terminal
`ended` (mime, duration, bytes, reason `manual`/`auto`) or `failed`
(`denied`, `unsupported`, `busy`, `failed`, `cancelled`, `too_large`).

## Security model

- `window.lemmaAudio` is a `WebViewCompat.addWebMessageListener` port injected **only** into frames
  whose origin is exactly the configured server origin; subframes and foreign origins are rejected
  before parsing. No `@JavascriptInterface` and no callable native method exist.
- Every incoming envelope is version-checked, size-capped (512 chars) and type-checked; operation
  tokens are restricted to a safe alphabet and are used verbatim in the temporary filename
  (no path traversal).
- Native → page messages use the reply proxy of the last accepted message: a page that never opened
  the port receives nothing.
- Raw audio is never uploaded by the shell, never stored, and never exposed as a file path or URL.
  The temporary recording is deleted before the last chunk is posted.
- No TLS change, no bridge that executes JavaScript, no new dependency.

## Bounds and lifecycle

| Concern | Behaviour |
| --- | --- |
| Duration | hard cap 120 s (`AudioLimits.MAX_DURATION_MS`), identical to the browser cap and the server default; the cap ends the capture with reason `auto` |
| Size | finished file capped at 4 MiB (120 s ≈ 960 KiB); page transport cap 4 MiB mirrored; server keeps its own byte/duration limits |
| Concurrency | one capture at a time; a second `start` fails `busy` |
| Permission | at most one runtime request in flight **across** WebView and native flows; a competing request is refused, never swapped in |
| Cancel | recorder released, file deleted immediately, page discards already-received chunks |
| Stale callbacks | delivery generation bump on cancel drops a stop that raced a cancel; the page fences by operation token so a late chunk or result cannot land in another capture |
| Navigation / server switch | pending permission invalidated, capture cancelled, both channels retargeted to the new origin |
| Backgrounding | `onPause` cancels capture and releases the microphone |
| Process restart | leftover recordings in `cacheDir/stt/` are deleted at construction |

## Verification (automated, this session)

Commands run from `apps/android` unless noted.

| Check | Command | Result |
| --- | --- | --- |
| Reader JVM tests (incl. 5 new `AudioLimitsTest`, 5 new `AudioMessagesTest`, 8 new coordinator cases) | `./gradlew :reader:testDebugUnitTest` | PASS — 77 reader JVM tests, 0 failures |
| Web unit tests (11 new native-recorder cases) | `pnpm --filter @lemma/web test` | PASS — 70 tests |
| Web typecheck / eslint / prettier | `pnpm --filter @lemma/web typecheck`, `npx eslint`, `npx prettier` | PASS |
| Debug + instrumentation APK build | `./gradlew :reader:assembleDebug :reader:assembleDebugAndroidTest` | PASS |
| **On-device** native capture (silence, no spoken input) | `adb shell am instrument -w -e class org.lemma.app.NativeAudioCaptureInstrumentedTest org.lemma.app.test/androidx.test.runner.AndroidJUnitRunner` | PASS 4/4 on `C1084226` |

On-device evidence (`NativeAudioCaptureInstrumentedTest`, real `MediaRecorder` on the Go 10.3):

- `testSilenceCaptureProducesPlayableBytesAndCleansUp` — microphone opened, capture ran ~1.5 s,
  terminal `ended` with `mimeType=audio/mp4`, `reason=manual`, duration inside 1.0–10.0 s; chunk
  sequence contiguous from 0; concatenated base64 decoded to a non-empty payload (> 1000 bytes)
  whose bytes 4–7 are `ftyp` (ISO base media container); declared byte count equals the delivered
  count; `cacheDir/stt/` empty before delivery completes.
- `testCancelReleasesMicrophoneAndDeletesTheRecording` — `cancel` yields exactly one `failed`
  (`cancelled`) envelope and deletes the recording.
- `testSecondCaptureIsRefusedWhileOneIsActive` — a second `start` fails `busy`; the first capture is
  then cancelled cleanly.
- `testStaleRecordingFromAPreviousProcessIsDeletedOnStartup` — a planted leftover recording is gone
  after the capture controller is constructed.

Permission handling during the run: the test grants `RECORD_AUDIO` through `UiAutomation` and the
harness restores the initial device state afterwards (`adb shell pm revoke org.lemma.app
android.permission.RECORD_AUDIO`; revoking inside the test kills the instrumented process, which the
runner reports as a crash). This is an application permission only; no firmware, TLS or personal
data is touched.

## Not verified in this session (remaining gates)

| Gate | Status | Why |
| --- | --- | --- |
| Native capture → `POST /api/stt/transcribe` → editable transcription → explicit Ask, end to end on the device | **BLOCKED** | The local qualification stack needs Docker (Postgres, server, fake provider); the Docker engine was unavailable in this session and the maintainer was unavailable for the HTTPS/CA setup. Steps below. |
| Real speech recognition quality | **BLOCKED** | No real STT provider and no spoken input (explicitly out of scope for this session). |
| WebView bridge round trip on device (page `start` → native `started`/chunks → page upload) | **MANUAL_REQUIRED** | Exercised by unit tests on both sides and by the native capture test; the full page↔shell path needs the stack above. |
| Backgrounding/navigation cancel on device | **MANUAL_REQUIRED** | Covered by JVM/web tests and by code review of `onPause`/`loadServer`; not yet observed on hardware. |
| 120 s automatic cap on device | **MANUAL_REQUIRED** | The cap path is unit-testable but a 120 s on-device capture was not run in this session. |

Software evidence for the unchanged links: the server already validates `audio/mp4` payloads with
`ftyp` magic bytes (`apps/server/src/stt/audio.test.ts`), and the page upload path
(`sttApi.transcribe` + `AskPanel.transcribeRecording`) is untouched by this increment and covered by
the P1.3-A suites.

## Consolidated manual checklist (one maintainer session)

Prerequisites: local stack up (`docker compose --env-file .env -f deploy/compose.yaml -f
deploy/compose.test.yaml up -d --wait`), HTTPS proxy on `8443`, `adb reverse tcp:8443 tcp:8443`,
debug build installed with `apps/android/prefill.local` pointing at the stack, disposable account.

1. Open a lesson, select a paragraph, open Ask, press the microphone. Expect: OS/Android
   permission prompt on first use (grant it), then a live recording state.
2. Stop after ~3 s. Expect the transcription in the editable input, not submitted; the provider
   call hits the deterministic fake provider (server log shows one `POST /v1/audio/transcriptions`).
3. Edit the transcription and press Ask. Expect the answer for the edited question on the same
   block, with the original transcription still distinguishable.
4. Press the microphone and immediately Cancel. Expect no transcription, no upload, and no file in
   the app's cache (`adb shell run-as org.lemma.app ls cache/stt`, empty).
5. Start a recording, then press Home (background). Return: capture stopped, no transcription
   arrived, `cache/stt` empty.
6. Start a recording, then navigate away (page turn / leave the document). Return: no stale
   transcription in any other conversation.
7. Deny the permission once, then retry and grant: first attempt shows the denied message, the
   second records normally.
8. Start a recording and leave it running: after 120 s it ends by itself and the (empty or silent)
   transcription flow completes with reason `auto`.
9. Switch the account (sign out/in) during a recording: no transcription lands in the other
   account, and no recording file remains.
10. Confirm browser dictation is unchanged in a desktop browser on the same server (WebView path is
    not selected there).
11. Optional, real quality gate: configure a real Whisper-compatible provider, speak a short
    sentence, verify a sensible transcription and the editable-then-submit flow.

## Production LOC delta

| Area | Production | Tests |
| --- | --- | --- |
| Android reader (Kotlin) | +774 / −104 across 8 files (`NativeAudioCapture` 301, `AudioMessages` 123, `OriginChannel` 108, `MainActivity` +82/−10, `AudioLimits` 54, `MicPermissionCoordinator` +52/−9, `AudioBridge` 39, `InkBridge` +15/−85) | +415 (`NativeAudioCaptureInstrumentedTest` 194, `AudioMessagesTest` 87, `MicPermissionCoordinatorTest` +77, `AudioLimitsTest` 57) |
| Web (TypeScript) | +426 / −4 across 4 files (`nativeAudio.ts` 384, `voice.ts` 20, `stt.ts` +17/−1, `AskPanel.tsx` +5/−3) | +270 (`nativeAudio.test.ts`) |
| Server / contracts / backend | 0 | 0 |

No new dependency in any module.
