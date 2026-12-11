-- LEMMA P2.0-B — evidence and mastery engine (run as lemma_migrator;
-- idempotent).
--
-- Mastery belongs exclusively to skills and has exactly four states
-- (unknown, not_acquired, partial, acquired) with three independent
-- provenance values (inferred, declared, demonstrated) describing the basis
-- of the current estimate. Two owner-scoped tables extend the P2.0-A graph:
--
--   * skill_observations  the append-only, authoritative observation
--                        ledger. One row per admitted observation, with the
--                        monotonic per-skill sequence, the typed source
--                        reference, the policy's previous/resulting
--                        estimate and a machine-readable reason. Invalid or
--                        inadmissible proposals never enter it, and the
--                        runtime role can neither UPDATE nor DELETE it.
--
--   * skill_mastery      the materialized current estimate per owned skill,
--                        sparse by design: a skill with no observations has
--                        no row and is logically unknown (state 'unknown',
--                        no provenance, revision 0). The last successful
--                        independent demonstration date is NOT stored here
--                        — it is derived from the immutable ledger.
--
-- Identity rules the database itself must keep, even if application
-- validation were bypassed:
--   * every row carries owner_id; observations and projections reference
--     the skill with the composite key (skill_id, owner_id) into
--     graph_skills(id, owner_id), so a cross-owner skill reference is
--     impossible;
--   * a projection's supporting observation is referenced by the triple
--     (id, owner_id, skill_id) into the unique index below, so a projection
--     can never cite another skill's observation — even within the same
--     owner;
--   * provenance, source kind, outcome, autonomy and the estimate states
--     are CHECK-constrained, and the provenance/source/assessment fields
--     are coupled: only a demonstrated observation carries outcome and
--     autonomy, only an inference or declaration carries an explicit
--     estimate, and only the trusted tutor-question source kind can carry
--     demonstrated provenance;
--   * an unknown estimate never carries provenance, in observations and
--     projections alike;
--   * the per-skill sequence is unique and monotonic from 1, assigned by
--     the service inside the owner's graph mutation advisory lock;
--   * one committed source supports at most one observation per
--     (owner, skill, source kind): the partial unique index is the
--     source-level deduplication backstop for retried submissions that
--     mint a fresh idempotency key.
--
-- The current projection is updated synchronously in the admission
-- transaction, in the same owner-wide advisory lock as every other graph
-- mutation, so the observation, the projection and the idempotency result
-- commit together or not at all. No forgetting engine, no decay, no
-- scheduled demotion exists: time never changes an estimate.
--
-- Grants: explicit per table (as in 0013). lemma_app gets SELECT/INSERT on
-- observations and SELECT/INSERT plus a column-scoped UPDATE on the
-- projection; DELETE is granted on neither table. Privacy/account deletion
-- remains a separate explicit lifecycle requirement.

-- 1. Observations: the append-only evidence ledger.
CREATE TABLE IF NOT EXISTS app.skill_observations (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id          text NOT NULL,
  skill_id          uuid NOT NULL,
  seq               integer NOT NULL CHECK (seq >= 1),
  op_key            uuid,
  provenance        text NOT NULL CHECK (provenance IN ('inferred','declared','demonstrated')),
  source_kind       text NOT NULL CHECK (source_kind IN ('agent_inference','learner_declaration','tutor_question')),
  source_run_id     uuid,
  assessment_run_id uuid,
  outcome           text CHECK (outcome IN ('correct','partial','incorrect')),
  autonomy          text CHECK (autonomy IN ('independent','assisted')),
  proposed_estimate text CHECK (proposed_estimate IN ('unknown','not_acquired','partial','acquired')),
  contrary_target   text CHECK (contrary_target IN ('not_acquired','partial')),
  -- Named explicitly: an unnamed column CHECK would auto-generate this
  -- same name and collide with the rationale-presence constraint below.
  rationale         text CONSTRAINT skill_observations_rationale_bound_check
                      CHECK (rationale IS NULL OR char_length(rationale) BETWEEN 1 AND 2000),
  policy_version    text NOT NULL CHECK (policy_version = '1'),
  from_state        text NOT NULL CHECK (from_state IN ('unknown','not_acquired','partial','acquired')),
  from_provenance   text CHECK (from_provenance IN ('inferred','declared','demonstrated')),
  to_state          text NOT NULL CHECK (to_state IN ('unknown','not_acquired','partial','acquired')),
  to_provenance     text CHECK (to_provenance IN ('inferred','declared','demonstrated')),
  reason            text NOT NULL CHECK (reason IN (
                      'inference_established','inference_revised','inference_confirmed',
                      'inference_preserves_estimate',
                      'declaration_established','declaration_revised',
                      'declaration_withdrew_estimate','declaration_confirmed',
                      'demonstration_established','demonstration_superseded',
                      'demonstration_confirmed',
                      'assisted_established','assisted_rebased','assisted_confirmed',
                      'assisted_no_downgrade','failure_recorded',
                      'contrary_revision','contrary_confirmed')),
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT skill_observations_skill_seq_unique UNIQUE (owner_id, skill_id, seq),
  CONSTRAINT skill_observations_owner_user_fk
    FOREIGN KEY (owner_id) REFERENCES public."user"(id) ON DELETE RESTRICT,
  CONSTRAINT skill_observations_skill_owner_fk
    FOREIGN KEY (skill_id, owner_id) REFERENCES app.graph_skills(id, owner_id) ON DELETE RESTRICT,
  CONSTRAINT skill_observations_source_run_owner_fk
    FOREIGN KEY (source_run_id, owner_id) REFERENCES app.agent_runs(id, owner_id) ON DELETE RESTRICT,
  CONSTRAINT skill_observations_assessment_run_owner_fk
    FOREIGN KEY (assessment_run_id, owner_id) REFERENCES app.agent_runs(id, owner_id) ON DELETE RESTRICT,
  -- Provenance and source kind are one consistent story: an inference cites
  -- the agent, a declaration is its own source, and only a committed tutor
  -- question can carry demonstrated provenance.
  CONSTRAINT skill_observations_provenance_source_check CHECK (
    (provenance = 'inferred' AND source_kind = 'agent_inference')
    OR (provenance = 'declared' AND source_kind = 'learner_declaration')
    OR (provenance = 'demonstrated' AND source_kind = 'tutor_question'
        AND source_run_id IS NOT NULL)
  ),
  -- Only a learner declaration needs no committed source run.
  CONSTRAINT skill_observations_declared_source_check CHECK (
    provenance <> 'declared' OR source_run_id IS NULL
  ),
  -- Outcome, autonomy and contrary classification exist only for
  -- demonstrated observations.
  CONSTRAINT skill_observations_demonstrated_fields_check CHECK (
    provenance <> 'demonstrated'
    OR (outcome IS NOT NULL AND autonomy IS NOT NULL)
  ),
  CONSTRAINT skill_observations_nondemonstrated_fields_check CHECK (
    provenance = 'demonstrated'
    OR (outcome IS NULL AND autonomy IS NULL AND contrary_target IS NULL)
  ),
  -- An explicit estimate is proposed by inferences and declarations; a
  -- demonstration derives its target from outcome, autonomy and the
  -- contrary classification.
  CONSTRAINT skill_observations_estimate_check CHECK (
    (proposed_estimate IS NOT NULL) = (provenance IN ('inferred','declared'))
  ),
  -- Inferred and demonstrated observations must justify themselves; a
  -- declaration is its own evidence and may carry an optional note.
  CONSTRAINT skill_observations_rationale_check CHECK (
    provenance = 'declared' OR (rationale IS NOT NULL AND char_length(rationale) >= 1)
  ),
  -- The unknown state never carries provenance, and provenance always
  -- accompanies a non-unknown state, in both estimate snapshots.
  CONSTRAINT skill_observations_from_unknown_check CHECK (
    (from_state = 'unknown') = (from_provenance IS NULL)
  ),
  CONSTRAINT skill_observations_to_unknown_check CHECK (
    (to_state = 'unknown') = (to_provenance IS NULL)
  ),
  -- An inference never proposes withdrawing to unknown: reaching no
  -- conclusion is not an observation.
  CONSTRAINT skill_observations_inference_target_check CHECK (
    provenance <> 'inferred' OR proposed_estimate <> 'unknown'
  )
);

-- FK target for a projection's supporting observation: the triple makes a
-- cross-skill reference impossible even within the same owner.
CREATE UNIQUE INDEX IF NOT EXISTS skill_observations_id_owner_skill_uidx
  ON app.skill_observations (id, owner_id, skill_id);

-- Source-level deduplication: one committed source, one observation per
-- (owner, skill, kind). Declarations are deliberately excluded — each
-- explicit learner action is a distinct logical operation, and a learner
-- may correct the same skill repeatedly.
CREATE UNIQUE INDEX IF NOT EXISTS skill_observations_source_uidx
  ON app.skill_observations (owner_id, skill_id, source_kind, source_run_id)
  WHERE source_run_id IS NOT NULL;

-- Last successful independent demonstration date, derived from the ledger.
CREATE INDEX IF NOT EXISTS skill_observations_last_demonstrated_idx
  ON app.skill_observations (owner_id, skill_id, created_at DESC)
  WHERE provenance = 'demonstrated' AND outcome = 'correct' AND autonomy = 'independent';

-- 2. Mastery projection: the current estimate per owned skill, sparse.
CREATE TABLE IF NOT EXISTS app.skill_mastery (
  owner_id                   text NOT NULL,
  skill_id                   uuid NOT NULL,
  state                      text NOT NULL CHECK (state IN ('unknown','not_acquired','partial','acquired')),
  provenance                 text CHECK (provenance IN ('inferred','declared','demonstrated')),
  supporting_observation_id  uuid,
  revision                   integer NOT NULL CHECK (revision >= 0),
  updated_at                 timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, skill_id),
  CONSTRAINT skill_mastery_owner_user_fk
    FOREIGN KEY (owner_id) REFERENCES public."user"(id) ON DELETE RESTRICT,
  CONSTRAINT skill_mastery_skill_owner_fk
    FOREIGN KEY (skill_id, owner_id) REFERENCES app.graph_skills(id, owner_id) ON DELETE RESTRICT,
  CONSTRAINT skill_mastery_supporting_observation_fk
    FOREIGN KEY (supporting_observation_id, owner_id, skill_id)
    REFERENCES app.skill_observations (id, owner_id, skill_id) ON DELETE RESTRICT,
  -- Unknown is the absence of an estimate and never carries provenance;
  -- every other state must name its basis.
  CONSTRAINT skill_mastery_unknown_provenance_check CHECK (
    (state = 'unknown') = (provenance IS NULL)
  ),
  -- Any non-unknown state was set by some observation, which is therefore
  -- the supporting one. An unknown row may exist after a withdrawal or
  -- no-change observations; its supporting reference names the withdrawal
  -- when there was one, and stays NULL while nothing has ever changed.
  CONSTRAINT skill_mastery_state_supporting_check CHECK (
    state = 'unknown' OR supporting_observation_id IS NOT NULL
  )
);

-- 3. Owner-only FORCE RLS on both tables: deny by default with no
--    principal, applying even to the table owner (administrators included).
DO $$ 
DECLARE
  t text;
BEGIN
  FOR t IN SELECT unnest(ARRAY['skill_observations', 'skill_mastery']) LOOP
    EXECUTE format('ALTER TABLE app.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE app.%I FORCE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'app' AND tablename = t
        AND policyname = 'mastery_owner_isolation'
    ) THEN
      EXECUTE format(
        'CREATE POLICY mastery_owner_isolation ON app.%I USING (owner_id = app.principal()) WITH CHECK (owner_id = app.principal())',
        t
      );
    END IF;
  END LOOP;
END $$;

-- 4. Runtime grants (see header comment). The ledger is append-only for
--    the runtime role; only the projection's estimate columns are updatable.
GRANT SELECT, INSERT ON app.skill_observations TO lemma_app;
GRANT SELECT, INSERT ON app.skill_mastery TO lemma_app;
GRANT UPDATE (state, provenance, supporting_observation_id, revision, updated_at)
  ON app.skill_mastery TO lemma_app;
