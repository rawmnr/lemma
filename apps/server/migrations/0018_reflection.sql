-- P2.0-D4 — hybrid reflection: deferred reflection runs over a bounded batch
-- of newly committed learner interactions (run as lemma_migrator; idempotent).
--
-- Reflection is an independent durable run (run_type 'reflection') admitted
-- through the existing pg-boss queue and worker. The batch of immutable
-- source run identities is bound at admission in app.reflection_sources with
-- state 'admitted' (source reservation, run admission and job enqueue commit
-- in ONE transaction). The processed-source checkpoint flips rows to
-- 'processed' atomically with successful reflection finalization, the mutation
-- outcome and usage — per source run id, never a timestamp watermark, so a
-- late-committing run can never be skipped. Failed/cancelled reflections
-- leave their sources unprocessed and therefore eligible again (bounded by
-- the cooldown and the rolling daily cap), or retryable explicitly with the
-- same sources and a fresh admission.

-- 1. Admit the dedicated reflection run type.
ALTER TABLE app.agent_runs DROP CONSTRAINT IF EXISTS agent_runs_run_type_check;
ALTER TABLE app.agent_runs
  ADD CONSTRAINT agent_runs_run_type_check
  CHECK (run_type IN ('diagnostic', 'document_generation', 'contextual_ask', 'reflection'));

-- 2. Source reservation + processed-source checkpoint. Composite ownership
--    keys everywhere; FORCE RLS (administrators included). The app role may
--    insert reservations and later flip state to 'processed' — never delete
--    or rewrite identities.
CREATE TABLE IF NOT EXISTS app.reflection_sources (
  owner_id          text NOT NULL,
  reflection_run_id uuid NOT NULL,
  source_run_id     uuid NOT NULL,
  -- 'admitted': bound to a reflection run at admission;
  -- 'processed': the batch was successfully finalized (no_change, published
  -- or controlled rejection) — atomically with the run's success transition.
  state             text NOT NULL CHECK (state IN ('admitted', 'processed')),
  created_at        timestamptz NOT NULL DEFAULT now(),
  processed_at      timestamptz,
  PRIMARY KEY (owner_id, reflection_run_id, source_run_id),
  FOREIGN KEY (reflection_run_id, owner_id)
    REFERENCES app.agent_runs(id, owner_id) ON DELETE CASCADE,
  FOREIGN KEY (source_run_id, owner_id)
    REFERENCES app.agent_runs(id, owner_id) ON DELETE CASCADE
);

-- Eligibility lookup: which source runs are already processed for an owner.
CREATE INDEX IF NOT EXISTS reflection_sources_source_idx
  ON app.reflection_sources (owner_id, source_run_id)
  WHERE state = 'processed';

ALTER TABLE app.reflection_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.reflection_sources FORCE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'app' AND tablename = 'reflection_sources' AND policyname = 'reflection_sources_owner_isolation') THEN
    EXECUTE 'CREATE POLICY reflection_sources_owner_isolation ON app.reflection_sources USING (owner_id = app.principal()) WITH CHECK (owner_id = app.principal())';
  END IF;
END $$;

REVOKE ALL ON app.reflection_sources FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE (state, processed_at)
  ON app.reflection_sources TO lemma_app;

-- 3. The bounded reconciler's reflection sweep needs a non-RLS activity
--    ordering over run owners (app.agent_runs itself is FORCE RLS). The
--    ownership directory gains the admission timestamp; existing rows are
--    backfilled from their run row.
ALTER TABLE app.run_ownership
  ADD COLUMN IF NOT EXISTS created_at timestamptz;
UPDATE app.run_ownership o
   SET created_at = r.created_at
  FROM app.agent_runs r
 WHERE o.run_id = r.id AND o.created_at IS NULL;
CREATE INDEX IF NOT EXISTS run_ownership_created_idx
  ON app.run_ownership (created_at DESC NULLS LAST);
