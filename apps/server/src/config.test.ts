import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "./config.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

describe("loadConfig run lifecycle settings", () => {
  const base = {
    DATABASE_URL: "postgres://app@db/lemma",
    BETTER_AUTH_SECRET: "x".repeat(32),
  };

  it("defaults the admission budgets and reconcile interval", () => {
    const config = loadConfig(base);
    expect(config.maxActiveRunsPerOwner).toBe(2);
    expect(config.maxGlobalQueuedRuns).toBe(100);
    expect(config.maxRunSubmissionsPerMinute).toBe(10);
    expect(config.runReconcileIntervalSeconds).toBe(30);
  });

  it("accepts explicit admission budgets and reconcile interval values", () => {
    const config = loadConfig({
      ...base,
      LEMMA_MAX_ACTIVE_RUNS_PER_OWNER: "7",
      LEMMA_MAX_GLOBAL_QUEUED_RUNS: "250",
      LEMMA_MAX_RUN_SUBMISSIONS_PER_MINUTE: "12",
      LEMMA_RUN_RECONCILE_INTERVAL_SECONDS: "60",
    });
    expect(config.maxActiveRunsPerOwner).toBe(7);
    expect(config.maxGlobalQueuedRuns).toBe(250);
    expect(config.maxRunSubmissionsPerMinute).toBe(12);
    expect(config.runReconcileIntervalSeconds).toBe(60);
  });

  it("rejects out-of-range or non-integer budget values", () => {
    expect(() =>
      loadConfig({ ...base, LEMMA_MAX_ACTIVE_RUNS_PER_OWNER: "0" }),
    ).toThrow(/LEMMA_MAX_ACTIVE_RUNS_PER_OWNER/);
    expect(() =>
      loadConfig({ ...base, LEMMA_MAX_ACTIVE_RUNS_PER_OWNER: "51" }),
    ).toThrow(/LEMMA_MAX_ACTIVE_RUNS_PER_OWNER/);
    expect(() =>
      loadConfig({ ...base, LEMMA_MAX_ACTIVE_RUNS_PER_OWNER: "2.5" }),
    ).toThrow(/LEMMA_MAX_ACTIVE_RUNS_PER_OWNER/);
    expect(() =>
      loadConfig({ ...base, LEMMA_MAX_GLOBAL_QUEUED_RUNS: "0" }),
    ).toThrow(/LEMMA_MAX_GLOBAL_QUEUED_RUNS/);
    expect(() =>
      loadConfig({ ...base, LEMMA_MAX_GLOBAL_QUEUED_RUNS: "10001" }),
    ).toThrow(/LEMMA_MAX_GLOBAL_QUEUED_RUNS/);
    expect(() =>
      loadConfig({ ...base, LEMMA_MAX_RUN_SUBMISSIONS_PER_MINUTE: "0" }),
    ).toThrow(/LEMMA_MAX_RUN_SUBMISSIONS_PER_MINUTE/);
    expect(() =>
      loadConfig({ ...base, LEMMA_MAX_RUN_SUBMISSIONS_PER_MINUTE: "121" }),
    ).toThrow(/LEMMA_MAX_RUN_SUBMISSIONS_PER_MINUTE/);
  });

  it("rejects out-of-range reconcile intervals", () => {
    expect(() =>
      loadConfig({ ...base, LEMMA_RUN_RECONCILE_INTERVAL_SECONDS: "4" }),
    ).toThrow(/LEMMA_RUN_RECONCILE_INTERVAL_SECONDS/);
    expect(() =>
      loadConfig({ ...base, LEMMA_RUN_RECONCILE_INTERVAL_SECONDS: "99999" }),
    ).toThrow(/LEMMA_RUN_RECONCILE_INTERVAL_SECONDS/);
  });

  it("bounds worker concurrency and SQLite retention", () => {
    const defaults = loadConfig(base);
    expect(defaults.workerInteractiveConcurrency).toBe(3);
    expect(defaults.workerBackgroundConcurrency).toBe(1);
    expect(defaults.piSqliteRetentionHours).toBe(24);

    const maximum = loadConfig({
      ...base,
      LEMMA_WORKER_INTERACTIVE_CONCURRENCY: "7",
      LEMMA_WORKER_BACKGROUND_CONCURRENCY: "1",
      LEMMA_PI_SQLITE_RETENTION_HOURS: "720",
    });
    expect(maximum.workerInteractiveConcurrency).toBe(7);
    expect(maximum.piSqliteRetentionHours).toBe(720);

    expect(() =>
      loadConfig({
        ...base,
        LEMMA_WORKER_INTERACTIVE_CONCURRENCY: "8",
        LEMMA_WORKER_BACKGROUND_CONCURRENCY: "1",
      }),
    ).toThrow(/must total at most 8/);
    expect(() =>
      loadConfig({
        ...base,
        LEMMA_WORKER_INTERACTIVE_CONCURRENCY: "0",
      }),
    ).toThrow(/LEMMA_WORKER_INTERACTIVE_CONCURRENCY/);
    expect(() =>
      loadConfig({ ...base, LEMMA_PI_SQLITE_RETENTION_HOURS: "721" }),
    ).toThrow(/LEMMA_PI_SQLITE_RETENTION_HOURS/);
  });
});

describe("trusted proxy configuration", () => {
  const base = {
    DATABASE_URL: "postgres://app@db/lemma",
    BETTER_AUTH_SECRET: "x".repeat(32),
  };

  it("defaults to trusting no forwarded client IPs", () => {
    expect(loadConfig(base).trustedProxies).toEqual([]);
  });

  it("accepts explicit proxy IPs and CIDR ranges", () => {
    expect(
      loadConfig({
        ...base,
        LEMMA_TRUSTED_PROXIES: "127.0.0.1, 2001:db8::/32",
      }).trustedProxies,
    ).toEqual(["127.0.0.1", "2001:db8::/32"]);
  });

  it("rejects malformed proxy ranges", () => {
    expect(() =>
      loadConfig({ ...base, LEMMA_TRUSTED_PROXIES: "127.0.0.1/33" }),
    ).toThrow(/LEMMA_TRUSTED_PROXIES/);
    expect(() =>
      loadConfig({ ...base, LEMMA_TRUSTED_PROXIES: "proxy.local" }),
    ).toThrow(/LEMMA_TRUSTED_PROXIES/);
  });
});

describe("loadConfig secret files", () => {
  it("loads required database and authentication secrets from mounted files", () => {
    const dir = mkdtempSync(join(tmpdir(), "lemma-config-"));
    tempDirs.push(dir);
    const databasePath = join(dir, "database-url");
    const authPath = join(dir, "auth-secret");
    const keyPath = join(dir, "provider-master-key");
    writeFileSync(databasePath, "postgres://lemma_app:secret@postgres/lemma\n");
    writeFileSync(authPath, `${"x".repeat(32)}\n`);
    writeFileSync(keyPath, `${Buffer.alloc(32).toString("base64")}\n`);

    const config = loadConfig({
      DATABASE_URL_FILE: databasePath,
      BETTER_AUTH_SECRET_FILE: authPath,
      BETTER_AUTH_URL: "https://lemma.example.test",
      LEMMA_SECRET_KEY_FILE: keyPath,
      NODE_ENV: "production",
    });

    expect(config.databaseUrl).toBe(
      "postgres://lemma_app:secret@postgres/lemma",
    );
    expect(config.authSecret).toBe("x".repeat(32));
  });

  it("rejects ambiguous direct and file credentials without echoing either value", () => {
    const secret = "never-log-this-secret";
    try {
      loadConfig({
        DATABASE_URL: "postgres://app:secret@db/lemma",
        DATABASE_URL_FILE: "unused-path",
        BETTER_AUTH_SECRET: secret.repeat(2),
      });
      throw new Error("expected configuration error");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as Error).message).not.toContain(secret);
    }
  });

  it("rejects simultaneous direct and file master keys", () => {
    expect(() =>
      loadConfig({
        DATABASE_URL: "postgres://app@db/lemma",
        BETTER_AUTH_SECRET: "x".repeat(32),
        LEMMA_SECRET_KEY: Buffer.alloc(32).toString("base64"),
        LEMMA_SECRET_KEY_FILE: "key-file",
      }),
    ).toThrow(/cannot both be set/);
  });
});
