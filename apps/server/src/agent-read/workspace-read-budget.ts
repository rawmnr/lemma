import { and, eq, sql } from "drizzle-orm";
import { agentRuns } from "../db/domain-schema.js";
import {
  personalContextOfRequest,
  PERSONAL_CONTEXT_CAPABILITY_BINDING_VERSION,
  PERSONAL_CONTEXT_MUTATION_BINDING_VERSION,
  type AgentMutationReceipt,
} from "@lemma/contracts";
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
import type { WorkspaceLedgerOperation } from "@lemma/contracts";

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
  /**
   * Test-only deterministic recovery seam, consumed only by the P2.0-D3
   * mutation staging control (never set by production entry points): fires
   * right after the single staging transaction has COMMITTED, with the
   * effective durable receipt. Native recovery tests use it to terminate a
   * real worker child process at the exact "PostgreSQL staging committed,
   * native tool result not yet durable" boundary.
   */
  onProposalSettled?: (settled: {
    proposalId: string;
    receipt: AgentMutationReceipt;
  }) => void;
  /**
   * P2.0-D4: the admitted source batch when this run is a reflection run.
   * The mutation control enforces that demonstrated evidence cites only a
   * committed textual learner source within this batch.
   */
  reflectionBatch?: readonly string[];
  /**
   * P2.0-D4 review (R2): the USER.md revision the run's admitted personal-context
   * binding was created with. A reflection plan's USER.md update must match
   * this admitted revision (not merely the current stored one) at staging and
   * at publication.
   */
  admittedUserRevision?: number;
  /**
   * P2.0-D4 review (R5): batch sources whose committed learner question was
   * truncated out of the injected source-context envelope. Demonstrated
   * evidence may not rest solely on such incomplete learner text.
   */
  truncatedQuestionSources?: readonly string[];
}

/**
 * Which admitted bindings a control accepts. Read controls accept v3 (D2-B)
 * and v4 (D3) bindings whose read fingerprint matches — historical read-only
 * runs keep their reads; the mutation control additionally requires v4 and
 * the mutation fingerprint, so a v3 run can never stage a proposal.
 */
export interface WorkspaceControlBindingPolicy {
  acceptVersions: readonly number[];
  requireMutationSha256?: string;
}

export interface WorkspaceRunScope extends WorkspaceReadControl {
  /**
   * Runs `operation` inside the authorized run transaction, or returns null
   * when the run is no longer authorized (and latches the loss). Exported
   * for the P2.0-D3 mutation staging control, which shares the exact
   * authorization semantics (account, run, deadline, job/attempt, capability
   * fingerprint) with the read budget.
   */
  withAuthorizedRun<T>(
    operation: (tx: DbExecutor) => Promise<T>,
  ): Promise<T | null>;
}

/** PostgreSQL counters are content-free and survive Pi worker restarts. */
export function createAuthorizedRunScope(
  identity: WorkspaceReadRunIdentity,
  policy: WorkspaceControlBindingPolicy,
): WorkspaceRunScope {
  const { db, principal, runId, jobId, attempt } = identity;

  let authorizationLost = false;
  const loseAuthorization = () => {
    if (authorizationLost) return;
    authorizationLost = true;
    identity.onInvalidated?.();
  };

  const bindingAccepted = (
    binding: ReturnType<typeof personalContextOfRequest>,
  ) => {
    if (binding === null) return false;
    if (!policy.acceptVersions.includes(binding.version)) return false;
    if (!("workspaceReadSha256" in binding)) return false;
    // P2.0-E R1b: exactly one read capability is executable in this process,
    // so a run admitted under any other fingerprint loses authorization rather
    // than reading through a contract it did not admit.
    if (binding.workspaceReadSha256 !== workspaceReadCapabilitySha256)
      return false;
    if (policy.requireMutationSha256 !== undefined) {
      return (
        binding.version === PERSONAL_CONTEXT_MUTATION_BINDING_VERSION &&
        "workspaceMutationSha256" in binding &&
        binding.workspaceMutationSha256 === policy.requireMutationSha256
      );
    }
    return true;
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
        // Terminalization takes the conflicting lock before settling proposals.
        .limit(1)
        .for("share");
      if (!run) {
        loseAuthorization();
        return null;
      }
      if (!bindingAccepted(personalContextOfRequest(run.request))) {
        loseAuthorization();
        return null;
      }
      return operation(tx);
    });
  };

  const reserveCall = async (
    taskId: string,
    operation: WorkspaceLedgerOperation,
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
    operation: WorkspaceLedgerOperation,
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
    withAuthorizedRun,
  };
}

/**
 * The D2-B read budget. v3 (D2-B) and v4 (D3) runs whose admitted read
 * capability fingerprint matches may read; a v4 run additionally carries the
 * mutation fingerprint checked by the mutation control.
 */
export function createWorkspaceReadControl(
  identity: WorkspaceReadRunIdentity,
): WorkspaceReadControl {
  const scope = createAuthorizedRunScope(identity, {
    acceptVersions: [
      PERSONAL_CONTEXT_CAPABILITY_BINDING_VERSION,
      PERSONAL_CONTEXT_MUTATION_BINDING_VERSION,
    ],
  });
  return {
    authorize: scope.authorize,
    reserveCall: scope.reserveCall,
    recordResult: scope.recordResult,
  };
}
