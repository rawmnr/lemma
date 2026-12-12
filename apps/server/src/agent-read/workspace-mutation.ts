import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  agentMutationReceiptSchema,
  agentProposeWorkspaceUpdateInputSchema,
  agentProposeWorkspaceUpdateResultSchema,
  MAX_AGENT_MUTATION_PLAN_BYTES,
  MAX_AGENT_MUTATION_RAW_ARGUMENT_BYTES,
  MAX_MUTATION_OBSERVATIONS,
  WORKSPACE_MUTATION_OPERATION,
  type AgentMutationPlanData,
  type AgentMutationReceipt,
} from "@lemma/contracts";
import {
  MAX_GRAPH_ADDITION_CONCEPTS,
  MAX_GRAPH_ADDITION_DOMAINS,
  MAX_GRAPH_ADDITION_RELATIONS,
  MAX_GRAPH_ADDITION_SKILLS,
  MAX_AGENT_READ_RESULT_BYTES,
  PERSONAL_CONTEXT_MUTATION_BINDING_VERSION,
} from "@lemma/contracts";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { canonicalJson } from "../ink/fingerprint.js";
import type { DbExecutor } from "../db/principal.js";
import { findMastery, findRunStatus } from "../mastery/store.js";
import { findLatestRevision } from "../memory/store.js";
import {
  firstMissingConcept,
  firstMissingDomain,
  firstMissingSkill,
} from "../graph/store.js";
import {
  createAuthorizedRunScope,
  type WorkspaceReadRunIdentity,
  type WorkspaceRunScope,
} from "./workspace-read-budget.js";
import {
  createBudgetAfterToolHook,
  withinToolResponseRounds,
  WorkspaceReadAuthorizationError,
  type WorkspaceReadControl,
  WORKSPACE_READ_EXECUTION_BUDGET,
} from "./workspace-read.js";

/**
 * P2.0-D3 validated mutation staging.
 *
 * The native agent proposes workspace changes through exactly one tool,
 * `propose_workspace_update`. The tool never touches business state: it
 * validates the typed plan as far as read-only checks allow (bounds, plan
 * refs, owned existing references, source-run status, expected revisions)
 * and records a staging receipt in `app.workspace_mutation_proposals` under
 * the server-derived identity `${runId}:${taskId}`. The receipt explicitly
 * says `staged` (accepted for publication), `already_staged` (deterministic
 * replay of the same identity) or `rejected` — never a business-mutation
 * success. Publication happens only in the worker's fenced successful-run
 * transaction (see mutation-publication.ts).
 *
 * Pi Durable 1.8.0 qualification: a `replay: "safe"` tool whose execution was
 * interrupted before its result entry commits is EXECUTED AGAIN on recovery
 * (harness/tool.js execute phase re-runs safe tools "from scratch"); only a
 * committed ToolResultEntry makes the task terminal. The staging row is
 * therefore the minimal persistence the native replay contract requires: it
 * makes a re-executed proposal return its original receipt by trusted
 * run/task identity instead of re-validating against changed state.
 */

export const WORKSPACE_MUTATION_CAPABILITY_VERSION = 1;

/** Plan-size and operation-count bounds, part of the capability fingerprint. */
export const WORKSPACE_MUTATION_PLAN_BOUNDS = Object.freeze({
  maxPlanBytes: MAX_AGENT_MUTATION_PLAN_BYTES,
  maxObservations: MAX_MUTATION_OBSERVATIONS,
  maxDomains: MAX_GRAPH_ADDITION_DOMAINS,
  maxConcepts: MAX_GRAPH_ADDITION_CONCEPTS,
  maxSkills: MAX_GRAPH_ADDITION_SKILLS,
  maxRelations: MAX_GRAPH_ADDITION_RELATIONS,
  maxPlansPerRun: 1,
});

export const mutationToolDescription =
  "Stage one bounded, typed plan of workspace additions for this run: " +
  "an atomic graph addition (domains, concepts, skills, relations reusing " +
  "existing IDs or plan-local refs), evidence proposals (inferred estimates " +
  "or demonstrated observations against committed learner-authored tutor " +
  "questions; 'current' names this run), and a USER.md replacement with " +
  "expected revision and rationale. Search and read the workspace first; " +
  "reuse existing entities. The plan is validated and published atomically " +
  "only if this run succeeds; the receipt says staged, already_staged or " +
  "rejected. At most one plan per run is accepted. Never propose " +
  "declarations/corrections, deletions, SOUL.md changes or fabricated " +
  "sources.";

export const workspaceMutationCapability = Object.freeze({
  name: WORKSPACE_MUTATION_OPERATION,
  description: mutationToolDescription,
  parameters: agentProposeWorkspaceUpdateInputSchema.toJSONSchema({
    io: "input",
  }),
  result: agentProposeWorkspaceUpdateResultSchema.toJSONSchema({
    io: "output",
    unrepresentable: "any",
  }),
  replay: "safe" as const,
  planBounds: WORKSPACE_MUTATION_PLAN_BOUNDS,
});

/**
 * The admitted workspace-mutation capability fingerprint: covers the
 * mutation tool schema, its semantics (staged/rejected receipts, safe
 * replay, one plan per run), plan bounds and the shared execution budget.
 * Bound as `workspaceMutationSha256` in binding version 4; v3 read-only
 * bindings never carry it, so historical runs cannot acquire mutations.
 */
export const workspaceMutationCapabilitySha256 = createHash("sha256")
  .update(
    canonicalJson({
      version: WORKSPACE_MUTATION_CAPABILITY_VERSION,
      tool: workspaceMutationCapability,
      resultCompatibility: "agent-mutation-receipt-json-v1",
      resultLimitBytes: MAX_AGENT_READ_RESULT_BYTES,
      budget: {
        ...WORKSPACE_READ_EXECUTION_BUDGET,
        maxPlansPerRun: WORKSPACE_MUTATION_PLAN_BOUNDS.maxPlansPerRun,
      },
    }),
    "utf8",
  )
  .digest("hex");

export interface WorkspaceMutationControl extends WorkspaceReadControl {
  /**
   * Stages one proposal under the server-derived identity
   * `${runId}:${taskId}`. Deterministic per identity: a re-executed call
   * with a recorded row returns `already_staged` (or the original rejected
   * receipt) without re-validating. Same identity with different canonical
   * content fails closed.
   */
  stageProposal(
    taskId: string,
    plan: AgentMutationPlanData,
  ): Promise<AgentMutationReceipt>;
  /**
   * Reconciles a staged proposal whose native result could not be recorded
   * (e.g. the result-byte budget was exhausted after staging): marks the row
   * rejected so publication never sees a staged row whose durable receipt
   * disagrees. No-op when the row is not staged.
   */
  rejectStagedProposal(taskId: string, reason: string): Promise<void>;
}

/** SHA-256 of the canonical plan JSON — the proposal's content identity. */
export function mutationPlanSha256(plan: unknown): string {
  return createHash("sha256").update(canonicalJson(plan), "utf8").digest("hex");
}

/**
 * Collects every existing-id endpoint of the plan's graph section (parents
 * and relation endpoints given by id rather than by plan-local ref) for the
 * one-pass ownership validation.
 */
function collectExistingIds(
  plan: AgentMutationPlanData,
  sinks: { domains: string[]; concepts: string[]; skills: string[] },
): void {
  const addition = plan.graphAddition;
  if (!addition) return;
  for (const domain of addition.domains) {
    if (domain.parentId !== undefined) sinks.domains.push(domain.parentId);
  }
  for (const relation of addition.relations) {
    const idOf = (
      ref: string | undefined,
      id: string | undefined,
      sink: string[],
    ) => {
      if (id === undefined || ref !== undefined) return;
      sink.push(id);
    };
    switch (relation.kind) {
      case "domain_concept":
        idOf(relation.domainRef, relation.domainId, sinks.domains);
        idOf(relation.conceptRef, relation.conceptId, sinks.concepts);
        break;
      case "concept_skill":
        idOf(relation.conceptRef, relation.conceptId, sinks.concepts);
        idOf(relation.skillRef, relation.skillId, sinks.skills);
        break;
      case "prerequisite":
        idOf(
          relation.prerequisiteSkillRef,
          relation.prerequisiteSkillId,
          sinks.skills,
        );
        idOf(
          relation.dependentSkillRef,
          relation.dependentSkillId,
          sinks.skills,
        );
        break;
      case "association":
        idOf(relation.conceptARef, relation.conceptAId, sinks.concepts);
        idOf(relation.conceptBRef, relation.conceptBId, sinks.concepts);
        break;
    }
  }
}

/**
 * Read-only staging validation inside the authorized run transaction.
 * Structural rules were already enforced by the contract schema; this pass
 * checks owned existence of referenced ids, source-run status and expected
 * revisions against current committed state, so the model gets a controlled
 * `rejected` receipt and can correct the plan before acceptance. Deep
 * graph semantics (duplicates, cycles, mapped-concept rule) are enforced at
 * publication under the owner mutation lock.
 */
async function validatePlanForStaging(
  tx: DbExecutor,
  ownerId: string,
  runId: string,
  plan: AgentMutationPlanData,
): Promise<AgentMutationReceipt | null> {
  if (
    Buffer.byteLength(canonicalJson(plan), "utf8") >
    MAX_AGENT_MUTATION_PLAN_BYTES
  ) {
    return { status: "rejected", reason: "PLAN_TOO_LARGE" };
  }
  const sinks = {
    domains: [] as string[],
    concepts: [] as string[],
    skills: [] as string[],
  };
  collectExistingIds(plan, sinks);
  if ((await firstMissingDomain(tx, ownerId, sinks.domains)) !== null)
    return { status: "rejected", reason: "FOREIGN_REFERENCE" };
  if ((await firstMissingConcept(tx, ownerId, sinks.concepts)) !== null)
    return { status: "rejected", reason: "FOREIGN_REFERENCE" };
  if ((await firstMissingSkill(tx, ownerId, sinks.skills)) !== null)
    return { status: "rejected", reason: "FOREIGN_REFERENCE" };

  const planSkillRefs = new Set(
    (plan.graphAddition?.skills ?? []).map((skill) => skill.ref),
  );
  for (const observation of plan.observations ?? []) {
    let revision = 0;
    if (observation.skillId !== undefined) {
      // A missing/foreign skill has no projection; the skill row itself must
      // exist and be owned before its revision is meaningful.
      const exists = await tx.execute(sql`
        SELECT id FROM app.graph_skills
        WHERE owner_id = ${ownerId} AND id = ${observation.skillId}
        LIMIT 1
      `);
      if (exists.rows.length === 0)
        return { status: "rejected", reason: "FOREIGN_REFERENCE" };
      const row = await findMastery(tx, ownerId, observation.skillId);
      revision = row?.revision ?? 0;
    } else if (observation.skillRef !== undefined) {
      if (!planSkillRefs.has(observation.skillRef))
        return { status: "rejected", reason: "UNKNOWN_REF" };
      revision = 0; // a skill created by this plan starts at revision 0
    }
    if (
      observation.expectedRevision !== undefined &&
      observation.expectedRevision !== revision
    ) {
      return { status: "rejected", reason: "STALE_REVISION" };
    }
    if (observation.kind === "demonstrated") {
      const sourceRunId = observation.source.runId;
      if (sourceRunId !== "current") {
        const status = await findRunStatus(tx, ownerId, sourceRunId);
        if (status !== "succeeded") {
          return { status: "rejected", reason: "SOURCE_NOT_COMMITTED" };
        }
      } else {
        // The current run is running under this control; its succeeded state
        // is established transactionally at publication.
        const status = await findRunStatus(tx, ownerId, runId);
        if (status !== "running" && status !== "succeeded") {
          return { status: "rejected", reason: "SOURCE_NOT_COMMITTED" };
        }
      }
    }
  }

  if (plan.memoryUpdate !== undefined) {
    const current = await findLatestRevision(tx, ownerId, "user");
    const revision = current?.revision ?? 0;
    if (plan.memoryUpdate.expectedRevision !== revision) {
      return { status: "rejected", reason: "STALE_REVISION" };
    }
  }
  return null;
}

/** PostgreSQL staging of one proposal; the only write the mutation tool makes. */
export function createWorkspaceMutationControl(
  identity: WorkspaceReadRunIdentity,
): WorkspaceMutationControl {
  const scope: WorkspaceRunScope = createAuthorizedRunScope(identity, {
    acceptVersions: [PERSONAL_CONTEXT_MUTATION_BINDING_VERSION],
    requireMutationSha256: workspaceMutationCapabilitySha256,
  });

  const stageProposal = async (
    taskId: string,
    plan: AgentMutationPlanData,
  ): Promise<AgentMutationReceipt> => {
    const proposalId = `${identity.runId}:${taskId}`;
    const contentSha256 = mutationPlanSha256(plan);
    const result = await scope.withAuthorizedRun(async (tx) => {
      const existing = await tx.execute(sql`
        SELECT status, proposal_id, content_sha256, receipt
        FROM app.workspace_mutation_proposals
        WHERE run_id = ${identity.runId} AND task_id = ${taskId}
        LIMIT 1
      `);
      const row = existing.rows[0] as
        | {
            status: string;
            proposal_id: string;
            content_sha256: string;
            receipt: unknown;
          }
        | undefined;
      if (row) {
        // Deterministic replay by trusted identity: a re-executed staged
        // proposal reports already_staged; a recorded rejection replays
        // verbatim. Same identity with DIFFERENT canonical content fails
        // closed for every recorded status.
        if (row.content_sha256 !== contentSha256) {
          throw new Error("MUTATION_IDENTITY_CONFLICT");
        }
        if (row.status === "staged" || row.status === "published") {
          return {
            status: "already_staged",
            proposalId: row.proposal_id,
            contentSha256: row.content_sha256,
          } satisfies AgentMutationReceipt;
        }
        return agentMutationReceiptSchema.parse(row.receipt);
      }
      const staged = await tx.execute(sql`
        SELECT count(*)::int AS n
        FROM app.workspace_mutation_proposals
        WHERE run_id = ${identity.runId} AND status = 'staged'
      `);
      const rejection =
        Number(staged.rows[0]?.["n"] ?? 0) > 0
          ? ({
              status: "rejected",
              reason: "PLAN_ALREADY_STAGED",
            } satisfies AgentMutationReceipt)
          : await validatePlanForStaging(
              tx,
              identity.principal.id,
              identity.runId,
              plan,
            );
      const receipt: AgentMutationReceipt =
        rejection ??
        ({
          status: "staged",
          proposalId,
          contentSha256,
        } satisfies AgentMutationReceipt);
      // Every attempt (staged or rejected) is recorded under its task
      // identity, so a re-executed interrupted call replays the same receipt.
      await tx.execute(sql`
        INSERT INTO app.workspace_mutation_proposals
          (owner_id, run_id, task_id, proposal_id, content_sha256, status, plan, receipt)
        VALUES (
          ${identity.principal.id},
          ${identity.runId},
          ${taskId},
          ${proposalId},
          ${contentSha256},
          ${receipt.status === "rejected" ? "rejected" : "staged"},
          ${JSON.stringify(plan)}::jsonb,
          ${JSON.stringify(receipt)}::jsonb
        )
      `);
      return receipt;
    });
    if (result === null) {
      return { status: "rejected", reason: "UNAUTHORIZED_PRINCIPAL" };
    }
    return result;
  };

  const rejectStagedProposal = async (
    taskId: string,
    reason: string,
  ): Promise<void> => {
    await scope.withAuthorizedRun(async (tx) => {
      await tx.execute(sql`
        UPDATE app.workspace_mutation_proposals
        SET status = 'rejected',
            outcome = ${JSON.stringify({ published: false, reason })}::jsonb,
            updated_at = now()
        WHERE run_id = ${identity.runId}
          AND task_id = ${taskId}
          AND status = 'staged'
      `);
    });
  };

  return {
    authorize: scope.authorize,
    reserveCall: scope.reserveCall,
    recordResult: scope.recordResult,
    stageProposal,
    rejectStagedProposal,
  };
}

const budgetExhausted =
  '{"ok":false,"error":{"code":"EXECUTION_BUDGET_EXHAUSTED","message":"Workspace execution budget exhausted."}}';

/** The single native mutation tool. */
export function createWorkspaceMutationExtension({
  control,
}: {
  control: WorkspaceMutationControl;
}) {
  const tool = defineTool({
    name: WORKSPACE_MUTATION_OPERATION,
    description: mutationToolDescription,
    parameters: agentProposeWorkspaceUpdateInputSchema.toJSONSchema({
      io: "input",
    }),
    replay: "safe",
    outputLimits: { maxBytes: MAX_AGENT_READ_RESULT_BYTES },
    prepareArguments(args: unknown) {
      // Bound the raw arguments before parsing, so an oversized plan cannot
      // reach the handler or the staging store even when it would parse.
      if (
        Buffer.byteLength(JSON.stringify(args) ?? "null", "utf8") >
        MAX_AGENT_MUTATION_RAW_ARGUMENT_BYTES
      ) {
        throw new Error("Mutation plan arguments too large.");
      }
      return agentProposeWorkspaceUpdateInputSchema.parse(args);
    },
    async execute(args, api, context) {
      if (!(await control.authorize())) {
        throw new WorkspaceReadAuthorizationError();
      }
      if (!(await withinToolResponseRounds(api, context))) {
        return {
          output: [{ type: "text", text: budgetExhausted }],
          isError: true,
        };
      }
      const taskId = String(api.taskId);
      if (!(await control.reserveCall(taskId, WORKSPACE_MUTATION_OPERATION))) {
        return {
          output: [{ type: "text", text: budgetExhausted }],
          isError: true,
        };
      }
      let receipt: AgentMutationReceipt;
      let staged = false;
      try {
        // prepareArguments already parsed once; parsing the prepared value
        // again is idempotent and gives the typed plan (defaults applied).
        const parsed = agentProposeWorkspaceUpdateInputSchema.parse(args);
        receipt = await control.stageProposal(taskId, parsed.plan);
        staged = receipt.status === "staged";
      } catch (error) {
        receipt =
          error instanceof Error &&
          error.message === "MUTATION_IDENTITY_CONFLICT"
            ? { status: "rejected", reason: "MUTATION_IDENTITY_CONFLICT" }
            : { status: "rejected", reason: "INTERNAL_ERROR" };
      }
      let text: string;
      try {
        text = JSON.stringify({
          ok: true,
          data: agentMutationReceiptSchema.parse(receipt),
        });
      } catch {
        text = JSON.stringify({
          ok: true,
          data: { status: "rejected", reason: "INTERNAL_ERROR" },
        });
      }
      const bytes = Buffer.byteLength(text, "utf8");
      const recorded =
        bytes <= MAX_AGENT_READ_RESULT_BYTES &&
        (await control.recordResult(
          taskId,
          WORKSPACE_MUTATION_OPERATION,
          bytes,
        ));
      if (!recorded) {
        // The durable native receipt must agree with the PostgreSQL staging
        // row: if a staged plan's result could not be recorded (result-byte
        // budget), reconcile the row to rejected so publication never sees a
        // staged row whose recorded receipt disagrees.
        if (staged) {
          await control.rejectStagedProposal(
            taskId,
            "EXECUTION_BUDGET_EXHAUSTED",
          );
        }
        text = budgetExhausted;
      }
      return { output: [{ type: "text", text }], isError: !recorded };
    },
  });

  return defineExtension({
    name: "lemma_workspace_mutation",
    tools: [tool],
    hooks: [createBudgetAfterToolHook(control, [WORKSPACE_MUTATION_OPERATION])],
  });
}
