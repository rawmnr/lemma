# P0 — BOOX Go 10.3 technical reconnaissance

Status: Remote reconnaissance was performed on 2026-12-06. On 2026-12-07, one maintainer-operated physical stylus stroke with the pre-correction ONYX APK on the attached original Go103 produced a point-list callback and persisted vector; the maintainer reported live, aligned ink. The final ONYX build also initialized and reattached sessions across page/lifecycle changes, but has no fresh physical stroke. H04/H05/H10 remain open; H09 passed a short Wi-Fi-disabled local-reader smoke test, not airplane-mode validation. No firmware or persistent global changes. See `docs/p0-result-template.md`.

**Evidence tags**

- **[O] Observed** — inspected directly in this pass: repository trees/commits/issues, downloaded artifact bytes, parsed class files, vendor spec sheet.
- **[R] Reported** — stated by a third party (issue author, repo author, community post); not independently verified on our hardware.
- **[U] Unknown** — no reliable evidence found; requires a physical test.

---

## 1. TL;DR

- The official demo repository is active and is the authoritative API reference, but its README pins are stale (README says `pen 1.2.1 / device 1.1.11`; the actual build pins `pen 1.5.4.4 / device 1.3.5.3`), and the demo only builds with `compileSdk 30`, `minSdk 24`, `abiFilters arm64-v8a + armeabi-v7a`.
- Pinned ONYX pen/device POMs declare BSD-3-Clause, but their AARs contain no notice files. This is not a blanket redistribution clearance: transitive artifacts have missing/conflicting license metadata; see §5.
- The SDK is published only on `repo.boox.com` (never Maven Central). **[O]** It serves byte-identical artifacts over HTTP and HTTPS (verified by SHA-256), so the insecure-protocol flag is avoidable.
- Issue #129 remains an unanswered raw-callback report. LEMMA has since observed one physical callback/committed vector stroke on the same Go103 firmware; this rules out a blanket incompatibility claim, not configuration-specific failures.
- GO 10.3 vendor specs [O]: 10.3" Carta 1200, 2480×1860 @ **300 ppi**, Regal; dual touch (capacitive + EMR stylus); Snapdragon 680, 4 GB LPDDR4X, 64 GB UFS2.2, Android 12, no front light, USB-C OTG, ~365–375 g.
- Exact `TouchHelper` / `RawInputCallback` / `EpdController` signatures were extracted **[O]** from the downloaded AAR class files (pen 1.2.1, 1.5.4.4, 1.5.9; device 1.3.5.3) — see §6–7.
- Recommendation: retain Android MotionEvent as the dependable fallback and the opt-in TouchHelper 1.5.4.4/device 1.3.5.3 path as experimental. One physical LEMMA callback and user-observed live/aligned ink exist on an earlier APK; the final build's raw delivery and fresh-stroke persistence remain unverified. Existing vector history survived the final APK process restart. Latency, panel refresh, palm/eraser, and sustained-use gates remain. Keep the WebView + native vector overlay architecture; no production backend decision yet.

---

## 2. Repositories reviewed

All metadata fetched from the GitHub API on 2026-12-06. "Pinned revision" = `HEAD` of default branch at fetch time; record it in P0 artifacts for reproducibility.

### 2.1 onyx-intl/OnyxAndroidDemo — official SDK demos [O]

- **Pin:** `ec512c79c0d3` (master, 2026-09-10, "Update LICENSE owner"). Default branch `master`.
- **License:** Apache-2.0 (LICENSE created 2026-09-07, owner updated 2026-09-10). Demo code only.
- **Activity:** active — commits Aug–Sep 2026 (brush rendering fixes, new erase modes, ABI fix `INSTALL_FAILED_NO_MATCHING_ABIS`, SDK version bump); 233★ / 50 forks / 26 open issues. Long tail of unanswered issues (see §5).
- **Two modules:** `app/OnyxAndroidDemo` (older demos: EPD, front light, full screen, reader, refresh mode, dictionary, WebView optimize) and `app/OnyxPenDemo` (pen demos: TouchHelper, WebView ink, move eraser, multi-view, finger touch, EPD-controller scribble, save points, HWR).
- **Build:** `compileSdk 30`, `targetSdk 30`, `minSdk 24`, Java 8, `abiFilters "arm64-v8a","armeabi-v7a"`, deps `onyxsdk-device:1.3.5.3` + `onyxsdk-pen:1.5.4.4`, `org.lsposed.hiddenapibypass:hiddenapibypass:4.3`, DBFlow via jitpack (scribble module), Onyx repo via `http://repo.boox.com/repository/maven-public/`. Gradle wrapper present.
- **Docs (in-repo, only real API documentation):** `doc/Onyx-Pen-SDK.md`, `doc/Scribble-TouchHelper-API.md`, `doc/EpdController.md`, `doc/EPD-Screen-Update.md`, `doc/EPD-Update-Mode.md`, `doc/EPD-Touch.md`, `doc/EpdDeviceManager.md`, `doc/Onyx-Base-SDK.md`, `doc/Eink-Develop-Guide.md`, `doc/AppOpenGuide.md`, `doc/DPI-and-DP-for-each-devices.asciidoc`. README links to stale `app/src/...` paths (files moved to `app/OnyxPenDemo/...`); issue #97/#93 complain docs/examples are outdated [R].

**Issue #129 — deep dive [R/U]**
- Title: "BOOX GO10.3 - TouchHelper and RawDrawing not working". Author: georgelaza. Opened 2025-03-06; **state: open; zero comments; never updated.**
- Report: `TouchHelper.create(surfaceView, rawInputCallback) → openRawDrawing() → setRawDrawingEnabled(true)` works on BOOX Note 2 with the same code; on GO 10.3 no stylus input ever reaches `getRawInputCallback()` despite successful initialization; no error logged. Author asks: changed raw input? new SDK required? security restriction on ViewUpdateHelper/EpdController?
- Same report on Stack Overflow (q/79488985, 2025-07; score 1): **zero answers.**
- Prior art [#74] (closed 2022-02-13): identical symptom (init fine, callbacks dead) on one Max Lumi 2 unit but not another; Onyx engineer identified a firmware bug ("your Max Lumi 2 version is October 27th… upgrade the firmware (after November 17th)"); user confirmed the Nov-18-2021 OTA fixed it.
- **Implication [I]:** #129 remains configuration-specific and is not evidence that every Go103 blocks raw callbacks. LEMMA's earlier APK received and committed one physical callback and the maintainer saw live/aligned ink; the revised session isolation, coordinate guard, and lifecycle require a fresh device run.
- **LEMMA direct Go103 observation [O/user-reported]:** with the pre-correction ONYX APK (SHA-256 `7257237442b3012fefb719f4403b87e0bc1db615bb4c477c76eeb129355c88ab`), a maintainer drew one physical circle around the fixture equation. The maintainer reported live ink following the pen, final alignment, and a very fluid feel with no perceived lag. ADB logcat independently recorded TouchHelper pen begin/end, a 249-sample ONYX point list, vector commit, and a page save. No external video or visible-latency measurement was made; this does not establish median/P95 or stock Notes parity. Updated session-isolated callback code requires a fresh physical stroke to revalidate.

- **Revised implication:** #129 remains valid for its reported app/configuration, but cannot establish general Go103 incompatibility. LEMMA observed one successful physical callback and commit with an earlier APK; the final lifecycle and coordinate guard changes remain unverified on hardware.

### 2.2 steffest/Boox-EinkDraw — native Kotlin Boox drawing app [O]

- **Pin:** `d71d61973fdd` (main, 2026-03-14, "Merge remote-tracking branch 'origin/main'"). 29 commits, created 2026-03-06; 47★.
- **License: none.** No LICENSE file at any casing; GitHub reports `license: null`. **[O]** All rights reserved by default — do not copy code. (Read as a reference/example only.)
- **Relevance:** the only repo that combines (a) `TouchHelper` raw drawing with hardware stroke styles, (b) `FEATURE_ALL_TOUCH_RENDER` feature flag, (c) software-canvas handoff (`OnyxStrokeRenderer`), (d) vendored SDK binaries, and (e) experience notes.
- **Compatibility:** primary test device is **Note Air4C (Android 13)**; author: "probably can run on other Onyx Boox tablets that expose the same Onyx pen APIs, but behavior can vary by firmware/device generation" [R]. **Untested on GO 10.3 [U].**
- Build: AGP 8.6.1, Kotlin 1.9.25, `compileSdk 34`, `minSdk 26`, `targetSdk 34`, Java/Kotlin 17.
- Vendors `app/libs/onyxsdk-base-1.8.4.aar`, `onyxsdk-pen-1.5.2.aar`, `onyxsdk-device-1.3.3.aar` (older than the official demo pins), plus:
  - `onyxsdk-pen-native-classes.jar` — "Native pen engine classes extracted from device knote2 APK (classes7.dex)" (NeoPenConfig, NeoPenUtils, NeoMarkerPen, NeoPenNative…), i.e. classes lifted from a firmware APK;
  - `app/src/main/jniLibs/arm64-v8a/libneo_pen.so` — a **system library that only system apps can access**; author: "it's device and firmware dependant, so it may very well fail on your device" [R];
  - duplicated SDK sources `com/onyx/android/sdk/base/data/TouchPoint.java` + `com/onyx/android/sdk/data/note/TouchPoint.java` in app source (gradle `exclude`s them to avoid double-compilation).
  - A committed release APK (`app/release/boox-einkdraw-v0.0.1.apk`) and release-page APKs.
- **Reproducibility verdict [O]:** do not copy this pattern (no checksums, firmware-derived jars, no license). Its *technique* (hardware preview + parallel software stroke store; `setRawDrawingRenderEnabled(false)` during writing; dual point streams: move stream for latency, list stream as authoritative; `onPenUpRefresh` handoff) is the key takeaway.
- Hardware style enum glimpsed [R]: PENCIL/FOUNTAIN/MARKER/NEO_BRUSH/CHARCOAL/DASH/CHARCOAL_V2/SQUARE_PEN.

### 2.3 mbulling83/boox-eink-skills — Claude Code skills for Boox Android dev [O]

- **Pin:** `e6069fdc88ec` (main, 2026-06-19, docs: ML Kit HWR migration). 3★.
- **License:** MIT (documentation). Note it flags that `jdkruzr/aragonite` (firmware HWR reverse-engineering) is **GPL-3.0** despite an MIT badge — GPL contagion warning if source is copied; the wire format itself is re-derivable facts. **[O]**
- **Contents:** five skills — building-boox-eink-apps, onyx-pen-low-latency-ink, onyx-handwriting-recognition, eink-ui-design, and HWR wire format.
- **Compatibility:** "Boox U7 and similar Onyx hardware, Android 10+" [R]; tested on an Obsidian notes + handwriting app. **Not GO 10.3 [U].**
- Load-bearing reported patterns (§ temporarily accepted as best available guidance, all marked R until reproduced on GO 10.3):
  1. On Boox the EPD controller renders ink at hardware latency by **freezing the app's render path**; the firmware renders drawing but not erasing.
  2. **Flush-the-pen-buffer:** strokes reach `RawInputCallback` **only while raw drawing is disabled**. Toggle `setRawDrawingEnabled(false) → true` synchronously forces delivery; save/convert/erase must flush first or the last stroke is lost.
  3. A plain `lockCanvas`/Canvas repaint does **not** clear the firmware raw-ink layer; toggle raw drawing off → repaint → on (`repaintClearingRawLayer` pattern).
  4. `TouchHelper.create` throws off-device — wrap in try/catch and tolerate null.
  5. Pinned working set [R]: pen 1.5.1, device 1.3.2, base 1.8.3, hiddenapibypass 6.1, compileSdk 35, minSdk 29; exclude legacy `com.android.support` transitives; Onyx repo HTTP-only (see §4: HTTPS also works).

### 2.4 geeknarrator/kainote — e-ink reading daemon (reMarkable 1) [O]

- **Pin:** `6e2de62f18dc` (main, 2026-12-06, "Merge pull request #12… self-hosting guide"). Active (CI, tests, docs). 18★. MIT.
- **What it is:** Rust workspace turning a **reMarkable 1** into an AI reading tablet: `kainote-daemon` (host: RSS/arXiv/X sources, bot triage, e-ink pagination, storage, HTTP API) + `kainote-device` (thin rM1 client: renders pages, captures ink, margin "ASK AI", export). Sync over USB/Wi-Fi with request signing; ink saved on device and synced when the host returns; works offline. Design doc pins repo @ `cecba2d` (2026-12-04).
- **Relevance to lemma: architecture + UX only, zero code reuse.** The rM1 display/pen drivers do not transfer to BOOX (BOOX is stock Android, no root, no firmware replacement). What transfers: the thin-device/host-daemon split, e-ink-first pagination (device-native resolution), the margin-question → answer flow, offline ink queue, signed transport, "AI sees only what you ask" consent model, and explicit GPLv3-compliance awareness (they read the rM1 root password from the device's GPL compliance screen).
- Note: deploying kainote **replaces the stock app** on the rM1 — an approach explicitly out of scope for lemma (no firmware/device modifications, per AGENTS.md).

### 2.5 Adjacent evidence (outside the five, cheap wins)

- **pstjohn/BooxDraw** (MIT, pushed 2026-05) [O]: Capacitor/Excalidraw web app + "Onyx pen bridge … using `TouchHelper`, a transparent WebView, and a native drawing SurfaceView"; e-ink repaint after ink conversion; finger gestures preserved. Demonstrates the **native ink overlay over a WebView** pattern (§8, architecture B) in the wild, MIT-licensed.
- **Read with Pro blog "Vibe Coding 電子紙手寫 App" (2026-09-22) [R]:** third-party on-device report with SDK versions pen 1.5.4 / device 1.3.4 / hiddenapibypass 4.3, `compileSdk 35 / minSdk 24 / targetSdk 35`, Java 17, ML Kit Digital Ink 19.0.0. Raw drawing worked on **Note Air 5C (EMR), Note Max (EMR), Palma 2 Pro (InkSense+)** — **not GO 10.3**. Details: dual-track ink (raw layer + own Path), 1.4 s stylus palm guard, `touchMajor > ~52dp` = palm, prefer `getToolType()` over source bit ("Note Max finger events sometimes carry stylus source bit"), app-scope `REGAL` baseline at launch, dirty-rect `refreshScreenRegion` (~36 px padding), decouple Android frames from panel frames (165–200 ms panel rhythm), `waitForUpdateFinished()` + watchdog.
- **BooxUltimatum [R]:** a firmware-replacement-style project for Boox (Note Air6 C, Android 16, 2026-08) — evidence that Onyx devices get Android-16-era firmware; not needed for P0.

---

## 3. Vendor specifications — BOOX Go 10.3 [O]

Sources: official BOOX spec sheet (PDF, "BOOX-Go-10.3-300ppi-Spec", retrieved via wall-universe.com copy), BOOX store pages (shop.boox.com/product/go103), SKT JP page, third-party listings. Cross-checked; only the mass figure differs (365 g spec sheet vs 375 g store copy) — record both.

| Property | Value |
|---|---|
| Display | 10.3" E Ink **Carta 1200** glass, flat cover lens, **no front light** |
| Resolution | **2480 × 1860, 300 ppi**, black/white, Regal-capable |
| Touch | **Dual touch: capacitive + stylus (EMR)**; stylus optional — BOOX Pen Plus |
| CPU/RAM/ROM | Snapdragon 680 (2.4 GHz octa-core) / **4 GB LPDDR4X** / **64 GB UFS2.2** |
| OS | **Android 12** (OTA + local updates) |
| Weight/body | ~365–375 g, 235 × 183 × 4.5 mm |
| Battery/ports | 3700 mAh; USB-C with OTG; WiFi 2.4/5 GHz; BT 5.0; dual speakers; mic; G-sensor |
| Notes | Features: TTS, Notes (Scribble), Dictionary, Calendar; formats: pdf/epub/txt/rtf/html/doc/fb2 (+png/jpg…) |

Computed layout datum [O/I]: 300 ppi → narrow-side sw-dp ≈ 1860 × 160 / 300 = 992 → closest smaller bucket **~960 dp**. ABIs: arm64-v8a only realistically (device is 64-bit; demo also ships armeabi-v7a).

- Installed target firmware/build, read through ADB: `2026-05-19_22-31_4.2-rel_0519_c76f35ce8` (incremental `9661`); model `Go103`, Android 12/API 32. See the qualification report for local measurements.

---

## 4. SDK artifacts, provenance, reproducibility [O]

**Coordinates and where they live**

- Module group `com.onyx.android.sdk`: `onyxsdk-pen`, `onyxsdk-device`, `onyxsdk-base`, `onyxsdk-scribble(-pro)`, plus newer split modules (`onyxsdk-penbrush`, `onyxsdk-pennative`, `onyxsdk-geometry`) observed in issue #144's dependency tree.
- Maven repo: `http://repo.boox.com/repository/maven-public/` (README/skills/Boox-EinkDraw) and `.../proxy-public/` (Boox-EinkDraw settings). **HTTPS works and is byte-identical**: SHA-256 of `onyxsdk-pen-1.5.9.aar` fetched over http vs https matched (`bca72b453ab1abd3…`). Gradle `isAllowInsecureProtocol = true` is therefore unnecessary.
- Not on Maven Central (repo1 404; search.maven.org empty for the group). `org.lsposed.hiddenapibypass:hiddenapibypass` **is** on Central (verified 200). DBFlow (needed only by the scribble module) is on jitpack.
- Gradle pins seen in the wild: README (stale) pen 1.2.1 / device 1.1.11 · official demo build pen 1.5.4.4 / device 1.3.5.3 · boox-eink-skills pen 1.5.1 / device 1.3.2 / base 1.8.3 · Boox-EinkDraw pen 1.5.2 / device 1.3.3 / base 1.8.4 · readwithpro pen 1.5.4 / device 1.3.4.
- Metadata (repo.boox.com, fetched today): pen versions 1.1.8 → **1.5.9** (latest); device 1.0.4 → **1.3.7** (latest); base ≥ 1.8.5 exists (issue #144 shows base 1.8.5). No checksum files (`.sha1`/`.md5`) advertised in the directory listing we probed — pin by version + record local hashes at first resolve.

**AAR internals inspected (downloaded, unzipped, class files parsed)**

| Artifact | classes.jar | Key classes | License files |
|---|---|---|---|
| onyxsdk-pen-1.2.1 | 54 | `com.onyx.android.sdk.pen.{TouchHelper, RawInputCallback, RawInputManager, NeoBrushPen, ...}`, `pen.data.TouchPoint` | **none** |
| onyxsdk-pen-1.5.4.4 | 72 | `pen.TouchHelper`, `pen.RawInputCallback`, `pen.data.TouchPointList`, `data.note.TouchPoint`, TouchPointProcessor… | **none** (only build metadata) |
| onyxsdk-pen-1.5.9 | 81 | same surface + NeoPenRender/BallpointPenRender wrappers | **none** |
| onyxsdk-device-1.3.5.3 / 1.1.11 / 1.3.7 | 90 / 64 / 110 | `api.device.epd.{EpdController, UpdateMode, UpdateOption}`, `api.device.EpdDeviceManager`, per-SoC `Epd{Imx6,Rk3026,Rk31xx,Rk32xx,SDM}`, `device.Device` | **none** |
| onyxsdk-base-1.8.4 | 951 | `sdk.data.*`, interfaces; **no `api.device.epd`** (EPD API is in the device module) | **none** |

Key structural facts: `EpdController`/`EpdDeviceManager`/`UpdateMode`/`UpdateOption` live in **onyxsdk-device**, not base. `TouchPoint` moved packages between pen 1.2.1 (`com.onyx.android.sdk.pen.data`) and 1.5.x (`com.onyx.android.sdk.data.note`) — a source-incompatible change. Classes are readable (obfuscation is light; names intact — e.g. `TouchHelper` methods, `TouchPointProcessor` internals).

**Known artifact landmines (all [R] from open issues, none verified by us)**

- **#144** (2026-10-30): `onyxsdk-pen:1.5.4` pulls three conflicting `libc++_shared.so` (v18.0.4 vs v21.0.0 via `onyxsdk-pennative:1.0.4` vs MMKV) → duplicate-native-library failures; needs `pickFirsts`. Observed in downstream app RiddleBoox.
- **#141** (2026-09-04): the AAR's consumer `proguard.txt` contains global `-dontshrink` (plus third-party keep rules for WeChat/Fresco/DBFlow), disabling R8 shrinking for every consumer, unavoidable from the app side.
- **#133** (2025-10-13): `onyxsdk-pen:1.5.0.4` is broken (missing transitive `onyxsdk-geometry:1.1.0.4`).
- **#132** (2025-09-24): `libneo_pen.so`/`mmkv` lack 16 KB page-size alignment → Play Store rejection risk for Android 15+ targets; irrelevant for sideload, relevant if we ever ship to an app store.
- **#144/#141** mean: prefer pen 1.5.4.4 or 1.5.9 with explicit `pickFirsts`, and keep minify enabled only if we accept the `-dontshrink` override reality, or shade/proguard manually.

- **LEMMA P0 reproducibility:** pin the target-validated probe versions (`onyxsdk-pen:1.5.4.4`, `onyxsdk-device:1.3.5.3`) rather than chasing newer versions without device evidence. Resolve Onyx SDK groups from `repo.boox.com/repository/maven-public/` and its listed transitives from the HTTPS `proxy-public/`; record AAR and APK hashes, and keep the SDK variant opt-in.

---

## 5. Legal summary

| Item | Status | Evidence |
|---|---|---|
| OnyxAndroidDemo code | Apache-2.0 | LICENSE in repo (created 2026-09-07) [O] |
| Pinned ONYX SDK POMs | BSD-3-Clause declared for pen 1.5.4.4 and device 1.3.5.3; AAR/JAR notice files absent | Vendor Maven POM metadata; inspected AAR contents [O]. Reproduce BSD notices before any binary redistribution. |
| Boox-EinkDraw | **No license** — all rights reserved | API + contents [O] |
| boox-eink-skills | MIT (docs) | LICENSE [O] |
| kainote | MIT | LICENSE [O] |
| aragonite (HWR reverse-engineering) | GPL-3.0 despite MIT badge | flagged by boox-eink-skills; copying its source imposes copyleft [R] |
| Firmware-derived artifacts in Boox-EinkDraw (`onyxsdk-pen-native-classes.jar` from device APK, `libneo_pen.so`) | no license, distribution status unclear | repo files + author note [O/R] |

**Bottom line [I]:** the pinned SDK coordinates declare BSD-3-Clause, but the optional binary's complete notice obligations are not yet closed: `pennative`/ONYX-repacked dependencies lack clear notices and the Hugo annotation POM says GPL-3.0 while its linked source says Apache-2.0. Keep ONYX packaging local/experimental until those transitive terms are resolved; do not vendor firmware-derived classes or libraries from third-party repos.

**Hidden API workaround:** The optional ONYX `Application` calls `HiddenApiBypass.addHiddenApiExemptions("")` before vendor `ResManager`/`RxBaseAction` initialization. This is a process-local, non-public Android API compatibility workaround; an empty class-signature prefix matches all hidden APIs. LSPosed's API accepts narrower class-signature prefixes, but the vendor startup path publishes no required hidden-class list and the broad setting suppresses useful hidden-API diagnostics. A narrower exemption was therefore not guessed or claimed as validated. Keep this bypass isolated to the experimental APK.

---

## 6. TouchHelper and raw drawing — exact API [O unless noted]

Extracted from `classes.jar` of pen 1.2.1 / 1.5.4.4 / 1.5.9 (method names, descriptors, flags). 1.5.4.4 === 1.5.9 surface (modulo fields). `boolean` parameter semantics per official docs: first arg of begin/end callbacks = pen state; eraser variants are triggered by the stylus side-button.

```java
// com.onyx.android.sdk.pen.TouchHelper
public static TouchHelper create(View host, RawInputCallback cb);                 // all versions
public static TouchHelper create(View host, boolean, RawInputCallback cb);       // all versions
public static TouchHelper create(View host, int feature, RawInputCallback cb);    // 1.5.x
public static TouchHelper create(View host, int feature, RawInputCallback cb, boolean); // 1.5.x
// feature: FEATURE_APP_TOUCH_RENDER, FEATURE_SF_TOUCH_RENDER, FEATURE_APP_PEN_TOUCH_RENDER, FEATURE_ALL_TOUCH_RENDER (1.5.x)

public TouchHelper setStrokeWidth(float);
public TouchHelper setStrokeColor(int);
public TouchHelper setStrokeStyle(int);          // STROKE_STYLE_PENCIL/_FOUNTAIN/_MARKER/_NEO_BRUSH/_CHARCOAL
                                                 // + _DASH/_CHARCOAL_V2/_SQUARE_PEN in 1.5.x (1.2.1 lacks FOUNTAIN/DASH/V2/SQUARE)
public TouchHelper setLimitRect(Rect limit, List<Rect> exclude);
public TouchHelper setLimitRect(List<Rect> limit);
public TouchHelper setLimitRect(List<Rect> limit, List<Rect> exclude);
public TouchHelper setExcludeRect(List<Rect> exclude);

public TouchHelper openRawDrawing();             // initialize resources (after limit/style config)
public TouchHelper setRawDrawingEnabled(boolean); // live on/off; app "scribble mode" — screen refresh paused while on
public TouchHelper setRawDrawingRenderEnabled(boolean); // false: firmware renders, your canvas does not
public void    closeRawDrawing();                 // release resources, unlock screen refresh
public void    setPenUpRefreshEnabled(boolean);  public void setPenUpRefreshTimeMs(int);
public void    enableFingerTouch(boolean);       public void onlyEnableFingerTouch(boolean);
public void    enableSideBtnErase(boolean);      public void setTouchListenerEnabled(boolean);
public boolean isRawDrawingCreated(); public boolean isRawDrawingInputEnabled(); public boolean isRawDrawingRenderEnabled();
// 1.5.x only: forceSetRawDrawingEnabled(boolean), setBrushRawDrawingEnabled(boolean),
// setEraserRawDrawingEnabled(boolean,int), restartRawDrawing(), resetPenDefaultRawDrawing(),
// setFilterRepeatMovePoint(boolean), setFingerTouchPressure(float), setPostInputEvent(boolean), onTouchEvent(MotionEvent).
// 1.2.1 only: event-bus mode — register(Object)/unregister(Object)/getEventBusHolder() deliver scribble events;
//             hasStylus(Context).
```

```java
// com.onyx.android.sdk.pen.RawInputCallback (abstract)
public abstract void onBeginRawDrawing(boolean, TouchPoint);
public abstract void onEndRawDrawing(boolean, TouchPoint);
public abstract void onRawDrawingTouchPointMoveReceived(TouchPoint);            // live stream
public abstract void onRawDrawingTouchPointListReceived(TouchPointList);        // cumulative stroke, fired before onEnd
public abstract void onBeginRawErasing(boolean, TouchPoint);
public abstract void onEndRawErasing(boolean, TouchPoint);
public abstract void onRawErasingTouchPointMoveReceived(TouchPoint);
public abstract void onRawErasingTouchPointListReceived(TouchPointList);
public void onPenActive(TouchPoint);          // non-abstract, override for pen-present events
public void onPenUpRefresh(RectF);            // non-abstract; pen-up refresh callback (used by Boox-EinkDraw handoff) [R]
// Types: TouchPoint = com.onyx.android.sdk.data.note.TouchPoint (1.5.x) | com.onyx.android.sdk.pen.data.TouchPoint (1.2.1)
//        TouchPointList = com.onyx.android.sdk.pen.data.TouchPointList (both)
```

**Lifecycle (official demo `ScribbleTouchHelperDemoActivity` [O], corroborated by boox-eink-skills [R])**

1. Wait for the host view to be laid out (demo uses an `OnLayoutChangeListener`), then:
   `create(view, callback) → setStrokeWidth → setLimitRect(visibleRect, excludeControls) → setStrokeStyle → openRawDrawing()`.
2. `onResume` → `setRawDrawingEnabled(true)`; `onPause` → `setRawDrawingEnabled(false)`; `onDestroy` → `closeRawDrawing()` (+ recycle bitmaps). Demo also disables raw drawing while the system notification panel is open and re-renders on screen-on.
3. Excluded regions are controls (buttons) expressed as rects relative to the host view (`getRelativeRect`).
4. Eraser mode: demo toggles `setRawDrawingEnabled(false)`, clears canvas, redraws; or use `enableSideBtnErase(true)` + eraser callbacks.

**Reported failure modes and control knobs**

- **#129 (GO 10.3): init OK, zero callbacks** [R/U] — see §2.1; reproduce with the T03 matrix.
- **#74 (Max Lumi 2): same symptom, firmware bug, fixed by OTA** [R].
- **#135 (2026-01): `closeRawDrawing()` does not clear the internal stroke buffer — stale last stroke flashes on reopen** [R]; affects app switch-out/switch-in UX; workaround ideas: white-stroke overlay (author's current hack) — verify on device.
- Flush pattern: strokes are delivered only while raw drawing is disabled; `setRawDrawingEnabled(false) → true` synchronously flushes the pending stroke before save/convert/erase [R].
- Firmware renders drawing but not erasing → you own the erase repaint (raw-off → repaint → raw-on) [R].
- Fingers: `enableFingerTouch(false)` / `onlyEnableFingerTouch(false)` gate finger input; `setAppCTPDisableRegion` (EPD-Touch API, base ≥ 1.4.3) disables touch regions; demo `TouchUtils.disableFingerTouch()` drives the CTP region while the pen is active (see demo; `onBeginRawDrawing → disable, onEndRawDrawing → enable`) [O].

---

## 7. EpdController and refresh — exact API [O]

From `onyxsdk-device-1.3.5.3` classes (`com.onyx.android.sdk.api.device.epd.*` and `com.onyx.android.sdk.api.device.EpdDeviceManager`). All static.

**Screen update (selecting)**
```java
EpdController.invalidate(View, UpdateMode);                       // partial/full refresh of a view
EpdController.refreshScreenRegion(View, l, t, w, h, UpdateMode);   // dirty-rect refresh (preferred)
EpdController.repaintEveryThing(UpdateMode);
EpdController.setViewDefaultUpdateMode(View, UpdateMode);          // e.g. GU (default partial) or REGAL
EpdController.applyAppScopeUpdate(String tag, boolean, boolean, UpdateMode, int); // app-scope refresh policy
EpdController.clearAppScopeUpdate(); EpdController.getSystemDefaultUpdateMode();
EpdController.waitForUpdateFinished();                              // + watchdog, some firmware misses the signal [R]
EpdController.setWebViewContrastOptimize(WebView, boolean);         // keep WebView out of A2 mode
EpdController.supportRegal(); EpdController.getMaxTouchPressure(); EpdController.getTouchWidth(); EpdController.getTouchHeight();
EpdController.getRawTouchPointToScreenMatrix(); mapToView(View, float[], float[]); // raw→view coords
EpdController.setAppCTPDisableRegion(Context, Rect[]); appResetCTPDisableRegion(Context); isCTPDisableRegion(Context);
```
**EpdDeviceManager (wrapper for GC interval + regal auto-selection)** — `setGcInterval(int)`, `applyWithGCInterval(View, boolean isTextPage)`, `applyGCUpdate(View)`, `applyWithGCIntervalWitRegal/WithoutRegal(View, boolean)`, `enterAnimationUpdate(boolean)` / `exitAnimationUpdate(boolean)`, `refreshScreenWithGCInterval*(View, boolean)`.

**UpdateMode enum (as built):** `None, DU, DU4, GU, GU_FAST, GC, GCC, DEEP_GC, ANIMATION, ANIMATION_QUALITY, ANIMATION_MONO, ANIMATION_X, GC4, REGAL, REGAL_D, REGAL_PLUS, DU_QUALITY, HAND_WRITING_REPAINT_MODE`. Docs: DU = B/W fast, GU = 16-level gray partial, GC = 16-level gray full, ANIMATION* = fast B/W w/ dither variants, REGAL = anti-ghosting text partial.

**UpdateOption enum (app refresh mode, per-device setting):** `NORMAL, FAST_QUALITY, REGAL, FAST, FAST_X` (queried/set via `Device.currentDevice().getAppScopeRefreshMode()/setAppScopeRefreshMode(UpdateOption)` — observed in `RefreshModeDemoActivity`).

**Raw screen-handwriting API (EpdController, lower level than TouchHelper — candidate fallback for #129):**
`enterScribbleMode(View)/leaveScribbleMode(View)`, `startStroke/finishStroke/addStrokePoint(float×6)`, `moveTo/lineTo/quadTo(View, x, y, UpdateMode[, width])`, `penUp()`, `drawScreenHandWritingBitmap(Bitmap, Point)`, `setScreenHandWritingRegionLimit(View, …)`, `setScreenHandWritingRegionExclude(View, Rect[])`, `setScreenHandWritingPenState(View, int)`, `setScreenHandWritingRegionMode(View, int)`, `clearScreenHandWritingRegionConfig()`; plus `setStrokeStyle/Color/Width`, `setPainterStyle`. **[O]** (This is the API Boox's own Notes-class apps use; it also requires `hiddenapibypass` at runtime per the skills' report [R].)

**Refresh guidance from third-party device work [R]** (not verified on GO 10.3): app-scope `REGAL` baseline at launch; dirty-rect refresh with ~36 px padding instead of whole-root refresh; decouple Android draw cadence from panel update cadence (~165–200 ms panel rhythm observed); `GC` sparingly (full-screen flash); `waitForUpdateFinished()` with watchdog; disable A2 for text views; some devices (Note Max) prefer two REGAL passes over one GC.

---

## 8. The four candidate reader architectures — comparison

Derivation note [I]: the four candidates are the four reader shapes evidenced by the inspected repos, mapped onto lemma's P0: **A** = official SDK raw-ink approach (OnyxAndroidDemo, Boox-EinkDraw, boox-eink-skills), **B** = WebView-hosted content with native ink (OnyxAndroidDemo `ScribbleWebViewDemoActivity`, BooxDraw's overlay, lemma `apps/web`), **C** = thin device client + host daemon (kainote), **D** = baseline Android with no Onyx SDK (the p0-hardware.md fallback path).

| Criterion | A. Native + Onyx raw ink | B. WebView reader + native ink | C. Thin client + host daemon | D. Baseline Android only |
|---|---|---|---|---|
| Ink latency | Hardware path (firmware) — target | Same as A if TouchHelper attaches to WebView, or overlay SurfaceView; else Canvas-speed | Same as A/B on the client (device must still ink locally) | Android `MotionEvent`/Canvas — slowest, ghosting |
| Repo evidence | Official APIs [O]; independent exact-firmware Go103 probe reports working raw strokes [R]; LEMMA reports one physical callback/commit and user-observed live/aligned ink on an earlier APK [O/user-reported], final lifecycle unverified | Official WebView demo [O]; LEMMA reader rendered on Go103 [O] | kainote on rM1 only [O]; transport doesn't transfer | Android baseline physically received and rendered stylus ink on Go103 [O] |
| Content/pagination | Must build native rendering or hybrid | **Matches lemma doc-pipeline (HTML, stable block IDs, sanitized rendering)** | Pagination on host, device renders fixed pages — clean separation | Must build native rendering |
| Semantic anchoring | View-space rects → need mapping to layout | Natural: annotate in view space, map to HTML block via layout geometry | Host knows layout; device returns strokes + page id [O] | View-space rects |
| Offline / P0 scope | Single APK, local file store | Single APK, local file store | Server+client, sync protocol (more P0 work) | Single APK |
| Vendor/legal exposure | ONYX SDK + HiddenApiBypass in opt-in APK; transitive redistribution terms unresolved | Same as A | Same as A on client | None |
| Device risk | #129, #135, firmware drift | A's risk + coordinate mapping raw↔HTML + WebView A2 behavior | Same + sync | Low device risk, high quality risk |
| P0 effort (relative) | 1× | 1.3–1.6× (dual surface + mapping) | 2×+ (server, signing, sync) | 0.8× (but likely fails pen-first goal) |
| P1 fit | Reader must be reworked or wrapped | **Reuses apps/web directly** | Reuses server-side path (publish/annotate/answer) | Weak |

**Recommendation [I]:** preserve architecture B (fixed WebView document + native vector overlay) with Android MotionEvent as the reliable fallback and optional experimental ONYX. LEMMA's one physical callback and user-observed live/aligned stroke justify continuing the candidate, not selecting it for production. The final session isolation, persistence-after-reopen, latency, refresh, palm/eraser, and sustained-use gates are still open.

---

## 9. Physical test plan — specific tests for the GO 10.3 unit

Preconditions: record device firmware build (Settings → About), Android 12 API level (`adb shell getprop ro.build.version.sdk`), model string, SDK version per implementation, and STYLUS used (Pen Plus or compatible EMR). All tests are side-load-only; no root, no OTA unless separately authorized. Evidence: screen recordings/photos, `adb logcat` with timestamps, event counters written to logcat/files, and external high-frame-rate video where latency is claimed.

| # | Test | Objective | Evidence / pass criteria |
|---|---|---|---|
| T01 (H01) | Install, launch, restart, force-stop, relaunch | Baseline app integrity | install log; no crash; state survives |
| T02 (H02) | Baseline stylus without Onyx SDK: plain SurfaceView logging `MotionEvent` | Is the EMR digitizer visible to Android at all? | tool types (stylus/eraser/finger), SOURCE_STYLUS, pressure range/tilt if any, event Δt distribution, palm rejection absence; **finger events must not masquerade as stylus** (reported on Note Max) |
| T03 (H03/#129) | TouchHelper raw drawing matrix: pens 1.2.1 → 1.5.4.4 → 1.5.9 on the same firmware | Does raw drawing work on GO 10.3 at all? | log `isRawDrawingCreated()`, input/render enabled flags, per-callback counters (begin/move/list/end, eraser), visible wet ink (camera); reproduce #129 exactly (init OK + zero callbacks) if present; **rerun after each authorized firmware OTA — #74 precedent** |
| T04 | Stroke lifecycle + flush: pen-up ordering; toggle off→on flushes; onPause/resume; notification-panel open; closeRawDrawing→reopen | Data integrity and lifecycle hygiene | `onRawDrawingTouchPointListReceived` precedes `onEndRawDrawing`; flushed last stroke present; no stale-stroke flash on reopen (#135) |
| T05 (H04) | Ink latency: raw path vs baseline path vs stock BOOX Notes on same device | Pen-to-visible-ink ground truth | external video ≥120 fps (state fps/samples); median ≤50 ms, p95 ≤100 ms target (p0-hardware.md) where measurable; otherwise labeled subjective |
| T06 (H05) | EPD refresh matrix: `UpdateMode.GU/REGAL/GC/DU/GU_FAST/ANIMATION*`, `refreshScreenRegion` dirty rect, `EpdDeviceManager.setGcInterval` + intervals, app-scope REGAL baseline | Ghosting/refresh behavior for reading + ink + answer UI | photos after N partial updates per mode; per-mode ghosting notes; full-refresh flash cost; `waitForUpdateFinished()` + watchdog behavior |
| T07 (B) | WebView attach: `TouchHelper` on a WebView (official demo pattern) + `setWebViewContrastOptimize(false)` + raw→HTML coordinate mapping (`mapToView`/matrix) | Feasibility of arch B on GO 10.3 | raw drawing works over WebView content; ink lands at pen position over a known HTML fixture; A2 contrast artifacts absent |
| T08 (H06) | Semantic anchor: `setLimitRect` + control exclusions; circle a block, map strokes→block | Annotation accuracy | unambiguous targets resolve; ambiguous selections surfaced, never silently misassigned |
| T09 (H07) | Persistence: draw, force-stop, reopen; page turn then answer, verify ink placement | Persistence + no-drift contract | saved strokes compare equal; ink does not move after reply/page turn |
| T10 (H08) | Finger/pen separation + palm: `enableFingerTouch`/`onlyEnableFingerTouch`; CTP disable region while pen active; palm guard | No accidental turns/ink | finger gestures do not draw; pen strokes do not scroll; palm does not trigger controls |
| T11 (H09) | Airplane mode, repeat T03/T09 | No network dependence | identical ink/persistence behavior |
| T12 (H10) | ≥10 min sustained read+annotate session | Stability | no crashes, zero missing strokes, subjective comfort noted |
| T13 | Capability probes: `getMaxTouchPressure()/getTouchWidth()/getTouchHeight()`, eraser side-button, pen hover (`onPenActive`) | Pressure/eraser/hover facts for the adapter | numeric ranges recorded; do not assume values |
| T14 | Optional arch-C proof: two-unit fetch-only smoke (device renders host-paginated page + ink upload over localhost) | De-risk server split | offline ink queue survives host absence; signing round-trip |

Priority order if time-boxed: T01→T02→T03 (the #129 gate) →T04→T09→T10, then T05/T06, then T07/T08, then T11/T12, T13 anytime, T14 only for arch C.

---

## 10. Open questions / unknowns

- [O/user-reported] One ONYX point-list callback was committed and saved on Go103 with an earlier APK; the final session-isolated implementation and lifecycle must be retested. EPD-visible ink while moving was observed by the maintainer, not measured by camera.
- [U] Do the pinned SDK's BSD obligations and all transitive binary licenses permit redistribution? POM declarations and notice gaps are documented in §5.
- [O] Target model/build: `Go103`, Android 12/API 32, firmware `2026-05-19_22-31_4.2-rel_0519_c76f35ce8`; no OTA performed.
- [U] Pressure/tilt/hover support on GO 10.3's EMR layer via the SDK (T13).
- [U] Whether GO 10.3's capacitive layer reports finger-as-stylus quirks (reported on Note Max; T02).
- [U] WebView raw-drawing attachment quality on this model (T07).
- [U] Build toolchain for lemma P0: demo uses compileSdk 30/Java 8; skills/BooxDraw/readwithpro use 34–35/17. Recommend compileSdk 35 + minSdk 24/26 + Java 17 pending device check (any choice is P0-safe; record in the ADR).

---

## 11. Sources

- Repos (API metadata, trees, commits, issues, raw files; all retrieved 2026-12-06): onyx-intl/OnyxAndroidDemo @ `ec512c79c0d3`; steffest/Boox-EinkDraw @ `d71d61973fdd`; mbulling83/boox-eink-skills @ `e6069fdc88ec`; geeknarrator/kainote @ `6e2de62f18dc` (+ design doc @ `cecba2d`).
- Exact-device community probe: `ignasiesbr/draw-in-boox` handoff @ `4c2ec31ab74c3b4ecd74a159bd20c81dee20d53`; probe source @ `8d85b0f3ab3c00c2ca964f4e8ddf91288dc2c8b7`. Reported same-device firmware/callback evidence, not independently reproduced here.
- Issues: #129 (open, no replies), #74 (closed, firmware fix), #120 (license, unanswered), #135, #141, #144, #132, #133. Stack Overflow q/79488985 (0 answers).
- Onyx Maven: direct artifacts `onyxsdk-pen:1.5.4.4` and `onyxsdk-device:1.3.5.3`, with Gradle-resolved `onyxsdk-base:1.8.5.5`; Maven metadata/AARs for pen 1.2.1/1.5.4.4/1.5.9, device 1.1.11/1.3.5.3/1.3.7, and base 1.8.4 were inspected. Downloaded to OS temp (not committed); HTTP/HTTPS hashes matched.
- HiddenApiBypass `addHiddenApiExemptions` signature-prefix semantics: [LSPosed source](https://github.com/LSPosed/AndroidHiddenApiBypass/blob/main/library/src/main/java/org/lsposed/hiddenapibypass/HiddenApiBypass.java), inspected 2026-12-07.
- GO 10.3 specs: official spec sheet PDF (BOOX-Go-10.3-300ppi-Spec), shop.boox.com/products/go103, eWritable review, SKT/JA page, retailer listings.
- Community: Read with Pro SDK guide (2026-09-22); BooxDraw (MIT); BooxUltimatum; boox-eink-skills credits aragonite (GPL-3.0).

*Companion message with the exact signatures was sent to Main on 2026-12-06 before this file was written; this doc is the single source of record.*
