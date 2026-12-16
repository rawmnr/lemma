# P2.0-Q1 — Conversation cancellation and recovery

**Status: QUALIFIED FOR PR REVIEW — automated qualification and preserved-instance Qwen4 browser continuation passed.** PR #52 remains open and unmerged; the final report-update head still requires green exact-head CI. This is not authorization to start P2.1.

## 1. Scope and invariants

Q1 addresses continuation in the same conversation after a cancelled or interrupted turn. It does not change model routing or authorize P2.1.

- PostgreSQL remains authoritative for committed questions, answers, run status, ownership, deadlines, cancellation, usage, and business mutations. Pi Durable is execution state only.
- Cancellation continuation is explicit: the learner resends through the existing same-conversation action. The service does not silently replay a prompt or switch conversations.
- Preserve Pi Durable's request/attempt identity, lineage checks, native recovery and abort semantics, the active-attempt and PostgreSQL finalization fences, account isolation, and `SESSION_INCONSISTENT` failures for unexpected or corrupt lineage.
- Do not edit SQLite internals, reconstruct transcripts, or auto-replay across conversations. Route changes remain incompatible.

## 2. Native recovery design

The production worker loads PostgreSQL-committed answers and cancelled question run IDs for the owned conversation. Before model context is submitted, the Pi Durable adapter resolves each cancelled run using its stable native submission ID and the pinned storage/conversation APIs:

1. A native queued submission is withdrawn using the native submission `abort()` API. A placed submission is stopped using `Conversation.abort()`. The adapter rereads native state and requires a terminal, unanswered or completed submission before proceeding.
2. A completed native answer whose PostgreSQL run was cancelled before finalization is not published retroactively. The adapter verifies its native transcript lineage and committed-answer mapping, then uses Pi Durable's immutable `ContextEdit` (`action: "omit"`) to exclude only that cancelled turn's uncommitted question/assistant/tool entries from subsequent model context. It appends a native withdrawal marker recording the exact edited targets. The native transcript remains intact; PostgreSQL history is unchanged.
3. Native lineage verification accounts only for those exact, PostgreSQL-identified cancelled run IDs and recorded withdrawal edits. Any unexplained submission/input, malformed marker/edit, route incompatibility, owner mismatch, or inability to establish terminal state remains `SESSION_INCONSISTENT` (or its existing fail-closed error); no broader history is discarded.
4. A subsequent explicit resend creates a fresh run in the same conversation. Only PostgreSQL-committed history and the explicit new question are available to the model. The existing finalization fence and mutation publication transaction remain unchanged.

No migration or model-route change is introduced. This behavior is pinned to `@earendil-works/pi-durable@1.8.0`; qualification must not generalize to another library version without re-running the native recovery matrix.

## 3. Automated qualification evidence

All checks below used real PostgreSQL (pinned `postgres:18.6-bookworm` test container), the production worker/pg-boss handlers, and Pi Durable 1.8.0; the model endpoint was deterministic fake HTTP, not Qwen4.

| Scenario                                                                           | Evidence                                                                                                                                                                                                                                                                                        |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Baseline                                                                           | Before the fix, real-worker resend after streaming cancellation and after native completion before PostgreSQL finalization failed with `SESSION_INCONSISTENT`.                                                                                                                                  |
| Streaming cancellation, overlap, explicit resend, next turn                        | `apps/server/src/ask/tutor.integration.test.ts`: `resends after streaming cancellation without exposing the cancelled turn`; assertions cover cancellation racing two resend admissions (`CONVERSATION_BUSY`), explicit resend, retained committed history, and a later same-conversation turn. |
| Native completion before PostgreSQL finalization                                   | Tutor integration regression cancels after native completion and verifies same-prompt resend and a subsequent turn.                                                                                                                                                                             |
| Actual worker process termination in the native-complete / PostgreSQL-finalize gap | Child production worker exits at the post-native-submission seam; pg-boss redelivers, the fenced run is cancelled, then explicit resend and a subsequent conversation turn succeed.                                                                                                             |
| Staged mutation cancellation                                                       | `workspace-mutation.integration.test.ts`: `publishes nothing for a cancelled run even when a proposal was staged`; no evidence/graph mutation is published.                                                                                                                                     |
| Global conversation worker restart and staged cancellation                         | `onboarding.integration.test.ts`: `actual process interruption and recovery of a global conversation turn at native durability boundaries`; and `cancellation and stale-attempt fencing after a global turn stages a mutation`.                                                                 |
| Incompatible/corrupt lineage                                                       | Tutor integration cases retain fail-closed assertions for route mismatch and unexplained native input.                                                                                                                                                                                          |

Executed targeted commands (all passed):

```text
pnpm --filter @lemma/server exec vitest run src/ask/tutor.integration.test.ts --reporter=dot
  13 passed
pnpm --filter @lemma/server exec vitest run src/agent-read/workspace-mutation.integration.test.ts -t "publishes nothing for a cancelled run even when a proposal was staged" --reporter=dot
  1 passed
pnpm --filter @lemma/server exec vitest run src/onboarding/onboarding.integration.test.ts -t "actual process interruption and recovery of a global conversation turn at native durability boundaries" --reporter=dot
  1 passed
pnpm --filter @lemma/server exec vitest run src/onboarding/onboarding.integration.test.ts -t "cancellation and stale-attempt fencing after a global turn stages a mutation" --reporter=dot
  1 passed
```

## 4. Preserved-instance and browser qualification

- A pre-upgrade custom-format dump was saved outside the repository at `%LOCALAPPDATA%\\Lemma\\backups\\lemma-p2q-clean-pre-q1-20261216-150843.dump` (SHA-256 `b5822d7c8866553240b966696e16ed064dba5fbe2ab48617d631afc748423da9`). The PostgreSQL and Pi Durable named volumes were preserved; no volume was deleted. Protected secret files were not edited.
- The initial restart failure was an environment-path mismatch: inherited host environment variables overrode `deploy/.env.p2q` and mounted generic `deploy/secrets/*` files instead of the preserved instance's `p2q_*` files. The resulting PostgreSQL role passwords did not match the mounted URLs, and the wrong provider master key caused a live `RUN_UNSETTLED`/`EnvelopeError`. After clearing those overrides, PostgreSQL role passwords were restored to the existing protected `p2q_*` values; no new credential values were introduced. The correct provider key removed the envelope failure.
- `db-migrate` reported no pending migrations; `pgboss-migrate` confirmed the Durable schema and diagnostic queues were ready. The production image was built from code revision `caf17f4e74569c78b6309b90a5645f8ccd548883`, image ID `sha256:20dfd4c55ef7ba9e6afb960a4cff57594ddda8ee73a8a63a0ec39b01b31835d8`. The preserved Compose app and worker were force-recreated without dependencies or volume changes. App readiness returned HTTP 200; worker reported running, unpaused and healthy.
- Real-provider/browser route: `Openrouter` / `qwen/qwen4-35b-a3b`. To prove cancellation before native submission, the worker was temporarily paused while PostgreSQL remained available. In the existing browser conversation, the queued turn was cancelled through the UI. PostgreSQL recorded run `07eac381-b219-4495-8e80-4b6f4eab5b84` as `cancelled`; pg-boss job `edfbc993-e7e2-4f7b-b5d2-0bd61d225242` was cancelled without retry. After the worker was unpaused, the learner explicitly chose “Send again” in the same conversation. Resend run `f0db0ed5-4ec5-4606-98c3-67d0a7fddc07` and the later same-conversation follow-up run `967d255b-7701-4e7e-94ad-cb1293640561` both succeeded with Qwen4. The live browser test covered queued/pre-native cancellation and successful continuation; streaming and tool-execution cancellation remain covered by automated qualification, not claimed as live-provider tests.
- PostgreSQL message counts for those runs were exactly one question/no answer for the cancelled run, one question/one answer for the resend, and one question/one answer for the follow-up. No workspace mutation proposals were created by those three runs. Two proposals from earlier exploratory turns were rejected; no proposal was published. The synthetic browser learner was signed out and its temporary password file removed.
- The initial `EnvelopeError` was a local secret-mount mismatch, not a Pi Durable lineage failure. The browser test used the preserved Q0 credentials and did not migrate the model route or modify protected secret files.

## 5. Exact revisions and remaining gate

- Automated qualification used real PostgreSQL, Pi Durable 1.8.0, pg-boss and production worker handlers; the model endpoint was deterministic fake HTTP. The targeted commands and results in §3 passed, as did Prettier, ESLint on changed TypeScript files, `pnpm check:eol`, `pnpm typecheck`, and `pnpm build`. The production web build retains its existing >500 KiB chunk warning.
- Code candidate `caf17f4e74569c78b6309b90a5645f8ccd548883` passed both Platform CI jobs in exact-head run [#49855107627](https://github.com/rawmnr/lemma/actions/runs/49855107627). The report/roadmap update is a new PR head and must pass both jobs; record the final SHA and run in the PR description.
- PR [#52](https://github.com/rawmnr/lemma/pull/52) remains open for maintainer review. Keep P2.0-Q in progress; do not merge or start P2.1.
