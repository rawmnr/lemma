import type { AgentMutationPlanData } from "@lemma/contracts";

/**
 * P2.0-D4 reflection-specific plan restrictions, enforced both at staging
 * (so the model gets a controlled `rejected` receipt and can correct the
 * plan) and again at publication inside the fenced transaction (so a staged
 * plan can never bypass them):
 *
 * - Demonstrated evidence must reference a committed textual learner source
 *   within the admitted batch by run id. `"current"` (the reflection run
 *   itself) and any run outside the batch are not learner evidence.
 * - No deferred contrary mastery downgrades.
 *
 * Returns the controlled rejection reason, or null when the plan complies.
 * Declarations, deletions and SOUL.md mutations are already unrepresentable
 * in the plan contract; USER.md updates keep their expected-revision fence.
 */
export function reflectionPlanViolation(
  plan: AgentMutationPlanData,
  admittedBatch: readonly string[],
): string | null {
  const batch = new Set(admittedBatch);
  for (const observation of plan.observations ?? []) {
    if (observation.kind !== "demonstrated") continue;
    if (observation.contrary !== undefined) return "CONTRARY_NOT_ALLOWED";
    const sourceRunId = observation.source.runId;
    if (sourceRunId === "current" || !batch.has(sourceRunId)) {
      return "SOURCE_NOT_IN_BATCH";
    }
  }
  return null;
}
