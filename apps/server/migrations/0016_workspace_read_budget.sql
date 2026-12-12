-- P2.0-D2-B — content-free per-call accounting for admitted native reads.
-- Pi Durable does not expose a shared writable ledger to validation hooks;
-- PostgreSQL persists call reservations and result sizes across process loss.
CREATE TABLE IF NOT EXISTS app.workspace_read_tool_calls (
  owner_id text NOT NULL,
  run_id uuid NOT NULL,
  task_id text NOT NULL CHECK (char_length(task_id) BETWEEN 1 AND 200),
  operation text NOT NULL CHECK (operation IN (
    'list_domains', 'search_graph', 'get_graph_entity', 'get_graph_neighbors',
    'get_mastery', 'list_evidence', 'get_personal_memory',
    'list_memory_revisions', 'search_library', 'read_document',
    'list_conversations', 'read_conversation'
  )),
  result_bytes integer NOT NULL DEFAULT 0 CHECK (result_bytes BETWEEN 0 AND 32768),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, task_id),
  FOREIGN KEY (run_id, owner_id)
    REFERENCES app.agent_runs(id, owner_id) ON DELETE CASCADE
);

ALTER TABLE app.workspace_read_tool_calls ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.workspace_read_tool_calls FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS workspace_read_tool_calls_owner_isolation
  ON app.workspace_read_tool_calls;
CREATE POLICY workspace_read_tool_calls_owner_isolation
  ON app.workspace_read_tool_calls
  USING (owner_id = app.principal())
  WITH CHECK (owner_id = app.principal());

REVOKE ALL ON app.workspace_read_tool_calls FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE (result_bytes)
  ON app.workspace_read_tool_calls TO lemma_app;
