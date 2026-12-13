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
import { reflectionPlanViolation } from "../reflection/reflection-plan.js";

/**
 * P2.0-D3 validated mutation staging.
 *
 * The native agent proposes workspace changes through exactly one tool,
 * `propose_workspace_update`. The tool never touches business state: it
 * validates the typed plan as far as read-only checks allow (bounds, plan
 * refs, owned existing references, source-run status, expected revisions)
 * and records a staging receipt in `app.workspace_mutation_proposals` under
 * the server-derived identity `${runId}:${taskId}`. Staging acceptance or
 * rejection, the shared result-byte budget admission and the durable receipt
 * settlement happen in ONE authorized run transaction, so the effective
 * receipt is deterministic and crash-consistent. The receipt explicitly
 * says `staged` (accepted for publication), `already_staged` (deterministic
 * replay of the same identity) or `rejected`. Publication happens only in
 * the worker's fenced successful-run transaction (see mutation-publication.ts).
 *
 * Pi Durable 1.8.0 qualification: a `replay: "safe"` tool whose execution was
 * interrupted before its result entry commits is EXECUTED AGAIN on recovery
 * (harness/tool.js execute phase re-runs safe tools "from scratch"); only a
 * committed ToolResultEntry makes the task terminal. The staging row is
 * therefore the minimal persistence the native replay contract requires: it
 * makes a re-executed proposal return its original effective receipt by
 * trusted run/task identity instead of re-validating against changed state.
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

/**
 * The outcome of one `admitProposal` call. `admitted` means the receipt text
 * was byte-admitted in the same transaction that made the staging decision;
 * `refused` means the shared budget refused the call or the result bytes —
 * in the latter case the staging row was settled `rejected` in that same
 * transaction, so the effective receipt is always consistent with the
 * durable staging decision after any interruption.
 */
export type ProposalAdmission =
  | { kind: "admitted"; receipt: AgentMutationReceipt; text: string }
  | { kind: "refused"; receipt: AgentMutationReceipt | null; text: string };

export interface WorkspaceMutationControl extends WorkspaceReadControl {
  /**
   * Stages (or deterministically replays) one proposal and admits its result
   * bytes in ONE authorized run transaction: existing task/proposal identity
   * lookup, canonical content identity validation, staging acceptance or
   * rejection, exact result-byte budget admission and durable receipt
   * settlement all commit atomically. A crash at any point therefore leaves
   * either no row or a fully settled row — never a staged row whose durable
   * receipt disagrees. Same identity with different canonical content fails
   * closed. Returns null when the run is no longer authorized.
   */
  admitProposal(
    taskId: string,
    plan: AgentMutationPlanData,
  ): Promise<ProposalAdmission | null>;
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
  admittedUserRevision?: number,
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
    // P2.0-D4 review (R2): a reflection run's USER.md update must additionally
    // equal the ADMITTED profile revision of its binding — not merely the
    // current stored one — so a learner edit between admission and staging
    // can never be silently adopted (a model proposing the newer revision is
    // rejected with STALE_REVISION here and again at publication).
    if (
      admittedUserRevision !== undefined &&
      plan.memoryUpdate.expectedRevision !== admittedUserRevision
    ) {
      return { status: "rejected", reason: "STALE_REVISION" };
    }
  }
  return null;
}

/**
 * The effective receipt of a recorded proposal row, derived DETERMINISTICALLY
 * from the durable staging decision (status + outcome), never from the
 * immutable original receipt column alone: a row settled `rejected` after a
 * failed result-byte admission replays the rejection reason from `outcome`,
 * so a re-executed rejected proposal can never return a stale accepted
 * receipt. Staged/published rows replay as `already_staged`; staging-time
 * rejections (no outcome) replay their original receipt verbatim.
 */
function effectiveReceiptOf(row: {
  status: string;
  proposal_id: string;
  content_sha256: string;
  receipt: unknown;
  outcome: unknown;
}): AgentMutationReceipt {
  if (row.status === "staged" || row.status === "published") {
    return {
      status: "already_staged",
      proposalId: row.proposal_id,
      contentSha256: row.content_sha256,
    };
  }
  const outcome = (row.outcome ?? null) as { reason?: unknown } | null;
  if (typeof outcome?.reason === "string") {
    return { status: "rejected", reason: outcome.reason };
  }
  return agentMutationReceiptSchema.parse(row.receipt);
}

/**
 * Staging-data retention marker: a rejected oversized plan does not persist
 * its entire payload — only its identity, content hash and receipt are kept.
 */
const REDACTED_PLAN = Object.freeze({ redacted: true });

/**
 * PostgreSQL staging of one proposal in a single authorized run
 * transaction; the only write the mutation tool makes. Identity lookup,
 * content validation, staging acceptance/rejection, exact result-byte budget
 * admission and durable receipt settlement commit atomically, so the
 * effective staging receipt is deterministic and consistent with the durable
 * staging decision after any interruption (a replayed re-executed tool call
 * re-derives the same receipt from the committed row).
 */
export function createWorkspaceMutationControl(
  identity: WorkspaceReadRunIdentity,
): WorkspaceMutationControl {
  const scope: WorkspaceRunScope = createAuthorizedRunScope(identity, {
    acceptVersions: [PERSONAL_CONTEXT_MUTATION_BINDING_VERSION],
    requireMutationSha256: workspaceMutationCapabilitySha256,
  });

  const admitProposal = async (
    taskId: string,
    plan: AgentMutationPlanData,
  ): Promise<ProposalAdmission | null> => {
    const proposalId = `${identity.runId}:${taskId}`;
    const contentSha256 = mutationPlanSha256(plan);
    // Payload redaction is independent of the rejection reason: ANY plan
    // over the canonical size ceiling stores only the redaction marker —
    // including oversized plans refused with PLAN_ALREADY_STAGED. Identity,
    // content hash and receipt are always preserved.
    const oversized =
      Buffer.byteLength(canonicalJson(plan), "utf8") >
      MAX_AGENT_MUTATION_PLAN_BYTES;
    const admission = await scope.withAuthorizedRun(async (tx) => {
      // 1. Existing task/proposal identity lookup.
      const existing = await tx.execute(sql`
        SELECT status, proposal_id, content_sha256, receipt, outcome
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
            outcome: unknown;
          }
        | undefined;
      // 2. Shared 16-call ledger reservation, before any staging write: an
      //    attempt beyond the call budget is refused without a staging row.
      const ledger = await tx.execute(sql`
        SELECT operation, result_bytes
        FROM app.workspace_read_tool_calls
        WHERE run_id = ${identity.runId} AND task_id = ${taskId}
        FOR UPDATE
      `);
      let priorBytes = Number(
        (ledger.rows[0] as { result_bytes: number } | undefined)
          ?.result_bytes ?? 0,
      );
      if (ledger.rows.length === 0) {
        const count = await tx.execute(sql`
          SELECT count(*)::int AS n
          FROM app.workspace_read_tool_calls
          WHERE run_id = ${identity.runId}
        `);
        if (
          Number(count.rows[0]?.["n"] ?? 0) >=
          WORKSPACE_READ_EXECUTION_BUDGET.calls
        ) {
          return { recorded: false, receipt: null, text: "" } as const;
        }
        await tx.execute(sql`
          INSERT INTO app.workspace_read_tool_calls (owner_id, run_id, task_id, operation)
          VALUES (${identity.principal.id}, ${identity.runId}, ${taskId}, ${WORKSPACE_MUTATION_OPERATION})
        `);
        priorBytes = 0;
      }
      // 3. Staging acceptance or rejection (or deterministic replay).
      let receipt: AgentMutationReceipt;
      let rowStatus: string | null = null;
      if (row) {
        // Deterministic replay by trusted identity. Same identity with
        // DIFFERENT canonical content fails closed for every recorded status.
        if (row.content_sha256 !== contentSha256) {
          receipt = {
            status: "rejected",
            reason: "MUTATION_IDENTITY_CONFLICT",
          };
        } else {
          receipt = effectiveReceiptOf(row);
          rowStatus = row.status;
        }
      } else {
        const staged = await tx.execute(sql`
          SELECT count(*)::int AS n
          FROM app.workspace_mutation_proposals
          WHERE run_id = ${identity.runId} AND status = 'staged'
        `);
        const baseRejection =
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
                identity.admittedUserRevision,
              );
        // P2.0-D4: reflection runs additionally restrict demonstrated
        // evidence to the admitted source batch (never a source whose
        // committed question was truncated out of the injected envelope)
        // and forbid deferred contrary downgrades — checked at staging so
        // the model gets a controlled rejection, and again at publication.
        const reflectionViolation =
          baseRejection === null && identity.reflectionBatch !== undefined
            ? reflectionPlanViolation(
                plan,
                identity.reflectionBatch,
                identity.truncatedQuestionSources,
              )
            : null;
        const rejection =
          baseRejection ??
          (reflectionViolation === null
            ? null
            : ({
                status: "rejected",
                reason: reflectionViolation,
              } satisfies AgentMutationReceipt));
        receipt =
          rejection ??
          ({
            status: "staged",
            proposalId,
            contentSha256,
          } satisfies AgentMutationReceipt);
        rowStatus = receipt.status === "rejected" ? "rejected" : "staged";
        // Every attempt (staged or rejected) is recorded under its task
        // identity, so a re-executed interrupted call replays the same
        // decision. An oversized plan never persists its payload, whatever
        // the rejection reason.
        const storedPlan = oversized ? REDACTED_PLAN : plan;
        await tx.execute(sql`
          INSERT INTO app.workspace_mutation_proposals
            (owner_id, run_id, task_id, proposal_id, content_sha256, status, plan, receipt)
          VALUES (
            ${identity.principal.id},
            ${identity.runId},
            ${taskId},
            ${proposalId},
            ${contentSha256},
            ${rowStatus},
            ${JSON.stringify(storedPlan)}::jsonb,
            ${JSON.stringify(receipt)}::jsonb
          )
        `);
      }
      // 4. Exact result-byte budget admission in the SAME transaction. For a
      //    fresh staging acceptance, admit the MAXIMUM serialized size of the
      //    original receipt and its deterministic replay (`already_staged`
      //    is 8 bytes larger), so a re-executed proposal after worker
      //    recovery can never flip an accepted staging into a rejection
      //    solely because the replay receipt is larger.
      const text = JSON.stringify({
        ok: true,
        data: agentMutationReceiptSchema.parse(receipt),
      });
      let bytes = Buffer.byteLength(text, "utf8");
      if (!row && rowStatus === "staged") {
        const replayText = JSON.stringify({
          ok: true,
          data: {
            status: "already_staged",
            proposalId,
            contentSha256,
          } satisfies AgentMutationReceipt,
        });
        bytes = Math.max(bytes, Buffer.byteLength(replayText, "utf8"));
      }
      let recorded = false;
      if (bytes <= MAX_AGENT_READ_RESULT_BYTES) {
        if (priorBytes === bytes) {
          recorded = true;
        } else {
          const total = await tx.execute(sql`
            SELECT COALESCE(sum(result_bytes), 0)::int AS bytes
            FROM app.workspace_read_tool_calls
            WHERE run_id = ${identity.runId}
          `);
          if (
            Number(total.rows[0]?.["bytes"] ?? 0) - priorBytes + bytes <=
            WORKSPACE_READ_EXECUTION_BUDGET.resultBytes
          ) {
            await tx.execute(sql`
              UPDATE app.workspace_read_tool_calls
              SET result_bytes = ${bytes}
              WHERE run_id = ${identity.runId} AND task_id = ${taskId}
            `);
            recorded = true;
          }
        }
      }
      // 5. Durable receipt settlement: a staged row (fresh or replayed
      //    already_staged) whose result bytes could not be admitted is
      //    settled `rejected` in THIS transaction — no separate
      //    reconciliation step that could itself be interrupted. The
      //    immutable original receipt column is never rewritten; replays
      //    derive the effective receipt from status + outcome.
      if (!recorded && rowStatus === "staged") {
        await tx.execute(sql`
          UPDATE app.workspace_mutation_proposals
          SET status = 'rejected',
              outcome = ${JSON.stringify({ published: false, reason: "EXECUTION_BUDGET_EXHAUSTED" })}::jsonb,
              updated_at = now()
          WHERE run_id = ${identity.runId}
            AND task_id = ${taskId}
            AND status = 'staged'
        `);
        receipt = { status: "rejected", reason: "EXECUTION_BUDGET_EXHAUSTED" };
      }
      return { recorded, receipt, text } as const;
    });
    if (admission === null) return null;
    // Test-only recovery seam: fire only after the staging transaction has
    // committed, with the effective durable receipt.
    if (
      admission.receipt !== null &&
      identity.onProposalSettled !== undefined
    ) {
      const settledProposalId =
        "proposalId" in admission.receipt
          ? admission.receipt.proposalId
          : proposalId;
      try {
        identity.onProposalSettled({
          proposalId: settledProposalId,
          receipt: admission.receipt,
        });
      } catch {
        // Hook errors are ignored, like onInvalidated: the durable decision
        // is already committed and the admission stands.
      }
    }
    return admission.recorded
      ? { kind: "admitted", receipt: admission.receipt, text: admission.text }
      : { kind: "refused", receipt: admission.receipt, text: budgetExhausted };
  };

  return {
    authorize: scope.authorize,
    reserveCall: scope.reserveCall,
    recordResult: scope.recordResult,
    admitProposal,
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
      let admission: ProposalAdmission | null;
      try {
        // prepareArguments already parsed once; parsing the prepared value
        // again is idempotent and gives the typed plan (defaults applied).
        const parsed = agentProposeWorkspaceUpdateInputSchema.parse(args);
        // One authorized transaction: identity lookup, content validation,
        // staging acceptance/rejection, result-byte admission and receipt
        // settlement. The effective receipt is deterministic per identity.
        admission = await control.admitProposal(taskId, parsed.plan);
      } catch {
        // Unexpected failure outside the atomic path: answer a controlled
        // rejected receipt and keep the attempt budgeted (best effort).
        const text = JSON.stringify({
          ok: true,
          data: { status: "rejected", reason: "INTERNAL_ERROR" },
        });
        if (await control.reserveCall(taskId, WORKSPACE_MUTATION_OPERATION)) {
          await control
            .recordResult(
              taskId,
              WORKSPACE_MUTATION_OPERATION,
              Buffer.byteLength(text, "utf8"),
            )
            .catch(() => false);
        }
        return { output: [{ type: "text", text }], isError: false };
      }
      if (admission === null) {
        throw new WorkspaceReadAuthorizationError();
      }
      return {
        output: [{ type: "text", text: admission.text }],
        isError: admission.kind === "refused",
      };
    },
  });

  return defineExtension({
    name: "lemma_workspace_mutation",
    tools: [tool],
    hooks: [createBudgetAfterToolHook(control, [WORKSPACE_MUTATION_OPERATION])],
  });
}
