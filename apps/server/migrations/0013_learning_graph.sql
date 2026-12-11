-- LEMMA P2.0-A — authoritative personal knowledge graph (run as lemma_migrator;
-- idempotent).
--
-- The learning graph is one learner's private intellectual map, stored in the
-- same authoritative PostgreSQL as every other server state (ADR 0002): no
-- graph database, no graph service, no generic edge store. One row per
-- learner-owned node (domain, concept, skill) and one dedicated table per
-- known relation of the learning core:
--
--   * graph_domains.parent_id      domain -> parent domain (a forest; multiple
--                                   roots allowed, self-parent rejected)
--   * graph_domain_concepts        domain <-> concept membership (many-to-many)
--   * graph_concept_skills         concept <-> skill membership (many-to-many)
--   * graph_skill_prerequisites    directed skill -> skill prerequisite edge
--                                   (prerequisite -> dependent; advisory)
--   * graph_concept_associations   symmetric concept <-> concept association,
--                                   stored once in canonical (a < b) order
--
-- Identity rules the database itself must keep, even if application
-- validation were bypassed:
--   * every node carries owner_id, and every relation row's owner_id is part
--     of a composite foreign key to BOTH endpoints, so a relation can never
--     reference another learner's node: the FK (id, owner_id) cannot match a
--     row of a different owner;
--   * owner_id references public."user"(id) ON DELETE RESTRICT, so graph
--     ownership is as durable as the account itself;
--   * relations are unique by their natural key, so a duplicate relation is
--     rejected by the database, not only by the service;
--   * self-edges are rejected by CHECK constraints;
--   * graph_operations is the idempotency log: one row per applied mutation
--     identity, so a retried operation replays instead of duplicating.
--
-- The application service takes a per-owner advisory lock before any mutation
-- (pg_advisory_xact_lock(hashtextextended('lemma:graph-mutation:' || owner)))
-- and checks prerequisite acyclicity with a recursive CTE inside that lock,
-- so two concurrent writers can never jointly create a cycle. The domain
-- hierarchy needs no such lock in P2.0-A: it is append-only (a new domain
-- cannot already be an ancestor), and the parent FK plus the self-parent
-- CHECK make every other hierarchy cycle unreachable.
--
-- Grants: explicit per table (as in 0007/0010). lemma_app gets SELECT/INSERT
-- on all graph tables and UPDATE restricted to the graph_operations outcome
-- columns; no graph table grants DELETE, and no node column is updatable by
-- the runtime role: P2.0-A exposes no operation that redefines an existing
-- node, and a destructive merge/split/delete remains future, learner-approved
-- work.

-- 1. Domains: persistent workspaces in an append-only forest.
CREATE TABLE IF NOT EXISTS app.graph_domains (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id    text NOT NULL,
  name        text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  name_norm    text NOT NULL CHECK (char_length(name_norm) BETWEEN 1 AND 200),
  description text CHECK (char_length(description) <= 2000),
  parent_id   uuid,
  lifecycle   text NOT NULL DEFAULT 'active' CHECK (lifecycle IN ('active', 'archived')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT graph_domains_id_owner_unique UNIQUE (id, owner_id),
  CONSTRAINT graph_domains_parent_self_check CHECK (parent_id IS NULL OR parent_id <> id),
  CONSTRAINT graph_domains_owner_user_fk
    FOREIGN KEY (owner_id) REFERENCES public."user"(id) ON DELETE RESTRICT,
  CONSTRAINT graph_domains_parent_owner_fk
    FOREIGN KEY (parent_id, owner_id) REFERENCES app.graph_domains(id, owner_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS graph_domains_owner_name_idx
  ON app.graph_domains (owner_id, name_norm, id);
CREATE INDEX IF NOT EXISTS graph_domains_parent_name_idx
  ON app.graph_domains (owner_id, parent_id, name_norm, id);

-- 2. Concepts: reusable knowledge objects, shared across domains.
CREATE TABLE IF NOT EXISTS app.graph_concepts (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id     text NOT NULL,
  name         text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  name_norm    text NOT NULL CHECK (char_length(name_norm) BETWEEN 1 AND 200),
  definition   text NOT NULL CHECK (char_length(definition) BETWEEN 1 AND 2000),
  aliases      text[] NOT NULL DEFAULT '{}',
  aliases_norm text[] NOT NULL DEFAULT '{}',
  lifecycle    text NOT NULL DEFAULT 'active' CHECK (lifecycle IN ('active', 'archived')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT graph_concepts_id_owner_unique UNIQUE (id, owner_id),
  CONSTRAINT graph_concepts_owner_user_fk
    FOREIGN KEY (owner_id) REFERENCES public."user"(id) ON DELETE RESTRICT,
  -- Ceiling for the contract's 8 aliases of 200 chars plus array markup.
  CONSTRAINT graph_concepts_aliases_size_check CHECK (
    octet_length(aliases::text) <= 4000 AND octet_length(aliases_norm::text) <= 4000
  )
);

CREATE INDEX IF NOT EXISTS graph_concepts_owner_name_idx
  ON app.graph_concepts (owner_id, name_norm, id);

-- 3. Skills: atomic assessable capabilities with a fixed depth.
CREATE TABLE IF NOT EXISTS app.graph_skills (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id        text NOT NULL,
  capability      text NOT NULL CHECK (char_length(capability) BETWEEN 1 AND 500),
  capability_norm text NOT NULL CHECK (char_length(capability_norm) BETWEEN 1 AND 500),
  criterion       text NOT NULL CHECK (char_length(criterion) BETWEEN 1 AND 1000),
  criterion_norm  text NOT NULL CHECK (char_length(criterion_norm) BETWEEN 1 AND 1000),
  depth           text NOT NULL CHECK (depth IN ('foundational', 'intermediate', 'advanced')),
  lifecycle       text NOT NULL DEFAULT 'active' CHECK (lifecycle IN ('active', 'archived')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT graph_skills_id_owner_unique UNIQUE (id, owner_id),
  CONSTRAINT graph_skills_owner_user_fk
    FOREIGN KEY (owner_id) REFERENCES public."user"(id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS graph_skills_owner_capability_idx
  ON app.graph_skills (owner_id, capability_norm, id);
CREATE INDEX IF NOT EXISTS graph_skills_owner_depth_idx
  ON app.graph_skills (owner_id, depth, id);

-- 4. Domain <-> concept membership.
CREATE TABLE IF NOT EXISTS app.graph_domain_concepts (
  owner_id   text NOT NULL,
  domain_id  uuid NOT NULL,
  concept_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, domain_id, concept_id),
  CONSTRAINT graph_domain_concepts_domain_owner_fk
    FOREIGN KEY (domain_id, owner_id) REFERENCES app.graph_domains(id, owner_id) ON DELETE RESTRICT,
  CONSTRAINT graph_domain_concepts_concept_owner_fk
    FOREIGN KEY (concept_id, owner_id) REFERENCES app.graph_concepts(id, owner_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS graph_domain_concepts_concept_idx
  ON app.graph_domain_concepts (owner_id, concept_id);

-- 5. Concept <-> skill membership.
CREATE TABLE IF NOT EXISTS app.graph_concept_skills (
  owner_id   text NOT NULL,
  concept_id uuid NOT NULL,
  skill_id   uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, concept_id, skill_id),
  CONSTRAINT graph_concept_skills_concept_owner_fk
    FOREIGN KEY (concept_id, owner_id) REFERENCES app.graph_concepts(id, owner_id) ON DELETE RESTRICT,
  CONSTRAINT graph_concept_skills_skill_owner_fk
    FOREIGN KEY (skill_id, owner_id) REFERENCES app.graph_skills(id, owner_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS graph_concept_skills_skill_idx
  ON app.graph_concept_skills (owner_id, skill_id);

-- 6. Directed skill prerequisites: prerequisite -> dependent, advisory, acyclic.
CREATE TABLE IF NOT EXISTS app.graph_skill_prerequisites (
  owner_id              text NOT NULL,
  prerequisite_skill_id uuid NOT NULL,
  dependent_skill_id    uuid NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, prerequisite_skill_id, dependent_skill_id),
  CONSTRAINT graph_skill_prerequisites_self_check CHECK (prerequisite_skill_id <> dependent_skill_id),
  CONSTRAINT graph_skill_prerequisites_prereq_owner_fk
    FOREIGN KEY (prerequisite_skill_id, owner_id) REFERENCES app.graph_skills(id, owner_id) ON DELETE RESTRICT,
  CONSTRAINT graph_skill_prerequisites_dependent_owner_fk
    FOREIGN KEY (dependent_skill_id, owner_id) REFERENCES app.graph_skills(id, owner_id) ON DELETE RESTRICT
);

-- Dependent-side lookups (prerequisite->dependent walks use the PK's leading
-- columns): a skill's direct prerequisites, and cycle reachability.
CREATE INDEX IF NOT EXISTS graph_skill_prerequisites_dependent_idx
  ON app.graph_skill_prerequisites (owner_id, dependent_skill_id);

-- 7. Symmetric concept associations, stored once in canonical order.
--    The service canonicalizes by lexicographic concept id comparison, so
--    A->B and B->A are one row.
CREATE TABLE IF NOT EXISTS app.graph_concept_associations (
  owner_id    text NOT NULL,
  concept_a_id uuid NOT NULL,
  concept_b_id uuid NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, concept_a_id, concept_b_id),
  CONSTRAINT graph_concept_associations_self_check CHECK (concept_a_id <> concept_b_id),
  -- The canonical-order rule itself: every writer must store the pair once,
  -- smaller uuid first, so a non-canonical mirror row is a constraint
  -- violation no matter which path produced it.
  CONSTRAINT graph_concept_associations_canonical_check CHECK (concept_a_id < concept_b_id),
  CONSTRAINT graph_concept_associations_a_owner_fk
    FOREIGN KEY (concept_a_id, owner_id) REFERENCES app.graph_concepts(id, owner_id) ON DELETE RESTRICT,
  CONSTRAINT graph_concept_associations_b_owner_fk
    FOREIGN KEY (concept_b_id, owner_id) REFERENCES app.graph_concepts(id, owner_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS graph_concept_associations_b_idx
  ON app.graph_concept_associations (owner_id, concept_b_id);

-- 8. Idempotency log: one settled row per mutation identity. The service
--    claims (owner, op_key) with ON CONFLICT DO NOTHING before doing any
--    work, so a concurrent or repeated operation with the same key and the
--    same content fingerprint replays the recorded result instead of
--    applying twice, and a reused key with different content is rejected.
--    A claimed row settles to 'applied' with its result in the same
--    transaction; any failure rolls the claim back, so only applied
--    operations are ever durable and a later retry is re-evaluated against
--    the current graph instead of replaying a stale refusal.
CREATE TABLE IF NOT EXISTS app.graph_operations (
  owner_id    text NOT NULL,
  op_key      uuid NOT NULL,
  kind        text NOT NULL,
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  outcome     text NOT NULL DEFAULT 'pending' CHECK (outcome IN ('pending', 'applied')),
  result      jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, op_key)
);

-- 9. Owner-only FORCE RLS on every graph table: deny by default with no
--    principal, applying even to the table owner (administrators included).
DO $$
DECLARE
  t text;
BEGIN
  FOR t IN SELECT unnest(ARRAY[
    'graph_domains', 'graph_concepts', 'graph_skills',
    'graph_domain_concepts', 'graph_concept_skills',
    'graph_skill_prerequisites', 'graph_concept_associations',
    'graph_operations'
  ]) LOOP
    EXECUTE format('ALTER TABLE app.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE app.%I FORCE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'app' AND tablename = t
        AND policyname = 'graph_owner_isolation'
    ) THEN
      EXECUTE format(
        'CREATE POLICY graph_owner_isolation ON app.%I USING (owner_id = app.principal()) WITH CHECK (owner_id = app.principal())',
        t
      );
    END IF;
  END LOOP;
END $$;

-- 10. Runtime grants (see header comment). No UPDATE on any graph node or
-- relation table: P2.0-A creates and links, it never redefines or deletes.
GRANT SELECT, INSERT ON app.graph_domains TO lemma_app;
GRANT SELECT, INSERT ON app.graph_concepts TO lemma_app;
GRANT SELECT, INSERT ON app.graph_skills TO lemma_app;
GRANT SELECT, INSERT ON app.graph_domain_concepts TO lemma_app;
GRANT SELECT, INSERT ON app.graph_concept_skills TO lemma_app;
GRANT SELECT, INSERT ON app.graph_skill_prerequisites TO lemma_app;
GRANT SELECT, INSERT ON app.graph_concept_associations TO lemma_app;
GRANT SELECT, INSERT ON app.graph_operations TO lemma_app;
GRANT UPDATE (outcome, result) ON app.graph_operations TO lemma_app;
