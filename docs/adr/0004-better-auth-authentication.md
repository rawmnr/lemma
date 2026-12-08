# ADR 0004: Better Auth for local accounts

- **Status:** Accepted for P1.0
- **Date:** 2026-12-07

## Context

P1.0 needs local administrator and learner accounts, revocable persistent sessions, administrative account provisioning, and a same-origin web client. PostgreSQL is the authoritative server database. Authentication must not grant an administrator ordinary access to private learner content. Android authentication compatibility must be assessed without claiming an unperformed physical-device test.

## Decision

Use Better Auth with its Hono integration and the generated Drizzle/PostgreSQL schema. Configure it with the PostgreSQL-backed Drizzle adapter and pass the generated schema explicitly. Keep the application session database-backed; do not enable stateless cookie-session caching because its revocation behavior can be stale. Disable public registration. Provision accounts through authenticated administrative operations and the documented one-time bootstrap command, not a permanent public bootstrap route.

Use same-origin `HttpOnly`, `SameSite=Lax` session cookies and `Secure` on HTTPS. Retain origin and CSRF checks. Configure trusted proxies explicitly before relying on forwarded client IPs for authentication rate limits. Account disable and password-reset flows must explicitly revoke existing sessions; password reset alone does not do so. The application role/workspace authorization layer remains authoritative for learner-owned records and content.

Android 12 system-browser/WebView cookie compatibility is assessed at protocol/documentation level only. Physical WebView and device authentication are not qualified. Native Android sign-in requires a separately reviewed token or PKCE flow; it is not part of this P1.0 web authentication decision.

## P1.0 stabilization security contract

The Better Auth admin plugin is retained for its account schema and role metadata, but the `admin` role has no plugin permissions. LEMMA exposes only session lookup, email/password sign-in, sign-out and authenticated self-service password change from the `/api/auth/*` HTTP surface. Account listing, provisioning, disable and reset use LEMMA's domain API; no routine impersonation or direct Better Auth user-delete/reset endpoint is exposed.

The pinned Better Auth `1.7.30` `setUserPassword` operation updates the credential but does not revoke sessions. LEMMA's administrative reset therefore re-authenticates the acting administrator, updates the password and removes the target's database sessions in one PostgreSQL transaction; account disable and session revocation are likewise atomic. Both operations append an audit record. The runtime role cannot delete auth users. `agent_runs.owner_id` references `public.user(id)` with `ON DELETE RESTRICT`, retaining historical ownership.

P1.0 does not implement learner-data export or complete account deletion. All reachable Better Auth and LEMMA deletion routes are blocked; the runtime database role lacks `DELETE` on `public.user`. This remains an explicit MVP-002 requirement, tracked in the roadmap. A host/infrastructure administrator with database, filesystem or process control can inspect learner data and application memory; LEMMA does not promise privacy from the instance owner.

Authentication uses `HttpOnly; SameSite=Lax` host-only cookies and `Secure` on HTTPS. Production sign-in is limited to 10 attempts per minute per observed client address; administrator password confirmation is limited to 5 per minute. Forwarded IPs are trusted only from explicitly configured reverse-proxy addresses, and that proxy must replace client-supplied forwarding headers. Hono requires a trusted `Origin` for state-changing requests, including the allowlisted Better Auth POST routes. Keep the application port loopback-bound unless a documented network boundary is provided.

## Evidence

`docs/p1-0-auth.md` records 133/133 deterministic checks, including Better Auth 1.7.30 + Hono 4.13.23 + Drizzle 0.45.4 on a live PostgreSQL 18.6 instance. The Drizzle adapter requires its `schema` option. The report also documents the `Origin: null` rejection, rate-limit/proxy requirements, and session revocation behavior. This qualifies the library seam, not the LEMMA application implementation or a physical Android device.

## Consequences

- Better Auth owns password hashing, session token issuance, cookie signing and the supported authentication routes; LEMMA owns account policy, role/workspace checks, bootstrap, audit and data isolation.
- Session revocation remains tied to the database. A database outage must fail closed for protected requests.
- No email delivery is assumed. The administrative reset flow must be secured, audited and followed by session revocation.
- The exact Better Auth 1.7.30 package family is excluded from the workspace's 24-hour minimum release age because it is the tested stable security-fix pin; all other resolution retains the age policy. The exclusion is exact-version scoped and visible in `pnpm-workspace.yaml`.
- No Android device validation or public identity provider is implied.

## Verification

Re-run the application authentication integration tests against PostgreSQL 18.6, including disabled-account and revoked-session requests, CSRF/origin rejection, proxy-aware rate limits, and learner ownership checks. Keep the independent 133-check qualification report as library-level evidence. A future native Android flow requires a separate protocol and device qualification before production use.
