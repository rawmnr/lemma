# Web client

The active increment is the P1.0 platform-foundation interface for the LEMMA
learning workspace, built with React, TypeScript, Zod and Vite. It is a
same-origin application: the browser talks to the server's REST and Better Auth
endpoints over its own origin, carries session cookies, and stores no auth
tokens in `localStorage`.

## What is implemented

- **Authentication** — sign-in and sign-out through Better Auth
  (`/api/auth/sign-in/email`, `/api/auth/sign-out`) with the session checked via
  `/api/auth/get-session` and the profile via `GET /api/me`. No credentials are
  persisted client-side; unauthenticated users see the login screen.
- **Learner surface** — home and profile, plus a diagnostic workflow:
  - submit a run with a client-generated idempotency key (`POST /api/runs`),
  - run history (`GET /api/runs`) and run detail (`GET /api/runs/:id`) with
    live polling every 1.5&nbsp;s until a terminal status,
  - cancel a queued/running run (`POST /api/runs/:id/cancel`),
  - the produced diagnostic text is rendered as plain text, never HTML.
- **Admin surface** (visible only to `admin` role):
  - accounts: list/create, disable, reset password,
  - providers: list/create, enable/disable, run the test endpoint
    (`POST /api/admin/providers/:id/test`); only a `hasApiKey` flag (never the
    key) is shown,
  - models: list/register with capability booleans,
  - capability routing: bind a role to a model; roles the server reports as
    not implemented stay visibly unavailable and cannot be routed,
  - health (`GET /api/admin/health`).

## Out of scope

The production Android client and shared reader rendering remain later work;
the standalone P0 fixture is separate.

## Commands

From the workspace root:

- `pnpm dev` — root contract build, Hono API and Vite dev server. Set the server environment and start `pnpm dev:worker` in another terminal. Windows PowerShell, PostgreSQL and secret-file setup are documented in [`deploy/README.md`](../../deploy/README.md).
- `pnpm --filter @lemma/web dev` — Vite only; build `@lemma/contracts` first when running this package directly.
- `pnpm --filter @lemma/web build` — `tsc --noEmit` then `vite build`.
- `pnpm --filter @lemma/web typecheck` — TypeScript check only.
- `pnpm --filter @lemma/web test` — Vitest unit tests for run status/formatting helpers.
- `pnpm test:e2e` — Playwright browser workflow against a running Compose stack and deterministic fake provider; start with `LEMMA_E2E_RESTART_AFTER_RUN=1` to also test app/worker restart recovery.