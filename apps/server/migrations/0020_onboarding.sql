-- P2.0-E — conversational onboarding & progressive mapping (run as
-- lemma_migrator; idempotent).
--
-- Onboarding and free learning use the EXISTING tutor conversation runtime:
-- no new durable run type, scheduler or session lifecycle is introduced. A
-- "global" conversation is a tutor_conversations row without document
-- anchors, carrying an intent ('onboarding' | 'learning'); its turns are
-- ordinary contextual_ask runs, so admission, fencing, idempotency, durable
-- recovery, reflection eligibility and publication are unchanged. Block
-- conversations keep their exact anchors and behavior (kind 'block').
--
-- Onboarding progress is one explicit per-owner state row
-- (app.onboarding_state): 'not_started' (sparse default, no row),
-- 'active' (resumable via conversation_id, also across restarts),
-- 'completed' / 'skipped' (explicit learner actions). Completion is never
-- inferred from USER.md content.

-- 1. Global conversations: kind + intent columns, nullable anchors.
ALTER TABLE app.tutor_conversations
  ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'block',
  ADD COLUMN IF NOT EXISTS intent text;

ALTER TABLE app.tutor_conversations ALTER COLUMN document_id DROP NOT NULL;
ALTER TABLE app.tutor_conversations ALTER COLUMN revision_id DROP NOT NULL;
ALTER TABLE app.tutor_conversations ALTER COLUMN block_id DROP NOT NULL;

ALTER TABLE app.tutor_conversations
  ADD CONSTRAINT tutor_conversations_kind_check CHECK (kind IN ('block', 'global'));
ALTER TABLE app.tutor_conversations
  ADD CONSTRAINT tutor_conversations_intent_check
  CHECK (intent IS NULL OR intent IN ('onboarding', 'learning'));
-- A block conversation always carries its full anchor triple and no intent; a
-- global conversation never carries anchors and always carries an intent.
-- (The existing document FK stays valid: NULL document_id passes it.)
ALTER TABLE app.tutor_conversations
  ADD CONSTRAINT tutor_conversations_anchor_check CHECK (
    (
      kind = 'block'
      AND document_id IS NOT NULL
      AND revision_id IS NOT NULL
      AND block_id IS NOT NULL
      AND intent IS NULL
    )
    OR (
      kind = 'global'
      AND document_id IS NULL
      AND revision_id IS NULL
      AND block_id IS NULL
      AND intent IS NOT NULL
    )
  );

-- Owner-scoped listing of global conversations (the Agent surface).
CREATE INDEX IF NOT EXISTS tutor_conversations_global_idx
  ON app.tutor_conversations (owner_id, created_at DESC)
  WHERE kind = 'global';

-- 2. One explicit onboarding state row per owner. FORCE RLS (admin
--    isolation included); the app role may select/insert/update, never
--    delete — state transitions are UPDATEs only.
CREATE TABLE IF NOT EXISTS app.onboarding_state (
  owner_id        text PRIMARY KEY,
  status          text NOT NULL
                  CHECK (status IN ('not_started', 'active', 'completed', 'skipped')),
  conversation_id uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT onboarding_state_conversation_owner_fk
    FOREIGN KEY (conversation_id, owner_id)
    REFERENCES app.tutor_conversations (id, owner_id) ON DELETE SET NULL
);

ALTER TABLE app.onboarding_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.onboarding_state FORCE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'app' AND tablename = 'onboarding_state' AND policyname = 'onboarding_state_owner_isolation') THEN
    EXECUTE 'CREATE POLICY onboarding_state_owner_isolation ON app.onboarding_state USING (owner_id = app.principal()) WITH CHECK (owner_id = app.principal())';
  END IF;
END $$;

REVOKE ALL ON app.onboarding_state FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON app.onboarding_state TO lemma_app;
