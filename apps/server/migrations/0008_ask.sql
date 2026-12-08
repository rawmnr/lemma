-- LEMMA P1.2-A — contextual Ask interactions anchored to semantic blocks
-- (run as lemma_migrator; idempotent).
--
-- A contextual Ask is a `contextual_ask` agent run (same pg-boss queue,
-- budgets, idempotency and lifecycle as diagnostic/document runs) plus one
-- immutable anchor row in app.ask_interactions. The anchor records the
-- semantic reference (document/revision/block) and the private question; the
-- answer lives only on the run row (agent_runs.output) and is exposed solely
-- for succeeded runs, so failed/cancelled/stale runs never publish an answer.
--
-- The anchor row is written in the same transaction as the run admission, so
-- an idempotency-key retry can never duplicate a committed interaction.
--
-- Grants: explicit per table (see 0007 header). lemma_app gets SELECT/INSERT;
-- DELETE is granted to nobody (anchors are retained; runs cascade on account
-- removal per agent_runs owner FK).

-- 1. Extend the run_type gate so contextual_ask runs can be admitted.
ALTER TABLE app.agent_runs DROP CONSTRAINT IF EXISTS agent_runs_run_type_check;
ALTER TABLE app.agent_runs
  ADD CONSTRAINT agent_runs_run_type_check
  CHECK (run_type IN ('diagnostic', 'document_generation', 'contextual_ask'));

-- 2. Extend the capability-role gate with the margin-tutor route.
ALTER TABLE app.role_routes DROP CONSTRAINT IF EXISTS role_routes_role_check;
ALTER TABLE app.role_routes
  ADD CONSTRAINT role_routes_role_check
  CHECK (role IN ('general_reasoning','document_generation','margin_tutoring','socratic_tutoring','structured_assessment','vision','speech_to_text','ocr'));

-- 3. Ask interaction anchors: one row per admitted contextual_ask run.
CREATE TABLE IF NOT EXISTS app.ask_interactions (
  run_id      uuid PRIMARY KEY,
  owner_id    text NOT NULL,
  document_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  block_id    uuid NOT NULL,
  question    text NOT NULL,               -- private learner question (trimmed, <= 4000 chars)
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ask_interactions_run_owner_fk
    FOREIGN KEY (run_id, owner_id) REFERENCES app.agent_runs(id, owner_id) ON DELETE CASCADE,
  CONSTRAINT ask_interactions_document_owner_fk
    FOREIGN KEY (document_id, owner_id) REFERENCES app.documents(id, owner_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS ask_interactions_block_idx
  ON app.ask_interactions (owner_id, document_id, block_id, created_at DESC);

-- 4. Owner-only FORCE RLS: deny by default with no principal, applying even
-- to the table owner (admin isolation included).
ALTER TABLE app.ask_interactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.ask_interactions FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'app' AND tablename = 'ask_interactions' AND policyname = 'ask_interaction_owner_isolation') THEN
    EXECUTE 'CREATE POLICY ask_interaction_owner_isolation ON app.ask_interactions USING (owner_id = app.principal()) WITH CHECK (owner_id = app.principal())';
  END IF;
END $$;

-- 5. Runtime grants (see header comment).
GRANT SELECT, INSERT ON app.ask_interactions TO lemma_app;
