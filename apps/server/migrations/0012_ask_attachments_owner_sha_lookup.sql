-- LEMMA P1.2-D2 — fix: (owner_id, sha256) must not be unique on ask_attachments
-- (run as lemma_migrator; idempotent).
--
-- 0011 declared ask_attachments_owner_sha_uidx UNIQUE "for content-addressed
-- dedupe across runs", but storage never dedupes: every accepted run persists
-- its own immutable copy (per-attachment size caps bound the cost), and the
-- INSERT only converges on (run_id, kind). The unique index therefore turned
-- a legitimate follow-up turn that re-attaches the SAME annotation bytes into
-- a unique-violation 500 (found during physical BOOX qualification: asking a
-- second question with the unchanged pen selection). Replace it with a plain
-- lookup index; per-run immutability is already enforced by
-- ask_attachments_run_kind_uidx and the absence of any UPDATE/DELETE grant.

DROP INDEX IF EXISTS app.ask_attachments_owner_sha_uidx;
CREATE INDEX IF NOT EXISTS ask_attachments_owner_sha_idx
  ON app.ask_attachments (owner_id, sha256);
