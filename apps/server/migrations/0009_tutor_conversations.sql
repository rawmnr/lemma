-- LEMMA P1.2-B — persistent tutor conversations anchored to semantic blocks
-- (run as lemma_migrator; idempotent).
--
-- A tutor conversation has a stable identity scoped to (owner, document,
-- revision, block). Each turn is a `contextual_ask` agent run whose request
-- carries the conversation id; PostgreSQL stays authoritative for the
-- conversation row, the committed question/answer messages and the run
-- lifecycle, while Pi Durable owns the per-conversation execution state in
-- one SQLite file per conversation id (`<conversation_id>.sqlite`, root
-- conversation resumed across turns and worker restarts).
--
-- Serialization: turn admission locks the conversation row FOR UPDATE and
-- refuses a second active run for the same conversation (CONVERSATION_BUSY).
-- The partial unique indexes make a repeated commit of the same run id a
-- no-op, so retries, cancellation and stale attempts cannot duplicate
-- committed messages. Answers are written only by the fenced success
-- transition of the run, so failed/cancelled/stale turns never publish one.
--
-- Consistency: the worker verifies the Pi Durable transcript lineage against
-- the committed PostgreSQL messages before every continuation and recovers a
-- durably completed turn via its submission request id. When no safe recovery
-- exists (cancelled/stale execution left uncommitted entries in the session,
-- missing session state, or a route/model change), the turn fails with
-- SESSION_INCONSISTENT / SESSION_MODEL_MISMATCH; a conversation with such a
-- committed turn is reported as state='inconsistent' — readable, but it
-- admits no new turns and the UI offers starting a new conversation.
--
-- Context bound: a conversation admits at most 100 turns
-- (MAX_CONVERSATION_TURNS in ask-service.ts); no summarization engine exists.
--
-- Grants: explicit per table. lemma_app gets SELECT/INSERT on conversations
-- plus UPDATE restricted to the updated_at column (state flips are admin-
-- only), and SELECT/INSERT on messages; DELETE is granted to nobody (messages
-- cascade on conversation removal only, which itself is restricted by the
-- document FK).

-- 1. Conversations: one row per explicitly started conversation.
CREATE TABLE IF NOT EXISTS app.tutor_conversations (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id    text NOT NULL,
  document_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  block_id    uuid NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tutor_conversations_id_owner_unique UNIQUE (id, owner_id),
  CONSTRAINT tutor_conversations_document_owner_fk
    FOREIGN KEY (document_id, owner_id) REFERENCES app.documents(id, owner_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS tutor_conversations_block_idx
  ON app.tutor_conversations (owner_id, document_id, block_id, created_at DESC);

-- 2. Committed messages: one 'question' row at admission, one 'answer' row
-- only on fenced success. run_id is unique per role via partial indexes.
CREATE TABLE IF NOT EXISTS app.tutor_messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL,
  owner_id        text NOT NULL,
  run_id          uuid NOT NULL,
  role            text NOT NULL CHECK (role IN ('question','answer')),
  text            text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tutor_messages_conversation_owner_fk
    FOREIGN KEY (conversation_id, owner_id)
    REFERENCES app.tutor_conversations(id, owner_id) ON DELETE CASCADE,
  CONSTRAINT tutor_messages_run_owner_fk
    FOREIGN KEY (run_id, owner_id)
    REFERENCES app.agent_runs(id, owner_id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS tutor_messages_question_run_uidx
  ON app.tutor_messages (run_id) WHERE role = 'question';
CREATE UNIQUE INDEX IF NOT EXISTS tutor_messages_answer_run_uidx
  ON app.tutor_messages (run_id) WHERE role = 'answer';
CREATE INDEX IF NOT EXISTS tutor_messages_conversation_idx
  ON app.tutor_messages (conversation_id, created_at, id);

-- 3. Owner-only FORCE RLS on both tables (admin isolation included).
ALTER TABLE app.tutor_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.tutor_conversations FORCE ROW LEVEL SECURITY;
ALTER TABLE app.tutor_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.tutor_messages FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'app' AND tablename = 'tutor_conversations' AND policyname = 'tutor_conversation_owner_isolation') THEN
    EXECUTE 'CREATE POLICY tutor_conversation_owner_isolation ON app.tutor_conversations USING (owner_id = app.principal()) WITH CHECK (owner_id = app.principal())';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'app' AND tablename = 'tutor_messages' AND policyname = 'tutor_message_owner_isolation') THEN
    EXECUTE 'CREATE POLICY tutor_message_owner_isolation ON app.tutor_messages USING (owner_id = app.principal()) WITH CHECK (owner_id = app.principal())';
  END IF;
END $$;

-- 4. Runtime grants (see header comment): conversation updates are restricted
-- to the updated_at column (anchors and identity are immutable).
GRANT SELECT, INSERT, UPDATE (updated_at) ON app.tutor_conversations TO lemma_app;
GRANT SELECT, INSERT ON app.tutor_messages TO lemma_app;
