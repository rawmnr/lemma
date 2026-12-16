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
- The Qwen3.8 plain-chat probe passed in 3.72 s, but its Agent/tool turn failed. Qwen4 passed real tool, Agent, reflection, document-generation and anchored-Ask turns. The admin probe and successful model runs demonstrate that the existing key is valid; no invalid-key test was attempted because this is the only stored key and overwriting it would risk losing the user's credential.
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
| Pi OpenRouter `models.login` UX | PASS (mocked path only) | Existing in-memory credential flow and ownership tests pass. No live OAuth consent was attempted; it could replace the stored key. |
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
| Invalid provider credentials | BLOCKED | Not tested: there is no disposable second credential/connection. Replacing the sole stored key would violate credential-preservation requirements. |
| Provider failure and recovery | PASS with limitation | Qwen3.8 tool turn failed while its plain-chat probe passed; routing Qwen4 through the UI restored successful real-provider flows. Same-thread recovery after cancellation/route mismatch remains blocked as above. |
| Browser console, network and reader UX | PASS (smoke) | Screenshot of the generated reader inspected; all three pages and controls were visible. Reloaded reader had 0 console errors and 0 failed/4xx/5xx requests in the captured interval. A 2-hour filtered Compose-log scan found none of the selected structured failure markers. |
| Physical BOOX qualification | OUT OF SCOPE | P2.0-Q did not include hardware testing. |

## Root-cause fixes

- `apps/server/src/agent-read/agent-read.ts`: provisioned accounts are stored with role `learner`, while native workspace authorization accepted only `user`. The authorization now accepts both learner and legacy user roles, while continuing to reject admin/banned accounts. `agent-read.authorization.test.ts` covers these boundaries.
- `skills/document-author/SKILL.md`: removed ambiguity in the model's JSON block contract by specifying exact `type` and per-block field names. Real Qwen4 generation now validates against `generatedDocumentSchema`.
- An intermediate app/worker image mismatch produced `INSTRUCTION_CONTRACT_MISMATCH`; both services were rebuilt from the same source/image before rerunning. The final generation passed.

## Regression checks

- Pinned Docker build: Node 24.23.0, pnpm 12.26.0; server, web and contracts build passed.
- Pinned Docker unit tests: server 235/235, web 224/224, contracts 175/175 (634 total).
- Pinned Docker typecheck: `pnpm typecheck` passed.
- Repository checks: `check:eol` passed (647 tracked files LF-only); `format:check` passed; `lint` exited successfully.
- Playwright mocked-flow regression: 115/115 passed across Ask, F1, F2b, F3, multimodal, offline, onboarding, reader and STT specs. `platform.spec.ts` was excluded because it restarts the default Compose project and uses CI bootstrap credentials; it was not safe for this isolated maintainer instance.
- The E2E host emitted the repository engine warning: Node 24.13.0 is below the required 24.23.0. The Docker build, unit suites and typecheck used pinned Node 24.23.0. E2E still completed 115/115.
- Exact-head remote CI: PASS for qualification code commit `702fbcab8de753b69f0f83aaf83e278a8b7557db`; [Platform CI run 49742988237](https://github.com/rawmnr/lemma/actions/runs/49742988237) passed both `checks` and `deployment-and-browser`, including PostgreSQL-backed regression, isolated Compose deployment, browser/auth/routing/isolation/restart recovery, and backup/restore. GitHub emitted only the Node 20 action deprecation annotation; actions ran on Node 24. No merge was performed.

## Prioritized remaining work

1. **High — native-session recovery:** reproduce and fix or explicitly qualify the `SESSION_INCONSISTENT` state after a cancelled turn or provider-route change. Preserve the old transcript; any cross-conversation resend must remain explicit because it loses prior context.
2. **Medium — invalid-key qualification:** obtain a disposable credential or isolated provider connection before testing invalid credentials. Do not overwrite the maintained OpenRouter key.
3. **Blocked by current scope/configuration — multimodal:** configure a browser-available STT/image path before real-provider multimodal qualification. Keep mocked and real-provider evidence distinct.
4. **Not implemented / out of scope — Library import:** the current P2.0 Library has no import flow; do not add one as part of this qualification without a separately authorized increment.

The isolated instance remains running at `http://127.0.0.1:3001` for maintainer exploration. Synthetic qualification records remain in its private database; no volumes were removed.