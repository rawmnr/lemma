# Learning server

P1.0 server foundation: PostgreSQL migrations and RLS, local Better Auth accounts, encrypted provider/model administration, capability routing, idempotent diagnostic runs through a separate pg-boss worker, and bounded Pi-backed execution. The root workspace, web client and Docker deployment are integrated; deployment procedures live in [`deploy/README.md`](../../deploy/README.md).

## Layout

| Path | Purpose |
| --- | --- |
| `migrations/provision.sql` | One-time superuser role provisioning (operator step) |
| `migrations/0001_platform.sql` | `app` schema: RLS + tables (`provider_connections`, `encrypted_secrets`, `models`, `role_routes`, `agent_runs`, `run_ownership`, `usage_events`), grants |
| `migrations/0002_auth.sql` | Better Auth tables (public schema, admin plugin fields) |
| `src/db/migrate.ts` | Node runner for `000N_*.sql` (tracks `app.schema_migrations`) |
| `src/worker.ts` | Durable job worker process (pg-boss) |
| `src/index.ts` | API server process (Hono) |
| `src/cli/admin-cli.ts` | First-run admin bootstrap + account management CLI |
| `src/crypto/envelope.ts` | AES-256-GCM envelope for provider credentials (external key) |
| `src/llm/pi.ts` | Pi-backed bounded diagnostic adapter (`@earendil-works/pi-ai` 1.8.0) |
| `src/llm/transport.ts` | Destination policy adapter over `providers/secure-fetch.ts` |
| `src/providers/secure-fetch.ts` | SSRF-hardened provider fetch (owned by provider-fetch work package) |

## Environment

The API and worker accept `DATABASE_URL`/`DATABASE_URL_FILE`, `BETTER_AUTH_SECRET`/`BETTER_AUTH_SECRET_FILE`, and the optional `DATABASE_PGBOSS_URL`/`DATABASE_PGBOSS_URL_FILE`. The one-shot migrator accepts `DATABASE_MIGRATOR_URL`/`DATABASE_MIGRATOR_URL_FILE`. Use file variables for mounted secrets; setting both a value and its `_FILE` form is rejected. Production requires `LEMMA_SECRET_KEY_FILE` (base64 of exactly 32 random bytes) and `LEMMA_SECRET_KEY_ID`.

Optional: `BETTER_AUTH_URL`, `LEMMA_TRUSTED_ORIGINS` (comma separated), `PORT` (default 3000), `LEMMA_MAX_RUN_SECONDS` (default 900), `LEMMA_DIAGNOSTIC_TIMEOUT_MS`, and `LEMMA_DIAGNOSTIC_MAX_OUTPUT_TOKENS` (default 512). Configuration errors never echo secret values.

## First run

For production, follow [`deploy/README.md`](../../deploy/README.md): it generates the service roles, applies the numbered SQL migrations, initializes pg-boss schema/queues, waits for worker/app readiness, then creates the first admin through the protected CLI service. There is no public setup route. For local Node development, the same guide documents Windows PowerShell, host-only PostgreSQL URLs, `pnpm db:migrate`, `pnpm db:migrate:jobs`, `pnpm dev` and `pnpm dev:worker`.

The API and worker never receive the PostgreSQL bootstrap credentials. The one-shot provisioner uses them to create service roles; operators reserve the role for provisioning and backup/restore.

## CLI account management (no public sign-up)

Better Auth is configured with `disableSignUp: true`; reset-by-email is disabled (no SMTP transport in P1) — recovery is the admin reset flow.

```sh
node dist/cli/admin-cli.js create-user --email=learner@example.org --password-file=/protected/path --name=Learner
node dist/cli/admin-cli.js list-users
node dist/cli/admin-cli.js disable-user --email=learner@example.org --reason=disabled
node dist/cli/admin-cli.js enable-user --email=learner@example.org
node dist/cli/admin-cli.js reset-password --email=learner@example.org --password-file=/protected/path
node dist/cli/admin-cli.js verify-login --email=learner@example.org --password-file=/protected/path
```

Create/reset commands use Better Auth's public `hashPassword` API and self-verify the new credential with a real sign-in before reporting success. Disable revokes all sessions (same semantics as the admin ban path).
P1.0 implements account provisioning, disabling and password reset/revocation. Account deletion and export of account-owned learning data are not implemented; they remain explicit account-lifecycle requirements for a later increment and must be completed before claiming the full MVP lifecycle.

## API surface

Better Auth: `/api/auth/*` (sign-in/session; admin plugin routes).

Learner (authenticated):
- `GET /api/me` — current account summary
- `GET /api/runs` — own runs, newest first (`?status=` and `?type=` filters)
- `POST /api/runs` — body `{ "idempotencyKey": "<uuid>" }`; durable diagnostic run; replays return the existing run
- `POST /api/runs/document-generation` — body `{ "idempotencyKey": "<uuid>", "prompt": "..." }`; durable lesson draft
- `GET /api/runs/:id` — run detail (safe output, status and usage; no transcripts or credentials)
- `POST /api/runs/:id/cancel` — cooperative cancellation
- `GET /api/documents` and `GET /api/documents/:id` — own published library and revision
- `GET /api/documents/drafts/:runId` — own draft state
- `POST /api/documents/drafts/:runId/publish|discard` — publish once or discard a draft

Admin (role `admin`):
- `GET|POST /api/admin/users`, `POST /api/admin/users/:id/disable`, `POST /api/admin/users/:id/reset-password` (wrapped Better Auth admin plugin)
- `GET|POST /api/admin/providers`, `PATCH /api/admin/providers/:id`, `POST /api/admin/providers/:id/test`
- `GET|POST /api/admin/models`
- `GET|PUT /api/admin/routes/:capability`, `GET /api/admin/routes`
- `GET /api/admin/health`

Request bodies and public response shapes are validated/serialized through the shared `@lemma/contracts` Zod schemas; errors use the shared safe error shape (`{error, message}`).

## Security model

- **Tenant isolation**: `app.agent_runs` and `app.usage_events` carry `owner_id`; RLS `USING/WITH CHECK (owner_id = app.principal())` with `FORCE` — deny-by-default with no principal, applying even to the table owner. Owners come only from the verified session; client-supplied owner ids are rejected.
- **Worker reauthorization**: the worker holds only a run id; the owner is derived from the `app.run_ownership` directory row written in the same transaction as the run (agent_runs is FORCE RLS even for its owner, and PG 18 blocks SECURITY DEFINER + `row_security` bypasses). The worker verifies the account exists and is not banned, then performs all domain writes under that transaction-local principal. Never trusts client/job input.
- **Admin separation**: role/account infrastructure lives in public auth tables (Better Auth owns them). Instance configuration is admin-role-gated; the API exposes no admin read of run content, and `FORCE` RLS keeps even the owner from reading run rows without the learner's principal.
- **Credentials**: provider API keys are sealed with AES-256-GCM under an external master key (env or mounted file), key id recorded for rotation; never logged, never returned (summaries expose `hasApiKey` only).
- **Provider egress**: per-call `options.fetch` from `providers/secure-fetch.ts` — exact-origin binding, DNS resolution + connection pinning, redirects rejected, private ranges require explicit `allowPrivateNetwork` approval, cleartext HTTP to public destinations blocked. Per-call credentials via `options.apiKey`; nothing ambient.
- **Diagnostic runs**: fixed harmless prompts, no tools/files/shell; bounded by output-token cap, provider timeout, wall-clock lifecycle cap and a hard character cap at collection. Persisted output is only `{text}` plus usage; provider text never touches the DB and error codes are bounded.
- **Document generation**: the server treats provider output as untrusted JSON, validates the versioned AST, assigns block IDs, and stores the private draft in the same fenced transaction as run success. The agent cannot publish. FORCE RLS protects documents and revisions; the runtime role cannot update or delete a published revision. A positive model output limit is used when configured. Otherwise generation uses `LEMMA_DIAGNOSTIC_MAX_OUTPUT_TOKENS` (default 512). Pi caps output at 4,096 tokens and collected text at 12,000 characters. These limits are shared with diagnostics. There is no separate generation-budget setting.

## Capabilities

`GET /api/admin/routes` reports `implemented: true` for `general_reasoning` and `document_generation`. Document generation uses the same Pi Durable runtime and PostgreSQL-fenced worker lifecycle. The other capabilities are not executed. `pi_native` providers identify Pi provider id `openai` (SDK default endpoint `https://api.openai.com/v1`, fixed by the server); `openai_compatible` providers take a validated base URL and network policy. Each run resolves its capability route at execution time; a missing route or model fails explicitly.

## Tests

- Unit: `src/crypto/envelope.test.ts`, `src/llm/transport.test.ts`, `src/app.test.ts` (no database).
- PG integration: `src/db/integration.test.ts` and `src/runs/lifecycle.integration.test.ts` — gated on `TEST_DATABASE_URL` (superuser); use throwaway databases and roles to test migrations, worker durability, owner isolation, publication replay, and immutable revisions.
