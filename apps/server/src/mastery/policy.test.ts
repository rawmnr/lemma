import { describe, expect, it } from "vitest";
import {
  defaultEstimate,
  evaluateObservation,
  MASTERY_POLICY_VERSION,
  type MasteryEstimate,
  type PolicyDecision,
  type PolicyObservation,
} from "./policy.js";

/**
 * Table-driven specification of the complete transition matrix (P2.0-B §5.2):
 * every current mastery state, every applicable current provenance, every
 * admissible observation kind, independent/assisted/ambiguous performances,
 * ordinary failure versus material contrary evidence, explicit corrections
 * and incompatible target requests. The implementation must match the fixed
 * pedagogical decisions; any behavior change here is a policy change.
 */

const UNKNOWN: MasteryEstimate = { state: "unknown", provenance: null };
const NA_INFERRED: MasteryEstimate = {
  state: "not_acquired",
  provenance: "inferred",
};
const PARTIAL_INFERRED: MasteryEstimate = {
  state: "partial",
  provenance: "inferred",
};
const ACQUIRED_INFERRED: MasteryEstimate = {
  state: "acquired",
  provenance: "inferred",
};
const NA_DECLARED: MasteryEstimate = {
  state: "not_acquired",
  provenance: "declared",
};
const PARTIAL_DECLARED: MasteryEstimate = {
  state: "partial",
  provenance: "declared",
};
const ACQUIRED_DECLARED: MasteryEstimate = {
  state: "acquired",
  provenance: "declared",
};
const PARTIAL_DEMONSTRATED: MasteryEstimate = {
  state: "partial",
  provenance: "demonstrated",
};
const ACQUIRED_DEMONSTRATED: MasteryEstimate = {
  state: "acquired",
  provenance: "demonstrated",
};
/** Every legal current estimate of the four-state/three-provenance model. */
const CURRENTS: MasteryEstimate[] = [
  UNKNOWN,
  NA_INFERRED,
  PARTIAL_INFERRED,
  ACQUIRED_INFERRED,
  NA_DECLARED,
  PARTIAL_DECLARED,
  ACQUIRED_DECLARED,
  PARTIAL_DEMONSTRATED,
  ACQUIRED_DEMONSTRATED,
];

const infer = (estimate: "not_acquired" | "partial" | "acquired") =>
  ({ kind: "inference", estimate }) as PolicyObservation;
const declare = (estimate: MasteryEstimate["state"]) =>
  ({ kind: "declaration", estimate }) as PolicyObservation;
const demo = (
  outcome: "correct" | "partial" | "incorrect",
  autonomy: "independent" | "assisted",
  contraryTarget: "not_acquired" | "partial" | null = null,
) =>
  ({
    kind: "demonstration",
    outcome,
    autonomy,
    contraryTarget,
  }) as PolicyObservation;

/** The admit-and-change branch, for direct field access in tests. */
interface ChangedDecision {
  disposition: "admit";
  change: true;
  reason: string;
  next: MasteryEstimate;
  supporting: true;
}

const asChanged = (decision: PolicyDecision): ChangedDecision =>
  decision as ChangedDecision;

const change = (
  reason: string,
  state: MasteryEstimate["state"],
  provenance: MasteryEstimate["provenance"],
): PolicyDecision =>
  ({
    disposition: "admit",
    change: true,
    reason,
    next: { state, provenance },
    supporting: true,
  }) as PolicyDecision;
const noChange = (reason: string): PolicyDecision =>
  ({
    disposition: "admit",
    change: false,
    reason,
  }) as PolicyDecision;
const reject = (reason: string): PolicyDecision =>
  ({ disposition: "reject", reason }) as PolicyDecision;

describe("mastery policy: inference precedence", () => {
  it("establishes an estimate for an unknown skill", () => {
    expect(evaluateObservation(UNKNOWN, infer("acquired"))).toEqual(
      change("inference_established", "acquired", "inferred"),
    );
    expect(evaluateObservation(UNKNOWN, infer("partial"))).toEqual(
      change("inference_established", "partial", "inferred"),
    );
    expect(evaluateObservation(UNKNOWN, infer("not_acquired"))).toEqual(
      change("inference_established", "not_acquired", "inferred"),
    );
  });

  it("revises an existing inferred estimate, including downward", () => {
    expect(evaluateObservation(PARTIAL_INFERRED, infer("acquired"))).toEqual(
      change("inference_revised", "acquired", "inferred"),
    );
    expect(evaluateObservation(ACQUIRED_INFERRED, infer("partial"))).toEqual(
      change("inference_revised", "partial", "inferred"),
    );
    expect(evaluateObservation(NA_INFERRED, infer("not_acquired"))).toEqual(
      noChange("inference_confirmed"),
    );
  });

  it("never silently overwrites a declared or demonstrated estimate", () => {
    for (const current of [
      NA_DECLARED,
      PARTIAL_DECLARED,
      ACQUIRED_DECLARED,
      PARTIAL_DEMONSTRATED,
      ACQUIRED_DEMONSTRATED,
    ]) {
      for (const target of ["not_acquired", "partial", "acquired"] as const) {
        expect(evaluateObservation(current, infer(target))).toEqual(
          noChange("inference_preserves_estimate"),
        );
      }
    }
  });
});

describe("mastery policy: explicit learner declarations", () => {
  it("establishes a declared estimate from unknown", () => {
    for (const estimate of ["not_acquired", "partial", "acquired"] as const) {
      expect(evaluateObservation(UNKNOWN, declare(estimate))).toEqual(
        change("declaration_established", estimate, "declared"),
      );
    }
  });

  it("withdraws any estimate to unknown with no provenance", () => {
    for (const current of CURRENTS) {
      expect(evaluateObservation(current, declare("unknown"))).toEqual(
        current === UNKNOWN
          ? noChange("declaration_confirmed")
          : change("declaration_withdrew_estimate", "unknown", null),
      );
    }
  });

  it("revises inferred and demonstrated estimates (correction authority)", () => {
    expect(
      evaluateObservation(ACQUIRED_DEMONSTRATED, declare("not_acquired")),
    ).toEqual(change("declaration_revised", "not_acquired", "declared"));
    expect(
      evaluateObservation(PARTIAL_DEMONSTRATED, declare("partial")),
    ).toEqual(change("declaration_revised", "partial", "declared"));
    expect(evaluateObservation(ACQUIRED_INFERRED, declare("acquired"))).toEqual(
      change("declaration_revised", "acquired", "declared"),
    );
  });

  it("treats a repeated identical declaration as confirmation", () => {
    expect(evaluateObservation(ACQUIRED_DECLARED, declare("acquired"))).toEqual(
      noChange("declaration_confirmed"),
    );
    expect(evaluateObservation(PARTIAL_DECLARED, declare("partial"))).toEqual(
      noChange("declaration_confirmed"),
    );
  });
});

describe("mastery policy: independent successful demonstration", () => {
  it("one correct independent response establishes acquired/demonstrated from any state", () => {
    for (const current of CURRENTS) {
      const decision = evaluateObservation(
        current,
        demo("correct", "independent"),
      );
      if (current === ACQUIRED_DEMONSTRATED) {
        expect(decision).toEqual(noChange("demonstration_confirmed"));
      } else {
        expect(decision).toEqual(
          change(
            current === UNKNOWN
              ? "demonstration_established"
              : "demonstration_superseded",
            "acquired",
            "demonstrated",
          ),
        );
      }
    }
  });

  it("supersedes a declared estimate and an earlier demonstrated basis", () => {
    expect(
      evaluateObservation(ACQUIRED_DECLARED, demo("correct", "independent")),
    ).toEqual(change("demonstration_superseded", "acquired", "demonstrated"));
    expect(
      evaluateObservation(PARTIAL_DEMONSTRATED, demo("correct", "independent")),
    ).toEqual(change("demonstration_superseded", "acquired", "demonstrated"));
  });
});

describe("mastery policy: assisted and partial performances", () => {
  it("establishes partial/demonstrated from unknown and not_acquired only", () => {
    expect(evaluateObservation(UNKNOWN, demo("correct", "assisted"))).toEqual(
      change("assisted_established", "partial", "demonstrated"),
    );
    expect(
      evaluateObservation(NA_INFERRED, demo("partial", "independent")),
    ).toEqual(change("assisted_established", "partial", "demonstrated"));
    expect(
      evaluateObservation(NA_DECLARED, demo("partial", "assisted")),
    ).toEqual(change("assisted_established", "partial", "demonstrated"));
  });

  it("never establishes acquired/demonstrated", () => {
    for (const current of CURRENTS) {
      expect(
        asChanged(evaluateObservation(current, demo("correct", "assisted")))
          .next?.state,
      ).not.toBe("acquired");
      expect(
        asChanged(evaluateObservation(current, demo("partial", "independent")))
          .next?.state,
      ).not.toBe("acquired");
    }
  });

  it("re-bases a partial estimate to demonstrated provenance", () => {
    expect(
      evaluateObservation(PARTIAL_INFERRED, demo("correct", "assisted")),
    ).toEqual(change("assisted_rebased", "partial", "demonstrated"));
    expect(
      evaluateObservation(PARTIAL_DECLARED, demo("partial", "assisted")),
    ).toEqual(change("assisted_rebased", "partial", "demonstrated"));
    expect(
      evaluateObservation(PARTIAL_DEMONSTRATED, demo("partial", "assisted")),
    ).toEqual(noChange("assisted_confirmed"));
  });

  it("never downgrades an acquired estimate, in any provenance", () => {
    for (const current of [
      ACQUIRED_INFERRED,
      ACQUIRED_DECLARED,
      ACQUIRED_DEMONSTRATED,
    ]) {
      expect(evaluateObservation(current, demo("correct", "assisted"))).toEqual(
        noChange("assisted_no_downgrade"),
      );
      expect(
        evaluateObservation(current, demo("partial", "independent")),
      ).toEqual(noChange("assisted_no_downgrade"));
    }
  });

  it("repeated assisted/partial successes never accumulate into acquired", () => {
    let estimate = defaultEstimate();
    for (let index = 0; index < 5; index += 1) {
      const decision = evaluateObservation(
        estimate,
        demo("partial", "assisted"),
      );
      expect(decision.disposition).toBe("admit");
      if (decision.disposition === "admit" && decision.change) {
        estimate = decision.next;
      }
    }
    expect(estimate).toEqual(PARTIAL_DEMONSTRATED);
    for (let index = 0; index < 5; index += 1) {
      const decision = evaluateObservation(
        estimate,
        demo("correct", "assisted"),
      );
      expect(decision.disposition).toBe("admit");
      if (decision.disposition !== "admit" || !decision.change) {
        expect(decision).toEqual(noChange("assisted_confirmed"));
      }
    }
  });
});

describe("mastery policy: ordinary failure versus material contrary evidence", () => {
  it("an ordinary failed answer never demotes any estimate", () => {
    for (const current of CURRENTS) {
      for (const autonomy of ["independent", "assisted"] as const) {
        expect(
          evaluateObservation(current, demo("incorrect", autonomy)),
        ).toEqual(noChange("failure_recorded"));
      }
    }
  });

  it("material contrary evidence revises an acquired or partial estimate", () => {
    expect(
      evaluateObservation(
        ACQUIRED_DEMONSTRATED,
        demo("incorrect", "independent", "partial"),
      ),
    ).toEqual(change("contrary_revision", "partial", "demonstrated"));
    expect(
      evaluateObservation(
        ACQUIRED_DECLARED,
        demo("incorrect", "assisted", "not_acquired"),
      ),
    ).toEqual(change("contrary_revision", "not_acquired", "demonstrated"));
    expect(
      evaluateObservation(
        PARTIAL_INFERRED,
        demo("incorrect", "independent", "not_acquired"),
      ),
    ).toEqual(change("contrary_revision", "not_acquired", "demonstrated"));
    expect(
      evaluateObservation(
        PARTIAL_DECLARED,
        demo("incorrect", "independent", "partial"),
      ),
    ).toEqual(change("contrary_revision", "partial", "demonstrated"));
    expect(
      evaluateObservation(
        PARTIAL_DEMONSTRATED,
        demo("incorrect", "assisted", "partial"),
      ),
    ).toEqual(noChange("contrary_confirmed"));
  });

  it("rejects contrary claims that do not contradict an existing capability", () => {
    expect(
      evaluateObservation(UNKNOWN, demo("incorrect", "independent", "partial")),
    ).toEqual(reject("contrary_requires_capability"));
    expect(
      evaluateObservation(
        NA_INFERRED,
        demo("incorrect", "independent", "not_acquired"),
      ),
    ).toEqual(reject("contrary_requires_capability"));
    expect(
      evaluateObservation(
        NA_DECLARED,
        demo("incorrect", "assisted", "partial"),
      ),
    ).toEqual(reject("contrary_requires_capability"));
  });

  it("rejects contrary claims built on a non-failed performance", () => {
    expect(
      evaluateObservation(
        ACQUIRED_DEMONSTRATED,
        demo("correct", "independent", "partial"),
      ),
    ).toEqual(reject("contrary_requires_failure"));
    expect(
      evaluateObservation(
        ACQUIRED_DEMONSTRATED,
        demo("partial", "independent", "not_acquired"),
      ),
    ).toEqual(reject("contrary_requires_failure"));
  });
});

describe("mastery policy: structural invariants", () => {
  it("unknown is distinct from not_acquired", () => {
    expect(UNKNOWN.state).not.toBe(NA_INFERRED.state);
    expect(
      asChanged(evaluateObservation(UNKNOWN, infer("not_acquired"))).change,
    ).toBe(true);
    expect(
      asChanged(evaluateObservation(NA_INFERRED, declare("unknown"))).change,
    ).toBe(true);
    // An inference cannot re-open an established estimate as merely unknown.
    expect(
      asChanged(evaluateObservation(NA_DECLARED, infer("not_acquired"))).change,
    ).toBe(false);
  });

  it("never yields an estimate whose unknown state carries provenance", () => {
    for (const current of CURRENTS) {
      const observations: PolicyObservation[] = [
        infer("partial"),
        declare("acquired"),
        demo("correct", "independent"),
        demo("partial", "assisted"),
        demo("incorrect", "independent"),
        declare("unknown"),
        demo("incorrect", "assisted", "partial"),
      ];
      for (const observation of observations) {
        const decision = asChanged(evaluateObservation(current, observation));
        if (decision.change) {
          if (decision.next.state === "unknown") {
            expect(decision.next.provenance).toBeNull();
          } else {
            expect(decision.next.provenance).not.toBeNull();
          }
        }
      }
    }
  });

  it("time is not an input and cannot influence a transition", () => {
    // The policy type exposes no clock, date or age anywhere: the same
    // (current, observation) pair always decides identically.
    const a = evaluateObservation(
      ACQUIRED_DEMONSTRATED,
      demo("correct", "independent"),
    );
    const b = evaluateObservation(
      ACQUIRED_DEMONSTRATED,
      demo("correct", "independent"),
    );
    expect(a).toEqual(b);
    // An acquired skill stays acquired under any non-contrary observation,
    // whatever happened before or how long ago.
    expect(
      asChanged(
        evaluateObservation(
          ACQUIRED_DEMONSTRATED,
          demo("incorrect", "independent"),
        ),
      ).change,
    ).toBe(false);
    expect(
      asChanged(
        evaluateObservation(ACQUIRED_DEMONSTRATED, infer("not_acquired")),
      ).change,
    ).toBe(false);
  });

  it("exposes one explicit policy version", () => {
    expect(MASTERY_POLICY_VERSION).toBe("1");
  });

  it("the policy operates on exactly one skill (no cross-skill propagation)", () => {
    // The decision is a function of (current, observation) alone: nothing
    // in the policy input names another skill, edge or prerequisite, so no
    // observation of one skill can appear in another skill's transition.
    const decision = evaluateObservation(
      UNKNOWN,
      demo("correct", "independent"),
    );
    expect(decision).toEqual(
      change("demonstration_established", "acquired", "demonstrated"),
    );
    expect(Object.keys(decision).sort()).toEqual(
      ["change", "disposition", "next", "reason", "supporting"].sort(),
    );
  });
});
