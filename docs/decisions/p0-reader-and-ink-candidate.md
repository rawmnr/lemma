# P0 reader and ink candidate

Status: PENDING HARDWARE VALIDATION. The WebView reader, Android stylus baseline, semantic Ask flow, and persistence were exercised on the attached original Go103. One maintainer-operated physical stylus stroke with the earlier ONYX APK produced a committed raw vector; the maintainer reported live and aligned ink. The revised session-isolated lifecycle is not yet device-revalidated, and visible latency, refresh, palm/eraser, and sustained use remain unmeasured.

## Decision

Build the reproducible baseline APK with stock Android `MotionEvent` stylus events, a native transparent ink view, and a bundled two-page fixed-layout local HTML document hosted by WebView. Keep TouchHelper and EPD refresh in a separately built opt-in variant, not a dependency of the baseline APK.

## Evidence and tradeoffs

- The official Onyx demo at [`ec512c79c0d3`](https://github.com/onyx-intl/OnyxAndroidDemo/tree/ec512c79c0d3) contains a `TouchHelper` + WebView example and uses `onyxsdk-pen:1.5.4.4` and `onyxsdk-device:1.3.5.3`.
- GitHub issue [#129](https://github.com/onyx-intl/OnyxAndroidDemo/issues/129) remains unanswered. A separate [pinned Go103 probe](https://github.com/ignasiesbr/draw-in-boox/blob/4c2ec31ab74c3b4ecd74a159bd20c81dee20d53/docs/HANDOFF.md#L614-L637) reports five committed strokes on the exact model and current firmware after process-local HiddenApiBypass, `ResManager.init`, and `RxBaseAction.init`. This is corroborating evidence, not LEMMA validation.
- The earlier LEMMA ONYX APK received a physical Go103 pen stroke: ADB recorded begin/end callbacks, a 249-sample point list, vector commit, and page save; the maintainer reported live ink and alignment. This is one-stroke evidence, not latency measurement. The updated capture-session/generation implementation still needs device verification.
- Pinned ONYX POMs declare BSD-3-Clause, but AAR notices are absent and some transitive licenses remain unclear/conflicting. Keep this variant local/experimental; do not redistribute until license obligations are resolved.
- WebView preserves semantic HTML blocks and deterministic page IDs. A native overlay shares a measured parent with the fixed reader; geometry was physically visible at viewport 1378×1961 view px / 735×1046 CSS px / DPR 1.875, with alignment and persistence exercised on the target.
- The baseline Android Canvas path has less vendor risk, but its event and draw callbacks are not a substitute for accelerated e-ink rendering. Visible latency, ghosting, palm rejection, and comparison against BOOX Notes remain physical-device experiments.

## Alternatives not selected

- ONYX TouchHelper as the only input path: rejected for production because the Android fallback is required and one successful stroke does not qualify lifecycle, latency, refresh, palm/eraser, or sustained use.
- WebView ink without native overlay: rejected because browser pointer dispatch and refresh are less controlled than a dedicated native ink view.
- Native page rasterizer: not needed for a bundled deterministic HTML fixture; would discard the semantic DOM mapping required by H06.
- Host/daemon architecture: out of P0 scope and unnecessary for offline reader qualification.
- Firmware-derived SDK binaries or system libraries from third-party repos: excluded because provenance/licensing is unsuitable and compatibility is unknown.

## Physical gate

On the attached original `Go103` (Android 12/API 32, firmware `2026-05-19_22-31_4.2-rel_0519_c76f35ce8`), final baseline reader and final ONYX TouchHelper initialization were observed. One earlier ONYX build committed a physical 249-sample stroke; the maintainer saw it track and finish aligned. The corrected session lifecycle was exercised across page changes, reader recreation, and activity pause/resume. Existing 22-stroke vector history survived final-APK process restart and atomic persistence tests passed, but no fresh final-build raw stroke has yet been committed and reopened. Quantitative H04 latency, panel-visible H05 behavior, palm/eraser, and H10 sustained use remain unverified. H09 local-reader smoke passed with Wi-Fi off; airplane mode was not tested. Keep `PENDING HARDWARE VALIDATION`; no production backend choice yet. No root, OTA, or persistent system setting was changed.
