# P2.0-F1 — Editorial shell and first send

[#42](https://github.com/rawmnr/lemma/issues/42), based on `156bb32c2570e25bba7108dfa5662be6115983fd` (merged [F0 #46](https://github.com/rawmnr/lemma/pull/46)). The [approved specification](p2-0-f-atlas-ux.md) and [F0 mockups](screenshots/p2-0-f-mockups/README.md) govern the implementation. Platform and Android workflow links and the readiness decision belong in the PR evidence for its exact head, not in a follow-up commit that would change the head being qualified.

## Acceptance ledger

| Gate | Implementation and evidence |
| --- | --- |
| F1.1 — Routes and authorization | Four links in the Primary landmark. Settings links to the existing memory editor (About me and a direct Teaching style selection), diagnostics, history and admin when authorized. Library keeps published lessons, downloads, generation and draft routes distinct. `f1-editorial.spec.ts`: `editorial boox/desktop`, `hash routes preserve direct context…`. `platform.spec.ts` keeps real-stack account/admin, diagnostic and generate → draft → publish → reader assertions. Primary and editorial row selectors now use link roles; secondary Admin is reached through Settings. |
| F1.2 — History and context | `router.test.tsx` (12 cases): guarded percent decoding, encoded separators, canonical Atlas IDs, syntactic optional UUID context, push/no-op/replace and synchronous visit fencing. Browser `hash routes preserve direct context…` exercises navigation, direct access, reload, normalization, Back/Forward, safe not-found and learner denial. No client assertion of breadcrumb membership; Atlas detail authorization is still server-side and contextual memberships are F2b. |
| F1.3 — Home and Agent presentation | One named, bounded composer; input is local, with Send in the field boundary. Online Home shows continuity immediately below the composer, optional onboarding and up to three root domains. Read failures name the collection and offer retry. Agent has a collapsible history, one chronological transcript, per-message status/actions and the composer in normal flow. `f1-editorial.spec.ts`: `editorial boox/desktop`, `short and narrow viewports…`, `Agent retries the original key…`; `AgentPage.test.tsx`: status, direct detail, same-key retry, explicit abandon and independent conversation races. See the crops below. |
| F1.4 — Offline and assets | `offline.spec.ts`: cold root (including Android UA), saved-page reopen, shell upgrade with a seeded legacy public cache and a real private Cache API download, revocation after reconnect, failed-network logout, voluntary sign-in and account switch. The activated production worker removes only retired `lemma-shell-*` caches. Private reads do not pass through the worker; Home, Library and online-only routes do not attempt private content reads offline. The in-memory reader survives live loss of connectivity with Ask disabled (`ask.spec.ts`). Production Vite build: one entry JS and one entry CSS in `index.html`; no additional runtime chunks, no remote requests on the captured shell surfaces, and zero newly bundled shell font bytes. CSS-referenced KaTeX fonts remain under the existing reader asset collector. |
| F1.5 — First-send protocol | `f1-editorial.spec.ts`: `Home freezes a single first send…`, `definitive rejection can retry…`, `lost create with failed or empty list…`, `admission rejection and lost replay…`, `editing unresolved admission…`, `cancel/leave and return before admission…`, `leaving after dispatch…`, `account switch fences…`, `logout during admission…`. Playwright drives production React against deferred/synthetic API responses and asserts request order, counts, payloads, key reuse and route effects. No automatic recreation, inference on editing, inferred cancellation, or answer from admission. `onboarding.spec.ts` now enters new learning with Send; it still asserts reopening onboarding, committed answers and sticky skip/complete. Exact-head Platform CI covers the real PostgreSQL and Pi Durable admission, replay, ownership and publication contracts from merged E. |
| Reader/native regressions | `reader.spec.ts`, `ask.spec.ts`, `multimodal.spec.ts` and `stt.spec.ts` cover safe math and pagination/geometry, saved reading position, selection/Ask/cancellation fencing, crop/snapshot and editable voice transcription against software fixtures. Reader renderer, native bridge, Android code, API, database schema, RLS, worker and ADR 0007 are unchanged. `MainActivity.onBackPressed()` still delegates to WebView history when the config panel is hidden and back history exists. Android CI baseline and ONYX reader jobs are the required build/JVM regression evidence, not physical input evidence. |

A collection read returning 401 does not itself revoke the shell session. It shows a collection retry and requests revalidation; `/api/me` controls revocation and cleanup. The browser test holds `/api/me` successful while domains return 401, then recovers domains without rewriting the session. This reproduces the initial hosted onboarding test's repeated shell remount and verifies the fix without changing that test's assertions.

## Maintainer review remediation (PR #47)

Reviewed head: `31ee43b0b0cd0f7d599e0944c1d5dde6fe383f83`. The earlier readiness declaration is superseded; qualification of the remediated head is recorded on the PR.

| Finding | Regression evidence |
| --- | --- |
| R1 — A → B → A | `review R1` holds admission until the second visit's empty detail has rendered. The accepted question appears once, run polling starts, and the committed reply arrives without reload. The receipt belongs to the conversation; redirects and stale detail/poll effects remain fenced by route visit. |
| R2 — Unconfirmed 401 | Six `review R2` cases hold `/api/me` after a creation, admission or polling 401. F1 mutation dispatch is paused without dropping the workspace. Same-identity verification retains the draft and known conversation, replays the original key on explicit retry, or resumes polling. A confirmed revocation discards the workspace even on same-account sign-in. A 401 on keyless creation still requires explicit reconciliation, not a second create. The existing account-switch, logout and Home collection-401 cases remain in place. |
| R3 — One submission authority | `review R3` loses the Home admission response, reopens the conversation in Agent and retries the identical request. Returning to Home during the delayed response cannot dispatch a second request. The accepted result clears the shared submitted draft, does not redirect Home, and appears on reopen. |
| R4 — Active turn | `review R4` starts with an authoritative running turn. Editing works while Send and the keyboard shortcut cannot dispatch a new turn; a terminal status re-enables Send. The Agent unit test also covers this gate after a same-key replay. Server `CONVERSATION_BUSY` protection is unchanged. |
| R5–R6 — New conversation and history | `review R5/R6` opens **New conversation** by keyboard, verifies no creation until Send, and checks for one history refresh after confirmation without per-row detail reads or remount. |
| R7 — Keyboard viewport | `short and narrow viewports…` reaches the first and last exchanges, fits the entire composer and Send after ordinary scrolling at **992 × 510**, and sends the 24-line draft via keyboard. The textarea scrolls internally; the form remains in document flow. |
| R8 — Chrome | Refreshed captures show the simplified mast, replies and Settings; the account name, Settings and Sign out remain accessible. The offline account-switch scenario still checks the displayed account and removal of the prior learner's downloads and resume link. |

The eight blocking regression cases were added before the fixes: on the reviewed code R1 timed out waiting for the accepted turn, all six R2 cases lost the mounted navigation while verification was held, and R3 reopened Agent with an empty draft.

### Final targeted review

Reviewed head: `176687b8c093d8a59d987ffb6e8b6c5a79d07313`. R1–R8 and the shared TurnWorkspace are accepted; the follow-up is limited to these two findings.

| Finding | Regression evidence |
| --- | --- |
| R9 — Terminal replay, detail unavailable | `review R9` loses the first admission response, replays the same key and receives a terminal receipt. The initial detail read fails; **Retry conversation** remains available alongside the provisional question. A successful detail retry renders the committed answer and one question, without polling, re-admitting or using the receipt's answer. |
| R10 — Malformed admission response | `review R10` rejects an unrecognized status both over HTTP and at the shared admission boundary. The draft stays editable, no run is tracked, and Retry reuses the original request and key. TurnWorkspace validates `globalConversationTurnSchema` and still checks the conversation, intent, question and empty attachments before consuming the draft. |

Before the fixes, the R9 browser regression could not find **Retry conversation**, and the R10 workspace regression found the draft cleared. The R10 HTTP case already passed with transport-only validation and guards behavior after moving the validation. The existing captures are unchanged.

## Local verification

- Final targeted follow-up: **31** production-preview browser tests (`f1-editorial.spec.ts`, `onboarding.spec.ts`) and **23** Agent unit tests passed. Web typecheck, production build, and scoped ESLint, Prettier and LF checks passed.
- Initial remediation: web `tsc --noEmit` and production `vite build` passed. Vite emitted its existing entry-size warning; no lazy chunk or external dependency was added.
- `vitest run src/AgentPage.test.tsx src/router.test.tsx src/AtlasPage.test.tsx src/MemoryPage.test.tsx src/offline.test.ts`: **65 passed**. Scoped ESLint, Prettier and `scripts/check-eol.mjs` passed.
- Playwright **1.65.2**, production Vite preview on loopback: `playwright test f1-editorial.spec.ts offline.spec.ts onboarding.spec.ts reader.spec.ts ask.spec.ts stt.spec.ts multimodal.spec.ts --workers=4 --timeout=35000`: **59 passed**. The Windows workspace ran the installed CLI entry points with Node 24.13.0; Platform CI pins Node 24.23.0 and pnpm 12.26.0. Synthetic HTTP fixtures are not real-provider evidence.

## Playwright captures

The PNGs show production rendering with synthetic Latin, Japanese and mixed-script data: ancient history, Japanese poetry and visual arts, and the French scientific reader fixture. The BOOX profile is the measured **CSS canvas**, not a device emulation. Captured at DPR 1 via the same passing specs; set `LEMMA_F1_CAPTURE_DIR` to reproduce them.

| State | 992 × 1225 | 1440 × 1000 |
| --- | --- | --- |
| Home — optional onboarding | [BOOX target](screenshots/p2-0-f1/home-empty-boox.png) | [Desktop](screenshots/p2-0-f1/home-empty-desktop.png) |
| Home — reading, conversation and domains | [BOOX target](screenshots/p2-0-f1/home-returning-boox.png) | [Desktop](screenshots/p2-0-f1/home-returning-desktop.png) |
| Home — cold offline after shell upgrade | [BOOX target](screenshots/p2-0-f1/home-offline-boox.png) | — |
| Library | [BOOX target](screenshots/p2-0-f1/library-boox.png) | [Desktop](screenshots/p2-0-f1/library-desktop.png) |
| Settings | [BOOX target](screenshots/p2-0-f1/settings-boox.png) | [Desktop](screenshots/p2-0-f1/settings-desktop.png) |
| Agent — new | [BOOX target](screenshots/p2-0-f1/agent-new-boox.png) | [Desktop](screenshots/p2-0-f1/agent-new-desktop.png) |
| Agent — active transcript | [BOOX target](screenshots/p2-0-f1/agent-active-boox.png) | [Desktop](screenshots/p2-0-f1/agent-active-desktop.png) |
| Agent — admission and cancellation | [Retry](screenshots/p2-0-f1/agent-retry-boox.png), [admitted](screenshots/p2-0-f1/agent-pending-boox.png), [cancelled](screenshots/p2-0-f1/agent-cancelled-boox.png) | — |

Reduced-height (992 × 510): [complete composer and focused Send after keyboard scrolling](screenshots/p2-0-f1/agent-composer-keyboard.png), [open history and New conversation](screenshots/p2-0-f1/agent-history-short.png). Narrow (320 × 510): [composer and visible Send](screenshots/p2-0-f1/agent-composer-narrow.png).

## Separate gates

No F2a collection endpoints or pagination semantics, F2b membership checks or mastery redesign, F3 contextual draft/observation flow, recommendations, runtime changes or successor authorization. Physical BOOX WebView Back/IME ordering, panel readability/refresh, touch, stylus and airplane-mode behavior stay pending on real hardware. Provider teaching quality was not tested. No merge is authorized by this ledger.
