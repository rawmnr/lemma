# ADR 0006: Pi Durable for diagnostic execution

- **Status:** Accepted for P1.1 adoption; single-worker deployment contract applies
- **Date:** 2026-12-08

## Decision

Use `@earendil-works/pi-durable@1.8.0` and its native Node SQLite storage for conversations, model checkpoints, tool calls, and tool results. The worker keeps provider routing, credential decryption, the pinned fetch policy, cancellation polling, output validation, and PostgreSQL finalization. Diagnostics retain their fixed acknowledgement tool. P2.0-D2-B adds the separately admitted, run-scoped, read-only workspace extension; its D2-A PostgreSQL handlers remain authoritative for business data and ownership.
Pi Durable 1.8.0 declares Node `>=22.19.0`; qualification used LEMMA's pinned Node 24.23.0 and the pinned Pi AI 1.8.0.

Each PostgreSQL run ID names one SQLite database file in `LEMMA_PI_DURABLE_DIR`. Redelivery uses the same run ID and the same submission request ID. PostgreSQL remains authoritative for learner ownership, admission, deadline, cancellation, terminal status, and usage. Pi state is execution state only. It never grants access to learner records or credentials.

pg-boss admits and dispatches jobs, heartbeats active workers, and retries a job after worker loss. It retains the bounded retry limit and run deadline. Pi Durable owns model-attempt retry and task checkpoints inside a live run. Provider failures do not cause pg-boss retries. A worker crash after SQLite commits resumes that run; a crash between a provider response and a durable commit can repeat inference. PostgreSQL fences the terminal result and usage to one job attempt.

## Storage contract

Mount `LEMMA_PI_DURABLE_DIR` on persistent storage. Run one `lemma-worker` process against that directory; do not run overlapping writers for one SQLite file. SQLite uses WAL with `synchronous=NORMAL`. Back up the entire directory, including SQLite WAL files, while the worker is stopped. Restore the directory together with the matching PostgreSQL backup. PostgreSQL remains authoritative if the stores disagree. SQLite state is not a substitute for a PostgreSQL backup. D2-B tool arguments and durable tool results may contain learner-owned graph, evidence, memory, document, and committed-conversation content; these are authorized provider inputs and sensitive SQLite history, not operational metadata.

SQLite commits survive process termination. The newest commit can be lost on host or power failure. Backups and restores must preserve the SQLite directory as one unit. No automatic retention or deletion is defined; operators must preserve files for active or retryable runs and may remove a file only after its PostgreSQL run is terminal and the retention policy permits it. The D2-B PostgreSQL budget ledger contains only owner/run/task identifiers, operation names, and byte counts; it does not duplicate arguments or results. Future account deletion/export and retention must cover both the matched PostgreSQL data and native SQLite tool history.

## Replaced and retained responsibilities

Pi Durable replaces application-owned transcript, model-attempt checkpoint, and tool-result orchestration for this diagnostic. pg-boss retains admission, worker dispatch, heartbeat-based crash recovery, bounded redelivery, and queue state. PostgreSQL retains domain state and the final fenced commit. This does not introduce a custom PostgreSQL storage adapter or a second queue.

## Limitations and P1.1 gate

The package is experimental and pinned to 1.8.0. SQLite and PostgreSQL cannot commit atomically. Provider inference can repeat after a crash. A production tool with an external side effect needs its own idempotency contract; the qualification tool has no side effect. SQLite WAL durability does not cover loss of the host, and backup restore must coordinate both stores.

**P1.1 decision: GO.** The fake-provider qualification passed process termination and resume from SQLite, one committed tool result, two isolated learner sessions, cancellation and deadline lifecycle tests, and existing secure transport tests. P1.1 may build on this runtime with the limitations above; do not scale multiple workers against one run database or add side-effecting tools without an idempotency contract.
