-- Durable, maintenance-only archive marker for persistent tutor conversations.
-- Archived conversations remain readable, but Ask admission must reject them.
ALTER TABLE app.tutor_conversations
  ADD COLUMN IF NOT EXISTS archived_at timestamptz;

CREATE OR REPLACE FUNCTION app.prevent_tutor_conversation_unarchive()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, app
AS $$
BEGIN
  IF OLD.archived_at IS NOT NULL
     AND NEW.archived_at IS DISTINCT FROM OLD.archived_at THEN
    RAISE EXCEPTION 'Archived conversations cannot be unarchived or re-dated'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.prevent_tutor_conversation_unarchive() FROM PUBLIC;
DROP TRIGGER IF EXISTS tutor_conversation_archived_at_immutable
  ON app.tutor_conversations;
CREATE TRIGGER tutor_conversation_archived_at_immutable
  BEFORE UPDATE OF archived_at ON app.tutor_conversations
  FOR EACH ROW EXECUTE FUNCTION app.prevent_tutor_conversation_unarchive();
-- FORCE RLS hides conversation rows for every other owner. This narrow global
-- directory lets maintenance distinguish conversation SQLite files from
-- one-shot run files without reading transcripts or bypassing RLS.
CREATE TABLE IF NOT EXISTS app.tutor_conversation_files (
  conversation_id uuid PRIMARY KEY,
  owner_id text NOT NULL,
  archived_at timestamptz
);

-- The migrator owns this FORCE-RLS table. Temporarily disabling FORCE inside
-- this transactional migration allows a complete existing-row backfill; the
-- original policy and forced state are restored before commit.
ALTER TABLE app.tutor_conversations NO FORCE ROW LEVEL SECURITY;
INSERT INTO app.tutor_conversation_files
  (conversation_id, owner_id, archived_at)
SELECT id, owner_id, archived_at
FROM app.tutor_conversations
ON CONFLICT (conversation_id) DO UPDATE
SET owner_id = EXCLUDED.owner_id,
    archived_at = EXCLUDED.archived_at;
ALTER TABLE app.tutor_conversations FORCE ROW LEVEL SECURITY;

ALTER TABLE app.run_ownership
  ADD COLUMN IF NOT EXISTS last_proposal_cleanup_scan timestamptz;
CREATE INDEX IF NOT EXISTS run_ownership_proposal_cleanup_scan_idx
  ON app.run_ownership
    (last_proposal_cleanup_scan ASC NULLS FIRST, owner_id, run_id);

CREATE OR REPLACE FUNCTION app.sync_tutor_conversation_files()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    DELETE FROM app.tutor_conversation_files
    WHERE conversation_id = OLD.id;
    RETURN OLD;
  END IF;

  INSERT INTO app.tutor_conversation_files
    (conversation_id, owner_id, archived_at)
  VALUES (NEW.id, NEW.owner_id, NEW.archived_at)
  ON CONFLICT (conversation_id) DO UPDATE
  SET owner_id = EXCLUDED.owner_id,
      archived_at = EXCLUDED.archived_at;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.sync_tutor_conversation_files() FROM PUBLIC;
DROP TRIGGER IF EXISTS tutor_conversation_files_sync
  ON app.tutor_conversations;
CREATE TRIGGER tutor_conversation_files_sync
  AFTER INSERT OR UPDATE OR DELETE
  ON app.tutor_conversations
  FOR EACH ROW EXECUTE FUNCTION app.sync_tutor_conversation_files();

REVOKE ALL ON app.tutor_conversation_files FROM PUBLIC;
GRANT SELECT ON app.tutor_conversation_files TO lemma_app;
GRANT UPDATE (archived_at) ON app.tutor_conversations TO lemma_app;
