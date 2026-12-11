import { describe, expect, it } from "vitest";
import {
  canonicalConceptPair,
  graphAdditionInputSchema,
  graphConceptCreateInputSchema,
  graphDomainCreateInputSchema,
  graphRelationInputSchema,
  graphSkillCreateInputSchema,
  MAX_GRAPH_ADDITION_DOMAINS,
  MAX_GRAPH_ADDITION_RELATIONS,
  MAX_GRAPH_NAME_LENGTH,
  normalizeGraphName,
} from "./graph.js";

const uuid = (n: string) =>
  `${n.repeat(8)}-${n.repeat(4)}-4${n.repeat(3)}-8${n.repeat(3)}-${n.repeat(12)}`;

describe("normalizeGraphName", () => {
  it("collapses whitespace, case-folds and trims deterministically", () => {
    expect(normalizeGraphName("  Fourier   Transform ")).toBe(
      "fourier transform",
    );
    expect(normalizeGraphName("CAUCHY\nINTEGRAL\tFORMULA")).toBe(
      "cauchy integral formula",
    );
  });

  it("applies Unicode NFKC compatibility folding", () => {
    // U+2160 ROMAN NUMERAL ONE has an NFKC compatibility decomposition to "i".
    expect(normalizeGraphName("\u2160")).toBe("i");
  });

  it("is idempotent", () => {
    const once = normalizeGraphName("  Saint-Venant   Principle ");
    expect(normalizeGraphName(once)).toBe(once);
  });
});

describe("canonicalConceptPair", () => {
  it("orders a symmetric pair independently of the request direction", () => {
    const forward = canonicalConceptPair(uuid("a"), uuid("b"));
    const backward = canonicalConceptPair(uuid("b"), uuid("a"));
    expect(forward).toEqual(backward);
    expect(forward.conceptAId).toBe(uuid("a"));
    expect(forward.conceptBId).toBe(uuid("b"));
  });

  it("is stable for an already-canonical pair", () => {
    const pair = canonicalConceptPair(uuid("b"), uuid("a"));
    expect(pair.conceptAId < pair.conceptBId).toBe(true);
  });

  it("orders mixed-case ids by the database's canonical lowercase form", () => {
    // Case-sensitive comparison would put "AB..." before "aA...", but the
    // database's uuid order (and its canonical text form) puts "aa..." first.
    const pair = canonicalConceptPair(
      "AB111111-1111-4111-8111-111111111111",
      "aA222222-2222-4222-8222-222222222222",
    );
    expect(pair.conceptAId).toBe("aA222222-2222-4222-8222-222222222222");
    expect(pair.conceptBId).toBe("AB111111-1111-4111-8111-111111111111");
  });
});

describe("input contracts", () => {
  it("rejects an invalid depth", () => {
    const result = graphSkillCreateInputSchema.safeParse({
      capability: "Explain Bernoulli's principle",
      criterion: "States the relation in own words",
      depth: "expert",
    });
    expect(result.success).toBe(false);
  });

  it("accepts each valid depth", () => {
    for (const depth of ["foundational", "intermediate", "advanced"]) {
      const result = graphSkillCreateInputSchema.safeParse({
        capability: "Explain Bernoulli's principle",
        criterion: "States the relation in own words",
        depth,
      });
      expect(result.success).toBe(true);
    }
  });

  it("rejects names that normalize to nothing", () => {
    const result = graphDomainCreateInputSchema.safeParse({ name: " " });
    expect(result.success).toBe(false);
  });

  it("bounds a name at the documented maximum", () => {
    const result = graphDomainCreateInputSchema.safeParse({
      name: "a".repeat(MAX_GRAPH_NAME_LENGTH + 1),
    });
    expect(result.success).toBe(false);
  });

  it("rejects unknown relation kinds and unknown keys", () => {
    expect(
      graphRelationInputSchema.safeParse({
        kind: "graph_edge",
        aId: uuid("a"),
        bId: uuid("b"),
      }).success,
    ).toBe(false);
    expect(
      graphRelationInputSchema.safeParse({
        kind: "association",
        conceptAId: uuid("a"),
        conceptBId: uuid("b"),
        extra: true,
      }).success,
    ).toBe(false);
  });

  it("accepts each relation kind with ids", () => {
    const cases = [
      { kind: "domain_concept", domainId: uuid("a"), conceptId: uuid("b") },
      { kind: "concept_skill", conceptId: uuid("a"), skillId: uuid("b") },
      {
        kind: "prerequisite",
        prerequisiteSkillId: uuid("a"),
        dependentSkillId: uuid("b"),
      },
      { kind: "association", conceptAId: uuid("a"), conceptBId: uuid("b") },
    ];
    for (const input of cases) {
      expect(graphRelationInputSchema.safeParse(input).success).toBe(true);
    }
  });

  it("bounds concept aliases and definition", () => {
    expect(
      graphConceptCreateInputSchema.safeParse({
        name: "PSF",
        definition: "Point spread function",
        aliases: Array.from({ length: 9 }, (_, i) => `alias-${i}`),
      }).success,
    ).toBe(false);
    expect(
      graphConceptCreateInputSchema.safeParse({
        name: "PSF",
        definition: "",
      }).success,
    ).toBe(false);
  });
});

describe("atomic addition bounds and refs", () => {
  const domain = (ref: string) => ({ ref, name: `Domain ${ref}` });
  const concept = (ref: string) => ({
    ref,
    name: `Concept ${ref}`,
    definition: `Definition of ${ref}.`,
  });

  it("requires an idempotency key", () => {
    const result = graphAdditionInputSchema.safeParse({
      domains: [domain("math")],
    });
    expect(result.success).toBe(false);
  });

  it("bounds the addition size", () => {
    const base = { idempotencyKey: uuid("c") };
    expect(
      graphAdditionInputSchema.safeParse({
        ...base,
        domains: Array.from(
          { length: MAX_GRAPH_ADDITION_DOMAINS + 1 },
          (_, i) => domain(`d${i}`),
        ),
      }).success,
    ).toBe(false);
    expect(
      graphAdditionInputSchema.safeParse({
        ...base,
        relations: Array.from(
          { length: MAX_GRAPH_ADDITION_RELATIONS + 1 },
          () => ({
            kind: "association" as const,
            conceptAId: uuid("a"),
            conceptBId: uuid("b"),
          }),
        ),
      }).success,
    ).toBe(false);
  });

  it("rejects a batch ref used twice", () => {
    const result = graphAdditionInputSchema.safeParse({
      idempotencyKey: uuid("c"),
      domains: [domain("optics")],
      concepts: [concept("optics")],
    });
    expect(result.success).toBe(false);
  });

  it("accepts a coherent addition with refs and existing ids", () => {
    const result = graphAdditionInputSchema.safeParse({
      idempotencyKey: uuid("c"),
      domains: [domain("optics")],
      concepts: [concept("psf")],
      skills: [
        {
          ref: "explain-psf",
          capability: "Explain what a point spread function is",
          criterion: "Describes the image of a point source",
          depth: "foundational",
        },
      ],
      relations: [
        { kind: "domain_concept", domainRef: "optics", conceptRef: "psf" },
        {
          kind: "concept_skill",
          conceptId: uuid("a"),
          skillRef: "explain-psf",
        },
        {
          kind: "prerequisite",
          prerequisiteSkillRef: "explain-psf",
          dependentSkillId: uuid("b"),
        },
      ],
    });
    expect(result.success).toBe(true);
  });
});
