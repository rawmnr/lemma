# P0 reader and ink candidate

Status: provisional. Baseline APK builds and installs; first launch failed on the Go 10.3, so reader/input behavior is not yet demonstrated.

## Decision

Build the reproducible baseline APK with stock Android `MotionEvent` stylus events, a native transparent ink view, and a bundled two-page fixed-layout local HTML document hosted by WebView. Keep TouchHelper and EPD refresh in a separately built opt-in variant, not a dependency of the baseline APK.

## Evidence and tradeoffs

- The official Onyx demo at [`ec512c79c0d3`](https://github.com/onyx-intl/OnyxAndroidDemo/tree/ec512c79c0d3) contains a `TouchHelper` + WebView example and uses `onyxsdk-pen:1.5.4.4` and `onyxsdk-device:1.3.5.3`. AAR class signatures and documented view lifecycle were inspected; this is API provenance, not Go 10.3 compatibility evidence.
- GitHub issue [#129](https://github.com/onyx-intl/OnyxAndroidDemo/issues/129) remains an unanswered report of successful `TouchHelper` initialization but no raw callbacks on a Go 10.3. Do not silently interpret initialization as success.
- SDK AARs contain no license/notice and licensing is unanswered in [issue #120](https://github.com/onyx-intl/OnyxAndroidDemo/issues/120). Therefore the baseline carries no ONYX artifacts and the vendor-linked APK must not be redistributed until the SDK grant is confirmed.
- The opt-in `-PonyxSdk=true` Gradle build currently fails because three transitive artifacts in the published POM are unavailable in Google/Maven Central. No stubs or unverified repositories were added. The ONYX source candidate remains uncompiled; retain the Android fallback.
- WebView preserves semantic HTML blocks and deterministic page IDs with low P0 effort. A page-sized native overlay receives input in the same measured parent, and captured points persist normalized to the measured page bounds. Geometry is re-measured after viewport changes; answer controls are outside the fixed page.
- The conventional Android Canvas path has less vendor risk, but its event and draw callbacks are not a substitute for accelerated e-ink rendering. Visible latency, ghosting, palm rejection, and comparison against BOOX Notes remain physical-device experiments.

## Alternatives not selected

- ONYX TouchHelper as the only input path: rejected because issue #129 and unverified Go 10.3 firmware behavior make a fallback essential.
- WebView ink without native overlay: rejected because browser pointer dispatch and refresh are less controlled than a dedicated native ink view.
- Native page rasterizer: not needed for a bundled deterministic HTML fixture; would discard the semantic DOM mapping required by H06.
- Host/daemon architecture: out of P0 scope and unnecessary for offline reader qualification.
- Firmware-derived SDK binaries or system libraries from third-party repos: excluded because provenance/licensing is unsuitable and compatibility is unknown.

## Physical gate

On the attached original `Go103`, the baseline APK installed but Android did not resolve its launcher/direct activity; ADB then lost the USB target. Reconnect and investigate the app enabled state before retrying. Do not disable system security or change global settings. If launch succeeds, first validate standard stylus samples, WebView alignment, persisted placement, and e-ink redraw. Only after resolving the ONYX transitive dependencies and licensing, build the opt-in variant and compare callbacks/visible ink with the Android baseline and stock Notes. Keep the final P0 state `PENDING HARDWARE VALIDATION` until H01–H10 evidence exists.
