-- LEMMA P1.1-A — durable scientific lesson drafts and immutable publication
-- (run as lemma_migrator; idempotent).
--
-- Documents are the durable artifact of `document_generation` runs. The
-- document id IS the agent run id (one row per run); owner_id is carried for
-- the composite FK to app.agent_runs(id, owner_id) and for owner RLS.
-- The draft lifecycle is encoded in row state:
--   draft_ast IS NOT NULL                   -> draft (validated AST)
--   draft_ast IS NULL + revision present    -> published (immutable revision)
--   draft_ast IS NULL + no revision         -> discarded
-- Draft content never appears on agent_runs.output; the AST lives here only.
--
-- Grants: 0001's ALL-TABLES grant predates these tables and provisioning
-- sets no ALTER DEFAULT PRIVILEGES, so runtime grants are explicit per table.
-- lemma_app gets SELECT/INSERT on both tables and UPDATE limited to the draft
-- content column only; DELETE is granted to nobody (documents are cleared by
-- nulling draft_ast, never removed).

-- 1. Extend the run_type gate so document_generation runs can be admitted.
ALTER TABLE app.agent_runs DROP CONSTRAINT IF EXISTS agent_runs_run_type_check;
ALTER TABLE app.agent_runs
  ADD CONSTRAINT agent_runs_run_type_check
  CHECK (run_type IN ('diagnostic', 'document_generation'));

-- 2. Documents: one row per generation run, keyed by the run id.
CREATE TABLE IF NOT EXISTS app.documents (
  id          uuid PRIMARY KEY,            -- = app.agent_runs.id
  owner_id    text NOT NULL,
  draft_ast   jsonb,                       -- nullable validated AST; NULL + revision = published, NULL alone = discarded
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT documents_id_owner_unique UNIQUE (id, owner_id),
  CONSTRAINT documents_run_owner_fk
    FOREIGN KEY (id, owner_id) REFERENCES app.agent_runs(id, owner_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS documents_owner_created_idx
  ON app.documents (owner_id, created_at DESC);

-- 3. Immutable revisions: own UUID, snapshot of the published AST, one per
-- document in P1.1-A. Parent rows cannot be removed while a revision exists.
CREATE TABLE IF NOT EXISTS app.document_revisions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id  uuid NOT NULL,
  owner_id     text NOT NULL,
  ast          jsonb NOT NULL,             -- immutable snapshot of the published AST
  published_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT document_revisions_document_owner_fk
    FOREIGN KEY (document_id, owner_id) REFERENCES app.documents(id, owner_id) ON DELETE RESTRICT,
  CONSTRAINT document_revisions_document_unique UNIQUE (document_id)
);

CREATE INDEX IF NOT EXISTS document_revisions_owner_idx
  ON app.document_revisions (owner_id);

-- 4. Owner-only FORCE RLS on both tables: deny by default with no principal,
-- applying even to the table owner (admin isolation included).
ALTER TABLE app.documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.documents FORCE ROW LEVEL SECURITY;
ALTER TABLE app.document_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.document_revisions FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'app' AND tablename = 'documents' AND policyname = 'document_owner_isolation') THEN
    EXECUTE 'CREATE POLICY document_owner_isolation ON app.documents USING (owner_id = app.principal()) WITH CHECK (owner_id = app.principal())';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'app' AND tablename = 'document_revisions' AND policyname = 'document_revision_owner_isolation') THEN
    EXECUTE 'CREATE POLICY document_revision_owner_isolation ON app.document_revisions USING (owner_id = app.principal()) WITH CHECK (owner_id = app.principal())';
  END IF;
END $$;

-- 5. Runtime grants (see header comment).
GRANT SELECT, INSERT ON app.documents TO lemma_app;
GRANT UPDATE (draft_ast) ON app.documents TO lemma_app;
GRANT SELECT, INSERT ON app.document_revisions TO lemma_app;
