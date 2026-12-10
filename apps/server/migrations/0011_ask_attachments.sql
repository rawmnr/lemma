-- LEMMA P1.2-D2 — immutable multimodal attachments for contextual Ask turns
-- (run as lemma_migrator; idempotent).
--
-- One immutable attachment record per accepted ask turn (run): the original
-- vector ink snapshot and the raw STT transcription live in `payload` jsonb,
-- the derived PNG crop lives in `data` bytea (same storage precedent as
-- app.encrypted_secrets.payload — the deployment has no assets volume and the
-- containers are read-only), content-addressed by `sha256`. Rows are written
-- once, in the run admission transaction, and never updated or deleted; they
-- cascade with the run on account removal. The run request carries only the
-- content fingerprints (kind/mime/sha256/size), so idempotency-key comparison
-- rejects a reused key with changed attachment content, and large image
-- payloads never enter the job queue message.
--
-- Grants: explicit per table (see 0007 header). lemma_app gets SELECT/INSERT;
-- DELETE is granted to nobody.

-- 1. Attachments: one row per (run, kind), idempotent by content fingerprint.
CREATE TABLE IF NOT EXISTS app.ask_attachments (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id      uuid NOT NULL,
  owner_id    text NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('ink','image','transcription')),
  mime        text NOT NULL CHECK (mime ~ '^[a-z0-9.+-]+/[a-z0-9.+-]+$'),
  sha256      text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  size_bytes  integer NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 2097152),
  data        bytea,        -- binary kinds (image); NULL for jsonb kinds
  payload     jsonb,        -- ink snapshot / transcription; NULL for image
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ask_attachments_id_owner_unique UNIQUE (id, owner_id),
  CONSTRAINT ask_attachments_run_owner_fk
    FOREIGN KEY (run_id, owner_id) REFERENCES app.agent_runs(id, owner_id) ON DELETE CASCADE,
  CONSTRAINT ask_attachments_content_check CHECK (
    (data IS NOT NULL AND payload IS NULL) OR (data IS NULL AND payload IS NOT NULL)
  ),
  CONSTRAINT ask_attachments_payload_size_check CHECK (
    payload IS NULL OR octet_length(payload::text) <= 163840
  )
);

-- One attachment of a given kind per run: an idempotency retry re-inserts the
-- same (run_id, kind) and converges instead of duplicating.
CREATE UNIQUE INDEX IF NOT EXISTS ask_attachments_run_kind_uidx
  ON app.ask_attachments (run_id, kind);
-- Content-addressed lookup: identical bytes dedupe across runs of one owner.
CREATE UNIQUE INDEX IF NOT EXISTS ask_attachments_owner_sha_uidx
  ON app.ask_attachments (owner_id, sha256);
CREATE INDEX IF NOT EXISTS ask_attachments_run_idx
  ON app.ask_attachments (owner_id, run_id);

-- 2. Owner-only FORCE RLS (deny by default; admin isolation included).
ALTER TABLE app.ask_attachments ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.ask_attachments FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'app' AND tablename = 'ask_attachments' AND policyname = 'ask_attachment_owner_isolation') THEN
    EXECUTE 'CREATE POLICY ask_attachment_owner_isolation ON app.ask_attachments USING (owner_id = app.principal()) WITH CHECK (owner_id = app.principal())';
  END IF;
END $$;

-- 3. Runtime grants.
GRANT SELECT, INSERT ON app.ask_attachments TO lemma_app;
