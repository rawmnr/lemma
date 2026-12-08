# P1.0 technical qualification

**Status:** `P1_0_SOFTWARE_READY_PROVIDER_PENDING`. Software readiness was verified by CI deployment, browser, isolation and restore checks; live provider execution remains pending. This is not `P1_0_READY` or full MVP readiness.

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
| PostgreSQL | 18.6 | Windows PostgreSQL qualification plus GitHub Actions PostgreSQL service and Compose deployment/restore passed; migrations, pooling, RLS, JSONB, recursive CTE, crash recovery and logical restore. See [PostgreSQL report](p1-0-postgres.md) and [platform CI](https://github.com/rawmnr/lemma/actions/runs/47948917922). |
| Vite | 8.4.1 | Registry MIT package; [official guide](https://vite.dev/guide/) states Node >=20.19 or >=22.12. |
| React / React DOM | 19.3.1 | Registry MIT package. |
| Zod | 4.6.7 | Registry MIT package. |
| Vitest | 5.1.2 | Registry MIT package; engines support Node 24. |
| Playwright | 1.65.2 | Registry Apache-2.0 package; Chromium installed and the host admin/learner workflow passed. [Official docs](https://playwright.dev/docs/intro) list supported Windows/Linux environments. |

The lockfile pins the same-day Better Auth 1.7.30 release with an exact-family `minimumReleaseAgeExclude`: registry metadata showed it as the stable package version at selection time, and it passed 133/133 auth checks across protocol, modes, raw-pool and Drizzle suites. All other resolutions retain the 24-hour minimum release age with strict metadata handling. Frozen lockfile installation passed. The host currently has Node v24.13.0, below the workspace minimum `>=24.23.0`; the Dockerfile and CI pin Node 24.23.0, and the production image build and deployment passed.

## Experiments

`node --version` reports `v24.13.0` on this Windows host. The official Node page lists Node 24 as LTS; this is below the workspace's required `>=24.23.0` patch and is not the selected production runtime.

The initial dependency resolution reported an ESLint deprecation and a Vite peer issue; those were corrected before the committed lockfile and subsequent frozen install/build/test checks.

The Windows Docker Desktop configuration check passed. Local image pulls failed at Docker Hub/CloudFront with `EOF`, so no local Windows Compose runtime was demonstrated. GitHub Actions successfully built the pinned image and completed the clean Compose startup, migrations, account/provider/browser workflow, service restart and backup/restore smoke in [platform run 47948917922](https://github.com/rawmnr/lemma/actions/runs/47948917922).

- The pinned Pi lower-level API is qualified by deterministic synthetic HTTP tests; see [Pi qualification](p1-0-pi.md). The higher-level `@earendil-works/pi-coding-agent` runtime was not selected because it defaults to settings, resources, session files and tools that LEMMA does not need.
- Better Auth + Hono + Drizzle: [auth qualification](p1-0-auth.md), 133/133 automated checks passed across protocol, mode, PostgreSQL 18.6 raw-pool and Drizzle-adapter suites. This qualifies the library seam, not the LEMMA account implementation. Same-origin Android 12 authentication is assessed at protocol level; physical WebView/device validation is explicitly unknown.
- [PostgreSQL / Drizzle / pg-boss qualification](p1-0-postgres.md) includes genuine PG 18.6 tests, RLS with a pooled non-BYPASSRLS role, transactional pg-boss publication, retries, restart recovery and `pg_dump`/`pg_restore`. GitHub Actions also passed the PostgreSQL 18.6 service-container suite and Docker Compose deployment/restore; Testcontainers specifically was not used.

## Implementation verification evidence

- GitHub Actions [platform run 47948917922](https://github.com/rawmnr/lemma/actions/runs/47948917922) passed lint, typecheck, production builds, unit/integration tests and the deployment job. The Vitest checks covered 7 contracts, 12 web unit tests and 81 server tests against real PostgreSQL 18.6. [Android run 47948917863](https://github.com/rawmnr/lemma/actions/runs/47948917863) passed both baseline and ONYX build variants.
- The Compose deployment used a deterministic fake OpenAI-compatible provider. Playwright passed first-admin sign-in, creation and sign-in of two learners, provider/model/routing setup, provider test, diagnostic execution, history recovery and cross-learner run denial.
- The Compose E2E restarted the app and worker and recovered the same persisted learner result. Host API/worker restart recovery also passed.
- CI backed up PostgreSQL and restored it into a clean PG 18.6 Compose service; assertions confirmed 3 public user rows, 1 CI provider, 1 encrypted secret and at least 1 succeeded run. Separately, a host restore started a new API/worker, decrypted the backed-up provider credential, tested the fake provider and recovered the same learner run; that restored database had 7 users/accounts, 3 providers/secrets/models, 1 route, 3 runs and 3 pg-boss jobs.
- Provider execution evidence remains simulated only. No authorized real provider endpoint was available or called; no provider credentials or personal CLI credentials were used. Android authentication remains protocol-level only, with no physical device/WebView test. ONYX redistribution clearance is unresolved.

## Readiness

`P1_0_SOFTWARE_READY_PROVIDER_PENDING`. Deterministic software, tenant isolation, PostgreSQL 18.6 deployment, durable execution/restart recovery and clean backup/restore passed on CI; real provider execution remains pending, so `P1_0_READY` is not claimed. Physical Android/WebView qualification and ONYX redistribution clearance remain outside this software readiness claim.
