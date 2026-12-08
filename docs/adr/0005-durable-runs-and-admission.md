# ADR 0005: Recoverable pg-boss execution and admission

- **Status:** Accepted for P1.0
- **Date:** 2026-12-07

## Context

P1.0 must survive API/worker/database interruptions without losing a committed diagnostic result or leaving a run nonterminal forever. Provider calls are external side effects: a process can die after the provider responds but before PostgreSQL commits, so exactly-once inference is not achievable. Before real paid providers are used, one learner or a burst of submissions must not create unbounded queued work.

## Decision

Keep PostgreSQL authoritative for both `agent_runs` and pg-boss. Publish a diagnostic job in the same PostgreSQL transaction as the queued run and owner record. Persist a lifecycle deadline and fence execution writes by queue job ID and retry attempt. Commit the terminal run result, usage rows and pg-boss success together. A late or obsolete attempt cannot overwrite the current run result.

Use pg-boss's supported transaction-bound cancellation primitives when cancelling queued work. A bounded worker reconciler repairs run state from pg-boss terminal states, persisted deadlines and account status. It also cancels work for disabled/deleted owners. Cancellation and timeout do not promise that an already-issued provider request stopped or incurred no cost. Retried jobs can repeat external inference; only one attempt may commit domain effects.

Apply admission under the authenticated owner transaction and advisory locks: at most the configured active runs per learner, a rolling per-learner submission limit, and a global cap on nonterminal diagnostic jobs (`created`, `retry` or `active`). A global transaction lock serializes cap checks across learners. Idempotency replay returns the existing run before quota checks and does not enqueue another job. These limits are ordinary configuration, not a billing subsystem.

## Consequences

- pg-boss remains in the same PostgreSQL instance; no Redis, second queue database or event-sourcing framework.
- The default limits are two active runs per learner, ten submissions per learner per minute and one hundred global queued/active/retrying diagnostic jobs. The total run deadline defaults to 900 seconds; worker reconciliation defaults to 30 seconds with bounded passes.
- RLS and application owner checks continue to protect learner run/result reads. Global admission reads only shared pg-boss queue metadata; it does not grant cross-tenant access to run contents.
- Provider requests may be repeated after interruption and can incur duplicate cost. Persisted results and usage are fenced and committed at most once.

## Verification

The real-PostgreSQL lifecycle integration tests in `apps/server/src/runs/lifecycle.integration.test.ts` exercise transactional publishing/cancellation, concurrent admission, idempotency, disabled-owner races, interrupted workers, deadline expiry, retry exhaustion, terminal-state reconciliation and stale-attempt fencing. The versioned `0004_lifecycle.sql` migration adds persisted deadline and attempt fields. The deployment/browser workflow verifies run recovery after app/worker restart and database backup/restore.
