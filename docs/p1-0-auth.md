# P1.0 — Auth stack qualification: Better Auth + Hono + PostgreSQL

## Status

**Qualified (software level):** Better Auth `1.7.30` on Hono `4.13.23` with PostgreSQL `18.6` (the accepted P1 target) — exercised over **133 automated checks, 0 failures** across three database integration paths: no-database protocol harness (36), PostgreSQL `18.6` raw `pg` pool (30), PostgreSQL `18.6` Drizzle adapter `0.45.4` (30), plus 7 mode checks (anti-enumeration, disabled sign-up, production guards) and a PG 19.0 raw-pool repeat (30). Secure account provisioning, password reset, session revocation, ban/disable, hardened cookies, origin/CSRF checks, and Android 12 WebView/browser use are covered.

This is a decision-support document for the P1 platform foundation. It is **not** an application implementation and **not** a device-level Android validation. Evidence labels follow the repo convention: **[O]**bserved (this qualification run), **[R]**eported (documented by vendor/library, not reproduced here), **[U]**nknown/pending.

- Software-level protocol checks: **[O]**.
- Real-database checks on the accepted target (PostgreSQL 18.6, `pg` 8.23.1): **[O]** for both the raw-pool path and the accepted Drizzle path.
- Android 12 device behavior (WebView login session, Secure cookies over Tailscale Serve, pen interplay): **[U]** — protocol evidence only; physical validation pending on the BOOX Go 10.3.

## Scope and decisions

| Question | Verdict | Evidence |
|---|---|---|
| Auth library | Better Auth stable line | Current pin `1.7.30` (published 2026-12-07); includes June 2026 and Nov 2026 advisory fixes; stay off `1.8.0-beta`. |
| Server framework | Hono + `@hono/node-server` | Mount via `app.all("/api/auth/*", c => auth.handler(c.req.raw))`; no adapter needed. |
| Database | PostgreSQL 18.6 via the **Drizzle adapter** (accepted stack) | `better-auth/adapters/drizzle` + `drizzle-orm 0.45.4` + `pg` — verified 30/30 on PG 18.6 (see [Database integration paths](#database-integration-paths)). |
| Alternative database path | Raw `pg` `Pool` (auto-bridged through `@better-auth/kysely-adapter`) | Verified 30/30 on PG 18.6 and PG 19.0. Kysely is an **internal bridge only**; it is not a stack selection. |
| Schema | Official CLI: `npx auth generate` (Drizzle) / `npx auth migrate` (raw pool) | Both applied and exercised on live PG 18.6. |
| Sign-up surface | `emailAndPassword.disableSignUp: true` for self-hosted/trusted provisioning | Route still exists but returns `400 EMAIL_PASSWORD_SIGN_UP_DISABLED` [O]. |
| Admin surface | `admin()` plugin; first admin via `npx auth create-admin` | `/admin/*` routes exist only when the plugin is added; non-admins get `403` [O]. |
| Sessions | DB-backed (stateful) | Critical: with **no** `database` option, Better Auth runs stateless with an encrypted cookie cache and revocation on other devices is deferred; with a database, revocation is immediate [O]. |

## Pinned versions and licensing

| Package | Version | License | Role |
|---|---|---|---|
| `better-auth` | `1.7.30` | MIT | Stable line; includes June 2026 (≥1.6.11) and Nov 2026 (≥1.7.16) advisory fixes |
| `@better-auth/core` | `1.7.30` | MIT | transitive, exact |
| `@better-auth/kysely-adapter` | `1.7.30` | MIT | internal bridge for raw `pg` pools (also carries the Nov 2026 MySQL serial-ID fix) |
| `@better-auth/memory-adapter` | `1.7.30` | MIT | internal, used only when no `database` is set |
| `kysely` | `0.29.9` | MIT | transitive bridge dependency |
| `pg` | `8.23.1` | MIT | PostgreSQL driver (also the peer A2 pin) |
| `drizzle-orm` | `0.45.4` | Apache-2.0 | accepted ORM (peer A4 pin) |
| `drizzle-kit` | `0.31.11` | MIT | migrations tooling |
| `hono` | `4.13.23` | MIT | HTTP framework |
| `@hono/node-server` | `2.1.11` | MIT | Node runtime adapter |

Tested on Windows 11 x64, Node `v24.13.0` (no `engines` restriction in `better-auth`), PostgreSQL `18.6` (EDB `postgresql-18.6-1-windows-x64-binaries.zip`, the peer A2 target) and a repeat run on PostgreSQL `19.0` (embedded) to bound version sensitivity. All 30 raw-pool checks passed identically on both; the schema uses no PG-19-specific features [O].

**Security timeline relevant to the pin:** June 2026 cycle (core: OAuth account-linking ownership GHSA-g38m-r43w-p2q7; session cleanup after user deletion GHSA-2vg6-77g8-24mp) and Nov 2026 cycle (12 advisories, incl. core email-change links, unverified-provider-email, revoked-sessions-with-cookie-cache GHSA-fvxx-76fc-893x, and admin role scope GHSA-g95c-wqvr-8c3j) are all included in `1.7.30` [R] (vendor advisories/announcements). The July 2026 post is about Auth.js, a different project, and is not applicable.

## Database integration paths

### Drizzle adapter (accepted stack) — verified

1. `npx auth generate --config <auth-config> --adapter drizzle --dialect postgresql --output src/auth-schema.ts` generates the ORM schema (snake_case columns: `email_verified`, `user_id`, `access_token`, …; `$onUpdate` timestamps; `onDelete: "cascade"` FKs). [O]
2. Apply with `drizzle-kit generate` + `drizzle-kit migrate` (or your normal migration runner). [O]
3. Wire the adapter — **the generated schema object must be passed explicitly**; `drizzle(pool)` alone cannot introspect: [O]

```ts
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import * as schema from "./auth-schema";

const db = drizzle(new Pool({ connectionString: process.env.DATABASE_URL }));
database: drizzleAdapter(db, { provider: "pg", schema }),
```

Without `schema`, Better Auth errors at runtime (`The model "user" was not found in the schema object`) — observed during qualification, fixed by passing it. No other incompatibility with the accepted Drizzle stack was found; the full 30-check suite (provisioning, reset, revocation, ban/disable, cascade delete, password hashing) passed through the adapter on PG 18.6, and `npx auth create-admin` works against the Drizzle config. [O]

### Raw `pg` Pool path (alternative) — verified

`database: new Pool({...})` is auto-detected and bridged through `@better-auth/kysely-adapter` → Kysely `PostgresDialect` with `transaction = true` (verified in published source). Schema via `npx auth migrate` (camelCase columns). Full 30-check suite passed on PG 18.6 and PG 19.0. Kysely is an internal bridge used by this path; the accepted stack remains Drizzle. [O]

## Minimal auth schema

Four tables (same shape for both paths; column case differs as noted). FK `ON DELETE CASCADE` from `account`/`session` to `user` (verified via `information_schema` and `pg_indexes`) [O]:

| Table | Key columns | Constraints |
|---|---|---|
| `user` | `id`, `name`, `email`, `emailVerified`, `image`, `createdAt`, `updatedAt` | UNIQUE(email), PK(id) |
| `session` | `id`, `token` (32-char id, raw), `userId`, `expiresAt`, `createdAt`, `updatedAt`, `ipAddress`, `userAgent` | UNIQUE(token), `session_userId_idx`, FK(userId)→user CASCADE |
| `account` | `id`, `accountId` (= userId for credential accounts in 1.7.x), `providerId`, `userId`, `accessToken`, `refreshToken`, `idToken`, expiry timestamps, `scope`, `password`, timestamps | `account_userId_idx`, FK(userId)→user CASCADE; token/password fields `returned: false` |
| `verification` | `id`, `identifier` (SHA-256 hashed at rest), `value`, `expiresAt`, timestamps | `verification_identifier_idx` |

The `admin()` plugin adds `role`, `banned`, `banReason`, `banExpires` to `user` and `impersonatedBy` to `session` [O]. `rateLimit.storage: "database"` would add a `rateLimit` table (default storage is memory). Table/field names are configurable.

**Security-relevant storage facts [O]:** Better Auth stores passwords as `salt:key` hex using scrypt (`N=16384, r=16, p=1`, 16-byte random salt, 64-byte key, NFKC-normalized input and constant-time comparison). The 16 random salt bytes are hex-encoded to 32 ASCII characters, and that string is the scrypt salt input. The public `hashPassword` / `verifyPassword` APIs must be used; duplicating the apparent format with raw salt bytes produces hashes that do not verify. Session tokens are stored **raw** (not hashed); the browser cookie value is `token.signature` (HMAC-SHA-256 with the server secret). A database leak alone cannot forge session cookies; database **and** secret leak can — protect both. `verification.identifier` values are SHA-256 hashed.

## Provisioning, reset, revocation, disable — verified matrix

All rows **[O]** on live PG 18.6 (Drizzle path) unless noted; identical results on the raw-pool path.

| Capability | Endpoint / API | Result |
|---|---|---|
| Public sign-up | `POST /sign-up/email` | 200; creates `user` + `account(providerId=credential)` rows; returns session |
| Sign-up disabled | `emailAndPassword.disableSignUp: true` | `400 EMAIL_PASSWORD_SIGN_UP_DISABLED`; sign-in unaffected |
| Duplicate sign-up (default) | — | `422 UNPROCESSABLE_ENTITY`, code `USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL` (source-verified; enumeration-relevant) |
| Enumeration protection | — | With `autoSignIn: false` (or `requireEmailVerification`), duplicate sign-up returns the same `200` synthetic response — no enumeration; timing mitigated by simulated hashing [O] |
| Admin provisioning | `POST /admin/create-user` (admin only) | 200; default role `user` |
| Admin list/get | `GET /admin/list-users`, `GET /admin/get-user` | 200 for admin; **403 for non-admin** |
| Password reset request | `POST /request-password-reset` | Requires `emailAndPassword.sendResetPassword` (else `400 RESET_PASSWORD_DISABLED`). Unknown email → `200` with the same message as known (anti-enumeration) [O] |
| Reset completion | `POST /reset-password` (token) | 200; old password → 401, new password → 200. Reset token is in the URL **path**: `/reset-password/{token}?callbackURL=` [O]. **Reset does not revoke sessions** [O] |
| Change password | `POST /change-password` | `revokeOtherSessions: true` → other sessions deleted immediately (PG rows left = 1 = caller's new session; other device `get-session` → null) [O] |
| Revoke one session | `POST /revoke-session` | 200; session removed from store [O] |
| Revoke own sessions | `POST /revoke-sessions` / `revoke-other-sessions` | 200 |
| Admin revoke user sessions | `POST /admin/revoke-user-sessions` | 200; PG rows = 0; revoked device `get-session` → null [O] |
| Admin ban | `POST /admin/ban-user` (`banReason`, `banExpiresIn`) | 200; **all sessions revoked** (PG rows = 0), sign-in → 403; persisted (`banned=true`) [O] |
| Admin unban | `POST /admin/unban-user` | 200; sign-in works again [O] |
| Admin password reset | `POST /admin/set-user-password` | 200; old password → 401 [O] |
| Hard delete | `POST /admin/remove-user` | 200; FK cascade removes account + session rows (verified 0 rows) [O] |
| Impersonation | `POST /admin/impersonate-user` | Available (admin plugin); default 1 h sessions; admins cannot impersonate admins by default [R/docs] |

Session response semantics: unauthenticated/revoked/expired `GET /get-session` returns HTTP 200 with JSON `null` (and clears the cookie), not 401 [O]. Treat `body === null` as "no session".

## Cookies and origin checks — verified matrix

Cookie attributes observed on sign-in/sign-up (baseURL `http://localhost`; `[O]`):

- `better-auth.session_token=<token>.<hmac>; Max-Age=604800; Path=/; HttpOnly; SameSite=Lax`
- No `Secure` flag on plain-HTTP dev; `Secure` is automatic when the baseURL is HTTPS (production) or via `advanced.useSecureCookies: true` [R/docs; not re-run over TLS]
- `rememberMe: false` → `dont_remember` cookie; session cookie gets no `Max-Age` (browser-session) [R/docs/source]
- Cookie names are configurable (`cookiePrefix`, `advanced.cookies`); cross-subdomain sharing is opt-in (`advanced.crossSubDomainCookies`) and should stay off unless needed [R/docs]
- **Stateless caveat:** with no `database` configured, a second cookie `better-auth.session_data` (JWE-encrypted) is set and `get-session` serves sessions from it; **revoked sessions can remain valid on other devices until the cache expires** (default `maxAge` = session `expiresIn`, 7 days) [O]. With a database configured (either path), this cookie is not set and revocation is immediate [O].

Origin / CSRF protection (`[O]` unless noted):

| Scenario | Result |
|---|---|
| `POST /sign-in/email` with `Origin: http://evil.example` | 403 (even before login — first-login CSRF) |
| `POST /sign-up/email` with untrusted `Origin` | 403 |
| `POST /sign-in/email` form-encoded with untrusted `Origin` | 403 |
| State-changing POST with valid session cookie + untrusted `Origin` (e.g. `revoke-other-sessions`) | 403 |
| JSON POST with `Origin: null` (Node/undici default; some non-browser clients) | 403 — non-browser clients must omit `Origin` or be in `trustedOrigins` |
| `GET /get-session` with untrusted `Origin` | 200 — GET routes are **not** origin-gated by design (read-only; JSON unreadable cross-origin only while CORS stays closed; Better Auth sets no CORS headers itself) |
| `callbackURL: "https://evil.example/phish"` | 403 (`INVALID_CALLBACK_URL`); relative `/dashboard` accepted |
| Fetch Metadata cross-site navigation without cookies | 403 (login-CSRF blocking) |

- `trustedOrigins` supports exact origins, wildcard subdomains (`*.example.com`), and custom schemes (`myapp://`, `chrome-extension://…`) — the supported way to allow a native Android custom-scheme callback [R/docs].
- `advanced.disableCSRFCheck` and `advanced.disableOriginCheck` exist; `disableOriginCheck: true` **also disables CSRF** (deprecated backward-compat coupling) — do not use either in production [R/docs].
- `advanced.trustedProxyHeaders` derives the base URL from `X-Forwarded-Host/Proto`; only enable behind a proxy that sets them and strips client-supplied values [R/docs].
- Your own Hono routes that call `auth.api` skip origin validation — validate `Origin` yourself for cookie-authenticated mutations via `auth.$context.isTrustedOrigin` [R/docs].

## Rate limiting and production guards

- Enabled by default only in production (`NODE_ENV=production`); default **in-memory** storage; global rule window 10 s / max 100 [R/docs, source]. Special rules [O, source]: `/sign-in`, `/sign-up`, `/change-password`, `/change-email` → **10 s window, max 3** (4th attempt → `429` with `retry-after`; verified `[401, 401, 401, 429]`); `/request-password-reset`, `/send-verification-email`, OTP paths → 60 s window, max 3.
- Client IP is read from `X-Forwarded-For` by default. Behind Tailscale Serve / a reverse proxy, either the proxy must set/replace XFF or you must configure `trustedProxies` (and optionally `advanced.ipAddress`), or per-IP limits are meaningless (all traffic shares the proxy IP). Multi-instance deployments need `rateLimit.storage: "database"` (adds the `rateLimit` table) [R/docs].
- Production startup throws when the secret is missing or is the default (`BETTER_AUTH_SECRET` required, ≥32 chars, high entropy) [O].
- First admin provisioning: `npx auth create-admin --email … --password …` (marks email verified by default) [O].

## Android 12 browser / native compatibility

Target client for P1 is the BOOX shell (Android 12 WebView) plus the web client; native Kotlin is possible later.

- **WebView (browser) session:** Better Auth's client is plain `fetch` + cookies; no exotic APIs. Android 12 ships System WebView based on Chromium 93+ (Play-updatable), so the JS surface is not a constraint [R].
- **First-party cookies:** with the login page loaded **same-origin** in the WebView (the recommended P1 layout: shell → server origin → `/api/auth/*`), session cookies flow first-party. Cookie partitioning (CHIPS) affects only third-party contexts/`Partitioned` cookies; first-party SameSite=Lax cookies are unaffected [R]. No WebView cookie workaround is needed for same-origin.
- **HTTPS:** `Secure` cookies require HTTPS — satisfied by the planned Tailscale Serve / reverse-proxy deployment. `SameSite=Lax` + `Secure` works in WebView [R].
- **Separate auth domain:** if auth moves to a different subdomain, Safari-ITP/WebView third-party cookie rules apply; use the documented reverse-proxy (same-origin `/api/auth/*` rewrite) or `crossSubDomainCookies` [R/docs]. Keep host-only cookies for P1.
- **Native (Kotlin) clients:** two supported paths — (a) `bearer()` plugin: the signed session-cookie value works as `Authorization: Bearer <token>` (HMAC-verified server-side; treat as a secret, store in Keystore); (b) OAuth provider + PKCE with a custom-scheme redirect URI listed in `trustedOrigins` (`lemma://…`). Non-browser clients must not send `Origin: null` on JSON POSTs.
- **Device-level validation (login page rendering, WebView cookie persistence, pen + auth interplay on the Go 10.3): [U]** — pending the physical device. **This qualification is protocol-only for Android; no physical validation is claimed.**

## Recommended P1 configuration (documented decision, not app code)

```ts
// apps/server/src/auth.ts (decision record only — implementation is out of scope here)
import { betterAuth } from "better-auth";
import { admin } from "better-auth/plugins";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import * as authSchema from "./auth-schema"; // generated: npx auth generate --adapter drizzle --dialect postgresql

const db = drizzle(new Pool({ connectionString: process.env.DATABASE_URL }));

export const auth = betterAuth({
  appName: "lemma",
  secret: process.env.BETTER_AUTH_SECRET,          // required; >=32 chars high entropy
  baseURL: process.env.BETTER_AUTH_URL,            // https://…, set in deployment
  database: drizzleAdapter(db, { provider: "pg", schema: authSchema }),
  emailAndPassword: {
    enabled: true,
    disableSignUp: true,                           // no public sign-up; admin/CLI provisions
    sendResetPassword: async ({ url }) => { /* email url */ },
  },
  trustedOrigins: [process.env.BETTER_AUTH_URL],   // plus device/web origins; no localhost in prod
  plugins: [admin({ defaultRole: "user" })],       // admin routes exist only here
});
// Hono: app.all("/api/auth/*", (c) => auth.handler(c.req.raw)) — before any catch-all.
```

Anti-enumeration note: with `disableSignUp: true` the sign-up route returns a fixed 400, so duplicate-email probing is not informative; if sign-up is ever re-enabled, set `autoSignIn: false` (or `requireEmailVerification`) so duplicates return the synthetic 200.

## Evidence

**133 checks, 0 failures.** Suite breakdown:

| Suite | Configuration | Checks | Covered |
|---|---|---|---|
| Protocol | no `database` (stateless harness) | 36/36 | route surface, cookie attributes, origin/CSRF matrix, callbackURL validation, session lifecycle/revocation (store-level), reset flow, change-password, sign-out |
| Modes | `antienum` / `disabled` / production | 7/7 | enumeration behavior, `disableSignUp`, default-secret guard, rate-limit 429 |
| PostgreSQL 19.0 | raw `pg` Pool + `admin()` | 30/30 | schema/DDL, FK cascade, scrypt hash, token storage, admin provisioning/ban/unban/revoke/set-password/remove, immediate revocation, change-password revocation |
| PostgreSQL 18.6 | raw `pg` Pool + `admin()` (target) | 30/30 | same suite, target version |
| PostgreSQL 18.6 | Drizzle adapter 0.45.4 + `admin()` (accepted stack) | 30/30 | same suite through `drizzleAdapter(db, { provider: "pg", schema })` |

The stateless suite deliberately documents that without `database`, revocation on *other* devices is deferred by the encrypted cookie cache (documented Better Auth behavior). The database suites prove immediate, DB-authoritative revocation — the P1 configuration.

### Fixture (exact provenance)

- Scratch harness: `C:\Users\rom1m\AppData\Local\Temp\tmp.MKrL7CQQa8\exp` (throwaway, out of repo; node_modules per the pin table).
- Servers: `src/mem-server.mjs` (modes: `default|antienum|disabled|prod`), `src/pg-server.mjs` (raw pool), `src/pg-drizzle-server.mjs` (Drizzle).
- Check suites: `src/run-mem-checks.mjs`, `src/run-mem-modes.mjs`, `src/run-pg-checks.mjs` (auto-detects camelCase vs snake_case columns).
- Schema artifacts: `src/auth-schema.ts` (generated by `npx auth generate`), `src/drizzle/0000_*.sql` (generated by `drizzle-kit generate`).
- PG 18.6 instance: peer A2's EDB binaries + data dir at `%USERPROFILE%\lemma-pg18` (port 54329); databases `lemma_auth18` (raw path) and `lemma_auth18dz` (Drizzle path), admin `admin@lemma.test`.

## Reproduction

Requires network (npm) and no root. Steps used:

```sh
npm i better-auth@1.7.30 hono@4.13.23 @hono/node-server@2.1.11 pg@8.23.1 \
        drizzle-orm@0.45.4 drizzle-kit@0.31.11
# PostgreSQL 18.6: EDB windows binaries zip (see docs/p1-0-postgres.md A2 recipe), initdb, pg_ctl start
# Drizzle path:
npx auth generate --config <auth-config> --adapter drizzle --dialect postgresql --output src/auth-schema.ts
npx drizzle-kit generate --config drizzle.config.ts && npx drizzle-kit migrate --config drizzle.config.ts
npx auth create-admin --config <auth-config> --email admin@… --password … -y
# raw-pool path (alternative):
npx auth migrate --config <auth-config> -y
# server: app.all("/api/auth/*", c => auth.handler(c.req.raw)) + check scripts
# NOTE: fetch-based JSON POSTs must send a trusted Origin header — see origin matrix
```

Observed failure modes during the run are all documented above (undici `Origin: null` 403, stateless cookie-cache revocation deferral, GET-not-origin-gated, Drizzle adapter requiring the `schema` option) — none are library defects; they are documented behavior that P1 integration must account for.

## Official sources

- Better Auth docs: [installation](https://better-auth.com/docs/installation), [email & password](https://better-auth.com/docs/authentication/email-password), [session management](https://better-auth.com/docs/concepts/session-management), [cookies](https://better-auth.com/docs/concepts/cookies), [security reference](https://better-auth.com/docs/reference/security), [admin plugin](https://better-auth.com/docs/plugins/admin), [Hono integration](https://better-auth.com/docs/integrations/hono), [databases](https://better-auth.com/docs/concepts/database).
- Security advisories: [June 2026 update](https://better-auth.com/blog/security-update-june-2026), [Nov 2026 release](https://better-auth.com/blog/security-release-2026-11-03) (GitHub Security Advisories tab for GHSA details).
- Published package source for `1.7.30` inspected: `better-auth`, `@better-auth/core`, `@better-auth/kysely-adapter` (driver detection, transactions), `@better-auth/memory-adapter`.
- Peer evidence: [PostgreSQL 18 + pg-boss + Drizzle qualification](p1-0-postgres.md) (A2/A4) and the [MVP specification](mvp-spec.md) §10.2 spike list.

## Remaining limits

- Android 12 device-level validation (WebView login session, Secure cookie over Tailscale Serve, pen interaction) **[U]** — protocol-only here.
- Email sending integration (`sendResetPassword` hook), TLS termination behavior of `Secure` cookies, multi-instance rate limiting with `storage: "database"` — documented, not exercised.
- `1.8.0-beta` line and newer features not evaluated; stay pinned on `1.7.30` until the stable line advances.
- Duplicate-sign-up `422` and rate-limit `429` were verified from source/live; combined brute-force mitigation (rate limit + lockout) beyond the defaults was not stress-tested.
- Licensing/redistribution of the ONYX SDK is unrelated to this document and remains per the P0 report.

## LEMMA application hardening (PR #3 stabilization)

The tables above qualify the pinned library, not the set of endpoints LEMMA chooses to expose. The application keeps the Better Auth admin plugin for its account schema only and assigns the application `admin` role no plugin permissions. Its `/api/auth/*` HTTP allow-list is limited to session lookup, password sign-in, sign-out and authenticated self-service password change. Sign-up, password-reset routes, user deletion, impersonation, user listing, bans and administrative password/session operations are not exposed through Better Auth's raw HTTP handler. LEMMA provisions, disables and resets accounts through its own authorization layer.

The exact pinned `1.7.30` `setUserPassword` implementation updates the credential but does not revoke sessions. LEMMA's reset path therefore requires the acting administrator's current password and transactionally updates the target credential, deletes target sessions and records an audit event. Disable similarly updates the banned state and deletes sessions in one transaction. PostgreSQL rejects application-role user deletion, while a restrictive ownership FK prevents deleting an identity with historical runs. Export and full learner-account deletion are not implemented in P1.0; reachable delete routes are blocked and MVP-002 remains open.

Mutating allowlisted Better Auth endpoints and LEMMA API routes require a trusted `Origin` at the Hono boundary; Better Auth also retains its own origin/CSRF checks. Session cookies remain host-only, `HttpOnly`, `SameSite=Lax`, and secure when the configured public auth URL is HTTPS. Production sign-in is limited to 10 attempts per minute per observed client address, and administrator password confirmation to 5 attempts per minute through Better Auth's handler. Per-client attribution behind a proxy is valid only when explicitly configured trusted proxy addresses are supplied and the proxy replaces forwarded headers. This deployment policy does not provide privacy from an infrastructure administrator who controls the host or database.

The application-level behavior is tested separately against the real PostgreSQL integration fixture; do not treat the preceding 133 library qualification checks as proof of the LEMMA route policy.
