# P2.0-Q2 UX evidence ledger

Candidate `c5cce5aa0b1deb0de654ce5950ca226f754aebe3`; app `http://127.0.0.1:31402/`; Chromium `159.0.0.0`; DPR 1 unless stated. Screenshots are candidate/fixture evidence, not implementation mocks.

## U-01 — routes, navigation, roles

D and B: `U-01-{D,B}-home.png`, `-atlas.png`, `-library.png`, `-agent.png`, `-settings.png`, `-memory.png`, `-diagnostics.png`, `-history.png`, `-run-detail.png`, and `-admin-as-learner.png`. Direct route/reload showed the four primary sections Home/Atlas/Library/Agent and Settings; `#/runs/00000000-0000-4000-8000-000000000001` gave a safe not-found state. Learner Admin route displayed “Admin only / This section is restricted to administrator accounts.” `U-01-D-admin.png` shows the synthetic admin surface. No attempt was made to access another tenant's private data.

## U-02 — first and returning Home

`U-02-D-empty-home.png`, `U-02-B-empty-home.png`: empty Home and composer at 1440×1000 and 992×1225. D submitted one visible synthetic question. `POST /api/onboarding/learning-conversation` returned **400** (request correlation `request-100`); no `/api/ask` request followed. Exact visible outcome: “Conversation creation is unconfirmed. Nothing has been sent.”; “No continuable learning conversations were found.”; warning that an unconfirmed empty conversation may still exist if another is started. `U-02-D-first-send-unconfirmed.png`. This is FAIL and tracked as [#64](https://github.com/rawmnr/lemma/issues/64).

After controlled graph seed and a visible Atlas **Learn** action in B, Home showed **Resume a conversation → Learning conversation** with the seeded domain. `U-02-B-returning-conversation.png`. This is PASS for the B returning-item variant only; it does not erase the D first-send failure.

## U-03 — Agent, history, title, first/failed turn

D/B/K new-Agent and history layouts: `U-03-{D,B,K}-new-agent.png`, `-history-open.png`, `-history-closed-multiline.png`. At B (992 px), the history panel measured 260 px and main 636 px open; closed main measured 912 px. At K (992×510), Send was keyboard-focusable with a visible 2 px `rgb(23, 23, 23)` outline and 48 px height, top 338/bottom 386 within the viewport. The K keyboard-first send reproduced #64's HTTP 400/no-Ask path: `U-03-K-first-send-unconfirmed.png`.

In B, a real domain-page **Learn** click returned HTTP 201 from `/api/onboarding/learning-conversation` and opened `#/agent/d70bd09b-5081-4a47-9572-8521bac3cd90`. The header showed the approved `Learning conversation` fallback and clickable `Domain` badge; `U-03-B-subject-conversation-fallback.png`, `U-03-B-subject-draft-fallback.png` and `U-03-B-subject-badge-navigate.png`. The first visible Ask was admitted (HTTP 201) but ended `Failed · ROUTE_NOT_CONFIGURED` because the test route had not yet been configured; `U-03-B-subject-send-failure.png`. After the package fake-provider model and margin-tutoring route were configured in Admin, the normal visible **Send again** action succeeded with a deterministic plain-text answer (`U-03-B-first-success-after-failure.png`). Four more visible turns and then five more produced ten successful fixture answers; normal scrolling reached the transcript endpoints (`U-03-B-long-transcript-first.png`, `U-03-B-long-transcript-last.png`). After success the title still displayed `Learning conversation`; no generated title value was observed. The fixture generated no rich Ask answer. Pending completion/cancellation/recovery were not forced.

## U-04 — Atlas hierarchy and mastery

The controlled B seed was created through authenticated supported graph APIs, not DB inserts or intercepted responses: “Poetry and Sound Patterns” → “Alliteration and /k/” → four skills across foundational, intermediate and advanced. Three skills were corrected through the supported learner correction API to not-acquired, partial and acquired; each note states “Synthetic UX fixture: learner-declared display state; not independent evidence.” One skill remained unknown. Screens: `U-04-B-atlas-seeded-index.png`, `U-04-B-domain-seeded.png`, `U-04-B-concept-seeded.png`, `U-04-B-skill-unknown.png`, `U-04-B-skill-acquired-declared.png`, `U-04-B-skill-not-acquired-declared.png`, `U-04-B-skill-partial-declared.png`. Search/no-result and invalid detail were also observed: `U-04-B-atlas-empty.png`, `U-04-B-atlas-search-no-result.png`, `U-04-B-atlas-invalid-detail.png`.

This is a declared-state presentation sub-scope only, not the plan's G fixture: no inferred or demonstrated estimate, shared cross-domain skill/relation, advisory prerequisite, nonmember-owned entity or D inspection was executed. Do not infer independence, mastery or full G coverage from these screenshots.

## U-05 — sign-in typography and targets

`U-05-{D,B,K,N}-signin.png`. D 1440×1000 and B 992×1225: labels 13 px; inputs 400×38 px; Sign in 400×42 px. K 992×510: same form sizes, page scroll height 625 px. N 320×800: labels 13 px; inputs 288×38 px; button 288×42 px; document scroll width 320 px (no horizontal overflow). These are below F0's 16 px text and 48×48 px targets. Issue [#65](https://github.com/rawmnr/lemma/issues/65) groups all viewports; impact is measured against the UX gate, not characterized as a security/data defect. `U-05-N-focus-first.png` and `U-05-K-home.png` show visible focus and reachable 48 px Home controls; this does not repair sign-in sizing.

## U-06 — Library and reader

`U-06-D-library-empty.png`, `U-06-B-library-empty.png`: Published lessons, downloads and drafts were visibly distinct; the explicit Generate lesson action was present. Using the visible B Library form with the configured deterministic fixture produced run `ced4a71c-80b5-471e-9ba9-6db5214eb2d0`; the run succeeded and the “Energy conservation” draft identified its fixture model. Screens `U-06-B-generated-draft.png` and `U-06-B-published-draft.png` show the draft and published state. B published it through the visible control and opened the one-page Reader (`U-08-B-reader-equation.png`): the display equation was legible and unclipped; previous/next controls were disabled at page 1 of 1. This is fixture-based UX evidence, not semantic validation. No import/export controls were present in the observed Library. Multi-page position persistence remains blocked.

## U-07 — onboarding and memory

B onboarding start/resume/complete and A skip via visible UI: `U-07-N-onboarding-start.png` (N viewport), `U-07-B-onboarding-completed.png`, `U-07-A-onboarding-skipped.png`. Observed `/api/onboarding/start` 200, `/api/onboarding/complete` 200 and `/api/onboarding/skip` 200. B USER.md and SOUL.md began at revision 0; visible editor saves returned 200 and each showed revision 1/history: `U-07-B-memory-user-empty.png`, `U-07-B-memory-soul-empty.png`, `U-07-B-memory-user-saved.png`, `U-07-B-memory-soul-saved.png`. D/B focus and error/loading/stale-write variants were not forced and remain blocked.

## U-08 — answer formatting

The required Ask answer matrix remains blocked. B Agent produced a successful plain-text fixture answer, but no bold/italic, malformed-math fallback or scientific-notation answer was shown beside a lesson. The separately generated U-06 Reader lesson did render a legible display equation (`U-08-B-reader-equation.png`); that is reader evidence, not Q&A evidence, and does not satisfy U-08.

## U-09 — cold offline

`U-09-D-cold-offline-shell.png` records the D cold shell from same-origin assets and service-worker cache `lemma-shell-v2`, with the offline marker/copy. In B, the visible **Download for offline** control changed to “Downloaded for offline”; Chromium offline mode was then enabled and the same Reader URL reloaded. `U-09-B-offline-reader.png` shows the offline marker, “Offline — showing the downloaded copy of this lesson,” and the published fixture content. This is PASS for downloaded-reader availability only. Shell upgrade retention, page-position persistence, revocation/account-switch cleanup and the full D/B request-graph boundary remain untested.

## U-10 — long multilingual and scientific content

`U-10-N-japanese-french-composer.png`, `U-10-D-japanese-french-composer.png`, `U-10-B-japanese-french-composer.png`: long Japanese/French/physics text entered unsent into the composer. N textarea measured 190×192 px with scrollHeight 384/clientHeight 192; Send was 48 px and within viewport. D/B textarea measured 662×120 px with no horizontal page overflow. This is PASS for composer stress only. The one-page synthetic U-06 lesson is not the multilingual long-reader/answer fixture; cross-platform glyph fallback and grayscale/forced-colors remain blocked.

## Setup notes

The isolated stack used unique app image ID `sha256:c5f56168a44eab59b57dc9286b3d9a6a9b6982da57a50a75b5dc7ddc5404e319`; `/api/health/ready` returned 200 and the worker was healthy at the recorded post-launch check. No DB host port was published.

The earlier temporary host-side Bun SSE endpoint was stopped; the later standard candidate-built fake-provider container was package-owned and had no host-published port. Via visible Admin provider/model/routing workflows, two synthetic provider/model entries were configured against that service, including a text/tools/structured model for margin tutoring and document generation. Admin's provider test reported “Provider reached and answered the probe” (810 ms). The successful B answer retry, draft generation, publication, Reader and offline download all used this controlled fixture; no product response was intercepted and no real-provider quality claim is made. The generated-title value remained unobserved.
