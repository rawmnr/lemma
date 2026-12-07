import { sql } from "drizzle-orm";
import type { AppDb } from "./pool.js";

export interface Principal {
  id: string;
  role: "admin" | "learner";
}

/**
 * Runs `fn` inside a transaction with the RLS principal bound transaction-
 * locally (set_config(..., true) = SET LOCAL semantics). The principal is
 * always derived server-side: from the Better Auth session for HTTP routes,
 * from the run row for the worker. It is never taken from client input.
 *
 * GUCs pre-registered in server config (`-c app.principal_id=`,
 * `-c app.principal_role=`) so pooled sessions can SET them.
 */
export async function withPrincipal<T>(
  db: AppDb,
  principal: Principal,
  fn: (tx: Parameters<Parameters<AppDb["transaction"]>[0]>[0]) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT set_config('app.principal_id', ${principal.id}, true)`,
    );
    await tx.execute(
      sql`SELECT set_config('app.principal_role', ${principal.role}, true)`,
    );
    return fn(tx);
  });
}

/** Principal for the trusted worker process reading instance configuration. */
export const SYSTEM_ADMIN: Principal = { id: "system", role: "admin" };

export type DbExecutor = Parameters<Parameters<AppDb["transaction"]>[0]>[0];
