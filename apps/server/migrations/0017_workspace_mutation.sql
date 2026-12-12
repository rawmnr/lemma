-- P2.0-D3 — validated mutation tools: native staging receipts and the
-- one-accepted-plan-per-run fence. Business state is never written here:
-- a row records only the typed proposal a native tool call staged (or
-- rejected) and, after the fenced successful-run transaction, whether the
-- proposal was published or rejected. PostgreSQL remains the business
-- authority; this table is the minimal durable staging record the native
-- replay contract requires (a replay-safe Pi tool re-executes after an
-- interruption, so the staging answer must be derivable from PostgreSQL by
-- the trusted run/task identity alone).

-- The D2-B execution ledger now also accounts proposal attempts: the 16
-- logical workspace calls include propose_workspace_update.
ALTER TABLE app.workspace_read_tool_calls
  DROP CONSTRAINT IF EXISTS workspace_read_tool_calls_operation_check;
ALTER TABLE app.workspace_read_tool_calls
  ADD CONSTRAINT workspace_read_tool_calls_operation_check
  CHECK (operation IN (
    'list_domains', 'search_graph', 'get_graph_entity', 'get_graph_neighbors',
    'get_mastery', 'list_evidence', 'get_personal_memory',
    'list_memory_revisions', 'search_library', 'read_document',
    'list_conversations', 'read_conversation', 'propose_workspace_update'
  ));

CREATE TABLE IF NOT EXISTS app.workspace_mutation_proposals (
  owner_id text NOT NULL,
  run_id uuid NOT NULL,
  task_id text NOT NULL CHECK (char_length(task_id) BETWEEN 1 AND 200),
  proposal_id text NOT NULL CHECK (char_length(proposal_id) BETWEEN 1 AND 240),
  content_sha256 char(64) NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  -- 'staged': accepted for publication, not yet applied;
  -- 'rejected': refused at staging or at publication (see outcome);
  -- 'published': applied atomically by the fenced successful-run transaction.
  status text NOT NULL CHECK (status IN ('staged', 'rejected', 'published')),
  plan jsonb NOT NULL,
  receipt jsonb NOT NULL,
  outcome jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, task_id),
  UNIQUE (run_id, proposal_id),
  FOREIGN KEY (run_id, owner_id)
    REFERENCES app.agent_runs(id, owner_id) ON DELETE CASCADE
);

-- At most one accepted (staged or published) plan per run; rejected attempts
-- never block a corrected proposal.
CREATE UNIQUE INDEX IF NOT EXISTS workspace_mutation_proposals_one_staged_per_run
  ON app.workspace_mutation_proposals (run_id)
  WHERE status IN ('staged', 'published');

ALTER TABLE app.workspace_mutation_proposals ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.workspace_mutation_proposals FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS workspace_mutation_proposals_owner_isolation
  ON app.workspace_mutation_proposals;
CREATE POLICY workspace_mutation_proposals_owner_isolation
  ON app.workspace_mutation_proposals
  USING (owner_id = app.principal())
  WITH CHECK (owner_id = app.principal());

REVOKE ALL ON app.workspace_mutation_proposals FROM PUBLIC;
-- Column-scoped like the 0016 ledger: the app role may insert full staging
-- rows and later update only the publication outcome — never rewrite the
-- plan, receipt or content hash that lineage verification trusts.
GRANT SELECT, INSERT, UPDATE (status, outcome, updated_at)
  ON app.workspace_mutation_proposals TO lemma_app;
