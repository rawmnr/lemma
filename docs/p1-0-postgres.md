# P1.0 qualification — PostgreSQL 18 + pg-boss + Drizzle (A2/A4)

Status: **core PASS** against a genuine isolated PostgreSQL 18.6 on Windows. Work package A2 (PostgreSQL core) and A4 (pg-boss + Drizzle integration) of the P1.0 spike list in [`docs/mvp-spec.md`](mvp-spec.md) §10.2 are exercised below with real SQL and real Node processes. No production code was written; this is a compatibility/qualification spike.

## Status

| Item | Result | Evidence |
|---|---|---|
| Genuine PG 18 on Windows without Docker/psql | PASS | EDB official binaries zip, no admin, no PATH change |
| Migrations from empty DB (raw SQL + Drizzle) | PASS | idempotent re-run; `drizzle-kit generate`/`migrate` 0000+0001 |
| Transaction-correct learner graph/evidence update | PASS | rollback leak 0; doc+job atomic; crash keeps commits, drops open tx |
| Pool behavior (cap, timeout, cancel, survival) | PASS | cap respected, 57014 + reconnect-ready sessions |
| RLS principal isolation with pooling | PASS | deny-by-default; adversarial cross-learner reads/writes blocked |
| JSONB (GIN) + recursive CTE | PASS | containment, path extraction, cycle-guarded traversal |
| Retry / cancel / recovery / backup | PASS | retries w/ backoff; cancel both paths; crash+redo; dump/restore drill |
| pg-boss table/publish in existing tx (pg client, Drizzle adapter) | PASS | commit→job there, rollback→gone; adapter atomic with app writes |
| pg-boss separated schema ownership | PASS | owner-install + `migrate:false` runtime role; DDL/bam denied |
| CI (Testcontainers) | NOT USED | CI instead exercised PostgreSQL 18.6 service containers and the Compose deployment/restore path. |
| CI (PostgreSQL service + Compose deployment/restore) | PASS | GitHub Actions run [47948917922](https://github.com/rawmnr/lemma/actions/runs/47948917922): real PostgreSQL 18.6 service tests; production image, Compose initialization, restart/E2E and clean logical restore passed. |

Pinned versions verified together on Node 24.13.0: **PostgreSQL 18.6** (EDB `postgresql-18.6-1-windows-x64-binaries.zip`), **pg 8.23.1**, **pg-boss 12.41.0** (requires Node ≥ 22.12; PG ≥ 13), **drizzle-orm 0.45.4**, **drizzle-kit 0.31.11**.

## How to get an isolated genuine PostgreSQL 18 on Windows (no Docker, no psql, no privileges)

Docker Desktop was present but its Linux engine was offline (`docker info` → pipe `dockerDesktopLinuxEngine` missing), and no `psql`/`pg_ctl` existed in PATH. The supported, non-privileged route is the **official Windows binaries zip from EDB**, exactly what postgresql.org links for Windows:

```sh
curl -L -o pg18.zip https://get.enterprisedb.com/postgresql/postgresql-18.6-1-windows-x64-binaries.zip   # ~344 MB
unzip pg18.zip            # -> pgsql/bin/{initdb,pg_ctl,postgres,psql,pg_dump,pg_restore,pg_basebackup,...}.exe
```

Builds verified present: `18.6-1`, `18.4-1`, `18.3-1`, `18.2-1`, `18.0-1` (the `-1` is the EDB build tag; `18.1-1`/`18.5-1` did not respond). `postgres.exe --version` → `postgres (PostgreSQL) 18.6`.

Startup recipe used for this spike (no admin, scratch data dir outside the repo):

```sh
BIN=.../pgsql/bin
node -e "require('node:fs').writeFileSync('pw.txt', require('node:crypto').randomBytes(32).toString('base64'))"
"$BIN/initdb.exe" -D data -U postgres -A scram-sha-256 --pwfile=pw.txt -E UTF8 --no-locale
"$BIN/pg_ctl.exe" -D data -l pg.log -o "-p 54329 -c listen_addresses=127.0.0.1 -c app.learner_id=00000000-0000-0000-0000-000000000000" start
"$BIN/psql.exe" -h 127.0.0.1 -p 54329 -U postgres -W -c "select version()"
```

- Port **54329** was chosen to avoid clashing with any local 5432 service.
- `-c app.learner_id=...` pre-registers the custom GUC used by the RLS policy, so `SET LOCAL app.learner_id = ...` works on pooled connections.
- **Do not** pass `unix_socket_directories=''` on Windows: the empty value reaches the server as a literal `''` and startup fails (`could not create lock file "''/..."). The Windows default already has no Unix-socket directory.
- **Harness caveat observed:** a long-lived scratch server inside a job runner can be killed when the surrounding Windows job is reaped (postmaster logged `autovacuum launcher ... terminated by exception 0xC000013A` = Ctrl+C family kill, then terminated all children). Recovery was clean both times. Keep the server as a supervised service or a dedicated console; do not assume the process outlives its parent shell on this host.
- **psql -c multi-statement atomicity:** several statements in one `psql -c` run as a single implicit transaction — a trailing error rolls back every earlier statement (observed: `GRANT ... ON SCHEMA pgboss` failed and undid `CREATE SCHEMA app` issued earlier in the same `-c`). Put DDL in `-f` scripts or separate `-c` calls.

Connections available to other P1.0 spikes while the instance is up: `127.0.0.1:54329`; the disposable authentication secret was stored outside the repo in `pw.txt` and is not included here. Databases: `lemma_test` (app schema + RLS + pgboss), `lemma_drizzle` (Drizzle-migrated), `lemma_restore_test` (restored dump); roles: `postgres` (superuser), `lemma_migrator`, `lemma_app`, `lemma_pgboss`. Scratch home: `%USERPROFILE%\lemma-pg18` (data, binaries, scripts, `lemma_test.dump`). Repo remains clean (no scratch inside the repo).

## A2 — PostgreSQL 18 core

### 1. Migrations from empty DB

Two independent paths were verified.

**Reviewed SQL migrations** (`scripts/migrate.sql`, run as `lemma_migrator`): guarded DDL (`IF NOT EXISTS`), RLS policies created in a DO block only when absent, runtime grants, and a `app.schema_migrations(version, name, applied_at)` tracking row. Executed twice against the empty DB: **0 errors both runs**, second run applied nothing (idempotent). Objects: `learners`, `documents` (+ GIN `jsonb_path_ops` index), `evidence`, `skills`, `skill_prerequisites` (PK both cols), RLS policies, `documents FORCE ROW LEVEL SECURITY`.

**Drizzle path**: `drizzle-kit generate` from a `schema.ts` produced clean reviewed SQL (`0-NNN_*.sql`); `drizzle-kit migrate` applied it to a fresh `lemma_drizzle` DB; a second schema iteration (new `notes` table) generated `0001_...sql` and migrated incrementally. `drizzle.__drizzle_migrations` recorded **2** rows. Generated SQL matches the hand-written pattern (uuid defaults, `ON DELETE cascade` FKs).

### 2. Transactionally correct learner graph/evidence update

- pg Pool: `BEGIN; INSERT learner; ROLLBACK` → leaked rows **0**.
- Drizzle `db.transaction`: two inserts commit as one; throwing inside rolls both back (tx3 rows 0). `SET LOCAL app.learner_id` runs inside a Drizzle transaction and works (the RLS principal pattern is ORM-compatible).
- pg-boss adapter test (A4): a document insert and a job send inside one transaction are atomic — commit keeps both, rollback removes both.
- Crash test (§5 below): a committed marker survived; the open uncommitted transaction (document + evidence + edge) was fully rolled back.

### 3. Pool behavior (pg 8.23.1)

`max:5` pool, `application_name='pooltest'`, 40 concurrent `pg_sleep(0.02)` queries: **peak active clients 4 (≤5)**, 40 queries in ~0.4 s. Session-level `SET statement_timeout=100` aborts a long query with **57014** and the pooled session remains usable. `pg_cancel_backend(pid)` from a second client cancels a running `pg_sleep(60)` with **57014 ("canceling statement due to user request")**; the canceled client and the pool both answer subsequent queries. (A leftover `statement_timeout=100` on a reused pooled connection canceled the first cancel-test attempt itself — a good reminder that session settings persist across pool reuse.)

### 4. RLS principal isolation with pooling

Model under test: non-owner, non-BYPASSRLS application role (`lemma_app`; `rolbypassrls = f` verified) over learner-owned tables; principal = transaction-local GUC `app.learner_id`; `ENABLE` on both tables, `FORCE` on `documents`.

| Scenario (as `lemma_app`) | Result |
|---|---|
| No principal set | **0 rows** (deny by default) |
| `SET LOCAL` principal A | exactly A’s 3 docs / 2 evidence |
| Principal A, `WHERE learner_id = <B>` | **0 rows** (filter happens before WHERE can leak) |
| Principal B swaps in | B’s 3 rows — principal switching is the intended API |
| INSERT with another learner’s id under principal A | **ERROR new row violates row-level security policy** (WITH CHECK) |
| UPDATE of B’s doc under principal A | **UPDATE 0** (silently filtered) |
| Raw SQL insert without principal | **ERROR row-level security** |

Adversarial note: count queries run as the app role are themselves RLS-filtered (a “0” answer from the app role for a row it just committed is the policy working, not a lost write — verify as the table owner). Drizzle wraps SQL errors as `Failed query: ...` with the server error on the cause; the rejection is still enforced (0 rows leaked).

### 5. JSONB + recursive CTE

- GIN `jsonb_path_ops` containment: `content @> '{"kind":"lesson"}'` → 4 rows; `@> '{"tags":["math"]}'` → 2; `? 'tags'` + path extraction (`->>'kind'`, `jsonb_array_length(content->'tags')`) all correct; `jsonb_set` updates one field without touching the rest (versioned structured content pattern).
- Recursive CTE over `skill_prerequisites`: descendants closure with depth bound; calculus resolves to 4 prerequisite routes (`{calculus,algebra}`, `{calculus,arithmetic}`, `{calculus,algebra,fractions}`, `{calculus,algebra,fractions,arithmetic}`). A fixture self-edge (`reading-fr → reading-fr`) recursed to the depth limit (10) when no route guard was present — a live demonstration of why the guard (`NOT (prereq_code = ANY(route))`) is required for DAG traversal.

### 6. Retry / cancel / recovery / backup

- **Cancel/retry at the server**: both `statement_timeout` and `pg_cancel_backend` produced 57014 and left sessions usable (above).
- **Crash recovery**: with a committed marker row and an open uncommitted transaction (document+evidence+edge inserts, then `pg_sleep`) held, the server was stopped with `pg_ctl -D data -m immediate stop`. On restart: `database system was not properly shut down; automatic recovery in progress; redo ... done; checkpoint end-of-recovery`. **Committed marker present (1), uncommitted rows absent (0/0)**, all counts intact (2 learners / 8 docs / 3 evidence / 6 edges / 8 pgboss jobs / 1 migration). Earlier the host harness also killed the server uncleanly once; that restart recovered with the same redo path and all committed data survived.
- **Backup/restore**: `pg_dump -Fc` (custom format, 64 KB) → `pg_restore` into a fresh database completed in **1 s** and restored row counts matched exactly, including pg-boss job rows (8) and the row committed atomically with a pg-boss job. This exercises the proposed “daily logical pg_dump + restore drill” default (mvp-spec §5). `pg_basebackup` (physical) is present in the binaries but was not exercised; RTO/RPO numbers apply only to this tiny dataset.

## A4 — pg-boss 12.41.0 + Drizzle

### Transaction publishing with an existing pg client

`send()`/`insert()` etc. accept a `db` option carrying the ORM transaction; pg-boss then executes its INSERTs on that transaction. Verified both adapters:

- **Existing node-postgres client** (manual `Db` wrapper): `BEGIN` → `boss.send('txq', data, { db: { executeSql: (t, v) => client.query(t, v) } })` → `COMMIT` ⇒ job visible. Same with `ROLLBACK` ⇒ job absent.
- **Drizzle adapter** (`fromDrizzle(tx, sql)` from the `pg-boss` package, `sql` from `drizzle-orm`): inside `db.transaction`, with `SET LOCAL app.learner_id` set first, an app `documents` INSERT and `boss.send(..., { db: fromDrizzle(tx, sql) })` committed atomically (both present); worth noting the doc was then invisible to app-role count queries (RLS). Throwing inside the transaction rolled back **both** doc and job. An insert submitted without the RLS principal was rejected (RLS enforced through the ORM+pg-boss path).

Constructor gotcha (from source/docs, reproduced live): `new PgBoss({ db: <raw pg Pool> })` fails with `this.db.executeSql is not a function` — the `db` option is an object implementing `executeSql(text, values)` (a `pool.query` wrapper works; multi-statement results must come back as arrays the way pg returns them).

### Separated schema ownership

pg-boss’s documented runtime-roles model was exercised end to end:

1. **Owner/install role** `lemma_pgboss` (needs `GRANT CREATE ON DATABASE`): `new PgBoss({ db, schema:'pgboss' })` with default `migrate:true` installed the `pgboss` schema.
2. **Runtime role** `lemma_app`, granted per the install docs: `USAGE` on the schema, `SELECT/INSERT/UPDATE/DELETE` on its tables, `USAGE` on its sequences, and **column-scoped** `UPDATE (cron_on, flow_on, reindex_on, monitor_backoff_on) ON pgboss.version`; then `new PgBoss({ db, schema:'pgboss', migrate:false })` started and worked (including after the crash test).
3. Boundaries verified:
   - `lemma_app` cannot `ALTER pgboss.job` (must be owner) or `CREATE TABLE pgboss.x` (schema permission denied) — DDL stays with the owner role;
   - `lemma_app` cannot write `pgboss.bam` (`permission denied for table bam`) after revoking INSERT/UPDATE there — migration bookkeeping is not writable by the runtime role;
   - `lemma_pgboss` cannot read `app.*` — the job role does not see learner data.

### Retry, dead letter, durability, restart

Queue `workq` with `{ retryLimit:3, retryBackoff:true, retryDelay:1, deadLetter:'workq-dlq' }`:

- job that throws once then succeeds: `retry_count=1`, state `completed`, output `ok-after-retry`;
- job that always throws: `retry_count=3`, state `failed`, original row marked `dead_letter='workq-dlq'`, **and a new row appeared in `workq-dlq`** which the DLQ worker consumed (`completed`, output `dlq-consumed`);
- a job sent by one process with no worker running was completed by a second process (`job sent before worker start completed now`) — jobs survive process boundaries; an abandoned `active` claim was recovered manually (one of the rows was left `active` when a worker run was killed; reset `UPDATE pgboss.job SET state='created' WHERE ...` then the next worker completed it).

API details that bit during the spike (v12.41): the queue option is **`deadLetter`** (not `deadLetterQ`); the job state enum is `created/retry/active/completed/cancelled/failed` — there is **no** `deadletter` enum value, so a dead-lettered row lives in the DLQ queue table; the column is `retry_count`; runtime instances with `migrate:false` refuse a schema older than their release (upgrade owner-side first). Worker-side completion-in-transaction (`work(name, {transactional:true}, handler)` with `tx.executeSql`) exists per the docs but was not exercised; interactive timeout semantics use PostgreSQL 17+ `transaction_timeout` on PG 18.

## Recommendations / decisions for P1.0

- Pin: PG 18.6 (any supported 18.x minor; minor-pin the EDB build in CI), pg 8.23.1, pg-boss 12.41.0, drizzle-orm 0.45.4, drizzle-kit 0.31.11. pg-boss declares Node ≥ 22.12 and PG ≥ 13 — both satisfied.
- The mvp-spec RLS model (transaction-local principal GUC + FORCE RLS + non-BYPASSRLS pooled app role, separate migration/admin and pg-boss roles, adversarial cross-account tests) is implementable as specified and holds under the tested attacks. Keep the `-c app.learner_id=` placeholder in the server config so `SET LOCAL` works from pooled sessions; prefer the custom GUC over `SET ROLE` for pooled connections (no per-learner roles needed).
- Reviewed-SQL migrations and Drizzle-generated migrations are both viable; Drizzle output matched the hand-written pattern and is the lower-friction default if the team keeps Drizzle — but keep `app.schema_migrations`-style bookkeeping or the drizzle runner for ordering/rollback decisions.
- Job publishing for the mvp (graph/evidence update → enqueue follow-up work) should use `fromDrizzle(tx, sql)` inside the same Drizzle transaction; for the worker side, keep non-transactional workers with idempotent handlers (ON CONFLICT / unique keys) unless the docs’ `transactional` worker is specifically needed.
- Backup default validated: `pg_dump -Fc` + `pg_restore` drill; the P1.0 PostgreSQL 18.6 Compose restore test also passed in CI. Keep a scheduled operational restore drill; consider `pg_basebackup` when the data volume grows (not qualified here).

## Limits

- **Testcontainers was not used.** The committed CI suite ran against a real PostgreSQL 18.6 service container and exercised the Compose production image, deployment and clean backup/restore. Local Windows Docker Hub pulls returned `EOF`, so the Compose run was demonstrated on the GitHub Linux runner, not this Windows Docker Desktop host.
- Not exercised: physical backup (`pg_basebackup`) and recovery from it; LISTEN/NOTIFY low-latency dispatch (`useListenNotify`); multi-instance/supervise coordination and `deleteQueue` on partitioned queues; worker `transactional` completion; backup under live write load; pool reconnect mid-process after a server restart (server restarts happened while pools were idle); Windows service persistence is scratch-only and the host-kill durability note above applies to this harness, not to a managed deployment.
- Latency numbers above are local-session observations on a single-user scratch instance, not benchmarks.

## Reproduction

All scripts live out-of-repo at `%USERPROFILE%\lemma-pg18\exp` (provenance for every claim above): `scripts/migrate.sql`, `fixtures.sql`, `rls_test.sql`, `jsonb_cte.sql`, `pool.mjs`, `cancel.mjs`, `drizzle_orm.mjs`, `pgboss_tx.mjs`, `pgboss_work.mjs`, `pgboss_dlq_send.mjs`, `rls_orm_probe.mjs`; `drizzle/` schema+config; `lemma_test.dump` is the logical backup. Commands and raw outputs were captured live on 2026-12-07 against `postgres (PostgreSQL) 18.6` on `127.0.0.1:54329`, Node 24.13.0, Windows 10 x64 (host 10.0.26300). This document is evidence for the A2/A4 spike; it does not implement the P1.0 product.