import { describe, expect, it } from "vitest";
import {
  canonicalConceptPair,
  graphAdditionInputSchema,
  graphConceptCreateInputSchema,
  graphDomainCreateInputSchema,
  graphDomainPageSchema,
  graphMembershipResultSchema,
  graphNeighborPageSchema,
  graphRelationInputSchema,
  graphSearchPageSchema,
  graphSkillCreateInputSchema,
  MAX_GRAPH_ADDITION_DOMAINS,
  MAX_GRAPH_ADDITION_RELATIONS,
  MAX_GRAPH_CURSOR_LENGTH,
  MAX_GRAPH_NAME_LENGTH,
  MAX_GRAPH_PAGE_SIZE,
  MAX_GRAPH_SCOPED_CURSOR_LENGTH,
  normalizeGraphName,
  pgTextArrayBytes,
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

// ---------------------------------------------------------------------------
// Maintainer review remediation (PR #26): storage-aligned validation,
// canonical uuid identities, cursor bound. Written against the reported
// defects; each "rejects" assertion reproduced an acceptance on the
// pre-remediation HEAD.
// ---------------------------------------------------------------------------

describe("storage-aligned text validation", () => {
  it("rejects a name whose NFKC form exceeds the 200-character storage limit", () => {
    // 67 U+FB03 ligatures normalize to 201 characters; 66 normalize to 198.
    expect(
      graphDomainCreateInputSchema.safeParse({ name: "ﬃ".repeat(67) }).success,
    ).toBe(false);
    expect(
      graphDomainCreateInputSchema.safeParse({ name: "ﬃ".repeat(66) }).success,
    ).toBe(true);
  });

  it("rejects capabilities and criteria whose NFKC form exceeds the storage limit", () => {
    const over = {
      capability: "ﬃ".repeat(167), // -> 501 normalized characters (limit 500)
      criterion: "Names a thing.",
      depth: "foundational" as const,
    };
    expect(graphSkillCreateInputSchema.safeParse(over).success).toBe(false);
    const edge = {
      capability: "ﬃ".repeat(166), // -> 498 normalized characters
      criterion: "Names a thing.",
      depth: "foundational" as const,
    };
    expect(graphSkillCreateInputSchema.safeParse(edge).success).toBe(true);
  });

  it("rejects a whitespace-only success criterion", () => {
    expect(
      graphSkillCreateInputSchema.safeParse({
        capability: "Explain whitespace criteria",
        criterion: "   ",
        depth: "foundational",
      }).success,
    ).toBe(false);
  });

  it("rejects aliases beyond the SQL byte ceiling and accepts the exact boundary", () => {
    const over = {
      name: "PSF",
      definition: "Point spread function",
      aliases: Array.from({ length: 8 }, () => "物".repeat(200)),
    };
    expect(graphConceptCreateInputSchema.safeParse(over).success).toBe(false);
    // 8 x 166 CJK characters = 3993 stored bytes, under the 4000 ceiling.
    const edge = {
      name: "PSF",
      definition: "Point spread function",
      aliases: Array.from({ length: 8 }, () => "物".repeat(166)),
    };
    expect(graphConceptCreateInputSchema.safeParse(edge).success).toBe(true);
  });

  it("rejects the same invalid values inside atomic additions", () => {
    const base = { idempotencyKey: uuid("c") };
    expect(
      graphAdditionInputSchema.safeParse({
        ...base,
        domains: [{ ref: "d", name: "ﬃ".repeat(67) }],
      }).success,
    ).toBe(false);
    expect(
      graphAdditionInputSchema.safeParse({
        ...base,
        skills: [
          {
            ref: "s",
            capability: "Explain additions",
            criterion: "   ",
            depth: "foundational",
          },
        ],
      }).success,
    ).toBe(false);
    expect(
      graphAdditionInputSchema.safeParse({
        ...base,
        concepts: [
          {
            ref: "c",
            name: "Concept",
            definition: "Definition.",
            aliases: Array.from({ length: 8 }, () => "物".repeat(200)),
          },
        ],
      }).success,
    ).toBe(false);
  });

  it("keeps accepting maximum-length legitimate international text", () => {
    expect(
      graphDomainCreateInputSchema.safeParse({ name: "物".repeat(200) })
        .success,
    ).toBe(true);
    expect(
      graphConceptCreateInputSchema.safeParse({
        name: "概念",
        definition: "定".repeat(2000),
      }).success,
    ).toBe(true);
  });
});

describe("canonical uuid identities", () => {
  it("lowercases uuid inputs at the shared boundary", () => {
    const parsed = graphRelationInputSchema.parse({
      kind: "association",
      conceptAId: "AB111111-1111-4111-8111-111111111111",
      conceptBId: "aA222222-2222-4222-8222-222222222222",
    });
    expect(parsed).toEqual({
      kind: "association",
      conceptAId: "ab111111-1111-4111-8111-111111111111",
      conceptBId: "aa222222-2222-4222-8222-222222222222",
    });
  });

  it("canonicalizes node parents, batch parents and endpoints alike", () => {
    const upper = "AB111111-1111-4111-8111-111111111111";
    const domain = graphDomainCreateInputSchema.parse({
      name: "Domain",
      parentId: upper,
      idempotencyKey: "CD333333-3333-4333-8333-333333333333",
    });
    expect(domain.parentId).toBe("ab111111-1111-4111-8111-111111111111");
    expect(domain.idempotencyKey).toBe("cd333333-3333-4333-8333-333333333333");
    const addition = graphAdditionInputSchema.parse({
      idempotencyKey: "CD333333-3333-4333-8333-333333333333",
      domains: [{ ref: "d", name: "Child", parentId: upper }],
      relations: [
        { kind: "domain_concept", domainId: upper, conceptId: upper },
      ],
    });
    expect(addition.domains[0]!.parentId).toBe(
      "ab111111-1111-4111-8111-111111111111",
    );
    expect(addition.relations[0]).toEqual({
      kind: "domain_concept",
      domainId: "ab111111-1111-4111-8111-111111111111",
      conceptId: "ab111111-1111-4111-8111-111111111111",
    });
  });
});

describe("pagination cursor bound", () => {
  it("accepts a server-sized cursor for a maximum-length skill capability", () => {
    // A 500-character ASCII capability_norm encodes to a 752-character
    // base64url cursor; the response contract must accept it.
    expect(
      graphSearchPageSchema.safeParse({
        candidates: [],
        nextAfter: "A".repeat(752),
      }).success,
    ).toBe(true);
  });

  it("accepts cursors up to the derived maximum and rejects longer ones", () => {
    const max = "A".repeat(MAX_GRAPH_CURSOR_LENGTH);
    expect(
      graphSearchPageSchema.safeParse({ candidates: [], nextAfter: max })
        .success,
    ).toBe(true);
    expect(
      graphDomainPageSchema.safeParse({ domains: [], nextAfter: max }).success,
    ).toBe(true);
    expect(
      graphSearchPageSchema.safeParse({ candidates: [], nextAfter: `${max}A` })
        .success,
    ).toBe(false);
    expect(
      graphDomainPageSchema.safeParse({ domains: [], nextAfter: `${max}A` })
        .success,
    ).toBe(false);
  });
});

describe("pgTextArrayBytes", () => {
  // Expected byte counts verified against a real PostgreSQL 18 array output:
  // SELECT octet_length(ARRAY[...]::text) — see the graph integration suite
  // for the end-to-end differential assertion.
  it("counts empty and bare elements", () => {
    expect(pgTextArrayBytes([])).toBe(2); // {}
    expect(pgTextArrayBytes(["ab"])).toBe(4); // {ab}
    expect(pgTextArrayBytes(["café", "😀", "x\\ty"])).toBe(20);
  });

  it("counts quoting and escaping exactly as array_out does", () => {
    expect(pgTextArrayBytes(["null", "Null", "nUlL", "ab"])).toBe(25);
    expect(
      pgTextArrayBytes([
        "NULL",
        "a b",
        'x"y',
        "p\\q",
        "",
        " pad ",
        "a,b",
        "{",
        "}",
        "ab",
        " ",
        "\n",
      ]),
    ).toBe(63);
    expect(pgTextArrayBytes(["x" + String.fromCharCode(9) + "y"])).toBe(7); // a real tab is quoted, not escaped
  });
});

// ---------------------------------------------------------------------------
// Maintainer review remediation, second round (PR #26): PostgreSQL-compatible
// text well-formedness. PostgreSQL text cannot store U+0000 and UTF-8 cannot
// encode unpaired surrogates (the driver would silently replace them with
// U+FFFD), so both are rejected verbatim at the contract boundary.
// ---------------------------------------------------------------------------

describe("PostgreSQL-compatible text well-formedness", () => {
  const NUL = String.fromCharCode(0);
  const loneHigh = String.fromCharCode(0xd800);
  const loneLow = String.fromCharCode(0xdc00);

  it("rejects NUL characters in every persisted text field", () => {
    expect(
      graphDomainCreateInputSchema.safeParse({ name: `a${NUL}b` }).success,
    ).toBe(false);
    expect(
      graphDomainCreateInputSchema.safeParse({
        name: "Domain",
        description: `a${NUL}b`,
      }).success,
    ).toBe(false);
    expect(
      graphConceptCreateInputSchema.safeParse({
        name: "Concept",
        definition: `a${NUL}b`,
      }).success,
    ).toBe(false);
    expect(
      graphConceptCreateInputSchema.safeParse({
        name: "Concept",
        definition: "Definition.",
        aliases: [`a${NUL}b`],
      }).success,
    ).toBe(false);
    expect(
      graphSkillCreateInputSchema.safeParse({
        capability: `a${NUL}b`,
        criterion: "Criterion.",
        depth: "foundational",
      }).success,
    ).toBe(false);
    expect(
      graphSkillCreateInputSchema.safeParse({
        capability: "Capability.",
        criterion: `a${NUL}b`,
        depth: "foundational",
      }).success,
    ).toBe(false);
  });

  it("rejects unpaired surrogates (ill-formed UTF-16)", () => {
    for (const bad of [loneHigh, loneLow, `a${loneHigh}b`, `a${loneLow}b`]) {
      expect(
        graphDomainCreateInputSchema.safeParse({ name: bad }).success,
      ).toBe(false);
      expect(
        graphSkillCreateInputSchema.safeParse({
          capability: bad,
          criterion: "Criterion.",
          depth: "foundational",
        }).success,
      ).toBe(false);
      expect(
        graphConceptCreateInputSchema.safeParse({
          name: "Concept",
          definition: bad,
        }).success,
      ).toBe(false);
      expect(
        graphDomainCreateInputSchema.safeParse({
          name: "Domain",
          description: bad,
        }).success,
      ).toBe(false);
    }
  });

  it("rejects the same text inside atomic additions", () => {
    const base = { idempotencyKey: uuid("c") };
    expect(
      graphAdditionInputSchema.safeParse({
        ...base,
        domains: [{ ref: "d", name: `a${NUL}b` }],
      }).success,
    ).toBe(false);
    expect(
      graphAdditionInputSchema.safeParse({
        ...base,
        domains: [{ ref: "d", name: "Domain", description: `a${NUL}b` }],
      }).success,
    ).toBe(false);
    expect(
      graphAdditionInputSchema.safeParse({
        ...base,
        concepts: [{ ref: "c", name: "Concept", definition: `a${loneHigh}b` }],
      }).success,
    ).toBe(false);
    expect(
      graphAdditionInputSchema.safeParse({
        ...base,
        concepts: [
          {
            ref: "c",
            name: "Concept",
            definition: "Definition.",
            aliases: [`a${loneLow}b`],
          },
        ],
      }).success,
    ).toBe(false);
    expect(
      graphAdditionInputSchema.safeParse({
        ...base,
        skills: [
          {
            ref: "s",
            capability: `a${NUL}b`,
            criterion: "Criterion.",
            depth: "foundational",
          },
        ],
      }).success,
    ).toBe(false);
  });

  it("preserves valid international Unicode and scientific notation", () => {
    expect(
      graphDomainCreateInputSchema.safeParse({
        name: "Café " + String.fromCodePoint(0x1f600) + " Ⅷ",
      }).success,
    ).toBe(true);
    expect(
      graphSkillCreateInputSchema.safeParse({
        capability: "Explain h-bar and x² in dW/dt notation",
        criterion: "Writes énergie balance in own words",
        depth: "advanced",
      }).success,
    ).toBe(true);
  });
});

describe("P2.0-F2a neighbor page contract", () => {
  const domain = {
    id: uuid("1"),
    name: "Optics",
    description: null,
    parentId: null,
    lifecycle: "active",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const concept = {
    id: uuid("2"),
    name: "Diffraction",
    definition: "Wave spreading.",
    aliases: [],
    lifecycle: "active",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const skill = {
    id: uuid("3"),
    capability: "Predict Fraunhofer diffraction",
    criterion: "Names the pattern.",
    depth: "intermediate",
    lifecycle: "active",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const neighbor = {
    skillId: uuid("4"),
    capability: "Explain Fourier optics",
    depth: "foundational",
  };
  const association = { conceptId: uuid("5"), name: "Interference" };
  const cursor = "A".repeat(MAX_GRAPH_CURSOR_LENGTH);

  it("accepts every neighbor kind with bounded items and a bounded cursor", () => {
    const pages = [
      { kind: "domain_children", items: [domain] },
      { kind: "domain_concepts", items: [concept] },
      { kind: "concept_domains", items: [domain] },
      { kind: "concept_skills", items: [skill] },
      { kind: "concept_associations", items: [association] },
      { kind: "skill_concepts", items: [concept] },
      { kind: "skill_prerequisites", items: [neighbor] },
      { kind: "skill_dependents", items: [neighbor] },
    ];
    for (const page of pages) {
      expect(
        graphNeighborPageSchema.safeParse({ ...page, nextAfter: cursor })
          .success,
      ).toBe(true);
      expect(
        graphNeighborPageSchema.safeParse({ ...page, nextAfter: null }).success,
      ).toBe(true);
    }
  });

  it("rejects unknown kinds, oversized pages and foreign fields", () => {
    expect(
      graphNeighborPageSchema.safeParse({
        kind: "domain_grandchildren",
        items: [],
        nextAfter: null,
      }).success,
    ).toBe(false);
    expect(
      graphNeighborPageSchema.safeParse({
        kind: "domain_children",
        items: Array.from({ length: MAX_GRAPH_PAGE_SIZE + 1 }, () => domain),
        nextAfter: null,
      }).success,
    ).toBe(false);
    expect(
      graphNeighborPageSchema.safeParse({
        kind: "domain_children",
        items: [domain],
        nextAfter: null,
        truncated: true,
      }).success,
    ).toBe(false);
  });

  it("accepts the membership result and rejects non-boolean answers", () => {
    expect(
      graphMembershipResultSchema.safeParse({
        kind: "domain_concept",
        exists: true,
      }).success,
    ).toBe(true);
    expect(
      graphMembershipResultSchema.safeParse({
        kind: "domain_parent",
        exists: false,
      }).success,
    ).toBe(true);
    expect(
      graphMembershipResultSchema.safeParse({
        kind: "association",
        exists: true,
      }).success,
    ).toBe(false);
    expect(
      graphMembershipResultSchema.safeParse({ kind: "concept_skill" }).success,
    ).toBe(false);
  });

  it("keeps the native bound at 4088 and the scoped HTTP bound at 4188", () => {
    // R1: MAX_GRAPH_CURSOR_LENGTH is the native (agent/Pi) contract bound and
    // must stay exactly at the pre-F2a value so the admitted capability
    // fingerprint is unchanged. The scoped Atlas HTTP bound is separate.
    expect(MAX_GRAPH_CURSOR_LENGTH).toBe(4088);
    expect(MAX_GRAPH_SCOPED_CURSOR_LENGTH).toBe(4188);
    // The neighbor page schema accepts the scoped bound but rejects beyond it.
    expect(
      graphNeighborPageSchema.safeParse({
        kind: "domain_children",
        items: [],
        nextAfter: "A".repeat(MAX_GRAPH_SCOPED_CURSOR_LENGTH),
      }).success,
    ).toBe(true);
    expect(
      graphNeighborPageSchema.safeParse({
        kind: "domain_children",
        items: [],
        nextAfter: "A".repeat(MAX_GRAPH_SCOPED_CURSOR_LENGTH + 1),
      }).success,
    ).toBe(false);
    // The native page schemas keep the 4088 bound.
    expect(
      graphDomainPageSchema.safeParse({
        domains: [],
        nextAfter: "A".repeat(MAX_GRAPH_CURSOR_LENGTH + 1),
      }).success,
    ).toBe(false);
  });
});
