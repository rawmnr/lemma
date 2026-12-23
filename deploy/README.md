# Self-hosted deployment

P1.0 uses one application image for the Hono API, worker and one-shot migration commands, plus PostgreSQL 18.6. `deploy/compose.yaml` keeps PostgreSQL on an internal network, publishes only the app on loopback, and attaches only app/worker to provider egress. A reverse proxy or Tailscale Serve can terminate HTTPS on the host. Do not publish the app directly to the public internet.

## Prerequisites and secret files

- Docker Engine/Desktop with Compose v2.
- Node.js 24.23.0 and pnpm 12.26.0 only for source builds/local development; production runs from the pinned image.
- Copy `.env.example` to `.env`. It contains no secret values. Create every referenced Compose secret under `deploy/secrets/` (relative to `deploy/compose.yaml`); that directory is git-ignored. Use a password manager or a cryptographically secure generator. Generate independent random passwords for PostgreSQL bootstrap, `lemma_migrator`, `lemma_app`, and `lemma_pgboss`; use hexadecimal passwords so the PostgreSQL URLs need no percent-encoding.
- Put each database URL in its own protected file, for example `postgresql://lemma_app:<random-hex-password>@postgres:5432/lemma`. Do not put credentials in `.env`, Compose arguments or shell history.
- Put a high-entropy Better Auth secret (at least 32 characters) in the configured secret file.
- Generate the provider master key as base64 of exactly 32 random bytes, e.g. `openssl rand -base64 32`, and store it in `deploy/secrets/provider_master_key`. Back it up encrypted and separately from the database. Restoring provider ciphertext without the matching key and key identifier makes credentials unrecoverable.
- Generate a unique first-admin password of 12–128 characters in `deploy/secrets/first_admin_password`. It is mounted only into the one-shot `lemma-bootstrap` service, never the API or worker.
- Restrict secret files to the deployment operator. Keep backups of `BETTER_AUTH_SECRET`, provider master key and database-role credentials in a separate protected location.

The `provision.sql` step reads passwords from mounted files via the provisioning container's environment. `lemma_migrator` receives database `CREATE` only to create the `app` schema; it owns and applies reviewed migrations. `lemma_app` is non-superuser, non-owner and `NO BYPASSRLS`. `lemma_pgboss` owns only the pg-boss schema. The API never receives the superuser, migrator or pg-boss-owner URL.

## First deployment

From the repository root, after creating the files above:

```sh
docker compose --env-file .env -f deploy/compose.yaml up --build -d
docker compose --env-file .env -f deploy/compose.yaml ps
docker compose --env-file .env -f deploy/compose.yaml --profile setup run --rm lemma-bootstrap create-admin --email=admin@example.org --name="Instance administrator" --password-file=/run/secrets/first_admin_password
```

Compose orders PostgreSQL health → role provisioning → application migrations → pg-boss schema/queue setup → worker readiness → API readiness. The migrations are idempotent and versioned; do not use development schema synchronization. The admin CLI self-verifies the inserted password through Better Auth sign-in. There is no public bootstrap or registration route.

Open `http://127.0.0.1:3000` only for local smoke testing. For remote use, set `LEMMA_BASE_URL` and `LEMMA_TRUSTED_ORIGINS` to the exact HTTPS origin and place an HTTPS reverse proxy/Tailscale Serve in front of the loopback-bound app. The proxy must replace client-supplied forwarding headers. Set `LEMMA_TRUSTED_PROXIES` only to the proxy source IP/CIDR as observed by the app; otherwise leave it empty so Better Auth does not trust forwarded IPs. Production sign-in is limited to 10 attempts per minute per observed client address; administrator password confirmation is limited to 5 attempts per minute. Without a trusted proxy address, per-client attribution behind a proxy is not guaranteed. The origin and CSRF checks remain enabled, and HTTPS `BETTER_AUTH_URL` yields Secure, host-only cookies. Do not expose PostgreSQL.

The app enforces `LEMMA_MAX_ACTIVE_RUNS_PER_OWNER` (default 2), `LEMMA_MAX_GLOBAL_QUEUED_RUNS` (default 100 queued, active, or retrying jobs across all run queues), and `LEMMA_MAX_RUN_SUBMISSIONS_PER_MINUTE` (default 10 per learner). `LEMMA_MAX_RUN_SECONDS` (default 900) is the end-to-end job deadline shared by API and worker. The worker reconciles stale runs every `LEMMA_RUN_RECONCILE_INTERVAL_SECONDS` (default 30) and uses the same pass to admit deferred reflection runs (P2.0-D4): after `LEMMA_REFLECTION_TRIGGER_INTERACTIONS` (default 3) new committed Ask interactions, or `LEMMA_REFLECTION_INACTIVITY_MIN_INTERACTIONS` (default 2) after `LEMMA_REFLECTION_INACTIVITY_SECONDS` (default 600) of inactivity, at most 8 sources per batch, at most 1 active reflection per learner, `LEMMA_REFLECTION_COOLDOWN_SECONDS` (default 900) cooldown, and `LEMMA_REFLECTION_DAILY_CAP` (default 4) automatic reflections per rolling 24 hours.

A single worker process uses independent capacity for `interactive` (contextual Ask and diagnostics; `LEMMA_WORKER_INTERACTIVE_CONCURRENCY`, default 3) and `background` (lesson generation and reflection; `LEMMA_WORKER_BACKGROUND_CONCURRENCY`, default 1). The two limits must sum to at most 8. Readiness requires both queues and their respective dead-letter queues. When upgrading, stop the old API and worker before starting the new deployment. Existing jobs on `diagnostic` drain in place; readiness also checks it and its dead-letter queue while any of those jobs are pending. Do not delete the historical queue during the upgrade.

The worker purges one-shot Pi SQLite files and their sidecars after `LEMMA_PI_SQLITE_RETENTION_HOURS` (1–720 hours, default 24) since terminal completion, once mutation publication and the queue delivery are settled. The maintenance-only `app.tutor_conversations.archived_at` marker permanently closes a conversation to new turns. After the same retention interval and once outstanding turns have settled, the worker purges its SQLite file and sidecars. Its PostgreSQL transcript remains readable, and inactivity alone never archives a conversation.

Configure a provider under **Admin → Providers**. Use **OpenAI-compatible** for self-hosted endpoints; private/LAN destinations require the explicit “Allow private network” approval. The server blocks unsafe DNS answers, redirects, metadata destinations and public cleartext HTTP. Register its model under **Admin → Models**, then bind **General reasoning** under **Admin → Routing**. No remote fallback is implicit.

Operational commands:

```sh
docker compose --env-file .env -f deploy/compose.yaml logs -f lemma-app lemma-worker
docker compose --env-file .env -f deploy/compose.yaml restart lemma-app lemma-worker
```

## Local development on Windows

The production Compose file does not publish port 5432. For host-side Node development, use the explicit loopback-only override:

```powershell
Copy-Item .env.example .env
# Create the ignored secret files and URL files described above.
docker compose --env-file .env -f deploy/compose.yaml -f deploy/compose.local.yaml up -d postgres
docker compose --env-file .env -f deploy/compose.yaml -f deploy/compose.local.yaml run --rm db-provision
```

For host-run Node processes, create separate local URL files whose host is `127.0.0.1:54329` (the Compose-only `postgres` DNS name is for containers). In each PowerShell window set absolute file paths before running commands:

```powershell
$env:NODE_ENV = 'development'
$env:BETTER_AUTH_URL = 'http://localhost:3000'
$env:DATABASE_URL_FILE = (Resolve-Path 'secrets/local_app_database_url').Path
$env:DATABASE_MIGRATOR_URL_FILE = (Resolve-Path 'secrets/local_migrator_database_url').Path
$env:DATABASE_PGBOSS_URL_FILE = (Resolve-Path 'secrets/local_pgboss_database_url').Path
$env:BETTER_AUTH_SECRET_FILE = (Resolve-Path 'secrets/better_auth_secret').Path
$env:LEMMA_SECRET_KEY_FILE = (Resolve-Path 'secrets/provider_master_key').Path
$env:LEMMA_SECRET_KEY_ID = 'primary'
pnpm install --frozen-lockfile
pnpm db:migrate
pnpm db:migrate:jobs
```

Start `pnpm dev` in one terminal and `pnpm dev:worker` in another. `pnpm dev` starts the API and Vite; Vite proxies same-origin `/api` requests to `http://localhost:3000`. To bootstrap locally, use `pnpm --filter @lemma/server cli:admin:dev create-admin --email=admin@example.org --name="Instance administrator" --password-file=<protected-file>`.

## Upgrade and rollback

1. Back up the database and protected configuration/key files before upgrading.
2. Build the new pinned image and run `docker compose ... up -d`; the one-shot migrations apply pending numbered SQL files before app/worker startup.
3. Check `docker compose ... ps`, `/api/health/ready`, and logs.
4. If the upgrade fails, stop app/worker and restore the pre-upgrade backup into a clean database. Do not delete the original volume until recovery is verified. Schema downgrade migrations are not provided; rollback means restoring the matching database backup and prior image/configuration.

## Backup and restore

Keep database and secret backups protected separately. The custom-format PostgreSQL dump includes users, account/session rows, provider/model/routing configuration, encrypted provider credentials, pg-boss state, diagnostic runs and results. The master key, Better Auth secret and database passwords are external and must be restored from their protected backup.

Backup (run from the repository root; the dump is copied from the database container to avoid shell binary-redirection issues on Windows PowerShell):

```sh
mkdir -p backups
docker compose --env-file .env -f deploy/compose.yaml exec -T postgres pg_dump -U lemma_bootstrap -d lemma --format=custom --file=/tmp/lemma.dump
docker compose --env-file .env -f deploy/compose.yaml cp postgres:/tmp/lemma.dump ./backups/lemma.dump
```

Restore into the clean, ephemeral `postgres-restore` service (profile-backed tmpfs; no persistent volume):

```sh
docker compose --env-file .env -f deploy/compose.yaml --profile restore up -d postgres-restore
docker compose --env-file .env -f deploy/compose.yaml run --rm --no-deps -e POSTGRES_HOST=postgres-restore db-provision
docker compose --env-file .env -f deploy/compose.yaml cp ./backups/lemma.dump postgres-restore:/tmp/lemma.dump
docker compose --env-file .env -f deploy/compose.yaml exec -T postgres-restore pg_restore -U lemma_bootstrap -d lemma --exit-on-error /tmp/lemma.dump
```

Verify the restored administrator/learner rows, provider/model rows, encrypted-secret rows and succeeded diagnostic run/result before using the restored instance. For a service-level recovery, configure a restore app against the clean database with the original protected Better Auth and provider master keys, then sign in and retrieve the known run. The profile's tmpfs is disposable; it is for qualification, not a production restore target.

## Qualification boundary

The deterministic CI fake provider verifies the real HTTP adapter, routing, worker and persistence path but is not evidence of a real commercial or self-hosted LLM request. P1.0 readiness remains provider-pending until an authorized real endpoint succeeds. No physical BOOX authentication test or ONYX redistribution permission is claimed. P1.0 stores no private assets, so there is no asset volume to back up yet.
