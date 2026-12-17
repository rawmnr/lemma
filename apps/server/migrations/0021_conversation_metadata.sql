-- P2.0-F — conversation metadata: nullable title + optional typed Atlas
-- subject (run as lemma_migrator; fully idempotent).
--
-- Global conversations carry three optional metadata fields introduced by the
-- conversation-metadata feature family:
--   * `title`: a short learner-facing title, generated once by the worker
--     after the first committed answer of a global conversation (or set by
--     future learner actions). Nullable; block conversations never carry one.
--   * `title_attempted_at`: exactly-once attempt marker for that generation
--     (#58). Set (claimed) atomically in the same row update that qualifies
--     the conversation BEFORE the provider call, so a concurrent worker, a
--     redelivered job or a later turn can never call the generator again —
--     even when the attempt fails, times out or the process dies, leaving
--     `title` NULL. Immutable after first claim.
--   * `subject`: an optional typed reference to one learning-graph entity
--     (domain, concept or skill) the conversation is about. Stored as
--     subject_kind + one id column per entity type so EACH id column has a
--     real composite FK to (id, owner_id) of its graph table: the database
--     itself rejects a subject that does not exist or belongs to another
--     owner — client labels or UUID syntax are never authorization.
--
-- A CHECK keeps the three id columns coherent with subject_kind (exactly one
-- set, matching the kind) and forbids ALL metadata (title, attempt marker,
-- subject) on block conversations. RLS is unchanged (owner_id row policy
-- already covers every column); only the runtime UPDATE grant is extended
-- with the title and title_attempted_at columns, because the worker claims
-- the attempt and writes the generated title after the turn's fenced success
-- commit (everything else on a conversation row stays immutable for
-- lemma_app).

-- 1. Columns (IF NOT EXISTS: safe to re-run).
ALTER TABLE app.tutor_conversations
  ADD COLUMN IF NOT EXISTS title text,
  ADD COLUMN IF NOT EXISTS title_attempted_at timestamptz,
  ADD COLUMN IF NOT EXISTS subject_kind text,
  ADD COLUMN IF NOT EXISTS subject_domain_id uuid,
  ADD COLUMN IF NOT EXISTS subject_concept_id uuid,
  ADD COLUMN IF NOT EXISTS subject_skill_id uuid;

-- 2. Owner-authorizing composite FKs to the learning graph: the referenced
--    (id, owner_id) unique key of each graph table means a subject can never
--    point at another learner's entity. RESTRICT mirrors the document FK:
--    conversations are never deleted and the graph is append-only in P2.0-A,
--    so a node that has conversations cannot simply vanish. Each constraint
--    is guarded by name so a re-run of the migration is a no-op.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'tutor_conversations_subject_domain_fk'
      AND conrelid = 'app.tutor_conversations'::regclass
  ) THEN
    ALTER TABLE app.tutor_conversations
      ADD CONSTRAINT tutor_conversations_subject_domain_fk
      FOREIGN KEY (subject_domain_id, owner_id)
      REFERENCES app.graph_domains (id, owner_id) ON DELETE RESTRICT;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'tutor_conversations_subject_concept_fk'
      AND conrelid = 'app.tutor_conversations'::regclass
  ) THEN
    ALTER TABLE app.tutor_conversations
      ADD CONSTRAINT tutor_conversations_subject_concept_fk
      FOREIGN KEY (subject_concept_id, owner_id)
      REFERENCES app.graph_concepts (id, owner_id) ON DELETE RESTRICT;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'tutor_conversations_subject_skill_fk'
      AND conrelid = 'app.tutor_conversations'::regclass
  ) THEN
    ALTER TABLE app.tutor_conversations
      ADD CONSTRAINT tutor_conversations_subject_skill_fk
      FOREIGN KEY (subject_skill_id, owner_id)
      REFERENCES app.graph_skills (id, owner_id) ON DELETE RESTRICT;
  END IF;
END $$;

-- 3. Coherence CHECKs (guarded by name, so a re-run is a no-op).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'tutor_conversations_title_check'
      AND conrelid = 'app.tutor_conversations'::regclass
  ) THEN
    ALTER TABLE app.tutor_conversations
      ADD CONSTRAINT tutor_conversations_title_check CHECK (
        title IS NULL
        OR (char_length(title) BETWEEN 1 AND 80 AND title = btrim(title))
      );
  END IF;
  -- The subject CHECK is re-created unconditionally so a re-run of the
  -- migration converges on this exact definition even if an older body was
  -- applied once. kind='block' rows must carry NO metadata at all (no
  -- title, no attempt marker, no subject); kind='global' rows have no
  -- subject or exactly one set of kind-consistent subject columns.
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'tutor_conversations_subject_check'
      AND conrelid = 'app.tutor_conversations'::regclass
  ) THEN
    ALTER TABLE app.tutor_conversations
      DROP CONSTRAINT tutor_conversations_subject_check;
  END IF;
  ALTER TABLE app.tutor_conversations
    ADD CONSTRAINT tutor_conversations_subject_check CHECK (
      (
        kind = 'block'
        AND title IS NULL
        AND title_attempted_at IS NULL
        AND subject_kind IS NULL
        AND subject_domain_id IS NULL
        AND subject_concept_id IS NULL
        AND subject_skill_id IS NULL
      )
      OR (
        kind = 'global'
        AND subject_kind IS NULL
        AND subject_domain_id IS NULL
        AND subject_concept_id IS NULL
        AND subject_skill_id IS NULL
      )
      OR (
        kind = 'global'
        AND subject_kind = 'domain'
        AND subject_domain_id IS NOT NULL
        AND subject_concept_id IS NULL
        AND subject_skill_id IS NULL
      )
      OR (
        kind = 'global'
        AND subject_kind = 'concept'
        AND subject_concept_id IS NOT NULL
        AND subject_domain_id IS NULL
        AND subject_skill_id IS NULL
      )
      OR (
        kind = 'global'
        AND subject_kind = 'skill'
        AND subject_skill_id IS NOT NULL
        AND subject_domain_id IS NULL
        AND subject_concept_id IS NULL
      )
    );
END $$;

-- 4. Partial indexes for the owner-scoped per-entity conversation reads
--    (kind + one subject id column + keyset order on (updated_at, id)).
CREATE INDEX IF NOT EXISTS tutor_conversations_subject_domain_idx
  ON app.tutor_conversations
    (owner_id, subject_domain_id, updated_at DESC, id DESC)
  WHERE kind = 'global' AND subject_kind = 'domain' AND subject_domain_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS tutor_conversations_subject_concept_idx
  ON app.tutor_conversations
    (owner_id, subject_concept_id, updated_at DESC, id DESC)
  WHERE kind = 'global' AND subject_kind = 'concept' AND subject_concept_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS tutor_conversations_subject_skill_idx
  ON app.tutor_conversations
    (owner_id, subject_skill_id, updated_at DESC, id DESC)
  WHERE kind = 'global' AND subject_kind = 'skill' AND subject_skill_id IS NOT NULL;

-- 5. Runtime grants: SELECT/INSERT stay as before; UPDATE is now (updated_at,
--    title, title_attempted_at) because the worker claims the exactly-once
--    attempt marker and persists the generated title after the turn's fenced
--    success commit. All other columns remain immutable for lemma_app.
REVOKE ALL ON app.tutor_conversations FROM lemma_app;
GRANT SELECT, INSERT, UPDATE (updated_at, title, title_attempted_at)
  ON app.tutor_conversations TO lemma_app;
