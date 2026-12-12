import { sql } from "drizzle-orm";
import type { AppDb } from "./pool.js";

export interface Principal {
  id: string;
  role: "admin" | "learner";
}

/** Transaction-local isolation and access mode for one `withPrincipal` call. */
export interface TransactionConfig {
  isolationLevel?: "repeatable read";
  accessMode?: "read only";
}

/**
 * Runs `fn` inside a transaction with the RLS principal bound transaction-
 * locally (set_config(..., true) = SET LOCAL semantics). The principal is
 * always derived server-side: from the Better Auth session for HTTP routes,
 * from the run row for the worker. It is never taken from client input.
 *
 * GUCs pre-registered in server config (`-c app.principal_id=`,
 * `-c app.principal_role=`) so pooled sessions can SET them.
 *
 * Transaction configuration is local to this call. Drizzle starts a
 * repeatable-read transaction before any statement when requested; read-only
 * mode is set before binding the principal or executing domain queries. RLS
 * and owner isolation are unchanged.
 */
export async function withPrincipal<T>(
  db: AppDb,
  principal: Principal,
  fn: (tx: Parameters<Parameters<AppDb["transaction"]>[0]>[0]) => Promise<T>,
  config?: TransactionConfig,
): Promise<T> {
  return db.transaction(
    async (tx) => {
      if (config?.accessMode === "read only") {
        await tx.execute(sql`SET TRANSACTION READ ONLY`);
      }
      await tx.execute(
        sql`SELECT set_config('app.principal_id', ${principal.id}, true)`,
      );
      await tx.execute(
        sql`SELECT set_config('app.principal_role', ${principal.role}, true)`,
      );
      return fn(tx);
    },
    config?.isolationLevel
      ? { isolationLevel: config.isolationLevel }
      : undefined,
  );
}

/** Principal for the trusted worker process reading instance configuration. */
export const SYSTEM_ADMIN: Principal = { id: "system", role: "admin" };

export type DbExecutor = Parameters<Parameters<AppDb["transaction"]>[0]>[0];
