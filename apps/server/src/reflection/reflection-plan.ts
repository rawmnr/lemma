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
 * - Demonstrated evidence must not rest solely on incomplete learner text:
 *   a batch source whose committed question was truncated out of the injected
 *   source-context envelope is not admissible evidence.
 * - No deferred contrary mastery downgrades.
 *
 * Returns the controlled rejection reason, or null when the plan complies.
 * Declarations, deletions and SOUL.md mutations are already unrepresentable
 * in the plan contract; USER.md updates keep their expected-revision fence.
 */
export function reflectionPlanViolation(
  plan: AgentMutationPlanData,
  admittedBatch: readonly string[],
  truncatedQuestionSources?: readonly string[],
): string | null {
  const batch = new Set(admittedBatch);
  const truncated = new Set(truncatedQuestionSources ?? []);
  for (const observation of plan.observations ?? []) {
    if (observation.kind !== "demonstrated") continue;
    if (observation.contrary !== undefined) return "CONTRARY_NOT_ALLOWED";
    const sourceRunId = observation.source.runId;
    if (sourceRunId === "current" || !batch.has(sourceRunId)) {
      return "SOURCE_NOT_IN_BATCH";
    }
    // Demonstrated evidence may never rest solely on incomplete learner text:
    // a source whose committed question was truncated out of the injected
    // source-context envelope cannot ground an observation.
    if (truncated.has(sourceRunId)) return "SOURCE_TEXT_TRUNCATED";
  }
  return null;
}
