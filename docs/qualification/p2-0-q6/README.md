# P2.0-Q6 evidence index

Curated artifacts from the [P2.0-Q6 final web acceptance remediation](../../p2-0-q6-final-web-acceptance-remediation.md) (issue #82).
Candidate commit `425e573aabcfe140ba38534e72f97e18169f1087` (image `rawmnr/lemma-platform:q6f-425e573`),
LIVE OpenRouter `mistralai/mistral-5-flash`, Chromium 159 (build 1255), DPR 1, profile D 1440×1000 CSS px.
The LIVE runs executed on the Q5 WP-F stack (`lemma-q5f`, `http://127.0.0.1:31500`) whose app/worker
containers were re-imaged to the Q6 candidate; the PostgreSQL volume, Pi Durable directory and the
encrypted OpenRouter provider configuration were preserved from Q5.

## screens/

| File                                | Scenario | Content                                                                           |
| ----------------------------------- | -------- | --------------------------------------------------------------------------------- |
| `q6-f24-STEM-row-before-reload.png` | F-24     | STEM skill conversation row: generated title + "Skill" subject badge (Agent page) |
| `q6-f24-STEM-row-after-reload.png`  | F-24     | Same row after a full browser reload — byte-identical capture (title persisted)   |
| `q6-f24-ARTS-row-before-reload.png` | F-24     | ARTS skill conversation row: generated title + "Skill" subject badge              |
| `q6-f24-ARTS-row-after-reload.png`  | F-24     | Same row after a full browser reload — byte-identical capture (title persisted)   |
| `q6-f24-Home-row-before-reload.png` | F-24     | Home global conversation row: generated title (Agent page)                        |
| `q6-f24-Home-row-after-reload.png`  | F-24     | Same row after a full browser reload — byte-identical capture (title persisted)   |

Before/after-reload captures are byte-identical per scenario (same md5): the row renders the same
persisted title across a full reload, which is the persistence evidence; the DOM presence of the
exact title text was additionally asserted before and after each reload.

## manifests/

| File                                  | Content                                                                                                                                          |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `q6-f24-live-title-result.json`       | Consolidated LIVE F-24 title-criterion result: conversation/run ids, generated titles, subject links, persistence checks for STEM, ARTS and Home |
| `q6-automated-regression-result.json` | Red→green automated regression evidence (unit + integration), impacted-suite re-runs, static checks and exact-head CI summary                    |

Raw evidence (full script logs, page-level captures, worker logs) is retained in the campaign
runtime directory `C:/Github/lemma-q6-runtime/` outside the repo. No credentials, cookies or
secret files are included here.
