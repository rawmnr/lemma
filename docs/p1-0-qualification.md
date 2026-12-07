# P1.0 technical qualification

**Status:** qualification in progress; no production readiness claim. This report separates primary-source support, registry metadata and experiments actually run.

## Phase and hardware evidence

The accepted conditional transition and P0 evidence are recorded in [ADR 0001](adr/0001-conditional-p1-0-transition.md) and the [P0 report](p0-result-template.md). The maintainer reported encouraging physical ONYX observations on the original Go103 and selected ONYX because the Android baseline felt too slow; the handwriting comparison with stock BOOX Notes is subjective. Alignment, persistence, palm rejection, sustained reading/writing and airplane-mode success are user-reported. Objective visible-latency measurement, final-session callback counts and explicit GU/GC panel-refresh observations are unavailable. Native eraser behavior is unqualified. ONYX redistribution clearance remains unresolved. `P0_SOFTWARE_READY`, `P0_HARDWARE_CONDITIONAL`, `P1_0_IN_PROGRESS` do not establish global P0 or production Android readiness.

## Toolchain and registry snapshot

Registry metadata queried using `npm view <package> name version engines license repository.url --json` on 2026-12-07; exact candidates are pinned in workspace manifests. This establishes package metadata only, not behavioral compatibility or production approval.

| Dependency | Candidate | Source / observed compatibility |
| --- | --- | --- |
| Node.js | 24 LTS | [Official release schedule](https://nodejs.org/en/about/previous-releases); Node 24 listed LTS. |
| pnpm | 12.26.0 | Registry MIT package; [official compatibility matrix](https://pnpm.io/installation) lists Node 24. |
| Hono | 4.13.23 | Registry MIT package; official Hono adapter docs support Hono on Node. |
| Better Auth | 1.7.30 | Registry MIT; exact tested stable pin. Published same day; isolated freshness exception is documented below. [Official Hono docs](https://better-auth.com/docs/integrations/hono) mount standard `Request`/`Response` directly. |
| Drizzle ORM | 0.45.4 | Registry Apache-2.0 package; [official node-postgres guide](https://orm.drizzle.team/docs/get-started-postgresql) supports an existing `pg.Pool`. |
| Better Auth Drizzle adapter | 1.7.30 | Real PostgreSQL 18.6 integration passed with the generated Better Auth schema; the adapter requires `schema`. [Auth qualification](p1-0-auth.md). |
| node-postgres | 8.23.1 | Real pool and Drizzle adapter verified against PostgreSQL 18.6. |
| pg-boss | 12.41.0 | Real transactional publishing, retries, DLQ routing and process restart against PostgreSQL 18.6. |
| Pi LLM API | `@earendil-works/pi-ai` 1.8.0 | Registry MIT; Node >=22.19; per-call credentials, fetch, stream, abort and usage confirmed in synthetic tests. Caller-owned fetch must block redirects and enforce destination policy. [Full report](p1-0-pi.md). |
| PostgreSQL | 18.6 | Genuine Windows PostgreSQL server; migrations, pooling, RLS, JSONB, recursive CTE, crash recovery and logical restore passed. Separate [qualification report](p1-0-postgres.md); no Compose or CI container test. |
| Vite | 8.4.1 | Registry MIT package; [official guide](https://vite.dev/guide/) states Node >=20.19 or >=22.12. |
| React / React DOM | 19.3.1 | Registry MIT package. |
| Zod | 4.6.7 | Registry MIT package. |
| Vitest | 5.1.2 | Registry MIT package; engines support Node 24. |
| Playwright | 1.65.2 | Registry Apache-2.0 package; Chromium installed and the host admin/learner workflow passed. [Official docs](https://playwright.dev/docs/intro) list supported Windows/Linux environments. |

The lockfile pins the same-day Better Auth 1.7.30 release with an exact-family `minimumReleaseAgeExclude`: registry metadata showed it as the stable package version at selection time, and it passed 133/133 auth checks across protocol, modes, raw-pool and Drizzle suites. All other resolutions retain the 24-hour minimum release age with strict metadata handling. Frozen lockfile installation passed. The host currently has Node v24.13.0; the workspace requires >=24.23.0, so pnpm emits an engine warning and the pinned runtime still needs CI/container verification.

## Experiments

`node --version` reports `v24.13.0` on this Windows host. The official Node page lists Node 24 as LTS; this is below the workspace's required `>=24.23.0` patch and is not the selected production runtime.

The initial dependency resolution reported an ESLint deprecation and a Vite peer issue; those were corrected before the committed lockfile and subsequent frozen install/build/test checks.

Docker Desktop is now running. `docker compose config --quiet` passed, but two `up --build` attempts failed while downloading the pinned PostgreSQL image blob from Docker Hub's CloudFront endpoint (`EOF`). No Compose deployment, container build, Compose restore profile or deployment smoke test has completed.

- The pinned Pi lower-level API is qualified by deterministic synthetic HTTP tests; see [Pi qualification](p1-0-pi.md). The higher-level `@earendil-works/pi-coding-agent` runtime was not selected because it defaults to settings, resources, session files and tools that LEMMA does not need.
- Better Auth + Hono + Drizzle: [auth qualification](p1-0-auth.md), 133/133 automated checks passed across protocol, mode, PostgreSQL 18.6 raw-pool and Drizzle-adapter suites. This qualifies the library seam, not the LEMMA account implementation. Same-origin Android 12 authentication is assessed at protocol level; physical WebView/device validation is explicitly unknown.
- [PostgreSQL / Drizzle / pg-boss qualification](p1-0-postgres.md) reports live tests against PG 18.6, including RLS with a pooled non-BYPASSRLS role, transactional pg-boss publication, retries, restart recovery and `pg_dump`/`pg_restore`. CI/Testcontainers and Compose remain unqualified.

## Implementation verification evidence

- `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, production builds and the full Vitest suite passed after implementation fixes. The server suite ran against real PostgreSQL 18.6; the latest E2E-only selector change was formatted and its Playwright test passed. Host Node emitted the engine warning described above.
- The Playwright Chromium flow passed with a deterministic fake OpenAI-compatible provider: first-admin sign-in, two learner accounts, provider/model/routing setup, connection test, diagnostic execution, History recovery after reload and cross-learner run access denial.
- On the host, API and worker were restarted; the same signed-in learner session and completed run result were recovered from PostgreSQL.
- A custom-format `pg_dump` was restored into a newly created empty PostgreSQL 18.6 database. A separate restored API and worker started; admin sign-in and provider test succeeded (including decryption of the backed-up provider credential), and the learner recovered the same persisted run. The restored database contained 7 users, 7 accounts, 3 providers, 3 encrypted secrets, 3 models, 1 route, 3 runs and 3 pg-boss jobs. This was a host-level restore, not the Compose `postgres-restore` profile.
- Provider execution evidence is simulated only. No authorized real provider endpoint was available or called; no provider credentials or personal CLI credentials were used. Android authentication remains protocol-level only, with no physical device/WebView test. ONYX redistribution clearance is unresolved.

## Readiness

`P1_0_NOT_READY`. The implemented host vertical slice passes PostgreSQL-backed unit/integration checks, simulated-provider browser workflows, service restart recovery and host `pg_dump`/`pg_restore` with a separate restored app/worker. Readiness is still blocked by the unqualified Docker Compose deployment/restore path (image download EOF) and the absence of an authorized real-provider execution. CI on the feature branch has not run. Do not promote this to `P1_0_SOFTWARE_READY_PROVIDER_PENDING` until deployment and restore are verified.
