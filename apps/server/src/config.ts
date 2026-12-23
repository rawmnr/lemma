import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { z } from "zod";
import { REFLECTION_MIN_SOURCE_CONTEXT_BYTES } from "@lemma/contracts";
import type { ReflectionPolicyConfig } from "./reflection/reflection-policy.js";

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
  LEMMA_TRUSTED_PROXIES: z.string().default(""),
  LEMMA_SECRET_KEY: z.string().optional(),
  LEMMA_SECRET_KEY_FILE: z.string().optional(),
  LEMMA_SECRET_KEY_ID: z.string().default("primary"),
  LEMMA_PI_DURABLE_DIR: z.string().min(1).default("./data/agent-runs"),
  LEMMA_PI_SQLITE_RETENTION_HOURS: z.coerce
    .number()
    .int()
    .positive()
    .max(720)
    .default(24),
  LEMMA_WORKER_INTERACTIVE_CONCURRENCY: z.coerce
    .number()
    .int()
    .positive()
    .max(8)
    .default(3),
  LEMMA_WORKER_BACKGROUND_CONCURRENCY: z.coerce
    .number()
    .int()
    .positive()
    .max(8)
    .default(1),
  LEMMA_MAX_RUN_SECONDS: z.coerce.number().int().positive().default(900),
  /** Per-owner admission budget: active runs (queued/running/cancellation_requested). */
  LEMMA_MAX_ACTIVE_RUNS_PER_OWNER: z.coerce
    .number()
    .int()
    .min(1)
    .max(50)
    .default(2),
  /** Maximum instance-wide run jobs: queued, active, or scheduled for retry. */
  LEMMA_MAX_GLOBAL_QUEUED_RUNS: z.coerce
    .number()
    .int()
    .min(1)
    .max(10_000)
    .default(100),
  /** Per-owner submissions in a rolling one-minute window. */
  LEMMA_MAX_RUN_SUBMISSIONS_PER_MINUTE: z.coerce
    .number()
    .int()
    .min(1)
    .max(120)
    .default(10),
  /** How often the periodic run reconciler pass runs (bounded per pass). */
  LEMMA_RUN_RECONCILE_INTERVAL_SECONDS: z.coerce
    .number()
    .int()
    .min(5)
    .max(3600)
    .default(30),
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
  /** Speech-to-text upload cap; raw audio is never persisted. */
  LEMMA_STT_MAX_AUDIO_BYTES: z.coerce
    .number()
    .int()
    .min(1_024)
    .max(104_857_600)
    .default(12_582_912),
  /** Maximum accepted dictation length; longer recordings are rejected. */
  LEMMA_STT_MAX_DURATION_SECONDS: z.coerce
    .number()
    .int()
    .min(5)
    .max(3_600)
    .default(120),
  /**
   * P2.0-D4 reflection policy (deterministic server-side defaults; no
   * LLM-based trigger classification). New committed interactions that
   * trigger an automatic reflection.
   */
  LEMMA_REFLECTION_TRIGGER_INTERACTIONS: z.coerce
    .number()
    .int()
    .min(1)
    .max(8)
    .default(3),
  /** Inactivity trigger: pending committed interactions needed … */
  LEMMA_REFLECTION_INACTIVITY_MIN_INTERACTIONS: z.coerce
    .number()
    .int()
    .min(1)
    .max(8)
    .default(2),
  /** … after at least this many seconds of inactivity. */
  LEMMA_REFLECTION_INACTIVITY_SECONDS: z.coerce
    .number()
    .int()
    .min(60)
    .max(86_400)
    .default(600),
  /** Maximum source interactions admitted into one reflection batch. */
  LEMMA_REFLECTION_MAX_BATCH_SOURCES: z.coerce
    .number()
    .int()
    .min(1)
    .max(8)
    .default(8),
  /** Minimum cooldown in seconds between automatic reflections of one learner. */
  LEMMA_REFLECTION_COOLDOWN_SECONDS: z.coerce
    .number()
    .int()
    .min(0)
    .max(86_400)
    .default(900),
  /** Maximum automatic reflections per rolling 24 hours per learner. */
  LEMMA_REFLECTION_DAILY_CAP: z.coerce
    .number()
    .int()
    .min(0)
    .max(100)
    .default(4),
  /**
   * Maximum bytes of injected source context per reflection. The floor is the
   * minimum supported budget (P2.0-D4 review R5): at that budget the
   * eight-entry envelope skeleton still fits, so the exact UTF-8 byte
   * ceiling is always representable for a maximum-size batch.
   */
  LEMMA_REFLECTION_MAX_SOURCE_CONTEXT_BYTES: z.coerce
    .number()
    .int()
    .min(REFLECTION_MIN_SOURCE_CONTEXT_BYTES)
    .max(65_536)
    .default(24 * 1024),
  /** Maximum explicit retries of one failed reflection batch. */
  LEMMA_REFLECTION_MAX_RETRIES: z.coerce
    .number()
    .int()
    .min(0)
    .max(10)
    .default(2),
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
  trustedProxies: string[];
  secretKey: string | null;
  secretKeyFile: string | null;
  secretKeyId: string;
  maxRunSeconds: number;
  maxActiveRunsPerOwner: number;
  maxGlobalQueuedRuns: number;
  maxRunSubmissionsPerMinute: number;
  runReconcileIntervalSeconds: number;
  diagnosticTimeoutMs: number;
  diagnosticMaxOutputTokens: number;
  piDurableDir: string;
  piSqliteRetentionHours: number;
  workerInteractiveConcurrency: number;
  workerBackgroundConcurrency: number;
  sttMaxAudioBytes: number;
  sttMaxDurationSeconds: number;
  /** P2.0-D4 deterministic reflection policy (server-side defaults). */
  reflection: ReflectionPolicyConfig;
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
    LEMMA_PI_DURABLE_DIR: readConfigValue(source, "LEMMA_PI_DURABLE_DIR"),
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
    e.LEMMA_WORKER_INTERACTIVE_CONCURRENCY +
      e.LEMMA_WORKER_BACKGROUND_CONCURRENCY >
    8
  ) {
    throw new ConfigError(
      "LEMMA_WORKER_INTERACTIVE_CONCURRENCY and LEMMA_WORKER_BACKGROUND_CONCURRENCY must total at most 8.",
    );
  }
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
  const trustedProxies = e.LEMMA_TRUSTED_PROXIES.split(",")
    .map((proxy) => proxy.trim())
    .filter(Boolean);
  for (const proxy of trustedProxies) {
    const [address, prefix, ...extra] = proxy.split("/");
    const ipVersion = address ? isIP(address) : 0;
    const validPrefix =
      prefix === undefined ||
      (/^\d+$/.test(prefix) &&
        Number(prefix) <= (ipVersion === 4 ? 32 : ipVersion === 6 ? 128 : 0));
    if (!ipVersion || !validPrefix || extra.length > 0) {
      throw new ConfigError(
        "LEMMA_TRUSTED_PROXIES must contain comma-separated IP addresses or CIDR ranges.",
      );
    }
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
    trustedProxies,
    secretKey: e.LEMMA_SECRET_KEY ?? null,
    secretKeyFile: e.LEMMA_SECRET_KEY_FILE ?? null,
    secretKeyId: e.LEMMA_SECRET_KEY_ID,
    maxRunSeconds: e.LEMMA_MAX_RUN_SECONDS,
    maxActiveRunsPerOwner: e.LEMMA_MAX_ACTIVE_RUNS_PER_OWNER,
    maxGlobalQueuedRuns: e.LEMMA_MAX_GLOBAL_QUEUED_RUNS,
    maxRunSubmissionsPerMinute: e.LEMMA_MAX_RUN_SUBMISSIONS_PER_MINUTE,
    runReconcileIntervalSeconds: e.LEMMA_RUN_RECONCILE_INTERVAL_SECONDS,
    diagnosticTimeoutMs: e.LEMMA_DIAGNOSTIC_TIMEOUT_MS,
    diagnosticMaxOutputTokens: e.LEMMA_DIAGNOSTIC_MAX_OUTPUT_TOKENS,
    piDurableDir: e.LEMMA_PI_DURABLE_DIR,
    piSqliteRetentionHours: e.LEMMA_PI_SQLITE_RETENTION_HOURS,
    workerInteractiveConcurrency: e.LEMMA_WORKER_INTERACTIVE_CONCURRENCY,
    workerBackgroundConcurrency: e.LEMMA_WORKER_BACKGROUND_CONCURRENCY,
    sttMaxAudioBytes: e.LEMMA_STT_MAX_AUDIO_BYTES,
    sttMaxDurationSeconds: e.LEMMA_STT_MAX_DURATION_SECONDS,
    reflection: {
      triggerInteractions: e.LEMMA_REFLECTION_TRIGGER_INTERACTIONS,
      inactivityMinInteractions: e.LEMMA_REFLECTION_INACTIVITY_MIN_INTERACTIONS,
      inactivitySeconds: e.LEMMA_REFLECTION_INACTIVITY_SECONDS,
      maxBatchSources: e.LEMMA_REFLECTION_MAX_BATCH_SOURCES,
      cooldownSeconds: e.LEMMA_REFLECTION_COOLDOWN_SECONDS,
      dailyCap: e.LEMMA_REFLECTION_DAILY_CAP,
      maxSourceContextBytes: e.LEMMA_REFLECTION_MAX_SOURCE_CONTEXT_BYTES,
      maxRetriesPerBatch: e.LEMMA_REFLECTION_MAX_RETRIES,
    },
  };
}
