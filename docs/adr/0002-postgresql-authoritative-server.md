# PostgreSQL is authoritative for server state

Use PostgreSQL 18 for shared server state and durable jobs; use SQLite only for future Android-local storage. The merged MVP baseline replaces the earlier provisional server-SQLite assumption: concurrent multi-user writes, relational ownership constraints, row-level security, JSONB and durable queue transactions fit one self-hosted database without a separate queue or graph service. Use a migration owner distinct from the runtime role, and keep learner content owner-scoped with RLS as defense in depth.
