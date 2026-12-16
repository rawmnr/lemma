# P2.0-Q — Integrated Web & Real-Provider Qualification

**Status: IN PROGRESS — software flows qualified with the approved real model; same-session recovery, browser multimodal and credential-failure cases remain limited or blocked.** This is not a phase exit claim. Fake-provider CI evidence remains separate from real-provider evidence.

## Pinned baseline and isolated environment

- Baseline after PR #50: `a5355cab9f1c339f0a0a318a0b1bed7d52516acf` (`Merge pull request #50 from rawmnr/p2/f3-atlas-agent`, 2026-12-15).
- Qualification code commit: `702fbcab8de753b69f0f83aaf83e278a8b7557db` on `p2/p2-0-q-integrated-web-provider`, parented directly on the pinned baseline.
- Isolated Compose project: `lemma-p2q-clean`; application URL: `http://127.0.0.1:3001`.
- PostgreSQL, application, worker, migrations, pg-boss migrations, and Pi Durable were healthy. PostgreSQL was restarted without volume changes; `pg_isready` accepted connections, `/api/health/ready` returned HTTP 200 `{"status":"ok"}`, and the application still returned all 21 learner-B run records, including the published lesson run. App and worker were healthy after the restart.
- No unrelated Docker project, network, volume, service, or credential was removed. The OpenRouter key remains encrypted in the existing provider-secret store; its value was never read, logged, copied, or captured.
- Learner accounts and learning content used below are synthetic qualification data. No physical learner data was used.

## Real-provider setup and usage

- Admin → Providers and Models were exercised in the browser. The OpenRouter catalog loaded key-authorized models; the approved `qwen/qwen4-35b-a3b` was registered from the catalog. Routing was set through the UI: General reasoning, Document generation, and Margin tutoring → Qwen4. Qwen3.8 remains registered but unbound. The provider key was not changed outside the UI or exposed to the worker.
- The Qwen3.8 plain-chat probe passed in 3.72 s, but its Agent/tool turn failed. Qwen4 passed real tool, Agent, reflection, document-generation and anchored-Ask turns. The maintained key was not changed. During Q0 consolidation, an isolated disabled OpenRouter connection with an intentionally invalid disposable key returned a sanitized HTTP 502 `MODEL_CATALOG_UPSTREAM_REJECTED`; the error body did not expose the credential. The temporary connection was removed and the eight active route records compared equal before and after. The Qwen4 diagnostic probe still passed; the existing enabled OpenRouter connection and all three Qwen4 routes were unchanged.
- Usage is from OpenRouter/Pi response metadata. Successful-run latency is `startedAt` → `completedAt`; this includes queue/context/worker time, not just network time. Two rejected document outputs have provider usage in their local Pi Durable entries but no usage persisted on the failed PostgreSQL runs.

| Qwen4 run set | Runs | Input tokens | Output tokens | Reported cost |
|---|---:|---:|---:|---:|
| Succeeded | 14 | 211,163 | 17,830 | $0.019189628 |
| Rejected `INVALID_OUTPUT` (usage recovered from Pi Durable) | 2 | 15,613 | 2,507 | $0.001836694 |
| Total measured provider responses | 16 | 226,776 | 20,337 | $0.021026322 |

Successful-run latency: 1.417–18.671 s; median 10.395 s. The two rejected outputs took 9.235 s and 4.943 s in native assistant metadata. Failed outputs are not included in PostgreSQL run usage; their costs would otherwise be invisible to the app's run list.

## Qualification matrix

| Flow | Status | Evidence / limitation |
|---|---|---|
| Fresh production-like Compose environment, migrations, PostgreSQL, pg-boss, app, worker | PASS | Isolated project remained healthy; database restart and persistence check passed. |
| Provider administration, OpenRouter catalog, key status, model registration and capability routing | PASS | Configured only through Admin UI. Key value was never read. Qwen4 routed to General reasoning, Document generation and Margin tutoring. |
| Provider diagnostics | PASS | OpenRouter probe answered; Qwen4 subsequently completed real runs. Qwen3.8 plain-chat probe passed but its tool-backed Agent run failed. |
| OpenRouter OAuth login | PARKED | Removed from this PR; preserved intact on `p2/parked-openrouter-oauth` at `8d4a827581b7a1acd7d82092d5bfcd3457feb59b` for separately authorized qualification. OAuth was not exercised. |
| Synthetic learner authentication and account isolation | PASS | Learner A remained empty while learner B created private Atlas and Library data. |
| Onboarding initialize / skip / resume | PASS | Started, skipped, and reopened through Agent. A prior conversation whose provider route changed became `SESSION_INCONSISTENT`; a fresh conversation recovered successfully and retained the old history. |
| Home continuity | PASS | Home exposed the published lesson, recent conversation and learner domain, with the shared composer. |
| Agent creation, multi-turn continuity and history | PASS | Qwen4 answered a new learning conversation and a contextual follow-up; the history list preserved multiple synthetic conversations. |
| Agent cancellation | PASS (cancellation state); BLOCKED (same-thread recovery) | Cancel showed `Cancelled · No reply was saved`. `Send again` in that native session ended `SESSION_INCONSISTENT`; the conversation was marked inconsistent and Send disabled. A new conversation succeeded. Do not silently replay a prompt into a different conversation. |
| USER.md/SOUL.md persistence and personalization | PASS | USER.md was updated by deferred reflection; learner edits to USER.md/SOUL.md persisted, and subsequent tutoring used those preferences without claiming unobserved mastery. |
| Progressive Atlas creation, navigation, search, mastery and evidence | PASS | Real Qwen4 created `Urban Environmental Health`, three related concepts, and a foundational skill; an independent correct answer produced acquired/demonstrated evidence with provenance. |
| Atlas–Agent explicit submission and committed-state refresh | PASS | Explicitly submitted proposal committed; the learner's Atlas showed the committed domain/concepts. No model-only or optimistic mutation was treated as committed. |
| Native workspace reads and validated mutation publication | PASS | Native `list_domains` read succeeded. A real proposed Atlas update passed server validation and appeared only after commit. |
| Deferred reflection and evidence provenance | PASS | Reflection run persisted a profile revision; evidence source and demonstrated provenance were inspectable. |
| Library generation, preview, publication and scientific reader | PASS (after prompt correction) | Two initial Qwen4 outputs failed `INVALID_OUTPUT`: they used `kind`/`explanation`, while the contract requires `type` and exact block fields. `skills/document-author/SKILL.md` now states each exact JSON shape. The resulting Qwen4 draft validated, previewed, published, and opened in the three-page scientific reader. |
| Library document import | OUT OF SCOPE / NOT IMPLEMENTED | Current Library UI exposes published lessons, downloads, drafts and lesson generation; no import control or import flow exists in the implemented P2.0 web surface. No import feature was added. |
| Document-anchored Ask | PASS | Selected a lesson block in the browser, submitted a question, and received a real Qwen4 answer grounded in the selected passage. |
| Browser-supported multimodal | BLOCKED | Ask exposed Dictate, but it was disabled with “Speech-to-text is not configured on this server.” Real-provider image/ink input was not available in this browser flow. Mocked Playwright multimodal tests pass; that is not real-provider qualification. |
| Invalid provider credentials | PASS (catalog failure path) | A disabled, unrouted disposable OpenRouter connection returned sanitized HTTP 502 `MODEL_CATALOG_UPSTREAM_REJECTED`; no key was exposed. Temporary connection removed. No invalid credential was sent through an active route. |
| Provider failure and recovery | PASS with limitation | Qwen3.8 tool turn failed while its plain-chat probe passed; routing Qwen4 through the UI restored successful real-provider flows. Same-thread recovery after cancellation/route mismatch remains blocked as above. |
| Browser console, network and reader UX | PASS (smoke) | Screenshot of the generated reader inspected; all three pages and controls were visible. Reloaded reader had 0 console errors and 0 failed/4xx/5xx requests in the captured interval. A 2-hour filtered Compose-log scan found none of the selected structured failure markers. |
| Physical BOOX qualification | OUT OF SCOPE | P2.0-Q did not include hardware testing. |

## Root-cause fixes

- `apps/server/src/agent-read/agent-read.ts`: provisioned accounts are stored with role `learner`, while native workspace authorization accepted only `user`. The authorization now accepts both learner and legacy user roles, while continuing to reject admin/banned accounts. `agent-read.authorization.test.ts` covers these boundaries.
- `skills/document-author/SKILL.md`: removed ambiguity in the model's JSON block contract by specifying exact `type` and per-block field names. Real Qwen4 generation now validates against `generatedDocumentSchema`.
- An intermediate app/worker image mismatch produced `INSTRUCTION_CONTRACT_MISMATCH`; both services were rebuilt from the same source/image before rerunning. The final generation passed.

## Consolidation status

The integrated web and real-provider evidence below records qualification against source commit `702fbcab8de753b69f0f83aaf83e278a8b7557db` and the preserved `lemma-p2q-clean` instance. **P2.0-Q0 is qualified at the maintainer review gate** on candidate `0208ff6393aa5f559ff3bc657e12c7088f121002`: exact-head [Platform CI run #49772324901](https://github.com/rawmnr/lemma/actions/runs/49772324901) passed both jobs. P2.0-Q remains **IN PROGRESS**; Q1 cancellation recovery and explicitly excluded multimodal/physical BOOX qualification remain open.

- OAuth implementation removed from this PR and parked at `p2/parked-openrouter-oauth` (`8d4a827581b7a1acd7d82092d5bfcd3457feb59b`); no OAuth flow or consent was exercised.
- Existing OpenRouter API-key catalog/configuration, diagnostic compatibility, learner authorization and document-author JSON contract are retained. The currently running instance is still on the prior image until a separately managed deployment; no restart or volume/account changes were made.
- The P2.0-Q1 follow-on is **same-session cancellation recovery only**. Keep the existing `SESSION_INCONSISTENT` fail-closed behavior; preserve prior transcript, never silently replay across conversations, and require explicit user intent for any resend.
- No document import, P2.1, or physical BOOX test is authorized by this consolidation.

## Regression checks

- Pinned Docker build: Node 24.23.0, pnpm 12.26.0; server, web and contracts build passed.
- Q0 consolidation integration: `apps/server/src/admin/catalog.test.ts` passed 14/14; `apps/server/src/db/integration.test.ts` passed 11/11; agent-read authorization, graph integration and Pi transport tests passed 41/41.
- Pinned Docker unit tests: server 235/235, web 224/224, contracts 175/175 (634 total).
- Pinned Docker typecheck: `pnpm typecheck` passed.
- Repository checks: `check:eol` passed (647 tracked files LF-only); `format:check` passed; `lint` exited successfully.
- Playwright mocked-flow regression: 115/115 passed across Ask, F1, F2b, F3, multimodal, offline, onboarding, reader and STT specs. `platform.spec.ts` was excluded because it restarts the default Compose project and uses CI bootstrap credentials; it was not safe for this isolated maintainer instance.
- The E2E host emitted the repository engine warning: Node 24.13.0 is below the required 24.23.0. The Docker build, unit suites and typecheck used pinned Node 24.23.0. E2E still completed 115/115.
- Historical exact-head CI: PASS for source commit `702fbcab8de753b69f0f83aaf83e278a8b7557db`; [run #49742988237](https://github.com/rawmnr/lemma/actions/runs/49742988237) passed both Platform jobs.
- Q0 exact-head CI: PASS for candidate `0208ff6393aa5f559ff3bc657e12c7088f121002`; [run #49772324901](https://github.com/rawmnr/lemma/actions/runs/49772324901) passed `checks` and `deployment-and-browser`, including full PostgreSQL-backed regression, production image build, browser/auth/routing/isolation/restart recovery, and backup/restore. GitHub emitted only the Node 20 action deprecation annotation; both jobs ran on Node 24. The PR remains open; no merge was performed.

## Prioritized remaining work

1. **P2.0-Q1 — cancellation recovery:** design and qualify same-session recovery after a cancelled turn. Keep the current `SESSION_INCONSISTENT` fail-closed safeguards until Q1 is separately authorized; preserve the transcript and require explicit action before any resend.
2. **Qualified boundary:** catalog invalid-credential behavior passed against both a fake upstream (automated integration) and a temporary live, unrouted provider connection. An invalid key was not tested against a routed learning flow. The maintained OpenRouter credential was neither read nor changed.
3. **Blocked by current scope/configuration — multimodal:** configure a browser-available STT/image path before real-provider multimodal qualification. Keep mocked and real-provider evidence distinct.
4. **Not implemented / out of scope — Library import:** the current P2.0 Library has no import flow; do not add one as part of this qualification without a separately authorized increment.

The isolated instance remains running at `http://127.0.0.1:3001` for maintainer exploration. Synthetic qualification records remain in its private database; no volumes were removed.