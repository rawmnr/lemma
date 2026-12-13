import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  AssistantEntry,
  ROOT_CONVERSATION_ID,
  ToolResultEntry,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
  agentMutationReceiptSchema,
  agentProposeWorkspaceUpdateInputSchema,
  WORKSPACE_MUTATION_OPERATION,
  type AgentMutationPlanData,
} from "@lemma/contracts";
import type { DbExecutor, Principal } from "../db/principal.js";
import { withPrincipal } from "../db/principal.js";
import type { AppDb } from "../db/pool.js";
import { ApiError } from "../http/errors.js";
import { applyGraphAdditionTx } from "../graph/graph-service.js";
import {
  recordDemonstratedObservationTx,
  recordInferredEstimateTx,
} from "../mastery/mastery-service.js";
import { updateLearnerProfileFromAgentTx } from "../memory/memory-service.js";
import { mutationPlanSha256 } from "./workspace-mutation.js";
import { reflectionPlanViolation } from "../reflection/reflection-plan.js";

/**
 * P2.0-D3 transactional publication of a staged mutation plan.
 *
 * Publication runs only inside the worker's fenced successful-run
 * transaction, after the run row has won its success transition and the
 * committed source records (answer message, question lineage) exist
 * transactionally. The staged plan is first verified against the exact
 * admitted native submission and its durable tool results — never against
 * assistant text — then applied through the shared business services as one
 * all-or-nothing savepoint: graph addition, evidence observations and the
 * USER.md revision commit together with the run, or the plan is rejected
 * with a recorded reason while the run answer still commits. Exactly one
 * committed business publication per run follows from the single fenced
 * transaction; a replayed worker redelivery finds the run terminal and
 * publishes nothing again.
 */

/** One staged proposal row loaded from PostgreSQL. */
export interface StagedProposalRow {
  runId: string;
  taskId: string;
  proposalId: string;
  contentSha256: string;
  plan: AgentMutationPlanData;
}

/**
 * Server-derived operation identity for one mutation inside a run. Never
 * model-generated: a deterministic UUID-shaped digest of the trusted run id
 * and the operation coordinates, so replay of the same logical operation
 * hits the same `graph_operations` idempotency record.
 */
export function deterministicOperationKey(
  runId: string,
  ...parts: readonly string[]
): string {
  const hex = createHash("sha256")
    .update(`lemma:d3:${runId}:${parts.join(":")}`, "utf8")
    .digest("hex");
  const variant = "89ab"[Number.parseInt(hex[16]!, 16) % 4];
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Loads the one staged proposal of a run inside the caller's transaction. */
export async function loadStagedProposalTx(
  tx: DbExecutor,
  ownerId: string,
  runId: string,
): Promise<StagedProposalRow | null> {
  const result = await tx.execute(sql`
    SELECT run_id, task_id, proposal_id, content_sha256, plan
    FROM app.workspace_mutation_proposals
    WHERE run_id = ${runId} AND owner_id = ${ownerId} AND status = 'staged'
    LIMIT 1
  `);
  const row = result.rows[0] as
    | {
        run_id: string;
        task_id: string;
        proposal_id: string;
        content_sha256: string;
        plan: unknown;
      }
    | undefined;
  if (!row) return null;
  return {
    runId: String(row.run_id),
    taskId: String(row.task_id),
    proposalId: String(row.proposal_id),
    contentSha256: String(row.content_sha256),
    plan: agentProposeWorkspaceUpdateInputSchema.shape.plan.parse(row.plan),
  };
}

/** Read-only load of the staged proposal (separate small transaction). */
export async function loadStagedProposal(
  db: AppDb,
  principal: Principal,
  runId: string,
): Promise<StagedProposalRow | null> {
  return withPrincipal(db, principal, async (tx) =>
    loadStagedProposalTx(tx, principal.id, runId),
  );
}

export type LineageVerdict = { ok: true } | { ok: false; reason: string };

/**
 * Verifies that the ACTUAL PostgreSQL plan column canonicalizes to the row's
 * recorded content hash — not just the native tool arguments. A tampered
 * plan JSON that preserves its original content hash, task identity and
 * proposal identity fails this check. It runs during initial lineage
 * verification (below) and again on the row reloaded inside the fenced
 * publication transaction (diagnostic-worker.ts), so the exact verified
 * content is the content the business mutation services receive.
 */
export function planMatchesContentHash(row: StagedProposalRow): boolean {
  return mutationPlanSha256(row.plan) === row.contentSha256;
}

/**
 * Verifies the staged proposal's lineage against the exact admitted native
 * submission and its recorded tool results in Pi Durable SQLite: the actual
 * PostgreSQL plan must canonicalize to the row's content hash; the
 * submission for this run id must be done; a `propose_workspace_update`
 * ToolResultEntry appended by the staged task must carry a receipt whose
 * proposalId and content hash equal the PostgreSQL row; and the recorded
 * tool-call arguments, parsed through the contract, must canonicalize to the
 * same content hash. Same identity with different canonical content fails
 * closed. Arbitrary assistant text is never a mutation plan.
 */
export async function verifyProposalLineage(
  databasePath: string,
  runId: string,
  row: StagedProposalRow,
): Promise<LineageVerdict> {
  const storage = await openNodeSqliteStorage(databasePath);
  const fail = (reason: string): LineageVerdict => ({ ok: false, reason });
  try {
    // The stored PostgreSQL plan itself must hash to the recorded content
    // identity: a plan column tampered independently of the hash fails here.
    if (!planMatchesContentHash(row)) {
      return fail("PLAN_DIVERGED");
    }
    const context = BACKGROUND_CONTEXT;
    const submission = await storage.submissionByRequest(
      ROOT_CONVERSATION_ID,
      runId,
      context,
    );
    if (
      !submission ||
      submission.type !== "input" ||
      submission.status !== "done"
    ) {
      return fail("SUBMISSION_NOT_DONE");
    }
    const calls = new Map<string, { name: string; arguments: unknown }>();
    const results = new Map<
      string,
      { toolCallId: string; toolName: string; text: string | null }
    >();
    let cursor: Awaited<ReturnType<typeof storage.scanEntries>>["next"];
    do {
      const page = await storage.scanEntries(
        {
          conversationId: ROOT_CONVERSATION_ID,
          minEntryId: submission.entry,
          maxEntryId: submission.answer,
          order: "ascending",
        },
        64,
        cursor,
        context,
      );
      for (const entry of page.items) {
        if (AssistantEntry.is(entry)) {
          for (const message of entry.model ?? []) {
            if (message.role !== "assistant") continue;
            for (const block of message.content) {
              if (block.type === "toolCall") {
                calls.set(block.id, {
                  name: block.name,
                  arguments: block.arguments,
                });
              }
            }
          }
        } else if (ToolResultEntry.is(entry)) {
          const message = entry.model?.[0];
          if (message?.role !== "toolResult") continue;
          const text = message.content.find((item) => item.type === "text");
          results.set(String(entry.byTaskId ?? ""), {
            toolCallId: message.toolCallId,
            toolName: message.toolName,
            text: text?.type === "text" ? text.text : null,
          });
        }
      }
      cursor = page.next;
    } while (cursor !== undefined);

    {
      const result = results.get(row.taskId);
      if (
        !result ||
        result.toolName !== WORKSPACE_MUTATION_OPERATION ||
        result.text === null
      ) {
        return fail("TOOL_RESULT_MISSING");
      }
      let envelope: unknown;
      try {
        envelope = JSON.parse(result.text);
      } catch {
        return fail("RECEIPT_UNREADABLE");
      }
      const parsed =
        typeof envelope === "object" &&
        envelope !== null &&
        "ok" in envelope &&
        envelope.ok === true &&
        "data" in envelope
          ? agentMutationReceiptSchema.safeParse(envelope.data)
          : undefined;
      if (!parsed?.success) return fail("RECEIPT_INVALID");
      const receipt = parsed.data;
      if (
        receipt.status === "rejected" ||
        receipt.proposalId !== row.proposalId ||
        receipt.contentSha256 !== row.contentSha256
      ) {
        return fail("RECEIPT_MISMATCH");
      }
      const call = calls.get(result.toolCallId);
      if (!call || call.name !== WORKSPACE_MUTATION_OPERATION) {
        return fail("TOOL_CALL_MISSING");
      }
      const args = agentProposeWorkspaceUpdateInputSchema.safeParse(
        call.arguments,
      );
      if (!args.success) return fail("TOOL_CALL_INVALID");
      if (mutationPlanSha256(args.data.plan) !== row.contentSha256) {
        return fail("CONTENT_DIVERGED");
      }
      return { ok: true };
    }
  } finally {
    await storage.close(BACKGROUND_CONTEXT);
  }
}

export interface PublicationOutcome {
  published: boolean;
  reason?: string;
  identities?: Record<string, unknown>;
}

/**
 * The explicit classification of CONTROLLED publication rejections: domain
 * conflicts the plan can legitimately lose to (stale revisions, duplicate or
 * cyclic relations, policy rejections, foreign/missing references, disabled
 * owner, source-run state, attachment-only tutor sources). These are 4xx
 * `ApiError`s from the shared business services — the complete reachable set is
 * audited from graph-service/mastery-service/memory-service (all 4xx codes;
 * `PROJECTION_DRIFT` and `UNSUPPORTED_POLICY_VERSION` are 5xx and stay
 * internal): the plan rolls back, a `rejected` receipt with the reason is
 * recorded, and the run answer still commits. EVERYTHING else — any 5xx
 * `ApiError` and any non-ApiError failure — is an internal error: it
 * propagates and fails the entire fenced publication transaction closed.
 * Invariant violations are never silently downgraded into ordinary proposal
 * rejections.
 */
export const CONTROLLED_PUBLICATION_REJECTION_CODES = new Set([
  "INVALID_REQUEST",
  "VALIDATION_ERROR",
  "NOT_FOUND",
  "STALE_REVISION",
  "GRAPH_CYCLE",
  "DUPLICATE_RELATION",
  "SELF_EDGE",
  "CONCEPT_NEEDS_SKILL",
  "DUPLICATE_OBSERVATION",
  "OPERATION_CONFLICT",
  "OWNER_DISABLED",
  "SOURCE_RUN_NOT_SUCCEEDED",
  "SOURCE_NOT_COMMITTED",
  "SOURCE_NOT_TEXTUAL",
  "ASSESSMENT_RUN_NOT_SUCCEEDED",
  "POLICY_REJECTED",
  "FOREIGN_REFERENCE",
  // P2.0-D4 reflection-specific controlled rejections.
  "SOURCE_NOT_IN_BATCH",
  "CONTRARY_NOT_ALLOWED",
  "SOURCE_TEXT_TRUNCATED",
]);

export function isControlledPublicationRejection(
  error: unknown,
): error is ApiError {
  return (
    error instanceof ApiError &&
    error.status < 500 &&
    CONTROLLED_PUBLICATION_REJECTION_CODES.has(error.code)
  );
}

/** Test-only seam fired after each applied business mutation step, pre-commit. */
export interface PublicationHooks {
  onMutation?: (step: string) => void;
}

export interface PublishOptions extends PublicationHooks {
  /**
   * P2.0-D4: the admitted source batch when the finalizing run is a
   * reflection run. Publication re-checks the reflection-specific plan
   * restrictions (demonstrated evidence must cite a committed textual learner
   * source within the batch; no deferred contrary downgrades; no evidence
   * resting solely on a truncated learner question) as a controlled rejection
   * INSIDE the savepoint, so a staged plan can never bypass the staging-time
   * check and the rejection is classified by the controlled-rejection handler.
   */
  reflectionBatch?: readonly string[];
  /**
   * P2.0-D4 review (R5): batch sources whose committed question was truncated
   * out of the injected envelope — not admissible demonstrated evidence.
   */
  truncatedQuestionSources?: readonly string[];
  /**
   * P2.0-D4 review (R2): the USER.md revision admitted in the run's binding.
   * A reflection plan's USER.md update must equal this admitted revision at
   * publication (in addition to the current-storage fence of the memory
   * service); a mismatch is a controlled STALE_REVISION rejection.
   */
  admittedUserRevision?: number;
}

/**
 * Applies the staged plan inside the caller's (already fenced successful)
 * transaction as one all-or-nothing savepoint. Controlled domain rejections
 * (stale revisions, duplicate relations, cycles, foreign references, policy
 * rejections) roll the plan back and record a `rejected` receipt — the run
 * answer still commits, and no misleading successful mutation receipt is
 * produced. Unexpected errors propagate and fail the whole transaction
 * closed. Committed identities are recorded in the proposal row's outcome.
 */
export async function publishStagedProposalTx(
  tx: DbExecutor,
  principal: Principal,
  runId: string,
  row: StagedProposalRow,
  options?: PublishOptions,
): Promise<PublicationOutcome> {
  // Defense in depth: the exact content handed to the business mutation
  // services must be the lineage-verified content. A plan that no longer
  // hashes to its recorded identity fails the whole fenced transaction
  // closed (non-ApiError propagates past the savepoint handler).
  if (!planMatchesContentHash(row)) {
    throw new Error("MUTATION_LINEAGE_INVALID");
  }
  const hooks = options;
  const plan = row.plan;
  const savepoint = "lemma_d3_plan";
  await tx.execute(sql.raw(`SAVEPOINT ${savepoint}`));
  try {
    // P2.0-D4 (R6): reflection-specific validation runs INSIDE the
    // controlled publication boundary (after the savepoint), so a violation is
    // classified by the controlled-rejection handler below — the batch is
    // consumed, a `rejected` receipt is recorded and the run answer still
    // commits — instead of throwing past it and failing the whole fenced
    // transaction as an internal error.
    if (options?.reflectionBatch !== undefined) {
      const violation = reflectionPlanViolation(
        plan,
        options.reflectionBatch,
        options.truncatedQuestionSources,
      );
      if (violation !== null) {
        throw new ApiError(
          422,
          violation,
          "The reflection plan violates the admitted-batch evidence restrictions.",
        );
      }
    }
    // P2.0-D4 review (R2): the plan's USER.md update must equal the ADMITTED
    // profile revision of the run's binding — not merely current storage —
    // enforced here at publication as a controlled STALE_REVISION.
    if (
      options?.admittedUserRevision !== undefined &&
      plan.memoryUpdate !== undefined &&
      plan.memoryUpdate.expectedRevision !== options.admittedUserRevision
    ) {
      throw new ApiError(
        409,
        "STALE_REVISION",
        "The plan's expected USER.md revision does not match the admitted revision.",
      );
    }
    const identities: Record<string, unknown> = {};
    const skillRefToId = new Map<string, string>();
    const addition = plan.graphAddition;
    if (
      addition &&
      (addition.domains.length > 0 ||
        addition.concepts.length > 0 ||
        addition.skills.length > 0 ||
        addition.relations.length > 0)
    ) {
      const opKey = deterministicOperationKey(runId, "graph.addition");
      const result = await applyGraphAdditionTx(tx, principal, addition, opKey);
      hooks?.onMutation?.("graph.addition");
      const createdSkills =
        (result["skills"] as { id: string }[] | undefined) ?? [];
      addition.skills.forEach((skill, index) => {
        const created = createdSkills[index];
        if (created) skillRefToId.set(skill.ref, created.id);
      });
      identities["graphAddition"] = {
        replayed: result["replayed"] === true,
        domainIds: (
          (result["domains"] as { id: string }[] | undefined) ?? []
        ).map((d) => d.id),
        conceptIds: (
          (result["concepts"] as { id: string }[] | undefined) ?? []
        ).map((c) => c.id),
        skillIds: createdSkills.map((s) => s.id),
        relationCount: ((result["relations"] as unknown[] | undefined) ?? [])
          .length,
      };
    }
    const observations = plan.observations ?? [];
    for (const [index, observation] of observations.entries()) {
      const opKey = deterministicOperationKey(
        runId,
        "observation",
        String(index),
      );
      const skillId =
        observation.skillId ?? skillRefToId.get(observation.skillRef ?? "");
      if (skillId === undefined) {
        throw new ApiError(400, "VALIDATION_ERROR", "Unknown skill target.");
      }
      if (observation.kind === "inferred") {
        const result = await recordInferredEstimateTx(tx, principal, {
          skillId,
          estimate: observation.estimate,
          rationale: observation.rationale,
          runId,
          idempotencyKey: opKey,
          expectedRevision: observation.expectedRevision,
        });
        hooks?.onMutation?.(`observation:${index}`);
        identities[`observation:${index}`] = {
          kind: "inferred",
          observationId:
            (result["observation"] as { id: string } | null)?.id ?? null,
          replayed: result["replayed"] === true,
        };
      } else {
        const sourceRunId =
          observation.source.runId === "current"
            ? runId
            : observation.source.runId;
        const result = await recordDemonstratedObservationTx(tx, principal, {
          skillId,
          source: { kind: "tutor_question", runId: sourceRunId },
          outcome: observation.outcome,
          autonomy: observation.autonomy,
          ...(observation.contrary === undefined
            ? {}
            : { contrary: { targetState: observation.contrary.targetState } }),
          rationale: observation.rationale,
          assessmentRunId: runId,
          idempotencyKey: opKey,
          ...(observation.expectedRevision === undefined
            ? {}
            : { expectedRevision: observation.expectedRevision }),
        });
        hooks?.onMutation?.(`observation:${index}`);
        identities[`observation:${index}`] = {
          kind: "demonstrated",
          observationId:
            (result["observation"] as { id: string } | null)?.id ?? null,
          replayed: result["replayed"] === true,
        };
      }
    }
    if (plan.memoryUpdate !== undefined) {
      const opKey = deterministicOperationKey(runId, "memory.update");
      const result = await updateLearnerProfileFromAgentTx(tx, principal, {
        kind: "user",
        content: plan.memoryUpdate.content,
        expectedRevision: plan.memoryUpdate.expectedRevision,
        idempotencyKey: opKey,
        rationale: plan.memoryUpdate.rationale,
        runId,
      });
      hooks?.onMutation?.("memory.update");
      identities["memoryUpdate"] = {
        revision: result["revision"],
        unchanged: result["unchanged"] === true,
        replayed: result["replayed"] === true,
      };
    }
    await tx.execute(sql.raw(`RELEASE SAVEPOINT ${savepoint}`));
    const outcome: PublicationOutcome = { published: true, identities };
    await tx.execute(sql`
      UPDATE app.workspace_mutation_proposals
      SET status = 'published',
          outcome = ${JSON.stringify(outcome)}::jsonb,
          updated_at = now()
      WHERE run_id = ${runId}
        AND owner_id = ${principal.id}
        AND task_id = ${row.taskId}
        AND status = 'staged'
    `);
    return outcome;
  } catch (error) {
    // Savepoint lifecycle on failure: always roll back to the savepoint so
    // the enclosing transaction stays usable, then classify. Only CONTROLLED
    // domain rejections record a `rejected` receipt and let the run answer
    // commit; internal errors (any 5xx ApiError, any non-ApiError) rethrow
    // and fail the entire fenced transaction closed.
    await tx.execute(sql.raw(`ROLLBACK TO SAVEPOINT ${savepoint}`));
    if (isControlledPublicationRejection(error)) {
      const outcome: PublicationOutcome = {
        published: false,
        reason: error.code,
      };
      await tx.execute(sql`
        UPDATE app.workspace_mutation_proposals
        SET status = 'rejected',
            outcome = ${JSON.stringify(outcome)}::jsonb,
            updated_at = now()
        WHERE run_id = ${runId}
          AND owner_id = ${principal.id}
          AND task_id = ${row.taskId}
          AND status = 'staged'
      `);
      return outcome;
    }
    throw error;
  }
}
