# P2.0-Q2 UX evidence ledger

Candidate `c5cce5aa0b1deb0de654ce5950ca226f754aebe3`; app `http://127.0.0.1:31402/`; Chromium `159.0.0.0`; DPR 1 unless stated. Screenshots are candidate/fixture evidence, not implementation mocks.

## U-01 — routes, navigation, roles

D and B: `U-01-{D,B}-home.png`, `-atlas.png`, `-library.png`, `-agent.png`, `-settings.png`, `-memory.png`, `-diagnostics.png`, `-history.png`, `-run-detail.png`, and `-admin-as-learner.png`. Direct route/reload showed the four primary sections Home/Atlas/Library/Agent and Settings; `#/runs/00000000-0000-4000-8000-000000000001` gave a safe not-found state. Learner Admin route displayed “Admin only / This section is restricted to administrator accounts.” `U-01-D-admin.png` shows the synthetic admin surface. No attempt was made to access another tenant's private data.

## U-02 — first and returning Home

`U-02-D-empty-home.png`, `U-02-B-empty-home.png`: empty Home and composer at 1440×1000 and 992×1225. D submitted one visible synthetic question. `POST /api/onboarding/learning-conversation` returned **400** (request correlation `request-100`); no `/api/ask` request followed. Exact visible outcome: “Conversation creation is unconfirmed. Nothing has been sent.”; “No continuable learning conversations were found.”; warning that an unconfirmed empty conversation may still exist if another is started. `U-02-D-first-send-unconfirmed.png`. This is FAIL and tracked as [#64](https://github.com/rawmnr/lemma/issues/64).

After controlled graph seed and a visible Atlas **Learn** action in B, Home showed **Resume a conversation → Learning conversation** with the seeded domain. `U-02-B-returning-conversation.png`. This proves returning-item presentation only; it does not erase the D first-send failure.

## U-03 — Agent, history, title, first/failed turn

D/B/K new-Agent and history layouts: `U-03-{D,B,K}-new-agent.png`, `-history-open.png`, `-history-closed-multiline.png`. At B (992 px), the history panel measured 260 px and main 636 px open; closed main measured 912 px. At K (992×510), Send was keyboard-focusable with a visible 2 px `rgb(23, 23, 23)` outline and 48 px height, top 338/bottom 386 within the viewport. The K keyboard-first send reproduced #64's HTTP 400/no-Ask path: `U-03-K-first-send-unconfirmed.png`.

In B, a real domain-page **Learn** click returned HTTP 201 from `/api/onboarding/learning-conversation` and opened `#/agent/d70bd09b-5081-4a47-9572-8521bac3cd90`. Header showed `Learning conversation` and a `Domain` link; `U-03-B-subject-conversation-fallback.png` and `U-03-B-subject-draft-fallback.png`. Clicking the visible badge returned to the seeded domain (`U-03-B-subject-badge-navigate.png`). Sending the visible synthetic question “Explain how alliteration can shape rhythm in a poem.” returned HTTP 201 from `/api/ask`, then UI showed `Failed · ROUTE_NOT_CONFIGURED` and “Send again”; no answer appeared. `U-03-B-subject-send-failure.png`. The generic title fallback and typed badge are observed. Successful generated title, active answer, five-turn transcript, pending completion, cancellation, and recovery after cancellation remain unverified because no model route was available.

## U-04 — Atlas hierarchy and mastery

The controlled B seed was created using authenticated supported graph APIs, not DB inserts or intercepted responses: “Poetry and Sound Patterns” → “Alliteration and /k/” → four skills across foundational, intermediate, and advanced. Three skills were explicitly corrected through the supported learner correction API to not-acquired, partial, and acquired; each note says “Synthetic UX fixture: learner-declared display state; not independent evidence.” One skill remained unknown. Screens: `U-04-B-atlas-seeded-index.png`, `U-04-B-domain-seeded.png`, `U-04-B-concept-seeded.png`, `U-04-B-skill-unknown.png`, `U-04-B-skill-acquired-declared.png`, `U-04-B-skill-not-acquired-declared.png`, `U-04-B-skill-partial-declared.png`. Concept list showed depth/state/provenance; skill detail showed “Supporting observation” with the synthetic declaration note and an observation-history control. The underlying data is declared synthetic state, not independent evidence.

Previously empty-state/query/error evidence: `U-04-B-atlas-empty.png`, `U-04-B-atlas-search-no-result.png`, `U-04-B-atlas-invalid-detail.png`. Search for “Optics” reached separate no-concept/no-skill/no-domain results; invalid domain detail gave a safe “Not available” message.

## U-05 — sign-in typography and targets

`U-05-{D,B,K,N}-signin.png`. D 1440×1000 and B 992×1225: labels 13 px; inputs 400×38 px; Sign in 400×42 px. K 992×510: same form sizes, page scroll height 625 px. N 320×800: labels 13 px; inputs 288×38 px; button 288×42 px; document scroll width 320 px (no horizontal overflow). These are below F0's 16 px text and 48×48 px targets. Issue [#65](https://github.com/rawmnr/lemma/issues/65) groups all viewports; impact is measured against the UX gate, not characterized as a security/data defect. `U-05-N-focus-first.png` and `U-05-K-home.png` show visible focus and reachable 48 px Home controls; this does not repair sign-in sizing.

## U-06 — Library and reader

`U-06-D-library-empty.png`, `U-06-B-library-empty.png`: Published lessons, downloads, and drafts were visibly distinct empty states; Generate lesson action present. No published lesson or download existed; no reader, import/export, page position, or generation result could be qualified.

## U-07 — onboarding and memory

B onboarding start/resume/complete and A skip via visible UI: `U-07-N-onboarding-start.png` (N viewport), `U-07-B-onboarding-completed.png`, `U-07-A-onboarding-skipped.png`. Observed `/api/onboarding/start` 200, `/api/onboarding/complete` 200, and `/api/onboarding/skip` 200. B USER.md and SOUL.md began at revision 0; visible editor saves returned 200 and each showed revision 1/history: `U-07-B-memory-user-empty.png`, `U-07-B-memory-soul-empty.png`, `U-07-B-memory-user-saved.png`, `U-07-B-memory-soul-saved.png`. No stale-write or provider-dependent state was forced.

## U-08 — answer formatting

Blocked: no published lesson or successful answer existed in the observed product flow. No bold/italic/math/malformed-TeX/scientific-notation rendering is claimed. A fake endpoint was not used for product answers.

## U-09 — cold offline

`U-09-D-cold-offline-shell.png`: Chromium D, 320 px viewport, cold offline reload. First-load resources were same-origin; shell came from service-worker cache `lemma-shell-v2`. UI showed offline marker and “Atlas, conversations, and online learning need a connection”; no horizontal overflow. No downloaded lesson existed, so only shell behavior is observed; lesson cache, update, and position persistence are blocked.

## U-10 — long multilingual and scientific content

`U-10-N-japanese-french-composer.png`, `U-10-D-japanese-french-composer.png`, `U-10-B-japanese-french-composer.png`: long Japanese/French/physics text entered unsent into composer. N textarea 190×192 px with scrollHeight 384/clientHeight 192; Send 48 px and within viewport. D/B textarea 662×120 px with no page horizontal overflow; Send 48 px. This is composer behavior only. No successful reader answer, cross-platform glyph fallback comparison, or grayscale/forced-colors mode was exercised.

## Setup notes

The isolated stack used unique app image ID `sha256:c5f56168a44eab59b57dc9286b3d9a6a9b6982da57a50a75b5dc7ddc5404e319`; `/api/health/ready` returned 200 and the worker was healthy at the recorded post-launch check. No DB host port was published.

A temporary host-side Bun SSE fixture was started on an ephemeral port and an OpenAI-compatible provider was created from the Admin UI. Provider Test did **not** test reachability; it reported “Add an enabled model to this provider before testing.” The provider Disable attempt returned “Authentication required.” The endpoint was stopped; the isolated provider row remains enabled but has no model/route. No production request used the fixture. The remaining limitation is setup, not evidence that the endpoint is reachable.
