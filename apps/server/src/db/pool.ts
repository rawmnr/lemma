import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import * as domainSchema from "./domain-schema.js";
import * as authSchema from "./auth-schema.js";

export type AppDb = NodePgDatabase<typeof domainSchema & typeof authSchema>;

export function createPool(
  connectionString: string,
  applicationName = "lemma",
): Pool {
  return new Pool({
    connectionString,
    max: 10,
    application_name: applicationName,
  });
}

export function createDb(pool: Pool): AppDb {
  return drizzle(pool, { schema: { ...domainSchema, ...authSchema } }) as AppDb;
}

/** pg-boss-compatible connection wrapper over a pg Pool (see A4 spike). */
export function bossDbFromPool(pool: Pool): {
  executeSql: (
    text: string,
    values?: unknown[],
  ) => Promise<{ rows: unknown[] }>;
} {
  return {
    executeSql: (text: string, values?: unknown[]) =>
      pool.query(text, values as never[]) as Promise<{ rows: unknown[] }>,
  };
}
