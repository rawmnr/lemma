-- LEMMA P1.0 — role provisioning (run ONCE as a database superuser; idempotent).
--
-- Creates the three service roles and grants the permissions that only a
-- superuser can grant. The reviewed migrations (0001_platform.sql,
-- 0002_auth.sql) run as lemma_migrator afterwards.
--
-- Use a protected environment with PGPASSWORD and the three LEMMA_*_PASSWORD
-- variables set from secret files; never pass password values as psql args.
-- Pass only the non-secret target database name: psql -v dbname=lemma -f provision.sql
--
-- Security model (see docs/p1-0-postgres.md):
--   lemma_migrator  owns the `app` schema and runs reviewed DDL migrations.
--   lemma_app       runtime role for the API server AND the worker; LOGIN,
--                   non-BYPASSRLS, subject to row-level security.
--   lemma_pgboss    owns the `pgboss` schema (pg-boss install); must NOT be
--                   able to read application tables.
\set ON_ERROR_STOP on
\if :{?migrator_password}
\else
\getenv migrator_password LEMMA_MIGRATOR_PASSWORD
\endif
\if :{?app_password}
\else
\getenv app_password LEMMA_APP_PASSWORD
\endif
\if :{?pgboss_password}
\else
\getenv pgboss_password LEMMA_PGBOSS_PASSWORD
\endif

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'lemma_migrator') THEN
    CREATE ROLE lemma_migrator LOGIN;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'lemma_app') THEN
    CREATE ROLE lemma_app LOGIN;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'lemma_pgboss') THEN
    CREATE ROLE lemma_pgboss LOGIN;
  END IF;
END $$;

ALTER ROLE lemma_migrator LOGIN PASSWORD :'migrator_password' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE lemma_app LOGIN PASSWORD :'app_password' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE lemma_pgboss LOGIN PASSWORD :'pgboss_password' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

-- lemma_migrator creates schema `app` and the public Better Auth tables.
-- Run this file against the target database: the public schema is
-- per-database, and PG 15+ no longer grants CREATE on it to everyone.
GRANT USAGE, CREATE ON SCHEMA public TO lemma_migrator;
GRANT CREATE ON DATABASE :"dbname" TO lemma_migrator;
GRANT CONNECT ON DATABASE :"dbname" TO lemma_migrator;
GRANT CONNECT ON DATABASE :"dbname" TO lemma_app;
GRANT CONNECT ON DATABASE :"dbname" TO lemma_pgboss;

-- lemma_pgboss installs its own schema; needs CREATE ON DATABASE for that.
GRANT CREATE ON DATABASE :"dbname" TO lemma_pgboss;

