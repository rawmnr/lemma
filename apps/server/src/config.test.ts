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
