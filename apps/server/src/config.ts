import { readFileSync } from "node:fs";
import { z } from "zod";

const envSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z
    .string()
    .min(1, "DATABASE_URL is required (runtime app role)"),
  DATABASE_MIGRATOR_URL: z.string().optional(),
  DATABASE_PGBOSS_URL: z.string().optional(),
  BETTER_AUTH_SECRET: z
    .string()
    .min(32, "BETTER_AUTH_SECRET is required (>= 32 chars, high entropy)"),
  BETTER_AUTH_URL: z.string().url().default("http://localhost:3000"),
  LEMMA_TRUSTED_ORIGINS: z.string().default(""),
  LEMMA_SECRET_KEY: z.string().optional(),
  LEMMA_SECRET_KEY_FILE: z.string().optional(),
  LEMMA_SECRET_KEY_ID: z.string().default("primary"),
  LEMMA_MAX_RUN_SECONDS: z.coerce.number().int().positive().default(900),
  LEMMA_DIAGNOSTIC_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(1000)
    .max(120_000)
    .default(30_000),
  LEMMA_DIAGNOSTIC_MAX_OUTPUT_TOKENS: z.coerce
    .number()
    .int()
    .min(16)
    .max(4096)
    .default(512),
});

export interface AppConfig {
  env: "development" | "test" | "production";
  port: number;
  databaseUrl: string;
  databaseMigratorUrl: string | null;
  databasePgbossUrl: string | null;
  authSecret: string;
  baseUrl: string;
  trustedOrigins: string[];
  /** base64-encoded 32-byte AES-256-GCM master key; null = encryption unavailable */
  secretKey: string | null;
  secretKeyFile: string | null;
  secretKeyId: string;
  maxRunSeconds: number;
  diagnosticTimeoutMs: number;
  diagnosticMaxOutputTokens: number;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}
export function readConfigValue(
  source: NodeJS.ProcessEnv,
  name: string,
): string | undefined {
  const value = source[name];
  const file = source[`${name}_FILE`];
  if (value !== undefined && file !== undefined) {
    throw new ConfigError(`${name} and ${name}_FILE cannot both be set.`);
  }
  if (file === undefined) return value;
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    throw new ConfigError(`${name}_FILE could not be read.`);
  }
}

function resolveFileValues(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...source,
    DATABASE_URL: readConfigValue(source, "DATABASE_URL"),
    DATABASE_MIGRATOR_URL: readConfigValue(source, "DATABASE_MIGRATOR_URL"),
    DATABASE_PGBOSS_URL: readConfigValue(source, "DATABASE_PGBOSS_URL"),
    BETTER_AUTH_SECRET: readConfigValue(source, "BETTER_AUTH_SECRET"),
  };
}

export function loadConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(resolveFileValues(source));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ConfigError(
      issue
        ? `${issue.path.join(".")}: ${issue.message}`
        : "invalid configuration",
    );
  }
  const e = parsed.data;
  if (
    e.LEMMA_SECRET_KEY !== undefined &&
    e.LEMMA_SECRET_KEY_FILE !== undefined
  ) {
    throw new ConfigError(
      "LEMMA_SECRET_KEY and LEMMA_SECRET_KEY_FILE cannot both be set.",
    );
  }
  if (
    e.NODE_ENV === "production" &&
    !e.LEMMA_SECRET_KEY &&
    !e.LEMMA_SECRET_KEY_FILE
  ) {
    throw new ConfigError(
      "LEMMA_SECRET_KEY_FILE is required in production for provider credential encryption.",
    );
  }
  const baseOrigin = new URL(e.BETTER_AUTH_URL).origin;
  const extra = e.LEMMA_TRUSTED_ORIGINS.split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => new URL(s).origin);
  // Dev convenience: when the web dev server (Vite on :5173) proxies /api
  // to this server, browser requests keep Origin http://localhost:5173.
  // Origin/CSRF checks stay enabled; these origins are explicitly trusted.
  // Production deployments must configure LEMMA_TRUSTED_ORIGINS instead.
  const devOrigins =
    e.NODE_ENV === "production"
      ? []
      : ["http://localhost:5173", "http://127.0.0.1:5173"];
  const trustedOrigins = [...new Set([baseOrigin, ...extra, ...devOrigins])];
  return {
    env: e.NODE_ENV,
    port: e.PORT,
    databaseUrl: e.DATABASE_URL,
    databaseMigratorUrl: e.DATABASE_MIGRATOR_URL ?? null,
    databasePgbossUrl: e.DATABASE_PGBOSS_URL ?? null,
    authSecret: e.BETTER_AUTH_SECRET,
    baseUrl: e.BETTER_AUTH_URL,
    trustedOrigins,
    secretKey: e.LEMMA_SECRET_KEY ?? null,
    secretKeyFile: e.LEMMA_SECRET_KEY_FILE ?? null,
    secretKeyId: e.LEMMA_SECRET_KEY_ID,
    maxRunSeconds: e.LEMMA_MAX_RUN_SECONDS,
    diagnosticTimeoutMs: e.LEMMA_DIAGNOSTIC_TIMEOUT_MS,
    diagnosticMaxOutputTokens: e.LEMMA_DIAGNOSTIC_MAX_OUTPUT_TOKENS,
  };
}
