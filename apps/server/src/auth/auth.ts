import { betterAuth } from "better-auth";
import { admin } from "better-auth/plugins";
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
  return betterAuth({
    appName: "lemma",
    secret: cfg.authSecret,
    baseURL: cfg.baseUrl,
    database: drizzleAdapter(db, { provider: "pg", schema: authSchema }),
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
    },
    trustedOrigins: cfg.trustedOrigins,
    plugins: [admin({ defaultRole: "learner" })],
  });
}

/** The concrete auth instance type, including the admin plugin's API surface. */
export type Auth = ReturnType<typeof createAuth>;
