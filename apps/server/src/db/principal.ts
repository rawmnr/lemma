import { sql } from "drizzle-orm";
import type { AppDb } from "./pool.js";

export interface Principal {
  id: string;
  role: "admin" | "learner";
}

/**
 * A narrowly scoped stronger isolation for one explicitly named
 * transaction, never a global setting: the database default (READ
 * COMMITTED) is unchanged everywhere else. The single use today is the
 * mastery projection audit, which must read the observation ledger and the
 * materialized projection from one consistent snapshot so a concurrently
 * committed mutation can never be reported as projection drift.
 */
export interface SnapshotIsolation {
  isolationLevel: "repeatable read";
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
 * With `config` the transaction opens at the named isolation level instead
 * of the connection default (drizzle issues `BEGIN ISOLATION LEVEL ...`
 * before any statement, principal GUCs included). RLS and owner isolation
 * are unaffected: the policy still sees the transaction-local principal.
 */
export async function withPrincipal<T>(
  db: AppDb,
  principal: Principal,
  fn: (tx: Parameters<Parameters<AppDb["transaction"]>[0]>[0]) => Promise<T>,
  config?: SnapshotIsolation,
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT set_config('app.principal_id', ${principal.id}, true)`,
    );
    await tx.execute(
      sql`SELECT set_config('app.principal_role', ${principal.role}, true)`,
    );
    return fn(tx);
  }, config);
}

/** Principal for the trusted worker process reading instance configuration. */
export const SYSTEM_ADMIN: Principal = { id: "system", role: "admin" };

export type DbExecutor = Parameters<Parameters<AppDb["transaction"]>[0]>[0];
