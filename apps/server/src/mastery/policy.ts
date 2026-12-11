import {
  MASTERY_POLICY_VERSION,
  type MasteryAdmitReason,
  type MasteryAutonomy,
  type MasteryOutcome,
  type MasteryProvenance,
  type MasteryRejectReason,
  type MasteryState,
} from "@lemma/contracts";

/**
 * The deterministic mastery transition policy (version 1).
 *
 * A pure function of the current estimate and one observation proposal:
 * no PostgreSQL, HTTP, provider, wall-clock time or UI reaches it. The
 * single entry point `evaluateObservation` returns an explicit disposition
 * — reject (the proposal never enters the ledger), admit without changing
 * the estimate (legitimate evidence history), or admit and change the
 * estimate — with a bounded machine-readable reason for testing and audit.
 *
 * Pedagogical invariants encoded here (P2 Learning Core §3, P2.0-B §3):
 *  - `unknown` is the absence of an estimate, not failure, and never
 *    carries provenance;
 *  - one correct, independent response meeting the skill criterion is
 *    sufficient for acquired/demonstrated; two successes are never
 *    required and assisted or partial performances never accumulate into
 *    acquisition;
 *  - activity (reading, agent answers, bare agreement) is not evidence of
 *    mastery and cannot be expressed as an observation at all;
 *  - an ordinary failed answer never downgrades an estimate; only a
 *    materially justified contradiction may, and only with demonstrated
 *    provenance;
 *  - inference never silently overwrites a declared or demonstrated
 *    estimate;
 *  - an explicit learner correction is authoritative about the learner's
 *    current self-report and may replace any estimate, preserving prior
 *    demonstrated achievements in the ledger;
 *  - no forgetting: time is not an input and can never demote mastery.
 *
 * The policy verifies admissibility and transition consistency only. It
 * does not judge semantic correctness of a learner's response — the future
 * trusted assessment mechanism supplies the outcome/autonomy/contrary
 * classification, and this policy validates that the classification
 * supports the requested revision.
 */

/** The estimate a skill's projection currently holds. */
export interface MasteryEstimate {
  state: MasteryState;
  /**
   * null exactly when the state is `unknown`: an estimate that carries no
   * basis of knowledge has no provenance.
   */
  provenance: MasteryProvenance | null;
}

/** One observation proposal in policy shape (already parsed and admitted
 *  to the source-resolution stage; the policy never sees raw client data). */
export type PolicyObservation =
  | {
      kind: "inference";
      /** The hypothesis the agent records; never `unknown`. */
      estimate: Exclude<MasteryState, "unknown">;
    }
  | {
      kind: "declaration";
      /** The learner's explicit self-report, `unknown` included (withdrawal). */
      estimate: MasteryState;
    }
  | {
      kind: "demonstration";
      outcome: MasteryOutcome;
      autonomy: MasteryAutonomy;
      /**
       * The trusted assessment mechanism's claim that this performance
       * materially contradicts the currently estimated capability, with the
       * revised target it supports. Null for ordinary successes/failures.
       */
      contraryTarget: Exclude<MasteryState, "unknown" | "acquired"> | null;
    };

/** What the policy decided, with a bounded machine-readable reason. */
export type PolicyDecision =
  | { disposition: "reject"; reason: MasteryRejectReason }
  | { disposition: "admit"; change: false; reason: MasteryAdmitReason }
  | {
      disposition: "admit";
      change: true;
      reason: MasteryAdmitReason;
      next: MasteryEstimate;
      /** True when this observation becomes the projection's supporting one. */
      supporting: true;
    };

const DEFAULT_ESTIMATE: MasteryEstimate = {
  state: "unknown",
  provenance: null,
};

/** The estimate every unobserved skill logically holds. */
export function defaultEstimate(): MasteryEstimate {
  return { ...DEFAULT_ESTIMATE };
}

function equals(
  estimate: MasteryEstimate,
  state: MasteryState,
  provenance: MasteryProvenance | null,
): boolean {
  return estimate.state === state && estimate.provenance === provenance;
}

/**
 * The complete transition function. Every combination of current
 * state/provenance and admissible observation kind is enumerated; the
 * table-driven unit tests are the executable specification of this matrix.
 */
export function evaluateObservation(
  current: MasteryEstimate,
  observation: PolicyObservation,
): PolicyDecision {
  switch (observation.kind) {
    case "inference": {
      const target = observation.estimate;
      // `target` is never `unknown`: an inference that reaches no
      // conclusion is not an observation, and the input contract makes
      // that combination unrepresentable.
      if (current.state === "unknown" && current.provenance === null) {
        return {
          disposition: "admit",
          change: true,
          reason: "inference_established",
          next: { state: target, provenance: "inferred" },
          supporting: true,
        };
      }
      if (current.provenance === "inferred") {
        if (current.state === target) {
          return {
            disposition: "admit",
            change: false,
            reason: "inference_confirmed",
          };
        }
        return {
          disposition: "admit",
          change: true,
          reason: "inference_revised",
          next: { state: target, provenance: "inferred" },
          supporting: true,
        };
      }
      // Declared or demonstrated estimates are the learner's or the
      // ledger's authority; an inference is recorded as history but never
      // silently overwrites them.
      return {
        disposition: "admit",
        change: false,
        reason: "inference_preserves_estimate",
      };
    }
    case "declaration": {
      if (observation.estimate === "unknown") {
        if (equals(current, "unknown", null)) {
          return {
            disposition: "admit",
            change: false,
            reason: "declaration_confirmed",
          };
        }
        return {
          disposition: "admit",
          change: true,
          reason: "declaration_withdrew_estimate",
          next: { state: "unknown", provenance: null },
          supporting: true,
        };
      }
      if (equals(current, observation.estimate, "declared")) {
        return {
          disposition: "admit",
          change: false,
          reason: "declaration_confirmed",
        };
      }
      return {
        disposition: "admit",
        change: true,
        reason:
          current.state === "unknown" && current.provenance === null
            ? "declaration_established"
            : "declaration_revised",
        next: { state: observation.estimate, provenance: "declared" },
        supporting: true,
      };
    }
    case "demonstration": {
      const { outcome, autonomy, contraryTarget } = observation;
      if (contraryTarget !== null) {
        // A material contradiction must be a failed performance; partial or
        // assisted performances are handled by the no-downgrade rule below.
        if (outcome !== "incorrect") {
          return {
            disposition: "reject",
            reason: "contrary_requires_failure",
          };
        }
        // Only an existing capability claim can be contradicted: there is
        // nothing to revise when the learner is not estimated capable.
        if (current.state !== "acquired" && current.state !== "partial") {
          return {
            disposition: "reject",
            reason: "contrary_requires_capability",
          };
        }
        if (equals(current, contraryTarget, "demonstrated")) {
          return {
            disposition: "admit",
            change: false,
            reason: "contrary_confirmed",
          };
        }
        return {
          disposition: "admit",
          change: true,
          reason: "contrary_revision",
          next: { state: contraryTarget, provenance: "demonstrated" },
          supporting: true,
        };
      }
      if (outcome === "correct" && autonomy === "independent") {
        // One convincing independent proof is sufficient, and supersedes
        // any earlier basis of estimate.
        if (equals(current, "acquired", "demonstrated")) {
          return {
            disposition: "admit",
            change: false,
            reason: "demonstration_confirmed",
          };
        }
        return {
          disposition: "admit",
          change: true,
          reason:
            current.state === "unknown"
              ? "demonstration_established"
              : "demonstration_superseded",
          next: { state: "acquired", provenance: "demonstrated" },
          supporting: true,
        };
      }
      if (outcome === "incorrect") {
        // An ordinary failed answer or mistake is meaningful history but
        // never demotes: distinguishing a slip from contrary evidence is
        // the trusted classification's job, and only an explicit contrary
        // claim may revise downward.
        return {
          disposition: "admit",
          change: false,
          reason: "failure_recorded",
        };
      }
      // A genuinely observable partial or assisted performance can
      // establish partial/demonstrated from a lower estimate and re-base a
      // partial estimate, but never downgrades an acquired one.
      if (current.state === "acquired") {
        return {
          disposition: "admit",
          change: false,
          reason: "assisted_no_downgrade",
        };
      }
      if (equals(current, "partial", "demonstrated")) {
        return {
          disposition: "admit",
          change: false,
          reason: "assisted_confirmed",
        };
      }
      return {
        disposition: "admit",
        change: true,
        reason:
          current.state === "partial"
            ? "assisted_rebased"
            : "assisted_established",
        next: { state: "partial", provenance: "demonstrated" },
        supporting: true,
      };
    }
  }
}

export { MASTERY_POLICY_VERSION };
