# P2.0-Q5 evidence index

Curated artifacts from the [P2.0-Q5 integrated web acceptance campaign](../../p2-0-q5-integrated-web-acceptance.md).
Candidate `9ef93f32dc3f3158cc9eb3f9ac5f3c097cc06b33`; all captures from that exact build
(image `sha256:25aaf52587a71da764d8dc16a9a490c876b33ffe9ea8be0c37b50ea04dbdf0cf`),
Chromium 159 (build 1255), DPR 1. Profiles: D 1440×1000, B 992×1225, K 992×510, N 320×800 CSS px.

## screens/

| File                               | Scenario  | Content                                                             |
| ---------------------------------- | --------- | ------------------------------------------------------------------- |
| `F-02-D-learner-admin-denied.png`  | F-02      | Learner direct `#/admin` → safe "Admin only" denial                 |
| `F-05-live-catalog.png`            | F-05      | LIVE OpenRouter catalog loaded in Admin (388 models)                |
| `F-05-live-probe.png`              | F-05      | LIVE provider probe succeeded (963 ms)                              |
| `F-05-live-routing.png`            | F-05      | Routes pointed at the LIVE model                                    |
| `F-06-live-draft.png`              | F-06      | LIVE validated lesson draft (run `fccebd61…`)                       |
| `F-06-live-reader.png`             | F-06/F-08 | Published LIVE lesson opened in the reader                          |
| `F-09-live-answer.png`             | F-09      | LIVE anchored Ask answer (200 J, 10 m/s, mass cancellation)         |
| `F-09-live-reopened.png`           | F-09      | Same thread reopened after reload, answer persisted                 |
| `F-23-provider-disabled.png`       | F-23      | Provider disabled via Admin UI during LIVE outage                   |
| `F-23-outage-attempt.png`          | F-23      | Outage Ask failed explicitly, no committed answer                   |
| `F-23-recovered.png`               | F-23      | Fresh conversation succeeded after restore                          |
| `F-24-STEM-skill-demonstrated.png` | F-24      | STEM skill: Acquired · demonstrated citing the independent response |
| `F-24-STEM-usermd.png`             | F-24      | USER.md revision 1 (agent origin) with saved preferences            |
| `F-24-ARTS-skill-demonstrated.png` | F-24      | ARTS skill: Acquired · demonstrated (/k/ alliteration)              |
| `U-02-D-home.png`                  | U-02      | Home returning learner at D                                         |
| `U-04-D-atlas-index.png`           | U-04      | Atlas index (root domains) at D                                     |
| `U-04-D-skill-not-acquired.png`    | U-04      | Skill page: "○ Not acquired · declared" with observation            |
| `U-06-D-reader.png`                | U-06      | Reader at D (published lesson, display math)                        |
| `U-06-B-reader.png`                | U-06      | Reader at B (BOOX viewport 992×1225)                                |
| `U-05-N-home.png`                  | U-05      | Home at N (320 px), no horizontal overflow                          |
| `U-01-D-admin-routing.png`         | U-01      | Admin capability routing (truthful unimplemented states)            |

## manifests/

| File                              | Content                                                                            |
| --------------------------------- | ---------------------------------------------------------------------------------- |
| `F-06-F-09-ids.json`              | LIVE run/block ids and latencies for F-06/F-08/F-09                                |
| `F-09-result.json`                | F-09 answer latency, block id, position recovery, persistence check                |
| `F-23-result.json`                | F-23 outage steps: disable, failed run, retry, restore, recovery                   |
| `R-07-R-08-R-13-result.json`      | WP-R hands-on results (restart, outage, restore verification)                      |
| `F-02-F-03-F-05-F-22-probes.json` | Targeted API probes (absent capabilities, cross-owner 404s, model-disable absence) |
| `U-05-measurements.json`          | Viewport/overflow/target-size measurements at D/B/K/N                              |

Raw logs, full transcripts and the complete screenshot set (30+ captures) are retained in the
campaign runtime directory outside the repository; traces and database snapshots are private per
plan §2. No credentials, cookies or secret files are included here.
