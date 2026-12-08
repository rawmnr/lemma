import { betterAuth } from "better-auth";
import { admin } from "better-auth/plugins";
import { defaultAc, userAc } from "better-auth/plugins/admin/access";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import * as authSchema from "../db/auth-schema.js";
import type { AppDb } from "../db/pool.js";
import type { AppConfig } from "../config.js";

/**
 * Better Auth on Hono with DB-backed sessions (immediate revocation) and no
 * public sign-up: accounts are provisioned by the admin CLI / admin API only
 * (see src/cli/admin-cli.ts). Email reset is intentionally disabled (no SMTP
 * transport in P1); the supported recovery path is the admin reset-password
 * endpoint/CLI. Per docs/p1-0-auth.md: `npx auth create-admin` is the
 * alternative first-admin bootstrap when the CLI config file is present.
 */
export function createAuth(db: AppDb, cfg: AppConfig) {
  const useSecureCookies = new URL(cfg.baseUrl).protocol === "https:";
  return betterAuth({
    appName: "lemma",
    secret: cfg.authSecret,
    baseURL: cfg.baseUrl,
    database: drizzleAdapter(db, { provider: "pg", schema: authSchema }),
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
    },
    advanced: {
      useSecureCookies,
      defaultCookieAttributes: {
        httpOnly: true,
        sameSite: "lax",
        secure: useSecureCookies,
      },
      ipAddress: { trustedProxies: cfg.trustedProxies },
    },
    trustedOrigins: cfg.trustedOrigins,
    rateLimit: {
      customRules: {
        // Multiple learners often share a Tailscale or reverse-proxy address.
        // Keep brute-force resistance without locking out a household or class.
        "/sign-in/email": { window: 60, max: 10 },
        "/verify-password": { window: 60, max: 5 },
      },
    },
    plugins: [
      admin({
        defaultRole: "learner",
        adminRoles: ["admin"],
        roles: {
          learner: userAc,
          // Privileged changes go through LEMMA's audited administration API.
          admin: defaultAc.newRole({}),
        },
      }),
    ],
  });
}

/** The concrete auth instance type, including the admin plugin's API surface. */
export type Auth = ReturnType<typeof createAuth>;
