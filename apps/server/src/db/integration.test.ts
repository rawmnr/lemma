import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, createPool } from "./pool.js";
import { provisionAccount } from "../auth/provisioning.js";
import { Client } from "pg";

/**
 * Real-PostgreSQL integration tests for the critical tenant/session/run
 * invariants. Gated: run only when TEST_DATABASE_URL (a superuser URL) is
 * set. Creates a throwaway database + isolated roles with random names and
 * applies the ACTUAL migration files (with role names substituted); nothing
 * shared is touched and cleanup is best-effort.
 */
const MIGRATIONS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "migrations",
);

const superUrl = process.env["TEST_DATABASE_URL"];

function connString(
  url: URL,
  database: string,
  user?: string,
  password?: string,
): string {
  const u = new URL(url.toString());
  u.pathname = `/${database}`;
  if (user !== undefined) u.username = encodeURIComponent(user);
  if (password !== undefined) u.password = encodeURIComponent(password);
  return u.toString();
}

describe.skipIf(!superUrl)("P1.0 platform invariants on PostgreSQL", () => {
  const suffix = randomUUID().slice(0, 8);
  const dbName = `lemma_p1srv_${suffix}`;
  const roles = {
    migrator: `lemma_p1srv_migrator_${suffix}`,
    app: `lemma_p1srv_app_${suffix}`,
    pgboss: `lemma_p1srv_pgboss_${suffix}`,
  };
  const passwords = {
    migrator: randomBytes(16).toString("hex"),
    app: randomBytes(16).toString("hex"),
    pgboss: randomBytes(16).toString("hex"),
  };

  let superClient: Client;
  let appClient: Client | null = null;
  let ownerClient: Client | null = null;

  /** Runs one statement as the app role, returning its rows. */
  const asApp = async (
    text: string,
    gucs: Record<string, string> = {},
  ): Promise<unknown[]> => {
    await appClient!.query("BEGIN");
    for (const [key, value] of Object.entries(gucs)) {
      await appClient!.query(`SELECT set_config('${key}', $1, true)`, [value]);
    }
    try {
      const result = await appClient!.query(text);
      return result.rows;
    } finally {
      await appClient!.query("COMMIT").catch(() => undefined);
    }
  };

  /** Runs one statement as the app role, returning the full query result. */
  const asAppResult = async (
    text: string,
    gucs: Record<string, string> = {},
  ) => {
    await appClient!.query("BEGIN");
    for (const [key, value] of Object.entries(gucs)) {
      await appClient!.query(`SELECT set_config('${key}', $1, true)`, [value]);
    }
    try {
      return await appClient!.query(text);
    } finally {
      await appClient!.query("COMMIT").catch(() => undefined);
    }
  };

  beforeAll(async () => {
    superClient = new Client({ connectionString: superUrl });
    await superClient.connect();
    const parsed = new URL(superUrl!);

    await superClient.query(`CREATE DATABASE ${dbName}`);
    const migratorUrl = connString(
      parsed,
      dbName,
      roles.migrator,
      passwords.migrator,
    );
    const appUrl = connString(parsed, dbName, roles.app, passwords.app);

    await superClient.query(
      `CREATE ROLE ${roles.migrator} LOGIN PASSWORD '${passwords.migrator}'`,
    );
    await superClient.query(
      `CREATE ROLE ${roles.app} LOGIN PASSWORD '${passwords.app}'`,
    );
    await superClient.query(
      `CREATE ROLE ${roles.pgboss} LOGIN PASSWORD '${passwords.pgboss}'`,
    );
    await superClient.query(
      `GRANT CREATE ON DATABASE ${dbName} TO ${roles.migrator}`,
    );
    await superClient.query(
      `GRANT CONNECT ON DATABASE ${dbName} TO ${roles.migrator}`,
    );
    await superClient.query(
      `GRANT CONNECT ON DATABASE ${dbName} TO ${roles.app}`,
    );
    await superClient.query(
      `GRANT CONNECT ON DATABASE ${dbName} TO ${roles.pgboss}`,
    );
    await superClient.query(
      `GRANT CREATE ON DATABASE ${dbName} TO ${roles.pgboss}`,
    );
    // Per-database grants must be issued against the target database itself
    // (the public schema ACL is database-local; PG 15+ has no PUBLIC CREATE).
    const adminDb = new Client({
      connectionString: connString(parsed, dbName),
    });
    await adminDb.connect();
    await adminDb.query(
      `GRANT USAGE, CREATE ON SCHEMA public TO ${roles.migrator}`,
    );
    await adminDb.end();

    const substitute = (sql: string) =>
      sql
        .replaceAll("lemma_migrator", roles.migrator)
        .replaceAll("lemma_app", roles.app)
        .replaceAll("lemma_pgboss", roles.pgboss);
    const apply = async (file: string) => {
      const sql = substitute(readFileSync(join(MIGRATIONS_DIR, file), "utf8"));
      const migrator = new Client({ connectionString: migratorUrl });
      await migrator.connect();
      try {
        await migrator.query(sql);
      } finally {
        await migrator.end();
      }
    };
    await apply("0001_platform.sql");
    await apply("0002_auth.sql");
    // Idempotency: plain re-run must not fail.
    await apply("0001_platform.sql");

    appClient = new Client({ connectionString: appUrl });
    await appClient.connect();
    ownerClient = new Client({ connectionString: migratorUrl });
    await ownerClient.connect();
    // Ensure the workers' GUC placeholders are settable.
    await appClient.query(`SELECT set_config('app.principal_id', '', true)`);
  }, 60_000);

  afterAll(async () => {
    try {
      await appClient?.end();
    } catch {
      /* best effort */
    }
    try {
      await ownerClient?.end();
    } catch {
      /* best effort */
    }
    try {
      await superClient.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await superClient.query(`DROP ROLE IF EXISTS ${roles.migrator}`);
      await superClient.query(`DROP ROLE IF EXISTS ${roles.app}`);
      await superClient.query(`DROP ROLE IF EXISTS ${roles.pgboss}`);
    } catch {
      /* best effort */
    } finally {
      await superClient.end().catch(() => undefined);
    }
  });

  it("denies everything by default (no principal)", async () => {
    const counts = await asApp("SELECT count(*)::int AS n FROM app.agent_runs");
    expect((counts[0] as { n: number }).n).toBe(0);
    await expect(
      asApp(`INSERT INTO app.agent_runs (id, owner_id, status, idempotency_key, request, run_type)
             VALUES ('${randomUUID()}', 'some-user', 'queued', '${randomUUID()}', '{}'::jsonb, 'diagnostic')`),
    ).rejects.toThrow(/row-level security/i);
  });

  it("isolates runs per owner and allows owner-only cancellation", async () => {
    const runId = randomUUID();
    const key = randomUUID();
    await asApp(
      `INSERT INTO app.agent_runs (id, owner_id, status, idempotency_key, request, run_type)
       VALUES ('${runId}', 'user-a', 'queued', '${key}', '{"idempotencyKey":"${key}"}'::jsonb, 'diagnostic')`,
      { "app.principal_id": "user-a" },
    );
    const asB = await asApp(`SELECT count(*)::int AS n FROM app.agent_runs`, {
      "app.principal_id": "user-b",
    });
    expect((asB[0] as { n: number }).n).toBe(0);
    const asA = await asApp(
      `SELECT status FROM app.agent_runs WHERE id = '${runId}'`,
      { "app.principal_id": "user-a" },
    );
    expect((asA[0] as { status: string }).status).toBe("queued");
    const cancelB = await asAppResult(
      `UPDATE app.agent_runs SET status = 'cancellation_requested' WHERE id = '${runId}' AND status IN ('queued','running')`,
      { "app.principal_id": "user-b" },
    );
    expect(cancelB.rowCount ?? 0).toBe(0);
    const cancelA = await asAppResult(
      `UPDATE app.agent_runs SET status = 'cancellation_requested' WHERE id = '${runId}' AND status IN ('queued','running')`,
      { "app.principal_id": "user-a" },
    );
    expect(cancelA.rowCount).toBe(1);
  });

  it("enforces per-owner idempotency keys with a unique constraint", async () => {
    const key = randomUUID();
    const insert = (owner: string) =>
      asApp(
        `INSERT INTO app.agent_runs (id, owner_id, status, idempotency_key, request, run_type)
         VALUES ('${randomUUID()}', '${owner}', 'queued', '${key}', '{}'::jsonb, 'diagnostic')`,
        { "app.principal_id": owner },
      );
    await insert("user-a");
    await expect(insert("user-a")).rejects.toThrow(/duplicate key/i);
    // Same key under a different owner is a different idempotency scope.
    await expect(insert("user-b")).resolves.not.toThrow();
  });

  it("reauthorizes the worker through the ownership directory", async () => {
    // The API writes the ownership row in the same transaction as the run;
    // simulate both writes the way runs-service does (run first, FK order).
    const runId = randomUUID();
    await asApp(
      `INSERT INTO app.agent_runs (id, owner_id, status, idempotency_key, request, run_type)
       VALUES ('${runId}', 'user-worker', 'queued', '${randomUUID()}', '{}'::jsonb, 'diagnostic')`,
      { "app.principal_id": "user-worker" },
    );
    await asApp(
      `INSERT INTO app.run_ownership (run_id, owner_id) VALUES ('${runId}', 'user-worker')`,
    );
    const bridge = await asApp(
      `SELECT owner_id FROM app.run_ownership WHERE run_id = '${runId}'`,
    );
    expect((bridge[0] as { owner_id: string }).owner_id).toBe("user-worker");
    const missing = await asApp(
      `SELECT owner_id FROM app.run_ownership WHERE run_id = '${randomUUID()}'`,
    );
    expect(missing.length).toBe(0);
    await asApp(`DELETE FROM app.agent_runs WHERE id = '${runId}'`, {
      "app.principal_id": "user-worker",
    });
    const cascaded = await asApp(
      `SELECT count(*)::int AS n FROM app.run_ownership WHERE run_id = '${runId}'`,
    );
    expect((cascaded[0] as { n: number }).n).toBe(0);
  });

  it("keeps usage events owner-isolated alongside their run", async () => {
    const runId = randomUUID();
    const key = randomUUID();
    await asApp(
      `INSERT INTO app.agent_runs (id, owner_id, status, idempotency_key, request, run_type)
       VALUES ('${runId}', 'usage-owner', 'succeeded', '${key}', '{}'::jsonb, 'diagnostic')`,
      { "app.principal_id": "usage-owner" },
    );
    await asApp(
      `INSERT INTO app.usage_events (run_id, owner_id, input_tokens, output_tokens)
       VALUES ('${runId}', 'usage-owner', 12, 8)`,
      { "app.principal_id": "usage-owner" },
    );
    await expect(
      asApp(
        `INSERT INTO app.usage_events (run_id, owner_id, input_tokens, output_tokens)
         VALUES ('${runId}', 'other-owner', 1, 1)`,
        { "app.principal_id": "other-owner" },
      ),
    ).rejects.toThrow(/foreign key constraint/i);
    await expect(
      asApp(
        `INSERT INTO app.run_ownership (run_id, owner_id) VALUES ('${runId}', 'other-owner')`,
      ),
    ).rejects.toThrow(/foreign key constraint/i);
    const foreign = await asApp(
      `SELECT count(*)::int AS n FROM app.usage_events`,
      { "app.principal_id": "someone-else" },
    );
    expect((foreign[0] as { n: number }).n).toBe(0);
  });

  it("applies FORCE RLS even to the table owner", async () => {
    const rows = await ownerClient!.query(
      "SELECT count(*)::int AS n FROM app.agent_runs",
    );
    expect(rows.rows[0].n).toBe(0);
    await expect(
      ownerClient!.query(
        `INSERT INTO app.agent_runs (id, owner_id, status, idempotency_key, request, run_type)
         VALUES ('${randomUUID()}', 'owner-role', 'queued', '${randomUUID()}', '{}'::jsonb, 'diagnostic')`,
      ),
    ).rejects.toThrow(/row-level security/i);
  });

  it("restricts instance configuration to the admin role", async () => {
    const asLearner = await asApp(
      `SELECT count(*)::int AS n FROM app.provider_connections`,
      { "app.principal_role": "learner" },
    );
    expect((asLearner[0] as { n: number }).n).toBe(0);
    await asApp(
      `INSERT INTO app.provider_connections (id, name, protocol, provider_id, base_url, allow_private_network, timeout_ms)
       VALUES ('${randomUUID()}', 'probe-provider', 'pi_native', 'openai', NULL, false, 30000)`,
      { "app.principal_role": "admin" },
    );
    const asAdmin = await asApp(
      `SELECT count(*)::int AS n FROM app.provider_connections`,
      { "app.principal_role": "admin" },
    );
    expect((asAdmin[0] as { n: number }).n).toBe(1);
  });

  it("supports the cooperative claim/run status transitions of the worker", async () => {
    const runId = randomUUID();
    const key = randomUUID();
    await asApp(
      `INSERT INTO app.agent_runs (id, owner_id, status, idempotency_key, request, run_type)
       VALUES ('${runId}', 'claim-owner', 'queued', '${key}', '{}'::jsonb, 'diagnostic')`,
      { "app.principal_id": "claim-owner" },
    );
    const claim = (from: string) =>
      asApp(
        `UPDATE app.agent_runs SET status = 'running', started_at = now()
         WHERE id = '${runId}' AND status IN (${from})
         RETURNING status`,
        { "app.principal_id": "claim-owner" },
      );
    const first = await claim("'queued','running'");
    expect((first[0] as { status: string }).status).toBe("running");
    // A queued-only claim no longer matches once the run is running.
    const queuedOnly = await claim("'queued'");
    expect(queuedOnly.length).toBe(0);
    // A run left running by a crashed worker can be reclaimed: the claim
    // predicate is 'queued','running' and the retry path relies on it.
    const retry = await claim("'queued','running'");
    expect((retry[0] as { status: string }).status).toBe("running");
    // Cancel requested before final completion wins over success.
    await asApp(
      `UPDATE app.agent_runs SET status = 'cancellation_requested' WHERE id = '${runId}'`,
      { "app.principal_id": "claim-owner" },
    );
    const success = await asApp(
      `UPDATE app.agent_runs SET status = 'succeeded' WHERE id = '${runId}' AND status IN ('queued','running') RETURNING status`,
      { "app.principal_id": "claim-owner" },
    );
    expect(success.length).toBe(0);
  });
  it("allows only one concurrent initial-admin bootstrap", async () => {
    const pool = createPool(
      connString(new URL(superUrl!), dbName, roles.app, passwords.app),
      "lemma-bootstrap-test",
    );
    try {
      const db = createDb(pool);
      const password = "test-only-bootstrap-password";
      const results = await Promise.allSettled([
        provisionAccount(db, {
          name: "Bootstrap A",
          email: `bootstrap-a-${suffix}@lemma.test`,
          password,
          role: "admin",
        }),
        provisionAccount(db, {
          name: "Bootstrap B",
          email: `bootstrap-b-${suffix}@lemma.test`,
          password,
          role: "admin",
        }),
      ]);
      expect(
        results.filter((result) => result.status === "fulfilled"),
      ).toHaveLength(1);
      const rejected = results.find((result) => result.status === "rejected");
      expect(rejected?.status).toBe("rejected");
      if (rejected?.status === "rejected") {
        expect(rejected.reason).toMatchObject({
          message: "Initial administrator already exists.",
        });
      }
      const admins = await appClient!.query(
        "SELECT count(*)::int AS n FROM public.user WHERE role = 'admin'",
      );
      expect(admins.rows[0].n).toBe(1);
    } finally {
      await pool.end();
    }
  });
});
