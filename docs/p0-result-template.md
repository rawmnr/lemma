# P0 qualification report — software and physical gates

## Status

- **P0-S: `P0_SOFTWARE_READY`.** Both variants build, deterministic JVM tests pass, synthetic Android instrumentation passes, and GitHub Actions passed its baseline and ONYX jobs.
- **P0-H: `P0_HARDWARE_CONDITIONAL`.** The maintainer chose ONYX after finding the standalone Android baseline too slow. The native eraser was waived for the Hardware Lab PR, not qualified; objective latency measurement remains unavailable.
- **Global P0: incomplete. `P1_0_IN_PROGRESS`** for backend and web only under the [conditional decision](adr/0001-conditional-p1-0-transition.md).

## Tested revisions and environment

- Reviewed baseline: `76c8e40420d95c2eb3678ebfdbe1b0b3dad62747`.
- App behavior/test source commit: `5055fb498b876cac56e440f7d4356d8765c9da84`. The launcher label/icon-only variant distinction was added in `dabef3ed0f1c27002cd0e03d1e68b1a4bad82ce8`.
- CI wrapper fix: `f9ef8a8b3f11c982a78df08e3e4c4a325221ca2d` invokes the non-executable checked-in wrapper via Bash.
- Tested app revision: `dabef3ed0f1c27002cd0e03d1e68b1a4bad82ce8`, based on dependency verification metadata from `9d76856515f04b02d92c30b88f27992e34b107ab`. Local baseline and ONYX commands and hosted CI passed.
- Hosted run: [GitHub Actions run 47889908634](https://github.com/rawmnr/lemma/actions/runs/47889908634), baseline and ONYX both successful on the tested revision.
- Host: Windows 10 x64, Temurin JDK 17.0.21.1+2, Gradle Wrapper 8.11.1, Android Gradle Plugin 8.9.2, Kotlin plugin 2.1.21, compile SDK/build tools 35/35.0.0, target SDK 34, min SDK 26.
- Device used for synthetic integration: original BOOX Go103, Android 12/API 32, firmware `2026-05-19_22-31_4.2-rel_0519_c76f35ce8`, display 1860×2480 at 300 dpi. Instrumentation used synthetic Android `MotionEvent`s and test data only—not a physical stylus/EMR/ONYX event. Package enablement was restored to its initial `disabled-user` state.

## Commands and build results

From the repository root:

```sh
bash apps/android/gradlew --no-daemon -p apps/android testDebugUnitTest assembleDebug assembleDebugAndroidTest
bash apps/android/gradlew --no-daemon -p apps/android -PonyxSdk=true testDebugUnitTest assembleDebug assembleDebugAndroidTest
```

Both requested Gradle commands completed `BUILD SUCCESSFUL` on app revision `dabef3ed0f1c27002cd0e03d1e68b1a4bad82ce8`. Each variant passed **41 JVM tests**: 11 `CaptureSessionsTest`, 13 `InkModelTest`, 17 `PageStoreTest`; zero failures. Both updated AndroidTest APKs compiled. The 5/5 synthetic Go103 instrumentation executions per variant were performed on the preceding APK hashes `f3b7523c3deae7efc9cca1395e90d6f98dc121b7651516a8775f10fbb67418d4` and `0ac34b1f63f7752ef469f1be3c7d1b55f34230f047641764629788a9023fbfb9`; they were not repeated after this label/icon-only update. AAPT confirmed both installed app labels and icon resource mappings, but the updated APKs were not installed on the Go103, so launcher rendering was not visually checked. No device input is attributed to the new APKs. Synthetic input is not physical stylus/EMR/ONYX validation.

| Variant | APK path | SHA-256 |
|---|---|---|
| Android baseline — **LEMMA BASELINE** | `apps/android/app/build/outputs/apk/debug/app-debug.apk` | `58273bd33196add5da183258b5103f189b84ce1fdcafd35ed68c51f9e69c6621` |
| Optional ONYX — **LEMMA ONYX** | `apps/android/app/build/onyx/outputs/apk/debug/app-debug.apk` | `187ef7d877023b823dee9c10ed9bd4ddad0e00d40e5711c0ee8ddf53a94e4035` |

AAPT permission checks: baseline requests no Android permissions. ONYX requests no Android system permission; it declares only `org.lemma.hardwarelab.onyx.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION`, scoped to the app.

### Build and CI warnings

Builds passed with non-fatal host/tool warnings: Git Bash could not query `ulimit -n`; the local Android SDK lacked an accepted/installed `platform-tools` package (a separate local `adb.exe` was used); manifest `tools:remove`/`tools:replace` entries reported no matching declarations; Kotlin reports deprecated system-bar APIs. ONYX additionally emits vendor `format_minutes_seconds` resource-format warnings and packages `libc++_shared.so`, `libmmkv.so`, `libneopen_jni.so`, and `libonyx_pen_touch_reader.so` unstripped. Hosted Actions warned that checkout/setup-java/Android setup actions target deprecated Node 20 and setup-java v4 will stop receiving updates. None caused a build failure. No warning was suppressed or mistaken for device evidence.

## P0-S readiness matrix

| Gate | Result | Evidence / remaining limit |
|---|---|---|
| S1 — non-blocking durable persistence | PASS | Immutable `PageKey` + `Sheet.Snapshot`; one sequential process writer; per-page revision ordering/coalescing; explicit dirty/pending/saving/saved/failed and retry; async reads; sync and replacement verification. Tests cover ordering, independent pages, failure/retry, interrupted `.new`/`.bak` recovery and latest durable reopen. Pending in-memory work can be lost on process death; contract is documented. |
| S2 — capture lifecycle/callback ownership | PASS | Explicit activity/reader/geometry/focus/modal eligibility; fake backend lifecycle, focus, geometry, teardown failures and stale callbacks tested. Completed callbacks are drained only while their session/page ownership remains valid; callbacks after sealing are rejected; unfinished strokes are canceled. Uncertain ONYX teardown prevents opening a second session. Device tests exercise synthetic modal/navigation/activity lifecycle only. |
| S3 — annotation integrity | PASS | Codec v3; formats 1 and 2 migrate to stable answer records. Multiple answers retain separate IDs, blocks, source stroke IDs, document/layout keys and timestamps. Erasure preserves history and answers; clear is explicit. Deterministic migration, restoration, invalid-reference, erase and independent-answer tests pass. |
| S4 — UI state consistency | PASS | Erase mode propagates to new surfaces; Pen Test Clear targets the active sheet; duplicate Clear removed; Reader Clear refreshes answer state; ONYX eraser disabled pending verified support; Ask requires valid geometry; failed loads return Home; delayed callbacks reject disposed/suspended readers; save failures remain visible. Synthetic reader tests pass. |
| S5 — deterministic tests | PASS, DEVICE RERUN DEFERRED | 41/41 JVM tests per variant passed and both updated AndroidTest APKs compiled. 5/5 synthetic Android instrumentation tests per variant passed on the preceding app APK hashes listed above, but were not rerun after the label/icon-only change. No physical pen input is represented. |
| S6 — CI | PASS | Minimal PR/push matrix uses JDK 17, SDK 35, wrapper-JAR SHA verification, Gradle dependency verification, read-only `contents`, baseline and ONYX build/test/AndroidTest compilation. Both jobs succeeded on revision `dabef3ed0f1c27002cd0e03d1e68b1a4bad82ce8`. No APK artifacts are published. |
| S7 — dependency/licensing audit | PASS WITH ONYX RESTRICTION | Runtime dependency trees and SHA-256 verification metadata are recorded. Baseline POMs declare Apache-2.0. ONYX includes BSD-3-Clause SDK POMs, Apache-2.0 HiddenApiBypass and GPL-3.0 `hugo-annotations`; AAR notices and several transitive license declarations are missing/conflicting. **No ONYX redistribution clearance is claimed.** |

## Persistence benchmark

Persistence benchmark data below applies only to the previously tested APKs (`f3b7523c3deae7efc9cca1395e90d6f98dc121b7651516a8775f10fbb67418d4` baseline and `0ac34b1f63f7752ef469f1be3c7d1b55f34230f047641764629788a9023fbfb9` ONYX), not the new label/icon APKs. It used synthetic data on the Go103: 500 strokes × 24 samples (12,000 samples), **341,357 serialized bytes**, 40 sequential saves. p50/p95 in milliseconds. “Write/sync/verify” includes file write, explicit `fd.sync()`, `finishWrite()`, and verification of the base bytes and absence of `.new`/`.bak`. “End-to-end durable” runs from request through successful completion; it is not UI-thread time.

| Stage (p50 / p95) | Baseline | ONYX |
|---|---:|---:|
| UI snapshot preparation | 0.554 / 1.443 | 0.216 / 0.453 |
| Queue submission | 0.415 / 0.759 | 0.192 / 0.362 |
| Background serialization | 46.137 / 52.701 | 46.028 / 56.964 |
| Background write + sync + verification | 11.892 / 13.948 | 11.512 / 14.664 |
| End-to-end durable completion | 57.798 / 71.648 | 58.834 / 75.738 |

The benchmark also logs queue wait, background-wait, write, sync, and finish/verify separately. It establishes stage timings for this synthetic sheet/device/run, not performance during physical handwriting. The previously supplied synchronous full-save benchmark—baseline p50/p95 63.219/74.160 ms; ONYX 66.340/73.736 ms; approximately 341 KB—remains historical evidence with no final-APK attribution. Do not compare it as an apples-to-apples improvement claim.

## Persistence durability boundary

The UI copies an immutable snapshot before submitting it. Workers receive only immutable page identity and snapshot objects, never a UI-owned `Sheet`. A single process writer serializes revisions; a newer request for one page cannot be overwritten by an older queued revision. A failed immutable snapshot remains available for explicit retry and stays visible through navigation and lifecycle transitions. Pause, destruction and shutdown enqueue, but do not synchronously wait for, disk I/O.

Android `AtomicFile.readFully()` can restore `.bak`; a stale `.new` is discarded when a base exists. A lone `.new` is not a valid saved page, and an interrupted first write without a base has no earlier durable page to recover. Android 12+ `finishWrite()` can log and swallow sync/close/rename failures. The writer explicitly syncs the file descriptor, runs `finishWrite()`, then verifies the base contents and that `.new`/`.bak` are absent; failures invoke `failWrite()` and are surfaced. The parent directory is not fsynced, so abrupt power loss can still lose a recently replaced filename. **Any requested snapshot not yet confirmed saved can be lost if the process is killed.** No background worker or queue survives process death.

## Historical physical evidence and provenance

These observations predate the current APKs and remain tied to their own provenance:

- ONYX physical stroke: exact earlier APK SHA-256 `7257237442b3012fefb719f4403b87e0bc1db615bb4c477c76eeb129355c88ab`; original Go103; one maintainer-drawn circle produced a 249-sample raw list, vector commit and save. The maintainer reported live aligned ink and “no perceived lag”; this is subjective and not a latency measurement.
- Android baseline physical stroke: 823 samples, event age 7 ms, first app `onDraw` 12 ms after app receipt. The observation’s exact APK SHA was not recorded; it is intentionally unassigned and is not attributed to either current APK.
- Other historical package/build observations apply only to their recorded APKs; no old measurement is attributed to the hashes in this report.

## Maintainer-reported physical observations — 2026-12-07

Device: BOOX Go103, Android 12, build `2026-05-19_22-31_4.2-rel_0519_c76f35ce8`, fingerprint `ONYX/BOOX_Tab_EEA/BOOX_Tab:12/SP1A.210812.016/2212291810:user/release-keys`. The two APKs were installed with `adb install -r`, matched the hashes below, and were enabled. No app data was cleared.

The following user-reported observations apply to **LEMMA ONYX**, SHA-256 `187ef7d877023b823dee9c10ed9bd4ddad0e00d40e5711c0ee8ddf53a94e4035`:

- ONYX selected successfully with no error; status read “awaiting raw input.” A fresh physical pen stroke rendered complete, aligned, and without apparent missing points. The UI showed no callback/sample count; none was captured from logs.
- The user perceived no ONYX-to-Notes latency and found ONYX similar to BOOX Notes. The Android backend felt slower, including when the standalone LEMMA BASELINE app was tried. No high-speed video or objective latency measurement was possible; both comparisons remain subjective.
- The stroke remained aligned after page navigation and after force-stop/relaunch.
- Page changes appeared fast and showed no visible ghosting. The user found no GU/GC controls in the app; no explicit refresh request was tested.
- A fresh unambiguous annotation anchored correctly. An ambiguous annotation offered an explicit choice; the earlier answer and ink remained.
- Palm rejection was reported as working. Ten minutes of reading/writing and the airplane-mode read/page/ink/reopen check were reported successful.
- The stylus has no physical eraser and the app toolbar eraser is disabled. The maintainer explicitly chose to skip this test for the PR; native eraser support remains **unverified and unsupported by the app UI**.

The standalone **LEMMA BASELINE** APK (SHA-256 `58273bd33196add5da183258b5103f189b84ce1fdcafd35ed68c51f9e69c6621`) was physically tried and felt too slow; the maintainer chose to continue with LEMMA ONYX. This is a subjective result, not a measured latency comparison.

## P0-H status and remaining evidence

The conditional authorization is not physical qualification. Outstanding evidence:

- Native eraser: waived by the maintainer for this PR; this is not a pass and no support is claimed.
- Objective latency comparison, only if recording equipment becomes available. Current ONYX-versus-Notes result is subjective.
- Raw callback/sample counts and explicit GU/GC panel-refresh observations were unavailable in this app session; page-turn appearance alone does not establish those measurements.

Do not attribute any current observation to another APK hash, claim exact callback counts or quantified latency, or treat untested items as passed. See [`docs/p0-hardware.md`](p0-hardware.md) for the campaign protocol.

