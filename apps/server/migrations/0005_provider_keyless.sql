-- LEMMA P1.0 — provider correctness: explicit keyless provider flag.
--
-- A provider_connections row is keyless only when the administrator marks it
-- so; a missing credential is otherwise treated as an unconfigured provider.
-- Keyless calls never send an Authorization header and never resolve ambient
-- credentials from the environment.
ALTER TABLE app.provider_connections
  ADD COLUMN IF NOT EXISTS keyless boolean NOT NULL DEFAULT false;
