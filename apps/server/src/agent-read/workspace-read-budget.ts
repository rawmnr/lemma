import { and, eq, sql } from "drizzle-orm";
import { agentRuns } from "../db/domain-schema.js";
import { personalContextOfRequest } from "@lemma/contracts";
import {
  withPrincipal,
  type DbExecutor,
  type Principal,
} from "../db/principal.js";
import type { AppDb } from "../db/pool.js";
import { lockUserBanned } from "../worker/lifecycle.js";
import {
  WORKSPACE_READ_EXECUTION_BUDGET,
  workspaceReadCapabilitySha256,
} from "./workspace-read.js";
import { MAX_AGENT_READ_RESULT_BYTES } from "@lemma/contracts";
import type { WorkspaceReadControl } from "./workspace-read.js";
import type { AgentReadOperationName } from "@lemma/contracts";

export interface WorkspaceReadRunIdentity {
  db: AppDb;
  principal: Principal;
  runId: string;
  jobId: string;
  attempt: number;
  /**
   * Called at most once, synchronously, when a control transaction determines
   * the run can no longer read: the owner is disabled, the run cancelled or
   * past its deadline, the job/attempt no longer owns it, or the admitted
   * capability no longer matches. Disablement is also persisted as
   * cancellation_requested for this exact run/job/attempt before the worker
   * aborts, so account restoration cannot make a recovered run eligible.
   * Absent (tests, direct consumers): `authorize()` merely reports false.
   * Exceptions thrown by the callback are ignored.
   */
  onInvalidated?: () => void;
}

/** PostgreSQL counters are content-free and survive Pi worker restarts. */
export function createWorkspaceReadControl(
  identity: WorkspaceReadRunIdentity,
): WorkspaceReadControl {
  const { db, principal, runId, jobId, attempt } = identity;

  let authorizationLost = false;
  const loseAuthorization = () => {
    if (authorizationLost) return;
    authorizationLost = true;
    try {
      identity.onInvalidated?.();
    } catch {
      return;
    }
  };

  const withAuthorizedRun = async <T>(
    operation: (tx: DbExecutor) => Promise<T>,
  ): Promise<T | null> => {
    if (authorizationLost) return null;
    return withPrincipal(db, principal, async (tx) => {
      const disabled = await lockUserBanned(tx, principal.id);
      if (disabled) {
        await tx
          .update(agentRuns)
          .set({
            status: "cancellation_requested",
            cancelRequestedAt: sql`COALESCE(${agentRuns.cancelRequestedAt}, now())`,
            updatedAt: sql`now()`,
          })
          .where(
            and(
              eq(agentRuns.id, runId),
              eq(agentRuns.ownerId, principal.id),
              eq(agentRuns.jobId, jobId),
              eq(agentRuns.attempt, attempt),
              eq(agentRuns.status, "running"),
            ),
          );
        loseAuthorization();
        return null;
      }
      await tx.execute(sql`
        SELECT pg_advisory_xact_lock(
          hashtextextended('lemma:workspace-read-budget:' || ${runId}, 0)
        )
      `);
      const [run] = await tx
        .select({ status: agentRuns.status, request: agentRuns.request })
        .from(agentRuns)
        .where(
          and(
            eq(agentRuns.id, runId),
            eq(agentRuns.ownerId, principal.id),
            eq(agentRuns.jobId, jobId),
            eq(agentRuns.attempt, attempt),
            eq(agentRuns.status, "running"),
            sql`${agentRuns.cancelRequestedAt} IS NULL`,
            sql`${agentRuns.deadlineAt} > now()`,
          ),
        )
        .limit(1);
      if (!run) {
        loseAuthorization();
        return null;
      }
      const binding = personalContextOfRequest(run.request);
      if (
        binding?.version !== 3 ||
        binding.workspaceReadSha256 !== workspaceReadCapabilitySha256
      ) {
        loseAuthorization();
        return null;
      }
      return operation(tx);
    });
  };

  const reserveCall = async (
    taskId: string,
    operation: AgentReadOperationName,
  ): Promise<boolean> => {
    const result = await withAuthorizedRun(async (tx) => {
      const existing = await tx.execute(sql`
        SELECT operation
        FROM app.workspace_read_tool_calls
        WHERE run_id = ${runId} AND task_id = ${taskId}
      `);
      if (existing.rows[0]) return existing.rows[0]["operation"] === operation;
      const count = await tx.execute(sql`
        SELECT count(*)::int AS count
        FROM app.workspace_read_tool_calls
        WHERE run_id = ${runId}
      `);
      if (
        Number(count.rows[0]?.["count"] ?? 0) >=
        WORKSPACE_READ_EXECUTION_BUDGET.calls
      ) {
        return false;
      }
      await tx.execute(sql`
        INSERT INTO app.workspace_read_tool_calls (owner_id, run_id, task_id, operation)
        VALUES (${principal.id}, ${runId}, ${taskId}, ${operation})
      `);
      return true;
    });
    return result === true;
  };

  const recordResult = async (
    taskId: string,
    operation: AgentReadOperationName,
    bytes: number,
  ): Promise<boolean> => {
    const result = await withAuthorizedRun(async (tx) => {
      const result = await tx.execute(sql`
        SELECT operation, result_bytes
        FROM app.workspace_read_tool_calls
        WHERE run_id = ${runId} AND task_id = ${taskId}
        FOR UPDATE
      `);
      const call = result.rows[0];
      if (
        !call ||
        call["operation"] !== operation ||
        bytes > MAX_AGENT_READ_RESULT_BYTES
      )
        return false;
      const priorBytes = Number(call["result_bytes"]);
      if (priorBytes === bytes) return true;
      const total = await tx.execute(sql`
        SELECT COALESCE(sum(result_bytes), 0)::int AS bytes
        FROM app.workspace_read_tool_calls
        WHERE run_id = ${runId}
      `);
      if (
        Number(total.rows[0]?.["bytes"] ?? 0) - priorBytes + bytes >
        WORKSPACE_READ_EXECUTION_BUDGET.resultBytes
      )
        return false;
      await tx.execute(sql`
        UPDATE app.workspace_read_tool_calls
        SET result_bytes = ${bytes}
        WHERE run_id = ${runId} AND task_id = ${taskId}
      `);
      return true;
    });
    return result === true;
  };

  return {
    authorize: async () => (await withAuthorizedRun(async () => true)) === true,
    reserveCall,
    recordResult,
  };
}
