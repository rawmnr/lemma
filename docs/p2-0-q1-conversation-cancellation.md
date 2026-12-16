# P2.0-Q1 — Conversation cancellation and recovery

**Status: BLOCKED — automated qualification passed; preserved-instance/browser qualification is blocked by pre-existing database credential drift revealed during restart.** No database or provider credential values were changed. The in-place upgrade build succeeded, but PostgreSQL role authentication prevented provisioning/migrations and the app/worker restart. This is not a phase exit claim.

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

## 4. Remaining qualification gates

- Automated checks passed after the final code changes: Prettier, ESLint on changed TypeScript files, `pnpm check:eol`, `pnpm typecheck`, `pnpm build`, and all four targeted real-PostgreSQL/production-worker integration commands above. The production web build retains its existing >500 KiB chunk warning.
- Before restart, a custom-format dump was saved outside the repository at `%LOCALAPPDATA%\\Lemma\\backups\\lemma-p2q-clean-pre-q1-20261216-150843.dump` (SHA-256 `b5822d7c8866553240b966696e16ed064dba5fbe2ab48617d631afc748423da9`). Compose rebuild succeeded, but `db-provision` failed with PostgreSQL `28P01` for `lemma_bootstrap`; a no-dependencies migration check likewise failed for `lemma_migrator`. Non-secret connectivity probes also returned `28P01` for the currently mounted app and pg-boss URLs. The `lemma-p2q-clean_postgres_data` and `lemma-p2q-clean_pi_durable_data` volumes were not removed, and mounted credential files were not edited. The app and worker are currently not healthy.
- Do not retry provisioning or change database-role passwords without maintainer authorization. Restore the exact secret-file values previously used by this preserved instance (without sending their contents), or explicitly authorize a credential repair. Once service readiness is restored, continue with the already-configured Qwen4 browser scenario and record the revision, image, migration/restart, and preservation evidence.
- PR [#52](https://github.com/rawmnr/lemma/pull/52) is open from `p2/conversation-cancellation-recovery`. The native-recovery code revision `21526878acb1f6332a8ca89545c1288afbd891fa` passed both Platform CI jobs in [run #49817574665](https://github.com/rawmnr/lemma/actions/runs/49817574665). The final PR head must also retain green exact-head checks after qualification-report updates.
- Keep Q1 in progress; do not merge or start P2.1.
