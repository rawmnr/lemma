# P2.0-Q2 UX acceptance report

**Candidate:** `c5cce5aa0b1deb0de654ce5950ca226f754aebe3` (`p2/q2-ux`)  
**Scope:** U-01–U-10, production Chromium UI, D/B/K/N profiles; no product-code changes.  
**Result:** **Not qualified.** A real first-send failure blocks core conversation acceptance; sign-in sizing fails the F0 gate; content-dependent checks remain blocked by the lack of a published lesson and an enabled provider route.

## Environment and protocol

The candidate app and worker ran under the isolated Compose project `lemma-q2-ux`, with the app published at `http://127.0.0.1:31402/`. The app image was `sha256:c5f56168a44eab59b57dc9286b3d9a6a9b6982da57a50a75b5dc7ddc5404e319`; worker and app used the same image. Chromium reported `Chrome/159.0.0.0`. D/B/K/N were independent browser profiles/contexts at DPR 1; profiles used 1440×1000, 992×1225, 992×510, and 320×800 CSS px respectively. Synthetic learners A/B and a synthetic admin were used. No DB host port was published.

No product flow was intercepted. A controlled Atlas fixture was created for learner B with the authenticated, supported graph and mastery APIs: one domain, one concept, four skills spanning foundational/intermediate/advanced, and unknown plus learner-declared not-acquired/partial/acquired estimates. The notes explicitly identify these as synthetic learner declarations, not independent assessment evidence. A real, visible Atlas **Learn** action then created a typed subject conversation. A separate initial learner-A graph seed created unlinked nodes before the relation ordering was corrected for B; it was not used for acceptance observations.

## Results

| Scenario | Result | Finding |
|---|---|---|
| U-01 | **PASS** for D/B route/navigation coverage | Home, Atlas, Library, Agent, Settings, Memory, Diagnostics, History, safe missing-run state, and learner-denied Admin were observed. Admin surface was accessible with the synthetic admin. |
| U-02 | **FAIL** (D); **PARTIAL** (B) | D's visible Home first Send returned HTTP 400 from `POST /api/onboarding/learning-conversation`; UI said “Conversation creation is unconfirmed. Nothing has been sent.” and no `/api/ask` was sent. Tracked as [#64](https://github.com/rawmnr/lemma/issues/64). B later showed a returning conversation after the real Atlas subject flow. |
| U-03 | **FAIL / PARTIAL** | K's keyboard-first Agent Send also hit the same HTTP 400 path and no `/api/ask` request. In B, a real Atlas subject conversation did open, showed the generic `Learning conversation` fallback, and exposed a clickable `Domain` Atlas badge. Its visible first Ask was admitted (HTTP 201) but ended `Failed · ROUTE_NOT_CONFIGURED`; no answer/title or multi-turn transcript could be produced. |
| U-04 | **PASS** for seeded hierarchy/state presentation | B displayed the domain → concept → skills, all three depth labels, unknown and all three declared states, a correction note, and the clickable subject navigation. Search/no-result and safe invalid-detail paths were also checked. Seeded evidence is synthetic declaration only. |
| U-05 | **FAIL** | At all four profiles, sign-in labels/input text were 13 px; inputs were 38 px high and the Sign in button 42 px high, below F0's 16 px text and 48×48 px target expectations. At N the input and button were 288 px wide within 320 px with no horizontal overflow. Tracked as [#65](https://github.com/rawmnr/lemma/issues/65). |
| U-06 | **PARTIAL / BLOCKED** | Library's Published lessons, downloads, and drafts empty states were distinct and an explicit Generate lesson action was visible. No published lesson existed, so generation, reader, navigation/position, and content behavior could not be exercised. |
| U-07 | **PASS** for observed primary flows | B onboarding start/resume/complete and A skip succeeded. B's USER.md and SOUL.md could be edited and saved; each showed revision 1/history. Error, stale-write, and loading paths were not forced. |
| U-08 | **BLOCKED** | No published lesson or successful answer was available to compare formatting, math, malformed TeX, or scientific notation. No rendering pass is claimed. |
| U-09 | **PARTIAL / BLOCKED** | Cold offline shell loaded from same-origin assets and service-worker cache `lemma-shell-v2`, displayed an offline marker and limitation copy, and had no horizontal overflow at 320 px. No downloaded lesson existed, so offline lesson access, upgrade, and position persistence remain blocked. |
| U-10 | **PARTIAL / BLOCKED** | Long Japanese/French/physics text was entered unsent into the Home composer at N, D, and B. N's textarea internally scrolled (384 px content in a 192 px client area); D/B had no horizontal page overflow. No reader or successful answer was available for cross-platform glyph/format/grayscale evaluation. |

## Title contract and remaining UX decision

The earlier F0 statement that conversations have no generated title conflicts with the merged #61 behavior. Main's maintainer directive and #57–#59 are binding precedence: preserve the generated/displayed title after a successful first answer, the fail-soft generic `Learning conversation` fallback, and the clickable typed Atlas subject badge. The F0 title sentence is superseded; it does not authorize a new title design. The generic fallback and clickable `Domain` badge were observed in the real B subject conversation. A successful generated-title value was **not** observed because its first Ask failed before an answer. There is no remaining title-contract choice requiring adjudication based on the current directive; generated-title success is a coverage gap, not an ambiguous design decision. F0's nonconflicting leading-edge stacking/alignment requirement remains in scope and is not declared satisfied by this report.

## Setup limitation and issue status

A controlled host-side SSE fake-provider endpoint was started temporarily; an isolated OpenAI-compatible provider was added through Admin with private-network access. The Admin **Test** action reported “Add an enabled model to this provider before testing” (7 ms), so endpoint connectivity was not measured and no model/route was configured. The attempted provider Disable action returned “Authentication required.” The temporary endpoint was stopped; the isolated provider row remains enabled but has no model, and therefore no configured conversation route. Do not treat this as provider connectivity evidence.

The first-send behavior is recorded once at [#64](https://github.com/rawmnr/lemma/issues/64); the Agent/K keyboard variant was added to that issue. Sign-in sizing is recorded at [#65](https://github.com/rawmnr/lemma/issues/65). No root cause is inferred for #64 and no workaround was used.

## Evidence

- Detailed observations and artifact index: [ux-evidence.md](./ux-evidence.md)
- Machine-readable scenario/profile manifest: [ux-manifest.json](./ux-manifest.json)
