-- Bound the reconciliation candidate set to runs not yet proven terminal.
-- Existing rows start pending so legacy settled rows are drained in bounded batches.
-- Each lifecycle finalization clears the marker in the same transaction.
ALTER TABLE app.run_ownership
  ADD COLUMN IF NOT EXISTS reconciliation_pending boolean NOT NULL DEFAULT true;

CREATE INDEX IF NOT EXISTS run_ownership_reconciliation_pending_idx
  ON app.run_ownership (run_id)
  WHERE reconciliation_pending;
