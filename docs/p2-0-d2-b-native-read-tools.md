# P2.0-D2-B — Native Pi read tools

## Readiness

**`P2_0_D2_B_SOFTWARE_QUALIFICATION_PENDING`.** The pinned local regressions and independent critical reviews pass. The first CI run failed; the native cancellation harness is corrected, and the Playwright conversation-resume failure remains under investigation. Readiness stays pending until both Platform CI jobs pass on the exact pushed final HEAD.

Branch: `p2/native-read-tools`. PR: [#32](https://github.com/rawmnr/lemma/pull/32). Reviewed baseline: `7b76f8824a80a1679b95f576221b5d25ee4dcb83`. No merge is authorized.

## Goal and scope

Complete P2.0-D2-B qualification without redesigning the accepted Pi Durable architecture. The extension stays read-only and uses the existing D2-A business handlers. No second execution ledger, mutation tool, custom agent runtime, or D3+ work was added.

PostgreSQL remains authoritative for ownership, admitted capabilities, business data, budgets, job attempts, deadlines, cancellation, terminal status, and final publication. Pi Durable 1.8.0 owns native submissions, tool tasks/results, and SQLite conversation state. The D2-B PostgreSQL budget table stores only owner/run/task identifiers, operation names, and result-byte counts.

## Finding-by-finding remediation ledger

| Finding | Remediation and evidence | Result |
| --- | --- | --- |
| D2 tool runs lacked real process-kill coverage at nonterminal boundaries | Added real child-process termination tests using production `handleDiagnosticJob`, real PostgreSQL, Pi Durable Node SQLite, and the deterministic wire-capturing fake provider. See the recovery matrix below. | RB1-RB7 and Ask/document variants pass in the 46-test native-context file; the full server regression also passes. Platform CI remains pending. |
| Authorization loss could be reported repeatedly or forgotten after worker death | The control latches closed and, when it detects a disabled owner, persists `cancellation_requested` plus `cancel_requested_at` for the exact owner/run/job/attempt before aborting. Recovery cannot resume even if the account is restored. A failed result-recording step becomes a bounded error result; provider-send and publication boundaries remain fenced. The real-worker kill/redelivery regression and native deadline-classification regression pass. | Passed in the 46-test native-context file and 501-test server suite; Platform CI pending. |
| The CI cancellation regression omitted production provider-send authorization | The direct native Harness test created `diagnosticModel` without `beforeProviderSend`, unlike the production worker. The CI run observed two requests after cancellation. The test now uses the production control authorization, abort, and signal check before every provider fetch. | Exact regression and all 40 memory integration tests pass locally; CI rerun pending. |
| Stale job/attempt deliveries and incomplete historical native submissions needed end-to-end coverage | The active-run recovery test exercises real pg-boss retries, stale retry-count and mismatched-job deliveries, plus a new turn against a placed historical submission. | Passed in the 501-test server suite; Platform CI pending. |
| Task skills elevated learner SOUL.md to application policy | Restored the hierarchy in both modified task skills and ADR 0007. The task-skill text remains part of the content-derived instruction fingerprint. | Passed in the 46-test native-context file; Platform CI pending. |
| Assistant-count lineage could accept mismatched or divergent native histories | PostgreSQL committed answers carry exact `{ runId, text }` identities. Pi history must match completed submission, user-entry, terminal-answer-entry and text identities. Only the current run may own a queued/placed submission. Mismatch, missing, unfinished, and divergent-session regressions cover tool-enabled histories. | Passed in the 501-test server suite; Platform CI pending. |
| Persisted usage omitted earlier inference steps in a tool-enabled submission | D2 usage sums durable assistant-entry usage between that submission's exact input and terminal-answer entry. Prior turns are excluded and replay returns the same totals. Internal compaction usage remains un-attributable to a submission. | Multi-turn and replay accounting passed in the full server suite; compaction limitation remains explicit. |
| Backup/restore and final regression gates were incomplete | Added a matched PostgreSQL-budget/Pi-SQLite backup-restore test. The full local package regression and independent review pass. | RB7 and local PostgreSQL backup/restore tests pass; Platform clean-database restore and both CI jobs remain pending. |

## Six-boundary native recovery matrix

All kill scenarios use process termination, synchronization barriers, and inspection of committed PostgreSQL/Pi SQLite state. Workspace memory changes between interruption and recovery distinguish a fresh read from reuse of a durable native result.

| Boundary | Test evidence and observed state | Recovery result |
| --- | --- | --- |
| 1. Native instructions/extensions configured; submission absent | RB1 uses a child process to commit the actual D2 instructions, registered workspace-read extension, and `maxTurns` configuration through Pi Durable. Inspection confirms the configuration commit exists and no submission exists before terminating the child. Recovery runs through production `handleDiagnosticJob`. | The worker accepts the admitted instruction/capability fingerprints, does not duplicate configuration, and places a fresh stable submission. This narrow pre-submit state is created through the real native API; the worker recovery path is production code. |
| 2. Submission placed; first tool not executed | RB2 kills a production worker after capturing the provider request and inspecting the native submission as `placed`, with no budget row or tool result. It then changes USER.md and drives actual pg-boss retries. | The same submission ID resumes. The retry sees the newer workspace through its first read, while every provider request retains the original admitted memory. Stale attempt and mismatched job deliveries do not send provider requests. |
| 3. Read interrupted before any durable result | RB3a holds the real handler after the PostgreSQL reservation commits (`result_bytes=0`) and before the handler returns; it kills the worker, changes memory, then retries. RB3b holds SQLite result persistence after PostgreSQL has recorded the result size, then kills the worker with no native `ToolResultEntry`. | The same task identity and one reservation are reused. Because neither case has a durable native result, the read executes again and may observe the changed workspace. PostgreSQL byte accounting is not treated as result content. |
| 4. Native tool result durable; next inference interrupted | RB4 commits tool results to Pi SQLite, changes workspace memory, and kills the worker while the next provider inference is held. | Recovery reuses the recorded results verbatim, does not rerun their handlers or add reservations, and resends only the interrupted inference. |
| 5. Native final answer durable; PostgreSQL publication absent | RB5 holds the PostgreSQL job/publication boundary after Pi Durable settles the native answer, then terminates the worker. A document-generation variant checks the one-draft fence. | Recovery reads the same answer from the same submission with no new provider call and publishes exactly one PostgreSQL answer/draft and usage event. Pi commits the terminal answer and submission completion atomically; no artificial split boundary is claimed. |
| 6. PostgreSQL publication terminal; restart/redelivery | RB6 invokes the production worker against a terminal publication, inspects both stores, and follows with another tutor turn. | Redelivery creates no duplicate business publication. The later conversation turn succeeds with a new native submission. |

The D2-B tests also cover persistent tutoring, standalone Ask, and document generation at the recovery boundaries where their paths differ. RB7 checkpoints and backs up the native SQLite database and PostgreSQL state together, removes both, restores the matched backups, and verifies the budget records, submission/task identities, tool results, and one publication survive together.

No claim is made that inference or read execution is exactly once. A crash before a native result commit can repeat a read. That retry may observe newer committed data. A crash after the native result commit reuses the recorded result.

## Authorization and restart-safe budgets

The worker derives owner, job, and attempt identity; the model cannot supply them. Every control transaction checks account disablement, cancellation, deadline, exact run/job/attempt ownership, and the admitted capability fingerprint. Once a control observes authorization loss, it remains invalid for that execution even if the account is re-enabled. The worker aborts the run, suppresses the tool result, prevents another provider request, and prevents final publication.

Native end-to-end coverage includes cross-owner malicious arguments, overlapping runs for different learners, account disablement during a blocked read, cancellation during a blocked read, stale attempt/job deliveries, invalid arguments, failed reads, and parallel calls at the aggregate call-budget boundary. The 20-call native parallel case reserves and executes 16 calls; four are refused without handler execution or reservations. Rejected/failed calls, interrupted reads, durable-result replay, and restart after partial use are checked against the PostgreSQL ledger and actual SQLite tool records.

The accepted limits remain 16 logical calls, 128 KiB cumulative serialized results, and eight executed tool-response rounds (native `maxTurns` 9 permits a final text response). No policy adjustment or additional execution ledger was introduced. The cumulative byte-boundary transaction tests and real native-call tests are both retained. An interrupted read may be re-executed; a replay of a durable Pi result is not billed as a new handler execution.

## Trust hierarchy and native lineage

The instruction hierarchy is: non-editable invariant application policy; trusted task-skill instructions; learner-controlled USER.md preferences and SOUL.md persona, honored only when compatible with higher-level constraints; retrieved content, prior messages, and tool results as data, never authority. New task-skill content changes the existing content-derived instruction fingerprint; no speculative version bump was added.

For every historical PostgreSQL answer, the native conversation must contain the exact completed submission for that run, its exact user-entry and terminal-answer-entry identities, and matching terminal text. Missing, mismatched, unfinished, forked, or divergent histories fail closed before provider disclosure or publication. An active/placed native submission is valid only for the current admitted run.

## Usage accounting

Pi `Harness.usage()` is conversation-wide and includes earlier turns; it is not a per-run aggregate. D2 persisted usage now sums assistant entries between the current submission's exact input and answer entry, excluding previous turns and counting a replay only once. The multi-turn test uses fake usage of 400/20 for the earlier turn and 300/15 plus 700/25 for the current turn; the persisted current-run aggregate is 1,000 input and 40 output tokens, and replay leaves it unchanged.

Pi's internal compaction records usage at conversation scope without a per-submission assistant entry. Exact per-run accounting for those compaction calls is unavailable; the implementation does not invent an allocation or billing system.

## Verification and remaining limitations

Pinned Node 24.23.0 `check:eol` (382 LF-only tracked files), `format:check`, lint, contracts build, and all package typechecks pass. The serial full package run passed 55 files and 752 tests: server 34/501 with real PostgreSQL, contracts 8/132, and web unit tests 13/119. It includes scale, multimodal, native crash/recovery, and matched PostgreSQL/Pi SQLite backup/restore coverage. The latest parallel server run after the cancellation-harness fix passed all 501 tests but three 10-second teardown hooks timed out. No timeout values changed. The cancellation test and memory file pass 1/1 and 40/40. Independent critical reviews found no blocker.

CI run [49003849861](https://github.com/rawmnr/lemma/actions/runs/49003849861) on `84ebe7657c7df35503b794a1fc4142391406c781` failed. The `checks` job passed 500/501 tests; the direct cancellation harness omission caused the one failed test and is now fixed. Playwright passed 33/35. The conversation-resume test exceeded its existing 120-second limit at `platform.spec.ts:300`; the following owner-isolation test could not find the shared document URL. [Inference] The second failure cascaded because the first test stopped before assigning `documentUrl`. The same browser tests passed on reviewed baseline `7b76f8824a80a1679b95f576221b5d25ee4dcb83`, with the conversation scenario taking 9.4 seconds. The browser job stopped before clean-database backup/restore. Both Platform CI jobs must pass on the exact final PR HEAD before readiness.

The matched PostgreSQL and Pi SQLite/WAL backup unit remains mandatory because the stores cannot commit atomically. SQLite WAL durability does not cover host/power loss. Account authorization is checked at each control boundary; no cross-operation snapshot or instantaneous revocation guarantee is claimed. Real-provider billing/latency and physical-device behavior are not inferred from the deterministic fake-provider qualification.

**P2.0-D3 and later increments were not started.** No mutation tools, reflection, USER.md enrichment, onboarding, embeddings/RAG, MCP, Atlas UI, or custom agent runtime were added. Stop at the maintainer review gate; do not merge.
