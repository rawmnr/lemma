# ADR 0006: Pi Durable for diagnostic execution

- **Status:** Accepted; single-process worker deployment contract applies
- **Date:** 2026-12-08

## Decision

Use `@earendil-works/pi-durable@1.8.0` and its native Node SQLite storage for conversations, model checkpoints, tool calls, and tool results. The worker keeps provider routing, credential decryption, the pinned fetch policy, cancellation polling, output validation, and PostgreSQL finalization. Diagnostics retain their fixed acknowledgement tool. P2.0-D2-B adds the separately admitted, run-scoped, read-only workspace extension; its D2-A PostgreSQL handlers remain authoritative for business data and ownership.
Pi Durable 1.8.0 declares Node `>=22.19.0`; qualification used LEMMA's pinned Node 24.23.0 and the pinned Pi AI 1.8.0.

Each PostgreSQL run ID names one SQLite database file in `LEMMA_PI_DURABLE_DIR`. Redelivery uses the same run ID and the same submission request ID. PostgreSQL remains authoritative for learner ownership, admission, deadline, cancellation, terminal status, and usage. Pi state is execution state only. It never grants access to learner records or credentials.

pg-boss admits and dispatches jobs, heartbeats active workers, and retries a job after worker loss. It retains the bounded retry limit and run deadline. Pi Durable owns model-attempt retry and task checkpoints inside a live run. Provider failures do not cause pg-boss retries. A worker crash after SQLite commits resumes that run; a crash between a provider response and a durable commit can repeat inference. PostgreSQL fences the terminal result and usage to one job attempt.

## Storage contract

Mount `LEMMA_PI_DURABLE_DIR` on persistent storage. Run one `lemma-worker` process against that directory; do not run overlapping writers for one SQLite file. SQLite uses WAL with `synchronous=NORMAL`. Back up the entire directory, including SQLite WAL files, while the worker is stopped. Restore the directory together with the matching PostgreSQL backup. PostgreSQL remains authoritative if the stores disagree. SQLite state is not a substitute for a PostgreSQL backup. D2-B tool arguments and durable tool results may contain learner-owned graph, evidence, memory, document, and committed-conversation content; these are authorized provider inputs and sensitive SQLite history, not operational metadata.

SQLite commits survive process termination. The newest commit can be lost on host or power failure. Backups and restores must preserve the SQLite directory as one unit. The reconciler purges expired terminal one-shot files and sidecars only after confirming no mutation publication is pending. A maintenance-set conversation `archived_at` marker durably blocks new turns; only after `LEMMA_PI_SQLITE_RETENTION_HOURS` from that marker may its SQLite file and sidecars be removed. The PostgreSQL conversation and messages remain readable, and archival is one-way; inactivity alone never archives a conversation. The D2-B PostgreSQL budget ledger contains only owner/run/task identifiers, operation names, and byte counts; it does not duplicate arguments or results. Future account deletion/export must cover both the matched PostgreSQL data and native SQLite tool history.

## Replaced and retained responsibilities

Pi Durable replaces application-owned transcript, model-attempt checkpoint, and tool-result orchestration. pg-boss retains admission, worker dispatch, heartbeat-based crash recovery, bounded redelivery, and queue state. Interactive and background jobs have separate capacity; deliveries that share a SQLite file are serialized within the single worker process. PostgreSQL retains domain state and the final fenced commit.

## P2.0-D2-B qualification semantics

D2-B keeps the run ID as the stable native submission ID and Pi Durable task IDs as the stable tool-call identities. Process-kill qualification shows that a tool result already committed to SQLite is reused without another handler call. If execution stops before that native result commit, the read can execute again and observe newer committed workspace data. A PostgreSQL budget reservation or result-byte count does not contain the read result and cannot make an unrecorded tool result replayable.

Pi Durable commits the terminal assistant answer and submission completion together. PostgreSQL publication can still be absent after that native commit; redelivery recovers the same answer and the PostgreSQL terminal fence prevents duplicate publication. PostgreSQL and SQLite do not commit atomically, so restore both stores from a matching backup. Do not claim exactly-once inference or read execution.

When an authorization check observes a disabled owner, persist `cancellation_requested` and `cancel_requested_at` on the exact active run/job/attempt before aborting the native run. This reuses the existing run lifecycle state; a later account restoration cannot make a redelivered run eligible. Deadline invalidation still terminalizes as `RUN_TIMEOUT`.

D2 per-run token and duration accounting sums assistant entries between the current submission's exact input and terminal-answer entry, excluding prior turns and replays. Pi's conversation-wide `Harness.usage()` also includes prior turns and internal compaction; compaction usage has no per-submission entry, so it remains outside exact per-run accounting.

See the [D2-B qualification report](../p2-0-d2-b-native-read-tools.md) for the process-kill boundaries, budget persistence and recovery evidence.

## P2.0-D3 mutation staging semantics

D3 adds one side-effecting native tool, `propose_workspace_update`, under the idempotency contract this ADR requires. Qualified in 1.8.0 (`harness/tool.js`): a `replay: "safe"` tool interrupted before its result entry commits is **executed again** on recovery, so the tool handler is idempotent per trusted task identity — the staging receipt is recorded in PostgreSQL (`app.workspace_mutation_proposals`, keyed run/task, at most one staged plan per run) and a re-executed call returns the recorded receipt (`staged`/`already_staged`/`rejected`) instead of re-validating against changed state. The staged plan is never applied by the tool: publication happens only in the worker's fenced successful-run PostgreSQL transaction, after lineage verification against the admitted submission's durable tool call/result entries. Exactly-once business publication follows from that single fenced transaction; proposal execution and inference may still repeat after a crash, as with reads. See the [D3 qualification report](../p2-0-d3-validated-mutation-tools.md).

## P2.0-Q1 cancellation and continuation semantics

Q1 retains PostgreSQL as the authority for committed conversation messages and run lifecycle. For a PostgreSQL-cancelled run whose Pi Durable submission reached terminal native completion before finalization, the worker does not retroactively commit that answer. It validates the exact submission and lineage, and records native `ContextEdit` omissions for only that run's uncommitted question/assistant/tool entries. The transcript remains immutable; subsequent model context excludes those exact entries. A native withdrawal marker binds the omissions to the PostgreSQL-cancelled run IDs. Queued and placed submissions use Pi Durable's native submission/conversation abort operations, then must be observed terminal before continuation.

Only an explicit resend admits a fresh run in the same conversation. The worker combines PostgreSQL-committed conversation history with that explicit input. Unexplained native lineage, malformed or divergent withdrawal edits, owner/route mismatch, or uncertain native state remains fail-closed as `SESSION_INCONSISTENT`; this is not transcript reconstruction, raw SQLite mutation, or cross-conversation replay. The model route is unchanged. This behavior is qualified only against pinned Pi Durable 1.8.0; see the [P2.0-Q1 qualification report](../p2-0-q1-conversation-cancellation.md). User-facing/browser qualification and exact-head CI must pass before Q1 can be declared complete.

## P2.0-D4 reflection execution semantics

D4 adds one more durable run type, `reflection`, executed by the same Harness/Conversation/submission machinery with its own task skill and its own `<runId>.sqlite` database; the admitted batch of source run ids is bound server-side at admission and injected as the run's single bounded (24 KiB) user input. The reflection agent receives the read extension and the same mutation extension (v4 binding), so staging replay, native lineage verification and fenced publication are exactly the D3 mechanisms. Processed-source checkpoints live in PostgreSQL (`app.reflection_sources`) and commit with the fenced success transaction; the two stores still cannot commit atomically, so exactly-once inference is not claimed. The trigger is NOT a native hook: it is one bounded sweep of the existing reconciler, which is the qualified native-adjacent mechanism this ADR allows for admission-style work. See [ADR 0008](0008-hybrid-reflection.md) and the [D4 report](../p2-0-d4-hybrid-reflection.md).

## Limitations and P1.1 gate

The package is experimental and pinned to 1.8.0. SQLite and PostgreSQL cannot commit atomically. Provider inference can repeat after a crash. A production tool with an external side effect needs its own idempotency contract; the qualification tool has no side effect. SQLite WAL durability does not cover loss of the host, and backup restore must coordinate both stores.

**P1.1 decision: GO.** The fake-provider qualification passed process termination and resume from SQLite, one committed tool result, two isolated learner sessions, cancellation and deadline lifecycle tests, and existing secure transport tests. P1.1 may build on this runtime with the limitations above; do not scale multiple workers against one run database or add side-effecting tools without an idempotency contract.
