-- LEMMA P1.0 — platform foundation schema (run as lemma_migrator; idempotent).
--
-- Creates the `app` schema: worker bridge function, transaction-local
-- principal helpers, instance configuration tables (admin-only RLS) and
-- learner-owned execution tables (owner RLS, FORCE). Runtime grants for
-- lemma_app and guarded pg-boss grants are applied here.
CREATE SCHEMA IF NOT EXISTS app;

-- ---------------------------------------------------------------------------
-- Migration bookkeeping (also used by the Node migration runner).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS app.schema_migrations (
  version    text PRIMARY KEY,
  name       text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Transaction-local principal helpers.
--
-- The authenticated principal is carried per transaction through custom GUCs:
--   app.principal_id   -> user id (text; Better Auth user.id)
--   app.principal_role -> 'admin' | 'learner'
-- These are set with SET LOCAL / set_config(..., true) by the server and the
-- worker, never supplied by clients. Pre-register a placeholder in the
-- server configuration (`-c app.principal_id=`) so pooled sessions can SET.
-- current_setting(..., true) returns NULL when unset => deny by default.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.principal()
RETURNS text LANGUAGE sql STABLE
AS $$ SELECT NULLIF(current_setting('app.principal_id', true), '')::text $$;

CREATE OR REPLACE FUNCTION app.principal_role()
RETURNS text LANGUAGE sql STABLE
AS $$ SELECT NULLIF(current_setting('app.principal_role', true), '')::text $$;

GRANT EXECUTE ON FUNCTION app.principal() TO lemma_app;
GRANT EXECUTE ON FUNCTION app.principal_role() TO lemma_app;

-- ---------------------------------------------------------------------------
-- Instance configuration (admin role only).
-- ---------------------------------------------------------------------------

-- Externally mounted master-key metadata (key material never touches the DB).
CREATE TABLE IF NOT EXISTS app.secret_keys (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key_identifier text NOT NULL UNIQUE,
  activated_at   timestamptz NOT NULL DEFAULT now(),
  revoked_at     timestamptz
);

CREATE TABLE IF NOT EXISTS app.provider_connections (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                  text NOT NULL UNIQUE,
  protocol              text NOT NULL CHECK (protocol IN ('pi_native', 'openai_compatible')),
  provider_id           text,                       -- pi_native only: 'openai'
  base_url              text,                       -- openai_compatible only: http(s)://host[:port][/path]
  allow_private_network boolean NOT NULL DEFAULT false,
  timeout_ms            integer NOT NULL DEFAULT 30000 CHECK (timeout_ms BETWEEN 1000 AND 120000),
  enabled               boolean NOT NULL DEFAULT true,
  health                text NOT NULL DEFAULT 'unknown' CHECK (health IN ('unknown', 'ok', 'failed')),
  last_test_at          timestamptz,
  last_test_error       text,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CHECK (protocol = 'openai_compatible' OR (protocol = 'pi_native' AND provider_id = 'openai')),
  CHECK (protocol = 'pi_native' OR (protocol = 'openai_compatible' AND base_url IS NOT NULL)),
  CHECK (protocol = 'pi_native' OR (protocol = 'openai_compatible' AND allow_private_network IS NOT NULL))
);

-- Encrypted provider secrets (AES-256-GCM envelope; key identifier recorded
-- for rotation/audit; ciphertext bytes never leave the server encrypted).
CREATE TABLE IF NOT EXISTS app.encrypted_secrets (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_connection_id uuid NOT NULL REFERENCES app.provider_connections(id) ON DELETE CASCADE,
  kind                  text NOT NULL DEFAULT 'api_key' CHECK (kind = 'api_key'),
  key_identifier        text NOT NULL,
  payload               bytea NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT encrypted_secrets_provider_kind_key UNIQUE (provider_connection_id, kind)
);

CREATE TABLE IF NOT EXISTS app.models (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_connection_id uuid NOT NULL REFERENCES app.provider_connections(id) ON DELETE CASCADE,
  model_id              text NOT NULL,
  display_name          text NOT NULL,
  capabilities          jsonb NOT NULL DEFAULT '{"text":false,"image":false,"tools":false,"structured":false}'::jsonb,
  probed_capabilities   jsonb,
  context_limit         integer CHECK (context_limit IS NULL OR context_limit > 0),
  output_limit          integer CHECK (output_limit IS NULL OR output_limit > 0),
  enabled               boolean NOT NULL DEFAULT true,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT models_provider_model_key UNIQUE (provider_connection_id, model_id)
);

-- One row per capability role; model_id NULL = role unrouted/disabled.
CREATE TABLE IF NOT EXISTS app.role_routes (
  role       text PRIMARY KEY CHECK (role IN ('general_reasoning','document_generation','socratic_tutoring','structured_assessment','vision','speech_to_text','ocr')),
  model_id   uuid REFERENCES app.models(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text
);

-- ---------------------------------------------------------------------------
-- Learner-owned execution.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS app.agent_runs (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id            text NOT NULL,                -- Better Auth user id (server-derived)
  run_type            text NOT NULL DEFAULT 'diagnostic' CHECK (run_type = 'diagnostic'),
  status              text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','succeeded','failed','cancellation_requested','cancelled')),
  idempotency_key     uuid NOT NULL,                -- client-generated, per owner
  request             jsonb NOT NULL,               -- validated, harmless request (idempotencyKey)
  output              jsonb,                        -- safe result only: {"text": ...}
  usage               jsonb,                        -- safe usage only: {inputTokens, outputTokens, costUsd}
  error_code          text,                         -- bounded machine-readable failure code
  job_id              text,                         -- pg-boss job id (audit/cancel)
  provider_name       text,
  model_name          text,
  cancel_requested_at timestamptz,
  started_at          timestamptz,
  finished_at         timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT agent_runs_id_owner_unique UNIQUE (id, owner_id),
  CONSTRAINT agent_runs_owner_idempotency_key UNIQUE (owner_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS agent_runs_owner_created_idx
  ON app.agent_runs (owner_id, created_at DESC);

CREATE TABLE IF NOT EXISTS app.usage_events (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id                 uuid NOT NULL,
  owner_id               text NOT NULL,
  provider_connection_id uuid,
  model_id               uuid,
  input_tokens           integer,
  output_tokens          integer,
  cost_usd               numeric(14,8),
  duration_ms            integer,
  recorded_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT usage_events_run_owner_fk
    FOREIGN KEY (run_id, owner_id) REFERENCES app.agent_runs(id, owner_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS usage_events_owner_idx ON app.usage_events (owner_id);

-- Worker ownership directory: the worker knows only a run id from its durable
-- job and must re-derive the owner from the database (never from job/client
-- input). agent_runs is FORCE RLS (even the owner cannot read it without the
-- tenant principal), and PG 18 blocks SECURITY DEFINER + row_security bypass,
-- so ownership lives in this dedicated non-RLS mapping row, written in the
-- SAME transaction as the run. It is the worker's reauthorization source;
-- learners never reach it through any route.
CREATE TABLE IF NOT EXISTS app.run_ownership (
  run_id   uuid PRIMARY KEY,
  owner_id text NOT NULL,
  CONSTRAINT run_ownership_run_owner_fk
    FOREIGN KEY (run_id, owner_id) REFERENCES app.agent_runs(id, owner_id) ON DELETE CASCADE
);


-- ---------------------------------------------------------------------------
-- Row-level security.
-- ---------------------------------------------------------------------------

ALTER TABLE app.agent_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.agent_runs FORCE ROW LEVEL SECURITY;
ALTER TABLE app.usage_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.usage_events FORCE ROW LEVEL SECURITY;

ALTER TABLE app.provider_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.encrypted_secrets ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.models ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.role_routes ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.secret_keys ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'app' AND tablename = 'agent_runs' AND policyname = 'run_owner_isolation') THEN
    EXECUTE 'CREATE POLICY run_owner_isolation ON app.agent_runs USING (owner_id = app.principal()) WITH CHECK (owner_id = app.principal())';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'app' AND tablename = 'usage_events' AND policyname = 'usage_owner_isolation') THEN
    EXECUTE 'CREATE POLICY usage_owner_isolation ON app.usage_events USING (owner_id = app.principal()) WITH CHECK (owner_id = app.principal())';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'app' AND tablename = 'provider_connections' AND policyname = 'config_admin_only') THEN
    EXECUTE 'CREATE POLICY config_admin_only ON app.provider_connections USING (app.principal_role() = ''admin'') WITH CHECK (app.principal_role() = ''admin'')';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'app' AND tablename = 'encrypted_secrets' AND policyname = 'config_admin_only') THEN
    EXECUTE 'CREATE POLICY config_admin_only ON app.encrypted_secrets USING (app.principal_role() = ''admin'') WITH CHECK (app.principal_role() = ''admin'')';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'app' AND tablename = 'models' AND policyname = 'config_admin_only') THEN
    EXECUTE 'CREATE POLICY config_admin_only ON app.models USING (app.principal_role() = ''admin'') WITH CHECK (app.principal_role() = ''admin'')';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'app' AND tablename = 'role_routes' AND policyname = 'config_admin_only') THEN
    EXECUTE 'CREATE POLICY config_admin_only ON app.role_routes USING (app.principal_role() = ''admin'') WITH CHECK (app.principal_role() = ''admin'')';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'app' AND tablename = 'secret_keys' AND policyname = 'config_admin_only') THEN
    EXECUTE 'CREATE POLICY config_admin_only ON app.secret_keys USING (app.principal_role() = ''admin'') WITH CHECK (app.principal_role() = ''admin'')';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Runtime grants.
-- ---------------------------------------------------------------------------
GRANT USAGE ON SCHEMA app TO lemma_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA app TO lemma_app;
GRANT USAGE ON SCHEMA app TO lemma_pgboss;  -- the job role must NOT read app tables (A4 boundary)

-- guarded pg-boss runtime grants: the pgboss schema is installed by the
-- pgboss owner role on first worker start, so it may not exist yet here.
DO $$
BEGIN
  IF to_regnamespace('pgboss') IS NOT NULL THEN
    EXECUTE 'GRANT USAGE ON SCHEMA pgboss TO lemma_app';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA pgboss TO lemma_app';
    EXECUTE 'GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA pgboss TO lemma_app';
    EXECUTE 'GRANT UPDATE (cron_on, flow_on, reindex_on, monitor_backoff_on) ON pgboss.version TO lemma_app';
  END IF;
END $$;
