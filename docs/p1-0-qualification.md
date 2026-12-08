# P1.0 technical qualification

**Current status:** `P1_0_SOFTWARE_READY_PROVIDER_PENDING`. Reconciliation correction and regression tests are at `0deafa3045f9716197201788fafbeeb6ca815181`; platform CI [48013264039](https://github.com/rawmnr/lemma/actions/runs/48013264039) and Android CI [48013263851](https://github.com/rawmnr/lemma/actions/runs/48013263851) passed on this revision. The reviewed baseline `979b053cbe1bc5cde18f4ed51d56a49791f70a41` and its CI are historical only.

The PR #3 security/reliability findings were addressed and the corrective implementation passed real-PostgreSQL, browser, deployment, backup/restore and Android CI gates recorded below. No authorized real provider endpoint or credentials were available; physical Android and ONYX licensing limits remain unchanged.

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
| PostgreSQL | 18.6 | Windows PostgreSQL qualification; pre-stabilization CI service/Compose evidence is historical only (run 47948917922). Post-stabilization deployment and restore evidence is recorded below. Migrations, pooling, RLS, JSONB, recursive CTE, crash recovery and logical restore. See [PostgreSQL report](p1-0-postgres.md). |
| Vite | 8.4.1 | Registry MIT package; [official guide](https://vite.dev/guide/) states Node >=20.19 or >=22.12. |
| React / React DOM | 19.3.1 | Registry MIT package. |
| Zod | 4.6.7 | Registry MIT package. |
| Vitest | 5.1.2 | Registry MIT package; engines support Node 24. |
| Playwright | 1.65.2 | Registry Apache-2.0 package; Chromium installed and the pre-stabilization host admin/learner workflow passed. Current stabilization E2E evidence is recorded below. [Official docs](https://playwright.dev/docs/intro) list supported Windows/Linux environments. |

The lockfile pins the same-day Better Auth 1.7.30 release with an exact-family `minimumReleaseAgeExclude`: registry metadata showed it as the stable package version at selection time, and it passed 133/133 auth checks across protocol, modes, raw-pool and Drizzle suites. All other resolutions retain the 24-hour minimum release age with strict metadata handling. Frozen lockfile installation passed. The host currently has Node v24.13.0, below the workspace minimum `>=24.23.0`; the Dockerfile and CI pin Node 24.23.0. The pre-stabilization image build/deployment in run 47948917922 is historical only.

## Experiments

`node --version` reports `v24.13.0` on this Windows host. The official Node page lists Node 24 as LTS; this is below the workspace's required `>=24.23.0` patch and is not the selected production runtime.

The initial dependency resolution reported an ESLint deprecation and a Vite peer issue; those were corrected before the committed lockfile and subsequent frozen install/build/test checks.

The Windows Docker Desktop configuration check passed. Local image pulls failed at Docker Hub/CloudFront with `EOF`, so no local Windows Compose runtime was demonstrated. Pre-stabilization GitHub deployment evidence is historical only; post-stabilization Compose startup and restore evidence is recorded below.

- The pinned Pi lower-level API is qualified by deterministic synthetic HTTP tests; see [Pi qualification](p1-0-pi.md). The higher-level `@earendil-works/pi-coding-agent` runtime was not selected because it defaults to settings, resources, session files and tools that LEMMA does not need.
- Better Auth + Hono + Drizzle: [auth qualification](p1-0-auth.md), 133/133 automated checks passed across protocol, mode, PostgreSQL 18.6 raw-pool and Drizzle-adapter suites. This qualifies the library seam, not the LEMMA account implementation. Same-origin Android 12 authentication is assessed at protocol level; physical WebView/device validation is explicitly unknown.
- [PostgreSQL / Drizzle / pg-boss qualification](p1-0-postgres.md) includes genuine PG 18.6 tests, RLS with a pooled non-BYPASSRLS role, transactional pg-boss publication, retries, restart recovery and `pg_dump`/`pg_restore`. GitHub Actions also passed the PostgreSQL 18.6 service-container suite and Docker Compose deployment/restore; Testcontainers specifically was not used.

## Historical implementation evidence (pre-stabilization revision only)

- Historical baseline evidence only: GitHub Actions [platform run 47948917922](https://github.com/rawmnr/lemma/actions/runs/47948917922) and [Android run 47948917863](https://github.com/rawmnr/lemma/actions/runs/47948917863) passed on the pre-stabilization revision. They must not be cited as validation of the corrective commits.
- The Compose deployment used a deterministic fake OpenAI-compatible provider. Playwright passed first-admin sign-in, creation and sign-in of two learners, provider/model/routing setup, provider test, diagnostic execution, history recovery and cross-learner run denial.
- The Compose E2E restarted the app and worker and recovered the same persisted learner result. Host API/worker restart recovery also passed.
- CI backed up PostgreSQL and restored it into a clean PG 18.6 Compose service; assertions confirmed 3 public user rows, 1 CI provider, 1 encrypted secret and at least 1 succeeded run. Separately, a host restore started a new API/worker, decrypted the backed-up provider credential, tested the fake provider and recovered the same learner run; that restored database had 7 users/accounts, 3 providers/secrets/models, 1 route, 3 runs and 3 pg-boss jobs.
- Provider execution evidence remains simulated only. No authorized real provider endpoint was available or called; no provider credentials or personal CLI credentials were used. Android authentication remains protocol-level only, with no physical device/WebView test. ONYX redistribution clearance is unresolved.

## Stabilization verification

The corrected code and E2E tests were tested at `31d865cd150671c2600da6d2a26f30ff7f1aac5b`. On the preceding server implementation commit `2a11da5eaee28c1927071e6c15daae08b3606d4b`, local `corepack pnpm test` passed 132 server tests (real PostgreSQL 18.6), 7 contracts tests and 12 web unit tests; `typecheck`, `lint`, `format:check` and production `build` passed. The subsequent E2E-only fixes passed local formatting and lint.

Post-stabilization [platform CI run 48007623841](https://github.com/rawmnr/lemma/actions/runs/48007623841) passed checks and the clean Docker Compose/browser workflow, including PostgreSQL migrations, bootstrap, account/provider workflows, diagnostic execution, service restart recovery and backup/restore. [Android run 48007623821](https://github.com/rawmnr/lemma/actions/runs/48007623821) passed both baseline and ONYX build variants. Earlier post-stabilization run 48005859005 exposed two E2E test assumptions (probing before an enabled model existed and an ambiguous keyless locator); commits `fdc560ae0fb5d7ba6273c165277d016f68fb334b` and `31d865cd150671c2600da6d2a26f30ff7f1aac5b` corrected them, and the final run above passed.

No authorized real inference endpoint or credentials were available; provider execution remains deterministic fake-provider evidence only. No physical Android/WebView authentication test was performed; the protocol-level assessment is documented above. Local Windows Compose could not pull Docker Hub images (`EOF`); deployment evidence is from the clean GitHub Linux workflow. Learner export and complete account deletion remain deferred, with reachable deletion endpoints blocked and MVP-002 tracked. These changes do not alter `P0_SOFTWARE_READY`, `P0_HARDWARE_CONDITIONAL` or the unresolved ONYX redistribution restriction.

## Reconciliation starvation correction

Migration `0006_reconcile_pending.sql` adds a non-RLS eligibility marker to the ownership directory. Existing rows default to pending so legacy settled rows drain through bounded sweeps; new terminal writes clear the marker in the same transaction after the existing run/job/attempt fence succeeds. The disabled-owner and terminal sweeps filter pending rows, process oldest-first, and clear the marker for already-settled legacy rows under the owner principal. This preserves RLS and lets later unresolved records advance instead of being selected behind settled records forever.

The real-PostgreSQL lifecycle suite adds regressions with 26 settled records preceding an unresolved run for both sweeps. All 16 lifecycle integration tests passed in platform CI run [48013264039](https://github.com/rawmnr/lemma/actions/runs/48013264039); clean Compose/browser/backup-restore and baseline/ONYX Android checks passed in the same qualification. Local lint, typecheck and formatting passed. The local targeted test invocation skipped all 16 integration cases because `TEST_DATABASE_URL` was unset; the pinned PostgreSQL Docker image pull failed with CloudFront `EOF`. CI supplied the real PostgreSQL 18.6 execution environment.

## Readiness

`P1_0_SOFTWARE_READY_PROVIDER_PENDING`. Post-stabilization software, PostgreSQL, account-isolation, CI deployment, browser, restart and backup/restore gates passed. The real-provider execution gate remains pending, so this is not `P1_0_READY` and does not claim full MVP readiness.
