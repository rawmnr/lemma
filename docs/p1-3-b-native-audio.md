# P1.3-B — Native audio capture (BOOX push-to-talk)

**Status:** `P1_3_B_HARDWARE_QUALIFIED` (deployed end-to-end dictation verified on the physical device; real speech recognition quality remains `BLOCKED` on a real provider)
**Branch:** `p1/native-audio` (PR #14)
**Device / firmware under test:** BOOX Go 10.3 (`Go103`), `2026-05-19_22-31_4.2-rel_0519_c76f35ce8`
**Session dates:** 2026-12-10 (implementation), 2026-12-10 (review corrections), 2026-12-10 (deployed device qualification)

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
| Shell capture | `NativeAudioCapture` — one `MediaRecorder` capture at a time at the configuration the on-device probe proved, temporary file in `cacheDir/stt/`, deleted on every termination path |
| Shell lifecycle | `AudioCaptureState` — the pure state machine that fences the *whole* capture (permission wait, recording, finalization, delivery) and invalidates an in-flight delivery on cancel, backgrounding, navigation, origin change and destroy |
| Shell channel | `AudioBridge` (`window.lemmaAudio`) and `OriginChannel`, the shared narrow channel both typed ports are now built on; every admitted message carries a `PageReply` bound to its own page attachment |
| Shell permission | `MicPermissionCoordinator` owns the single in-flight runtime `RECORD_AUDIO` slot for both requester kinds and retires it on the callback, always |
| Shell lifecycle hooks | `MainActivity` cancels capture on pause, settings screen, page navigation, server switch and destroy; deletes stale recordings at startup; refuses capture outside the visible foreground reader |
| Page capture | `nativeAudio.ts` (`NativeAudioRecorder`) implements the same `VoiceRecorder` surface as the browser recorder, with start/terminal deadlines and exact terminal validation; `voice.ts` picks native capture inside the shell and the browser `MediaRecorder` everywhere else |
| Page flow | `AskPanel` unchanged apart from `createVoiceRecorder()`: same operation tokens, same anchor/conversation scoping, same stale-result fencing, same editable transcription, same explicit Ask |

Envelope contract (`AudioMessages`): page → shell `start`/`stop`/`cancel` with a `[A-Za-z0-9_-]`
operation token; shell → page `started`, ordered `chunk` (≤ 64 KiB base64) and one terminal
`ended` (mime, duration, bytes, reason `manual`/`auto`) or `failed`
(`denied`, `unsupported`, `busy`, `failed`, `cancelled`, `too_large`, `inactive`).

## Security model

- `window.lemmaAudio` is a `WebViewCompat.addWebMessageListener` port injected **only** into frames
  whose origin is exactly the configured server origin; subframes and foreign origins are rejected
  before parsing. No `@JavascriptInterface` and no callable native method exist.
- Every incoming envelope is version-checked, size-capped (512 chars) and type-checked; operation
  tokens are restricted to a safe alphabet and are used in the temporary filename together with the
  capture token (no path traversal, no name collision between captures).
- Native → page messages go through a reply bound to the attachment the operation was started on.
  After a detach or retarget (other origin, navigation) that reply is dead, so a capture can never
  deliver into a page that did not ask for it.
- Raw audio is never uploaded by the shell, never stored, and never exposed as a file path or URL.
  The temporary recording is deleted before the last chunk is posted.
- No TLS change, no bridge that executes JavaScript, no new dependency.

## Bounds and lifecycle

| Concern | Behaviour |
| --- | --- |
| Duration | hard cap 120 s (`AudioLimits.MAX_DURATION_MS`), identical to the browser cap and the server default; enforced by our own timer, by `MediaRecorder.setMaxDuration` and by the info listener; the cap ends the capture with reason `auto` |
| Size | finished file capped at 4 MiB (120 s ≈ 960 KiB) via `setMaxFileSize` and a bounded read that rejects an oversized payload *before* allocating it; page transport cap 4 MiB mirrored; server keeps its own limits |
| Concurrency | one capture at a time from `start` until its delivery settled; a second `start` fails `busy` |
| Permission | at most one runtime request in flight across WebView and native flows; a competing request is refused, never swapped in; the slot is retired by the callback alone, even when the operation was cancelled or the activity was backgrounded while the dialog was up |
| Cancel | recorder released, file deleted immediately, delivery invalidated, page discards already-received chunks |
| Stale callbacks | stop/cancel/permission results from an older operation are ignored; a stale cancel cannot touch a newer capture; the page fences by operation token |
| Navigation / server switch / settings | pending permission invalidated, capture cancelled, both channels retargeted |
| Backgrounding | `onPause` cancels capture and releases the microphone; a leading dialog is answered into nothing |
| Process restart | leftover recordings in `cacheDir/stt/` are deleted at construction |
| Page-side failure | `start` has a 60 s deadline, the terminal envelope 140 s; a failed `stop` post fails the capture instead of hanging; a declared size that does not match the decoded bytes, an empty payload, an unexpected container or an impossible duration is rejected before upload, and buffers are cleared on every path |

## Verification (automated)

Commands run from `apps/android` unless noted.

| Check | Command | Result |
| --- | --- | --- |
| Reader JVM tests | `./gradlew :reader:testDebugUnitTest` | PASS — 91 tests, 0 failures (`AudioCaptureStateTest` 10 incl. a delayed callback for A after B started, `AudioLimitsTest` 8 incl. bounded read, `AudioMessagesTest` 5, `MicPermissionCoordinatorTest` 19 incl. deny→retry, pause→deny→retry and cross-kind slot cases) |
| Web unit tests | `pnpm --filter @lemma/web test` | PASS — 81 tests (`nativeAudio.test.ts` 22: lifecycle, transport cap, lost stop, missing terminal, declared-size mismatch, empty payload, MIME, duration, cancel clearing buffers) |
| Web typecheck / eslint / prettier | `pnpm --filter @lemma/web typecheck`, `npx eslint`, `npx prettier --check` | PASS |
| Browser integration (fake native port → Ask → fake STT → edit → explicit Ask) | `npx playwright test e2e/stt-native.spec.ts` against the built app | PASS — 3 specs |
| Browser regression (existing Ask/STT specs) | `npx playwright test e2e/stt.spec.ts e2e/ask.spec.ts` | PASS — 17 specs |
| Both Gradle variants (APK + instrumentation APK) | `./gradlew testDebugUnitTest assembleDebug assembleDebugAndroidTest` and with `-PonyxSdk=true` | PASS |
| **On-device** instrumentation | `adb shell am instrument -w -e class org.lemma.app.AudioBridgeInstrumentedTest,org.lemma.app.NativeAudioCaptureInstrumentedTest ...` (this pass: the two fast classes and the new regressions; the 120 s cap was not repeated) | PASS 11/11 (131 s) on `C1084226` |

On-device evidence, all on the Go 10.3 with a real microphone and real `MediaRecorder` (silence, no
spoken input):

- `AudioBridgeInstrumentedTest.testPageDrivenCaptureRoundTrip` — a page served from the isolated
  local HTTPS origin `https://appassets.androidplatform.net` drives `window.lemmaAudio` exactly as
  the web app does: `started` arrived, the recording came back as contiguous chunks, the declared
  byte count equalled the delivered bytes, the container was `audio/mp4`, the reason `manual` and the
  duration plausible. This is the real WebMessageListener, real envelope parser, real capture and
  real reply path — no mock.
- `AudioBridgeInstrumentedTest.testRepliesAreBoundToTheOriginatingAttachment` — after the channel is
  retargeted (navigation / other origin), a reply handle from the previous attachment delivers
  nothing.
- `AudioBridgeInstrumentedTest.testReloadDuringCaptureDropsTheRecordingAndKeepsTheChannelUsable` — a
  real main-frame reload during a capture: the new document receives no `started`/chunk/`ended` from
  the cancelled capture, the reply bound to the replaced document delivers nothing, and the same
  channel still serves the new document (a second capture runs and delivers its own bytes).
- `NativeAudioCaptureInstrumentedTest` (9 tests run in this pass, the 120 s cap test omitted after it
  was already qualified) — real capture bytes (`ftyp` container, > 1 KiB, contiguous chunks, declared
  size equals delivered size, empty `cache/stt/` before delivery), cancel, the busy refusal, a refused
  capture outside the foreground reader (`inactive`), delivery invalidation after stop (`cancelAll`
  during the async read posts no chunk and no `ended`), a stale cancel that leaves the newer capture
  untouched, a stale operation that cannot release a newer capture (no envelope for A, B still records
  and delivers its own bytes), permission denial then retry after the operation was cancelled by
  backgrounding, and startup cleanup of a recording left by a previous process. The 120 s cap was
  qualified earlier in this session (capture ended itself with reason `auto` at 118–122 s).

Permission handling during the runs: the tests grant `RECORD_AUDIO` through `UiAutomation` and the
harness restores the initial device state afterwards (`adb shell pm revoke org.lemma.app
android.permission.RECORD_AUDIO`; revoking inside the test kills the instrumented process, which the
runner reports as a crash). This is an application permission only; no firmware, TLS or personal
data is touched.

## Not verified (remaining gates)

| Gate | Status | Evidence |
| --- | --- | --- |
| Native capture → deployed `POST /api/stt/transcribe` → editable transcription → explicit Ask **on the device** | **PASS_DEVICE** | See "Deployed device qualification" below |
| Real speech recognition quality | **BLOCKED** | The configured route is the deterministic fake (`whisper-fake`); no real provider and no spoken input (explicitly out of scope) |

Everything else previously listed as manual is now automated on the device: permission denial and
retry, background/navigation cancellation, delivery fencing, the busy refusal and the 120 s cap, and
the deployed end-to-end flow itself was run on the hardware (above).

## Deployed device qualification (2026-12-10)

Stack: `docker compose --env-file .env -f deploy/compose.yaml -f deploy/compose.test.yaml up -d`
(postgres, app, worker, fake provider), HTTPS reverse proxy on `8443` -> `127.0.0.1:3000`,
`adb reverse tcp:8443 tcp:8443`, debug `:reader` build with `apps/android/prefill.local` pointing at
`https://127.0.0.1:8443` and the disposable account `learner-a-1796802332@boox-qual.test` (owner of
two published lessons). Route `speech_to_text` -> `whisper-fake` on the deterministic fake provider;
`margin_tutoring` -> the same fake provider.

TLS: the throwaway local CA was **bundled into the debug APK only** (`src/debug/res/raw` trust
anchor, removed after the run). The device trust store was not touched, no lock screen was created,
no browser setting was loosened and release trust is unchanged.

Driven over the debug WebView's CDP endpoint (`adb forward`), which is debug-only and already part of
the qualification harness; no pen or spoken input was used.

| Step | Observed |
| --- | --- |
| Prefill sign-in through the shell | `LemmaReader: Prefill sign-in HTTP 200`, Home page rendered as the disposable learner |
| Dictation left running (automatic cap) | `Native capture '...' delivered: 967181 bytes, 120001 ms, reason=auto`; the transcription landed in the editable input |
| Provider-down control (`docker compose stop fake-provider`, same dictation) | explicit `The transcription provider failed - try again.` and nothing inserted, so the text can only come from the server -> provider path |
| Dictation, manual stop (~3 s) | `Native capture '...' delivered: 24965 bytes, 3142 ms, reason=manual`; input filled with the provider's deterministic transcription `Pourquoi le ciel est-il bleu ?` plus the note "review and edit before asking. Nothing is submitted until you press Ask" |
| Learner edit then explicit Ask | question edited to `Pourquoi le ciel est-il bleu, exactement ?`, submitted once; the same block's history records that **edited** question as `Succeeded` with the tutor answer (`Margin tutor answer: the total energy stays constant in a closed system.`) |
| Temporary recordings | `adb shell run-as org.lemma.app ls cache/stt` empty after every capture |

Cleanup: `adb reverse`/`forward` removed, the temporary CA bundle and debug trust-anchor edit
reverted (plain debug APK reinstalled), `prefill.local` restored to the LAN URL, `RECORD_AUDIO`
revoked back to the device's initial denied state. No firmware, TLS or personal data change; the
stack runs on loopback/LAN only.

## Consolidated manual checklist (one maintainer session)

Prerequisites: local stack up (`docker compose --env-file .env -f deploy/compose.yaml -f
deploy/compose.test.yaml up -d --wait`), HTTPS proxy on `8443`, `adb reverse tcp:8443 tcp:8443`,
debug build installed with `apps/android/prefill.local` pointing at the stack, disposable account.

1. Open a lesson, select a paragraph, open Ask, press the microphone. Expect: OS/Android
   permission prompt on first use (grant it), then a live recording state.
2. Stop after ~3 s. Expect the transcription in the editable input, not submitted; the provider call
   hits the deterministic fake provider (server log shows one `POST /v1/audio/transcriptions`).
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
10. Confirm browser dictation is unchanged in a desktop browser on the same server (the shell port is
    absent there, so the WebView/browser path is used).
11. Real quality gate: configure a real Whisper-compatible provider, speak a short sentence, verify a
    sensible transcription and the editable-then-submit flow.

## Production LOC delta (whole PR)

| Area | Production | Tests |
| --- | --- | --- |
| Android reader (Kotlin) | +1106 / −161 across 9 files: `NativeAudioCapture` 380, `OriginChannel` 145, `AudioMessages` 126, `MicPermissionCoordinator` +105/−42, `MainActivity` +112/−34, `AudioCaptureState` 87, `AudioLimits` 74, `AudioBridge` 54, `InkBridge` +23/−85 | +1058 across 5 files: `NativeAudioCaptureInstrumentedTest` 364, `AudioBridgeInstrumentedTest` 277, `AudioCaptureStateTest` 113, `MicPermissionCoordinatorTest` +111/−11, `AudioLimitsTest` 88, `AudioMessagesTest` 87 |
| Web (TypeScript) | +538 / −4 across 4 files: `nativeAudio.ts` 496, `voice.ts` 20, `stt.ts` +17/−1, `AskPanel.tsx` +5/−3 | +792: `nativeAudio.test.ts` 438, `e2e/stt-native.spec.ts` 354 |
| Server / contracts / backend | 0 | 0 |

No new dependency in any module.
