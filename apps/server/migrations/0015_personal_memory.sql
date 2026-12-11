-- LEMMA P2.0-C — personal memory foundation (run as lemma_migrator;
-- idempotent).
--
-- USER.md and SOUL.md are durable, editable, learner-owned Markdown
-- documents personalizing the future learning experience. They are stored
-- as one append-only versioned document per logical identity: every row
-- of app.personal_memory_revisions is one committed revision of one
-- document, and the latest committed revision is the current document.
-- There is no mutable document-head table, no second event log and no
-- generic versioning framework.
--
--   * the only supported kinds are 'user' (USER.md) and 'soul' (SOUL.md);
--     the logical document identity is (owner_id, kind) and the revision
--     identity is (owner_id, kind, revision), with revision starting at 1
--     for the first committed revision — revision 0 is the sparse default
--     of a new account (logically empty USER.md, the bundled default
--     SOUL.md) and has no row;
--   * origin is 'learner' or 'agent', assigned by the server operation,
--     never taken from public input; an agent-originated revision targets
--     USER.md only and must cite a source run, enforced by CHECK;
--   * the source run is referenced by the composite key
--     (source_run_id, owner_id) into agent_runs(id, owner_id), so a
--     cross-owner run reference is impossible;
--   * content bounds are storage and context-size safeguards, checked per
--     kind in code points exactly as char_length counts them;
--   * no embedding vectors, confidence scores, metadata JSON, topic tags or
--     usage counters are stored.
--
-- Grants: lemma_app gets SELECT and INSERT only. Committed revisions are
-- immutable: no runtime UPDATE or DELETE grant exists, so no operation can
-- rewrite or erase history (an explicit empty edit is a new revision, not
-- a deletion). Privacy/account deletion remains a separate explicit
-- lifecycle requirement.

CREATE TABLE IF NOT EXISTS app.personal_memory_revisions (
  owner_id      text NOT NULL,
  kind          text NOT NULL CHECK (kind IN ('user','soul')),
  revision      integer NOT NULL CHECK (revision >= 1),
  content       text NOT NULL,
  origin        text NOT NULL CHECK (origin IN ('learner','agent')),
  rationale     text CONSTRAINT personal_memory_rationale_bound_check
                  CHECK (rationale IS NULL OR char_length(rationale) BETWEEN 1 AND 1000),
  source_run_id uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, kind, revision),
  CONSTRAINT personal_memory_owner_user_fk
    FOREIGN KEY (owner_id) REFERENCES public."user"(id) ON DELETE RESTRICT,
  CONSTRAINT personal_memory_source_run_owner_fk
    FOREIGN KEY (source_run_id, owner_id) REFERENCES app.agent_runs(id, owner_id) ON DELETE RESTRICT,
  -- Content bounds per document kind, in code points (char_length), exactly
  -- what the shared contracts measure before any SQL runs: USER.md at most
  -- 12,000, SOUL.md at most 4,000. Empty content is valid: an explicit
  -- empty edit is an intentional learner action, distinct from the sparse
  -- revision-0 default, which has no row at all.
  CONSTRAINT personal_memory_content_bound_check CHECK (
    (kind = 'user' AND char_length(content) <= 12000)
    OR (kind = 'soul' AND char_length(content) <= 4000)
  ),
  -- Agent-originated revisions target USER.md only and always cite their
  -- source run; learner revisions never carry a run reference.
  CONSTRAINT personal_memory_agent_source_check CHECK (
    (origin = 'agent' AND kind = 'user' AND source_run_id IS NOT NULL)
    OR (origin = 'learner' AND source_run_id IS NULL)
  )
);

-- The current document of one kind is the latest committed revision; the
-- primary key serves that lookup directly (owner_id, kind, revision DESC).
CREATE INDEX IF NOT EXISTS personal_memory_revisions_owner_kind_idx
  ON app.personal_memory_revisions (owner_id, kind, revision DESC);

-- Owner-only FORCE RLS: deny by default with no principal, applying even
-- to the table owner (ordinary administrators included).
DO $$
DECLARE
  t text := 'personal_memory_revisions';
BEGIN
  EXECUTE format('ALTER TABLE app.%I ENABLE ROW LEVEL SECURITY', t);
  EXECUTE format('ALTER TABLE app.%I FORCE ROW LEVEL SECURITY', t);
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'app' AND tablename = t
      AND policyname = 'personal_memory_owner_isolation'
  ) THEN
    EXECUTE format(
      'CREATE POLICY personal_memory_owner_isolation ON app.%I USING (owner_id = app.principal()) WITH CHECK (owner_id = app.principal())',
      t
    );
  END IF;
END $$;

-- Runtime grants: the append-only revision log is read and appended by the
-- application role; UPDATE and DELETE are granted to no one at runtime.
GRANT SELECT, INSERT ON app.personal_memory_revisions TO lemma_app;
