import { describe, expect, it } from "vitest";
import { isValidGraphText } from "./graph.js";
import {
  masteryCorrectionInputSchema,
  masteryDeclarationInputSchema,
  masteryDemonstratedInputSchema,
  masteryInferredInputSchema,
  masteryObservationPageSchema,
  masteryObservationSchema,
  masteryProjectionSchema,
  MAX_MASTERY_BATCH_SIZE,
  MAX_MASTERY_CURSOR_LENGTH,
  MAX_MASTERY_PAGE_SIZE,
  MAX_MASTERY_RATIONALE_LENGTH,
  MASTERY_POLICY_VERSION,
} from "./mastery.js";

/**
 * P2.0-B contract tests: the shared validation boundary of the evidence and
 * mastery engine. Mirrors the P2.0-A remediation lessons — storage-aligned
 * text bounds counted in code points, PostgreSQL text well-formedness (NUL
 * and unpaired surrogates rejected verbatim), canonical UUID identities, and
 * strict inputs that admit no owner id or client-supplied provenance.
 */

const SKILL_ID = "01936A8B-7C1D-4E2F-9A3B-5D6E7F8A9B0C".toLowerCase();
const RUN_ID = "01936a8b-7c1d-4e2f-9a3b-5d6e7f8a9b0d";

describe("mastery contracts: enums", () => {
  it("accepts exactly the four states and three provenance values", () => {
    for (const state of ["unknown", "not_acquired", "partial", "acquired"]) {
      expect(
        masteryDeclarationInputSchema.safeParse({
          skillId: SKILL_ID,
          estimate: state,
          expectedRevision: 0,
        }).success,
      ).toBe(true);
    }
    for (const bad of ["mastered", "novice", "50%", ""]) {
      expect(
        masteryDeclarationInputSchema.safeParse({
          skillId: SKILL_ID,
          estimate: bad,
          expectedRevision: 0,
        }).success,
      ).toBe(false);
    }
  });

  it("an inference never targets unknown", () => {
    const base = {
      skillId: SKILL_ID,
      rationale: "Engineering background.",
      idempotencyKey: RUN_ID,
    };
    expect(
      masteryInferredInputSchema.safeParse({ ...base, estimate: "unknown" })
        .success,
    ).toBe(false);
    expect(
      masteryInferredInputSchema.safeParse({ ...base, estimate: "acquired" })
        .success,
    ).toBe(true);
  });

  it("a contrary revision only targets not_acquired or partial", () => {
    const base = {
      skillId: SKILL_ID,
      source: { kind: "tutor_question", runId: RUN_ID },
      outcome: "incorrect",
      autonomy: "independent",
      rationale: "The response contradicts the capability directly.",
      idempotencyKey: RUN_ID,
    };
    expect(masteryDemonstratedInputSchema.safeParse(base).success).toBe(true);
    expect(
      masteryDemonstratedInputSchema.safeParse({
        ...base,
        contrary: { targetState: "not_acquired" },
        expectedRevision: 1,
      }).success,
    ).toBe(true);
    for (const bad of ["acquired", "unknown", "partial ", ""]) {
      expect(
        masteryDemonstratedInputSchema.safeParse({
          ...base,
          contrary: { targetState: bad },
        }).success,
      ).toBe(false);
    }
  });

  it("outcome and autonomy admit exactly their three and two values", () => {
    const base = {
      skillId: SKILL_ID,
      source: { kind: "tutor_question", runId: RUN_ID },
      rationale: "Criterion met.",
      idempotencyKey: RUN_ID,
    };
    expect(
      masteryDemonstratedInputSchema.safeParse({
        ...base,
        outcome: "correct",
        autonomy: "independent",
      }).success,
    ).toBe(true);
    for (const bad of ["perfect", "correct ", "true", ""] as const) {
      expect(
        masteryDemonstratedInputSchema.safeParse({
          ...base,
          outcome: bad,
          autonomy: "independent",
        }).success,
      ).toBe(false);
    }
    expect(
      masteryDemonstratedInputSchema.safeParse({
        ...base,
        outcome: "correct",
        autonomy: "hinted",
      }).success,
    ).toBe(false);
  });
});

describe("mastery contracts: source trust boundary", () => {
  it("the only citable source kind is a committed tutor question", () => {
    const base = {
      skillId: SKILL_ID,
      outcome: "correct",
      autonomy: "independent",
      rationale: "Criterion met.",
      idempotencyKey: RUN_ID,
    };
    expect(
      masteryDemonstratedInputSchema.safeParse({
        ...base,
        source: { kind: "tutor_question", runId: RUN_ID },
      }).success,
    ).toBe(true);
    // An agent answer, a raw attachment and a fabricated kind are all
    // structurally not citable sources.
    for (const bad of [
      { kind: "tutor_answer", runId: RUN_ID },
      { kind: "ask_attachment", runId: RUN_ID },
      { kind: "learner_declaration" },
      { kind: "tutor_question" },
      {},
      { kind: "tutor_question", runId: "not-a-uuid" },
    ]) {
      expect(
        masteryDemonstratedInputSchema.safeParse({ ...base, source: bad })
          .success,
      ).toBe(false);
    }
  });

  it("no input admits an owner id or a client-supplied provenance", () => {
    const base = { skillId: SKILL_ID, estimate: "partial" as const };
    for (const extra of [
      { ownerId: "someone" },
      { owner_id: "someone" },
      { provenance: "demonstrated" },
      { userId: "someone" },
    ]) {
      expect(
        masteryDeclarationInputSchema.safeParse({ ...base, ...extra }).success,
      ).toBe(false);
      expect(
        masteryInferredInputSchema.safeParse({
          skillId: SKILL_ID,
          estimate: "partial",
          rationale: "Background.",
          idempotencyKey: RUN_ID,
          ...extra,
        }).success,
      ).toBe(false);
    }
    expect(
      masteryDemonstratedInputSchema.safeParse({
        skillId: SKILL_ID,
        source: { kind: "tutor_question", runId: RUN_ID },
        outcome: "correct",
        autonomy: "independent",
        rationale: "Criterion met.",
        idempotencyKey: RUN_ID,
        provenance: "demonstrated",
      }).success,
    ).toBe(false);
  });

  it("a correction requires its expected revision; other revisions optional", () => {
    const base = { estimate: "acquired" as const };
    expect(masteryCorrectionInputSchema.safeParse({ ...base }).success).toBe(
      false,
    );
    expect(
      masteryCorrectionInputSchema.safeParse({ ...base, expectedRevision: 0 })
        .success,
    ).toBe(true);
    for (const bad of [-1, 1.5, "3", NaN]) {
      expect(
        masteryCorrectionInputSchema.safeParse({
          ...base,
          expectedRevision: bad,
        }).success,
      ).toBe(false);
    }
    expect(
      masteryDeclarationInputSchema.safeParse({ ...base, skillId: SKILL_ID })
        .success,
    ).toBe(true);
  });

  it("canonicalizes UUID identities to the PostgreSQL lowercase form", () => {
    const parsed = masteryDemonstratedInputSchema.parse({
      skillId: SKILL_ID.toUpperCase(),
      source: { kind: "tutor_question", runId: RUN_ID.toUpperCase() },
      outcome: "correct",
      autonomy: "independent",
      rationale: "Criterion met.",
      idempotencyKey: RUN_ID.toUpperCase(),
    });
    expect(parsed.skillId).toBe(SKILL_ID);
    expect(parsed.source.runId).toBe(RUN_ID);
    expect(parsed.idempotencyKey).toBe(RUN_ID);
  });
});

describe("mastery contracts: storage-aligned text bounds", () => {
  const astral = "🜛"; // one astral code point: two UTF-16 units, one char_length

  it("bounds rationales by code points exactly as char_length does", () => {
    const base = {
      skillId: SKILL_ID,
      estimate: "partial" as const,
      idempotencyKey: RUN_ID,
    };
    const ok = masteryInferredInputSchema.safeParse({
      ...base,
      rationale: "x".repeat(MAX_MASTERY_RATIONALE_LENGTH),
    });
    expect(ok.success).toBe(true);
    expect(
      masteryInferredInputSchema.safeParse({
        ...base,
        rationale: "x".repeat(MAX_MASTERY_RATIONALE_LENGTH + 1),
      }).success,
    ).toBe(false);
    // Astral text is measured in code points, not UTF-16 units: 2000
    // astral code points are 4000 UTF-16 units and still storable.
    expect(
      masteryInferredInputSchema.safeParse({
        ...base,
        rationale: astral.repeat(MAX_MASTERY_RATIONALE_LENGTH),
      }).success,
    ).toBe(true);
    expect(
      masteryInferredInputSchema.safeParse({
        ...base,
        rationale: astral.repeat(MAX_MASTERY_RATIONALE_LENGTH + 1),
      }).success,
    ).toBe(false);
  });

  it("rejects NUL and unpaired surrogates verbatim, never rewriting them", () => {
    const invalid = [
      `bad${String.fromCharCode(0)}value`,
      `bad${String.fromCharCode(0xd800)}value`,
      `bad${String.fromCharCode(0xdc00)}value`,
    ];
    for (const bad of invalid) {
      expect(isValidGraphText(bad)).toBe(false);
      expect(
        masteryDemonstratedInputSchema.safeParse({
          skillId: SKILL_ID,
          source: { kind: "tutor_question", runId: RUN_ID },
          outcome: "correct",
          autonomy: "independent",
          rationale: bad,
          idempotencyKey: RUN_ID,
        }).success,
      ).toBe(false);
      expect(
        masteryDeclarationInputSchema.safeParse({
          skillId: SKILL_ID,
          estimate: "partial",
          note: bad,
        }).success,
      ).toBe(false);
    }
    // A well-formed surrogate pair is ordinary text and is preserved.
    const pair = " Bernoulli 𝕃ℯ𝓂𝓂𝒶 🜛";
    expect(isValidGraphText(pair)).toBe(true);
    const parsed = masteryDeclarationInputSchema.parse({
      skillId: SKILL_ID,
      estimate: "partial",
      note: pair,
    });
    expect(parsed.note).toBe(pair);
  });

  it("a declaration note is optional and may be empty; rationale never is", () => {
    expect(
      masteryDeclarationInputSchema.safeParse({
        skillId: SKILL_ID,
        estimate: "partial",
        note: "",
      }).success,
    ).toBe(true);
    expect(
      masteryInferredInputSchema.safeParse({
        skillId: SKILL_ID,
        estimate: "partial",
        rationale: "",
        idempotencyKey: RUN_ID,
      }).success,
    ).toBe(false);
    expect(
      masteryDemonstratedInputSchema.safeParse({
        skillId: SKILL_ID,
        source: { kind: "tutor_question", runId: RUN_ID },
        outcome: "correct",
        autonomy: "independent",
        rationale: "",
        idempotencyKey: RUN_ID,
      }).success,
    ).toBe(false);
  });
});

describe("mastery contracts: shapes and cursor bounds", () => {
  it("an observation view round-trips through its strict schema", () => {
    const observation = {
      id: RUN_ID,
      skillId: SKILL_ID,
      seq: 3,
      provenance: "demonstrated",
      source: { kind: "tutor_question", runId: RUN_ID, assessmentRunId: null },
      outcome: "correct",
      autonomy: "independent",
      proposedEstimate: null,
      contraryTarget: null,
      rationale: "The learner derived the result unprompted.",
      policyVersion: MASTERY_POLICY_VERSION,
      fromState: "partial",
      fromProvenance: "inferred",
      toState: "acquired",
      toProvenance: "demonstrated",
      reason: "demonstration_superseded",
      createdAt: new Date("2026-12-10T12:00:00Z").toISOString(),
    };
    expect(masteryObservationSchema.parse(observation)).toEqual(observation);
    expect(
      masteryObservationSchema.safeParse({ ...observation, seq: 0 }).success,
    ).toBe(false);
    expect(
      masteryObservationSchema.safeParse({ ...observation, extra: 1 }).success,
    ).toBe(false);
  });

  it("a projection carries the derived fields and rejects unknown ones", () => {
    const projection = {
      skillId: SKILL_ID,
      state: "unknown",
      provenance: null,
      supportingObservationId: null,
      revision: 0,
      lastDemonstratedAt: null,
      updatedAt: null,
    };
    expect(masteryProjectionSchema.parse(projection)).toEqual(projection);
    expect(
      masteryProjectionSchema.safeParse({
        ...projection,
        confidence: 0.9,
      }).success,
    ).toBe(false);
    // An unknown state must not carry provenance.
    expect(
      masteryProjectionSchema.safeParse({
        ...projection,
        state: "acquired",
        provenance: null,
      }).success,
    ).toBe(false);
  });

  it("bounds a history page and its cursor", () => {
    const observation = {
      id: RUN_ID,
      skillId: SKILL_ID,
      seq: 1,
      provenance: "declared",
      source: {
        kind: "learner_declaration",
        runId: null,
        assessmentRunId: null,
      },
      outcome: null,
      autonomy: null,
      proposedEstimate: "partial",
      contraryTarget: null,
      rationale: null,
      policyVersion: MASTERY_POLICY_VERSION,
      fromState: "unknown",
      fromProvenance: null,
      toState: "partial",
      toProvenance: "declared",
      reason: "declaration_established",
      createdAt: new Date("2026-12-10T12:00:00Z").toISOString(),
    };
    const page = masteryObservationPageSchema.parse({
      observations: Array.from(
        { length: MAX_MASTERY_PAGE_SIZE },
        (_, index) => ({ ...observation, seq: index + 1 }),
      ),
      nextAfter: "x".repeat(MAX_MASTERY_CURSOR_LENGTH),
    });
    expect(page.observations).toHaveLength(MAX_MASTERY_PAGE_SIZE);
    expect(() =>
      masteryObservationPageSchema.parse({
        observations: [...page.observations, { ...observation, seq: 101 }],
      }),
    ).toThrow();
    expect(() =>
      masteryObservationPageSchema.parse({
        observations: [],
        nextAfter: "x".repeat(MAX_MASTERY_CURSOR_LENGTH + 1),
      }),
    ).toThrow();
  });

  it("publishes the batch, page, cursor and rationale bounds", () => {
    expect(MAX_MASTERY_BATCH_SIZE).toBe(100);
    expect(MAX_MASTERY_PAGE_SIZE).toBe(100);
    expect(MAX_MASTERY_RATIONALE_LENGTH).toBe(2000);
    expect(MAX_MASTERY_CURSOR_LENGTH).toBe(64);
    expect(MASTERY_POLICY_VERSION).toBe("1");
  });
});

describe("mastery contracts: maintainer-review remediation (PR #27)", () => {
  const DEMONSTRATED_BASE = {
    skillId: SKILL_ID,
    source: { kind: "tutor_question", runId: RUN_ID },
    outcome: "incorrect",
    autonomy: "independent",
    rationale: "The response materially contradicts the capability.",
    idempotencyKey: RUN_ID,
  };

  it("a materially contrary observation requires its expected revision", () => {
    // Without the fence, a stale assessment computed against an older
    // projection could overwrite a newer explicit learner correction.
    expect(
      masteryDemonstratedInputSchema.safeParse({
        ...DEMONSTRATED_BASE,
        contrary: { targetState: "partial" },
      }).success,
    ).toBe(false);
    expect(
      masteryDemonstratedInputSchema.safeParse({
        ...DEMONSTRATED_BASE,
        contrary: { targetState: "partial" },
        expectedRevision: 3,
      }).success,
    ).toBe(true);
    // Ordinary demonstrations, inferences and corrections keep their
    // existing revision behavior (optional except the HTTP correction).
    expect(
      masteryDemonstratedInputSchema.safeParse({
        ...DEMONSTRATED_BASE,
        outcome: "correct",
      }).success,
    ).toBe(true);
    expect(
      masteryInferredInputSchema.safeParse({
        skillId: SKILL_ID,
        estimate: "partial",
        rationale: "Background.",
        idempotencyKey: RUN_ID,
      }).success,
    ).toBe(true);
    expect(
      masteryCorrectionInputSchema.safeParse({ estimate: "partial" }).success,
    ).toBe(false);
  });

  it("mandatory rationales must be non-blank and stay verbatim", () => {
    for (const blank of [" ", "\t\n ", "\u00a0"]) {
      expect(
        masteryInferredInputSchema.safeParse({
          skillId: SKILL_ID,
          estimate: "partial",
          rationale: blank,
          idempotencyKey: RUN_ID,
        }).success,
      ).toBe(false);
      expect(
        masteryDemonstratedInputSchema.safeParse({
          ...DEMONSTRATED_BASE,
          outcome: "correct",
          rationale: blank,
        }).success,
      ).toBe(false);
    }
    // The same mandatory field covers materially contradictory observations.
    expect(
      masteryDemonstratedInputSchema.safeParse({
        ...DEMONSTRATED_BASE,
        contrary: { targetState: "partial" },
        expectedRevision: 3,
        rationale: "   ",
      }).success,
    ).toBe(false);
    // Meaningful text is preserved verbatim, never trimmed or rewritten.
    const padded = "  Justified by the committed tutor exchange.  ";
    expect(
      masteryInferredInputSchema.parse({
        skillId: SKILL_ID,
        estimate: "partial",
        rationale: padded,
        idempotencyKey: RUN_ID,
      }).rationale,
    ).toBe(padded);
    // Optional declaration notes stay optional, blank ones included.
    expect(
      masteryDeclarationInputSchema.safeParse({
        skillId: SKILL_ID,
        estimate: "partial",
        note: " ",
      }).success,
    ).toBe(true);
  });

  it("agent-originated mutations require a stable idempotency key", () => {
    expect(
      masteryInferredInputSchema.safeParse({
        skillId: SKILL_ID,
        estimate: "partial",
        rationale: "Background.",
      }).success,
    ).toBe(false);
    expect(
      masteryDemonstratedInputSchema.safeParse({
        skillId: SKILL_ID,
        source: { kind: "tutor_question", runId: RUN_ID },
        outcome: "correct",
        autonomy: "independent",
        rationale: "Criterion met.",
      }).success,
    ).toBe(false);
    expect(
      masteryInferredInputSchema.safeParse({
        skillId: SKILL_ID,
        estimate: "partial",
        rationale: "Background.",
        idempotencyKey: RUN_ID,
      }).success,
    ).toBe(true);
    expect(
      masteryDemonstratedInputSchema.safeParse({
        ...DEMONSTRATED_BASE,
        outcome: "correct",
      }).success,
    ).toBe(true);
    // The explicit learner paths keep their existing semantics: the key
    // stays optional for declarations and HTTP corrections.
    expect(
      masteryDeclarationInputSchema.safeParse({
        skillId: SKILL_ID,
        estimate: "partial",
      }).success,
    ).toBe(true);
    expect(
      masteryCorrectionInputSchema.safeParse({
        estimate: "partial",
        expectedRevision: 0,
      }).success,
    ).toBe(true);
  });
});
