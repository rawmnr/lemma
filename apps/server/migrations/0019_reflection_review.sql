-- P2.0-D4 maintainer-review remediation (findings R1, R3, R4, R8) — run as
-- lemma_migrator; idempotent.
--
-- R1: uniqueness of successfully processed source identities at the database
--     level. A given source run id can be marked 'processed' at most once per
--     owner, across every reflection run (partial unique index), so two
--     concurrent successful finalizations can never both checkpoint the same
--     source.
-- R8: 'failed' reservation state. A terminally failed reflection reserves its
--     batch for explicit (bounded) retry instead of indefinite automatic
--     re-admission with fresh root identities; newer unrelated sources stay
--     eligible.
-- R4: bounded indexed eligible-source selection (agent_runs) and a fair,
--     restart-safe discovery cursor (persisted least-recently-scanned marker
--     in the existing non-RLS ownership directory).

-- 1. Reservation states: 'admitted', 'processed' (successful finalization),
--    'failed' (terminal failure; reserved for explicit retry).
ALTER TABLE app.reflection_sources DROP CONSTRAINT IF EXISTS reflection_sources_state_check;
ALTER TABLE app.reflection_sources
  ADD CONSTRAINT reflection_sources_state_check
  CHECK (state IN ('admitted', 'processed', 'failed'));

-- 2. R1: at most one 'processed' row per (owner, source) — database-enforced.
--    Replaces the 0018 eligibility index, which is widened below to also
--    exclude 'failed' (reserved) sources.
DROP INDEX IF EXISTS app.reflection_sources_source_idx;
CREATE UNIQUE INDEX IF NOT EXISTS reflection_sources_processed_unique_idx
  ON app.reflection_sources (owner_id, source_run_id)
  WHERE state = 'processed';
CREATE INDEX IF NOT EXISTS reflection_sources_eligibility_idx
  ON app.reflection_sources (owner_id, source_run_id)
  WHERE state IN ('processed', 'failed');

-- 3. R4: indexed eligible-source selection for the admission transaction
--    (owner + run_type + status + created_at ordering, anti-joined against the
--    checkpoint index above).
CREATE INDEX IF NOT EXISTS agent_runs_owner_type_status_created_idx
  ON app.agent_runs (owner_id, run_type, status, created_at);

-- 4. R4: fair, restart-safe reflection discovery. The reconciler sweep marks
--    the candidates it scanned in the existing ownership directory, so the
--    next pass continues with the least-recently-scanned owners instead of
--    re-selecting the same most-recently-active ones (no starvation, and the
--    cursor survives process restarts because it is persisted here).
ALTER TABLE app.run_ownership
  ADD COLUMN IF NOT EXISTS last_reflection_scan timestamptz;
CREATE INDEX IF NOT EXISTS run_ownership_last_reflection_scan_idx
  ON app.run_ownership (last_reflection_scan ASC NULLS FIRST);
