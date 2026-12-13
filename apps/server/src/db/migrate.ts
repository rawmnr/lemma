import { readConfigValue } from "../config.js";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";

const MIGRATIONS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "migrations",
);

/**
 * Reviewed-SQL migration runner (apps/server/migrations/*.sql).
 *
 * - provision.sql is an operator step (superuser, psql variables for
 *   passwords) and is NOT applied here; see README.
 * - Every other file is applied in filename order, each inside its own
 *   transaction, tracked in app.schema_migrations; re-runs apply nothing.
 *
 * Usage: node dist/db/migrate.js   (DATABASE_MIGRATOR_URL or DATABASE_URL)
 */
export async function migrate(
  url: string,
  dir = MIGRATIONS_DIR,
): Promise<string[]> {
  const pool = new Pool({ connectionString: url, max: 2 });
  const applied: string[] = [];
  try {
    await pool.query("CREATE SCHEMA IF NOT EXISTS app");
    await pool.query(
      `CREATE TABLE IF NOT EXISTS app.schema_migrations (
         version text PRIMARY KEY,
         name text NOT NULL,
         applied_at timestamptz NOT NULL DEFAULT now()
       )`,
    );
    const done = new Set<string>(
      (await pool.query("SELECT version FROM app.schema_migrations")).rows.map(
        (r) => r.version,
      ),
    );
    const files = readdirSync(dir)
      .filter((f) => f.endsWith(".sql") && f !== "provision.sql")
      .sort();
    for (const file of files) {
      if (done.has(file)) continue;
      const sql = readFileSync(join(dir, file), "utf8");
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(sql);
        await client.query(
          "INSERT INTO app.schema_migrations (version, name) VALUES ($1, $2)",
          [file, file],
        );
        await client.query("COMMIT");
      } catch (err) {
        try {
          await client.query("ROLLBACK");
        } catch (rollbackErr) {
          console.error(
            `Migration ${file} rollback failed: ${(rollbackErr as Error).message}`,
          );
        }
        throw new Error(`Migration ${file} failed: ${(err as Error).message}`, {
          cause: err,
        });
      } finally {
        client.release();
      }
      applied.push(file);
    }
    return applied;
  } finally {
    await pool.end();
  }
}

async function main(): Promise<void> {
  const url =
    readConfigValue(process.env, "DATABASE_MIGRATOR_URL") ??
    readConfigValue(process.env, "DATABASE_URL");
  if (!url) {
    console.error("DATABASE_MIGRATOR_URL (or DATABASE_URL) is required.");
    process.exit(1);
  }
  const applied = await migrate(url);
  console.log(
    applied.length === 0
      ? "No pending migrations."
      : `Applied: ${applied.join(", ")}`,
  );
}

if (
  process.argv[1] &&
  import.meta.url ===
    new URL(`file://${process.argv[1].replace(/\\/g, "/")}`).href
) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
