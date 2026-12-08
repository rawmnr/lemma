-- LEMMA P1.0 S3/S4 — durable run lifecycle (run as lemma_migrator; idempotent).
--
-- Persists the two lifecycle fields that make run settlement deterministic:
--
--   attempt     integer >= 0
--     The pg-boss attempt (job.retry_count) that claimed the run. Every claim
--     records the fetched attempt and every finalization is fenced to the
--     exact job id AND attempt, so a stale or lapsed attempt can never settle
--     a newer one (the pg-boss side is fenced the same way by the
--     manager's id:retry_count fence; see pg-boss 12.41 sources).
--
--   deadline_at timestamptz NULL
--     The durable lifecycle deadline fixed at publication (created_at +
--     LEMMA_MAX_RUN_SECONDS). The worker checks it at claim and the
--     reconciler enforces it for crashed/expired attempts; the pg-boss job
--     carries the same bound as expire_in_seconds so the maintenance clock
--     bounds active jobs even when no worker is up.
--
-- Admin disable coordination: when disabling an account, run the disable
-- UPDATE on public."user" (FOR UPDATE) first, then revoke sessions, then —
-- still inside that transaction, with SET LOCAL app.principal_id = <owner>
-- so RLS admits the writes — settle the owner's pending work:
--
--     UPDATE app.agent_runs SET status='cancelled', finished_at=now(),
--            updated_at=now()
--     WHERE owner_id = $1 AND status IN ('queued','running','cancellation_requested');
--     UPDATE pgboss.job SET state='cancelled', completed_on = pgboss.job_now()
--     WHERE name='diagnostic'
--       AND data->>'runId' IN (SELECT run_id::text FROM app.run_ownership
--                              WHERE owner_id = $1)
--       AND state < 'completed';
--
-- The worker reauthorization and the periodic reconciler cover the same
-- guarantee when the disable transaction does not (queued runs of a banned
-- owner are cancelled within one reconcile interval).
ALTER TABLE app.agent_runs
  ADD COLUMN IF NOT EXISTS attempt integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS deadline_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'app' AND t.relname = 'agent_runs'
      AND c.conname = 'agent_runs_attempt_nonneg'
  ) THEN
    ALTER TABLE app.agent_runs
      ADD CONSTRAINT agent_runs_attempt_nonneg CHECK (attempt >= 0);
  END IF;
END $$;