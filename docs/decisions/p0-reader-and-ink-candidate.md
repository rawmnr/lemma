# P0 reader and ink candidate

**Decision:** retain the WebView reader with a native vector overlay, Android `MotionEvent` as the independent baseline, and ONYX TouchHelper/EPD APIs in an opt-in experimental build. This is the P0 qualification architecture, not a production client decision.

**Qualification gates:** P0-S software qualification is `P0_SOFTWARE_READY` on verified revision `9d76856515f04b02d92c30b88f27992e34b107ab`; P0-H physical qualification remains `P0_HARDWARE_PENDING`. The gates are independent; neither implies global P0 completion. P1 remains out of scope.

## Decision and tradeoffs

- Keep the reproducible baseline APK free of ONYX dependencies and device-specific assumptions. Keep ONYX pen/device SDKs and EPD refresh in a separately built opt-in variant.
- Keep WebView for the bundled fixed-layout HTML fixture and semantic block IDs. Use measured page geometry shared by the DOM and native overlay; do not reflow an existing page to fit answers.
- Keep original vectors immutable in page history. Visible ink and unanswered strokes are derived state. Independent answer records retain stable IDs, semantic block IDs, original stroke IDs and timestamps; erasing or answering does not overwrite prior answers or vector history. Explicit Clear clears the page aggregate.
- Keep local persistence offline. Capture an immutable page snapshot on the UI thread, then use one process-owned sequential writer. Per-page revisions coalesce queued work and prevent stale replacement. The UI distinguishes pending, saving, saved and failed; a failed snapshot remains available for explicit retry. Pause/destruction enqueue but do not wait for disk I/O. A process kill can lose pending in-memory snapshots; only completed, explicitly synced and verified AtomicFile replacements are reported saved. Directory-metadata durability across abrupt power loss is not guaranteed.
- Capture eligibility requires the activity to be resumed, the reader/page geometry to be current, and interactive focus with no blocking modal. Each ONYX callback is owned by a session/page generation. Completed callbacks queued before navigation/backend switch/Clear are drained while ownership is valid; callbacks arriving after sealing are rejected. Unfinished strokes are canceled. Uncertain vendor teardown latches an in-process gate; no undocumented recovery is attempted.
- Reject non-finite/out-of-page Android samples individually; inclusive page-edge points are valid, and the next valid point joins the prior accepted point. Reject an ONYX raw list as a whole if any coordinate is invalid or outside the measured page. Preserve each accepted raw point exactly once, with original view coordinates, timestamp and available finite pressure.
- Disable the UI eraser toggle while ONYX capture is effective; it controls only the Android baseline. Native ONYX eraser behavior remains a physical test item. GU/GC controls describe SDK refresh requests, not panel completion.

## Evidence and provenance

- The official Onyx demo at [`ec512c79c0d3`](https://github.com/onyx-intl/OnyxAndroidDemo/tree/ec512c79c0d3) contains a `TouchHelper` + WebView example and uses `onyxsdk-pen:1.5.4.4` and `onyxsdk-device:1.3.5.3`.
- GitHub issue [#129](https://github.com/onyx-intl/OnyxAndroidDemo/issues/129) remains unanswered. A separate [pinned Go103 probe](https://github.com/ignasiesbr/draw-in-boox/blob/4c2ec31ab74c3b4ecd74a159bd20c81dee20d53/docs/HANDOFF.md#L614-L637) reports five committed strokes on the exact model and firmware after process-local HiddenApiBypass, `ResManager.init`, and `RxBaseAction.init`. This is corroborating evidence, not LEMMA validation.
- Historical LEMMA ONYX physical evidence applies to APK SHA-256 `7257237442b3012fefb719f4403b87e0bc1db615bb4c477c76eeb129355c88ab`: one maintainer-drawn circle produced a 249-sample raw point list, vector commit and page save. The maintainer reported live aligned ink and “no perceived lag”; this is subjective one-stroke evidence, not a latency measurement or evidence for a later APK.
- A prior report recorded an 823-sample physical Android-baseline stroke and app-side first-draw timing, but did not record that observation’s APK hash. Preserve it as historical, unassigned evidence; do not attribute it to a later build. The prior report separately lists baseline APK `f30bd91c5b103a015bfc363b0b065576ccad8fa5020664171dbc666255fd1b95` and ONYX APK `cd7579b1728146dd333ba0f5b1764faa72ada4d455edbfe0c3072988b9a900fa`; its ONYX build initialized raw drawing but received no fresh physical callback.
- Earlier physical geometry was reported at viewport 1378×1961 view px / 735×1046 CSS px / DPR 1.875 on original Go103, Android 12/API 32, firmware `2026-05-19_22-31_4.2-rel_0519_c76f35ce8`. Treat it as evidence for the build and observations recorded in the historical report only.
- ONYX POMs declare BSD-3-Clause, but AAR notices and several transitive license declarations are missing or conflicting. `com.jakewharton.hugo.fix:hugo-annotations:1.2.3` declares GPL-3.0 and is packaged in the optional APK. No ONYX redistribution clearance is claimed; do not publish or redistribute that APK.
- ONYX startup uses broad process-local `HiddenApiBypass.addHiddenApiExemptions("")`. Required hidden classes and supported firmware ranges are undocumented. No broader exemption, global security change, firmware modification or speculative workaround is authorized.

## Alternatives not selected

- ONYX TouchHelper as the only input path: rejected because the baseline must remain independent and one successful old-build stroke does not qualify lifecycle, latency, refresh, palm rejection, eraser or sustained use.
- WebView ink without a native overlay: rejected because browser pointer dispatch and refresh are less controlled than a dedicated native ink view.
- Native page rasterizer: not needed for a bundled deterministic HTML fixture; it would discard the semantic DOM mapping.
- Host/daemon architecture: out of P0 scope and unnecessary for offline reader qualification.
- Firmware-derived SDK binaries or system libraries from third-party repositories: excluded because provenance/licensing is unsuitable and compatibility is unknown.

## Physical gate still required

On the original Go103, validate the exact final APK hashes listed in the qualification report: raw ONYX callbacks and live ink during motion; pen-to-visible-ink latency against stock BOOX Notes with external video; GU/GC panel-visible refresh and ghosting; fresh physical annotation anchoring; native eraser and palm rejection; at least ten minutes of reading/writing; and airplane-mode operation. Synthetic Android tests do not satisfy these requirements. See [P0 protocol](../p0-hardware.md) and [qualification report](../p0-result-template.md).
