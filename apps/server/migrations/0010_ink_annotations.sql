-- LEMMA P1.2-D1 — durable, server-backed ink annotations (run as lemma_migrator;
-- idempotent).
--
-- An annotation is one independently versioned ink unit for one page of one
-- immutable document revision, owned by one learner. Its identity is
-- (owner_id, document_id, revision_id, layout_id, page_id, id). Rows are never
-- relocated: the document and revision are pinned by foreign keys to the
-- immutable published revision, and layout/page are part of the identity, so a
-- client restoring annotations can only ever find ink that belongs to the same
-- layout identity it asked for.
--
-- Synchronization is an idempotent operation log, not a realtime protocol:
--   * app.ink_operations records every applied operation by its client-generated
--     (owner_id, op_id) key and the acknowledgement it produced, so a retried
--     or repeated submission returns the original outcome instead of applying
--     the ink twice.
--   * app.ink_annotations.seq is the per-annotation server sequence. A client
--     operation carries the seq it last acknowledged (base_seq) and the service
--     applies it only when that matches the current row, so stale writes and
--     conflicting destructive operations are refused (no CRDT, no merge).
--   * deleted = true is an explicit tombstone: the row and its sequence are kept
--     so a marker survives client restarts and cannot be silently resurrected
--     or overwritten (payload is cleared, the tombstone is what remains).
-- Payload is the versioned annotation contract from @lemma/contracts
-- (vector samples, tool, time/pressure, eraser operations, semantic anchor),
-- validated by the service before insert; the CHECK constraints below bound the
-- stored geometry scope and size so a malformed payload cannot be persisted by
-- any path.
--
-- Grants: explicit per table (as in 0007/0009). lemma_app gets SELECT/INSERT on
-- both tables and UPDATE restricted to the mutable annotation columns; DELETE is
-- granted to nobody (annotations are tombstoned, never removed).

-- 1. Owner-scoped revision identity for the composite immutable-document FK.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'document_revisions_id_owner_unique'
      AND conrelid = 'app.document_revisions'::regclass
  ) THEN
    ALTER TABLE app.document_revisions
      ADD CONSTRAINT document_revisions_id_owner_unique UNIQUE (id, owner_id);
  END IF;
END $$;

-- 2. Annotations: one row per (owner, document, revision, layout, page, id).
CREATE TABLE IF NOT EXISTS app.ink_annotations (
  id            uuid PRIMARY KEY,
  owner_id      text NOT NULL,
  document_id   uuid NOT NULL,
  revision_id   uuid NOT NULL,
  layout_id     text NOT NULL,
  page_id       text NOT NULL,
  seq           integer NOT NULL DEFAULT 1 CHECK (seq >= 1),
  version       integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  payload       jsonb,
  deleted       boolean NOT NULL DEFAULT false,
  deleted_at_ms bigint,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ink_annotations_id_owner_unique UNIQUE (id, owner_id),
  CONSTRAINT ink_annotations_layout_check CHECK (layout_id ~ '^[a-z0-9-]{1,128}$'),
  CONSTRAINT ink_annotations_page_check CHECK (page_id ~ '^[a-z0-9-]{1,128}$'),
  CONSTRAINT ink_annotations_payload_check CHECK (
    (deleted AND payload IS NULL) OR (NOT deleted AND payload IS NOT NULL)
  ),
  -- jsonb::text is looser than the compact client JSON (it adds spaces), so this
  -- ceiling is the contract's 128 KiB payload bound plus that expansion.
  CONSTRAINT ink_annotations_payload_size_check CHECK (
    payload IS NULL OR octet_length(payload::text) <= 163840
  ),
  CONSTRAINT ink_annotations_document_owner_fk
    FOREIGN KEY (document_id, owner_id) REFERENCES app.documents(id, owner_id)
    ON DELETE RESTRICT,
  CONSTRAINT ink_annotations_revision_owner_fk
    FOREIGN KEY (revision_id, owner_id) REFERENCES app.document_revisions(id, owner_id)
    ON DELETE RESTRICT
);

-- Page read path: one page's annotations for one immutable revision.
CREATE INDEX IF NOT EXISTS ink_annotations_page_idx
  ON app.ink_annotations (owner_id, document_id, revision_id, layout_id, page_id, updated_at);

-- 3. Idempotent operation log: the acknowledgement is stored with the operation.
CREATE TABLE IF NOT EXISTS app.ink_operations (
  owner_id      text NOT NULL,
  op_id         uuid NOT NULL,
  annotation_id uuid NOT NULL,
  kind          text NOT NULL CHECK (kind IN ('put', 'delete')),
  -- SHA-256 of the canonical operation request: a reused id must carry the same
  -- bytes, or it is refused instead of acknowledged as the earlier operation.
  fingerprint   text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  outcome       text NOT NULL CHECK (outcome IN ('applied', 'duplicate', 'stale', 'rejected')),
  result_seq    integer NOT NULL DEFAULT 0 CHECK (result_seq >= 0),
  reason        text,
  applied_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, op_id)
);

CREATE INDEX IF NOT EXISTS ink_operations_annotation_idx
  ON app.ink_operations (owner_id, annotation_id, applied_at DESC);

-- 4. Owner-only FORCE RLS on both tables (deny by default; admin isolation too).
ALTER TABLE app.ink_annotations ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.ink_annotations FORCE ROW LEVEL SECURITY;
ALTER TABLE app.ink_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.ink_operations FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'app' AND tablename = 'ink_annotations' AND policyname = 'ink_annotation_owner_isolation') THEN
    EXECUTE 'CREATE POLICY ink_annotation_owner_isolation ON app.ink_annotations USING (owner_id = app.principal()) WITH CHECK (owner_id = app.principal())';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'app' AND tablename = 'ink_operations' AND policyname = 'ink_operation_owner_isolation') THEN
    EXECUTE 'CREATE POLICY ink_operation_owner_isolation ON app.ink_operations USING (owner_id = app.principal()) WITH CHECK (owner_id = app.principal())';
  END IF;
END $$;

-- 5. Runtime grants (see header comment).
GRANT SELECT, INSERT ON app.ink_annotations TO lemma_app;
GRANT UPDATE (seq, version, payload, deleted, deleted_at_ms, updated_at) ON app.ink_annotations TO lemma_app;
GRANT SELECT, INSERT ON app.ink_operations TO lemma_app;
GRANT UPDATE (outcome, result_seq, reason) ON app.ink_operations TO lemma_app;
