# P0 reader and ink candidate

Status: PENDING HARDWARE VALIDATION. The WebView reader, standard Android stylus baseline, semantic Ask flow, persistence, and optional ONYX SDK initialization were exercised on the attached original Go103. ONYX raw callbacks and true visible latency remain unverified.

## Decision

Build the reproducible baseline APK with stock Android `MotionEvent` stylus events, a native transparent ink view, and a bundled two-page fixed-layout local HTML document hosted by WebView. Keep TouchHelper and EPD refresh in a separately built opt-in variant, not a dependency of the baseline APK.

## Evidence and tradeoffs

- The official Onyx demo at [`ec512c79c0d3`](https://github.com/onyx-intl/OnyxAndroidDemo/tree/ec512c79c0d3) contains a `TouchHelper` + WebView example and uses `onyxsdk-pen:1.5.4.4` and `onyxsdk-device:1.3.5.3`.
- GitHub issue [#129](https://github.com/onyx-intl/OnyxAndroidDemo/issues/129) remains unanswered. A separate [pinned Go103 probe](https://github.com/ignasiesbr/draw-in-boox/blob/4c2ec31ab74c3b4ecd74a159bd20c81dee20d53/docs/HANDOFF.md#L614-L637) reports five committed strokes on the exact model and current firmware after process-local HiddenApiBypass, `ResManager.init`, and `RxBaseAction.init`. This is corroborating evidence, not LEMMA validation.
- The LEMMA ONYX variant compiles with vendor `proxy-public` transitive artifacts. On the connected Go103 it installed/launched, initialized TouchHelper, opened raw drawing, and reported input enabled after backend selection/resume. No LEMMA raw callback or physical live preview was observed. It remains optional and explicitly falls back to Android.
- Pinned ONYX POMs declare BSD-3-Clause, but AAR notices are absent and some transitive licenses remain unclear/conflicting. Keep this variant local/experimental; do not redistribute until license obligations are resolved.
- WebView preserves semantic HTML blocks and deterministic page IDs. A native overlay shares a measured parent with the fixed reader; geometry was physically visible at viewport 1378×1961 view px / 735×1046 CSS px / DPR 1.875, with alignment and persistence exercised on the target.
- The baseline Android Canvas path has less vendor risk, but its event and draw callbacks are not a substitute for accelerated e-ink rendering. Visible latency, ghosting, palm rejection, and comparison against BOOX Notes remain physical-device experiments.

## Alternatives not selected

- ONYX TouchHelper as the only input path: rejected because LEMMA callbacks/live ink remain unverified; retain the Android fallback.
- WebView ink without native overlay: rejected because browser pointer dispatch and refresh are less controlled than a dedicated native ink view.
- Native page rasterizer: not needed for a bundled deterministic HTML fixture; would discard the semantic DOM mapping required by H06.
- Host/daemon architecture: out of P0 scope and unnecessary for offline reader qualification.
- Firmware-derived SDK binaries or system libraries from third-party repos: excluded because provenance/licensing is unsuitable and compatibility is unknown.

## Physical gate

On the attached original `Go103` (Android 12/API 32, firmware `2026-05-19_22-31_4.2-rel_0519_c76f35ce8`), baseline reader, standard stylus ink, ambiguous/explicit semantic selection, canned response, page navigation and restore after force-stop were observed. The final optional ONYX build also initialized TouchHelper and reported raw input enabled on this device. Evidence is not sufficient to choose a production ink backend: ONYX callbacks/live preview, H04 latency, H05 ghosting/refresh, H09 airplane mode, and H10 sustained use remain untested. Keep the final P0 state `PENDING HARDWARE VALIDATION` until those gates are covered. No root, OTA, or global system setting was changed.
