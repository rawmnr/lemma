import { z } from "zod";

/**
 * P2.0-A personal knowledge graph contract (version 1).
 *
 * The graph is one learner's private intellectual map: domains (the same
 * product concept earlier drafts called *topics*) organize disciplines,
 * concepts are reusable knowledge objects and skills are atomic assessable
 * capabilities. A concept or skill has one stable identity per learner no
 * matter how many domains reference it, so reusing existing knowledge across
 * domains is a matter of adding relations to an existing id, never of
 * duplicating the node. Only the five known relations of the learning core
 * exist (domain hierarchy, domain↔concept, concept↔skill, skill→skill
 * prerequisite, symmetric concept association); there is no generic edge type.
 *
 * Search-before-create is a client workflow over these contracts: names and
 * aliases are normalized deterministically (NFKC, case-folded, whitespace
 * collapsed) so the server can offer bounded, stably ordered candidates, and
 * the caller decides to reuse an existing id or deliberately propose a
 * distinct node. Similar text is a candidate signal, never proof of
 * equivalence, so nothing here merges or deduplicates automatically.
 *
 * Depth classifies what a skill's capability asks of the learner
 * (foundational/intermediate/advanced); it is not mastery and nothing in this
 * contract carries evidence or an estimate. Depth is fixed at creation:
 * redefining an existing skill into a materially different capability is not
 * an operation this contract offers.
 */

/** Longest accepted name for a domain, concept or alias. */
export const MAX_GRAPH_NAME_LENGTH = 200;
/** Longest accepted domain description. */
export const MAX_GRAPH_DESCRIPTION_LENGTH = 2_000;
/** Longest accepted concept definition. */
export const MAX_GRAPH_DEFINITION_LENGTH = 2_000;
/** Aliases per concept (each bounded by MAX_GRAPH_NAME_LENGTH). */
export const MAX_GRAPH_ALIASES = 8;
/** Longest accepted skill capability statement. */
export const MAX_GRAPH_CAPABILITY_LENGTH = 500;
/** Longest accepted skill success criterion. */
export const MAX_GRAPH_CRITERION_LENGTH = 1_000;
/** Domains one atomic graph addition may create. */
export const MAX_GRAPH_ADDITION_DOMAINS = 12;
/** Concepts one atomic graph addition may create. */
export const MAX_GRAPH_ADDITION_CONCEPTS = 50;
/** Skills one atomic graph addition may create. */
export const MAX_GRAPH_ADDITION_SKILLS = 50;
/** Relations one atomic graph addition may create. */
export const MAX_GRAPH_ADDITION_RELATIONS = 150;
/** Default and maximum page size for search and listing. */
export const MAX_GRAPH_PAGE_SIZE = 100;
/** Hard cap on any one neighborhood section in a detail response. */
export const MAX_GRAPH_NEIGHBORHOOD_SIZE = 200;
/** Longest accepted search text. */
export const MAX_GRAPH_QUERY_LENGTH = 200;

export const graphDepthSchema = z.enum([
  "foundational",
  "intermediate",
  "advanced",
]);
export type GraphDepth = z.infer<typeof graphDepthSchema>;

export const graphLifecycleSchema = z.enum(["active", "archived"]);
export type GraphLifecycle = z.infer<typeof graphLifecycleSchema>;

export const graphSearchKindSchema = z.enum(["domain", "concept", "skill"]);
export type GraphSearchKind = z.infer<typeof graphSearchKindSchema>;

/** How a search candidate matched the query; lower ranks sort first. */
export const graphMatchSchema = z.enum([
  "exact",
  "alias",
  "prefix",
  "contains",
  "criterion",
]);
export type GraphMatch = z.infer<typeof graphMatchSchema>;

const uuid = z.string().uuid();
const name = z
  .string()
  .min(1)
  .max(MAX_GRAPH_NAME_LENGTH)
  .refine((value) => normalizeGraphName(value).length >= 1, {
    message: "Name must contain a normalizable character.",
  });
const idempotencyKey = uuid;

/**
 * Deterministic name normalization shared by the server and every client:
 * Unicode NFKC, case-folding, whitespace collapsed to single spaces, trimmed.
 * The server stores this form in `*_norm` columns; it is a lookup key, not a
 * display string, and it never proves two nodes are the same.
 */
export function normalizeGraphName(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Canonical order of one symmetric concept association: the pair is stored
 * once, with the lexicographically smaller concept id first, so A→B and B→A
 * are the same relation and duplicates are detectable by one unique key.
 * Ids are compared in the database's canonical lowercase form, which orders
 * exactly like PostgreSQL's native uuid comparison, so the application rule
 * and the storage constraint agree for any input casing. The caller must
 * reject equal ids before canonicalizing.
 */
export function canonicalConceptPair(
  conceptAId: string,
  conceptBId: string,
): { conceptAId: string; conceptBId: string } {
  const a = conceptAId.toLowerCase();
  const b = conceptBId.toLowerCase();
  return a < b
    ? { conceptAId, conceptBId }
    : { conceptAId: conceptBId, conceptBId: conceptAId };
}

export const graphDomainSchema = z
  .object({
    id: uuid,
    name: z.string().min(1).max(MAX_GRAPH_NAME_LENGTH),
    description: z.string().max(MAX_GRAPH_DESCRIPTION_LENGTH).nullable(),
    parentId: uuid.nullable(),
    lifecycle: graphLifecycleSchema,
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .strict();
export type GraphDomain = z.infer<typeof graphDomainSchema>;

export const graphConceptSchema = z
  .object({
    id: uuid,
    name: z.string().min(1).max(MAX_GRAPH_NAME_LENGTH),
    definition: z.string().min(1).max(MAX_GRAPH_DEFINITION_LENGTH),
    aliases: z
      .array(z.string().min(1).max(MAX_GRAPH_NAME_LENGTH))
      .max(MAX_GRAPH_ALIASES),
    lifecycle: graphLifecycleSchema,
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .strict();
export type GraphConcept = z.infer<typeof graphConceptSchema>;

export const graphSkillSchema = z
  .object({
    id: uuid,
    capability: z.string().min(1).max(MAX_GRAPH_CAPABILITY_LENGTH),
    criterion: z.string().min(1).max(MAX_GRAPH_CRITERION_LENGTH),
    depth: graphDepthSchema,
    lifecycle: graphLifecycleSchema,
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .strict();
export type GraphSkill = z.infer<typeof graphSkillSchema>;

export const graphDomainCreateInputSchema = z
  .object({
    name,
    description: z.string().max(MAX_GRAPH_DESCRIPTION_LENGTH).optional(),
    parentId: uuid.optional(),
    idempotencyKey: idempotencyKey.optional(),
  })
  .strict();
export type GraphDomainCreateInput = z.input<
  typeof graphDomainCreateInputSchema
>;

export const graphConceptCreateInputSchema = z
  .object({
    name,
    definition: z
      .string()
      .min(1)
      .max(MAX_GRAPH_DEFINITION_LENGTH)
      .refine((value) => normalizeGraphName(value).length >= 1, {
        message: "Definition must contain a normalizable character.",
      }),
    aliases: z.array(name).max(MAX_GRAPH_ALIASES).optional(),
    idempotencyKey: idempotencyKey.optional(),
  })
  .strict();
export type GraphConceptCreateInput = z.input<
  typeof graphConceptCreateInputSchema
>;

export const graphSkillCreateInputSchema = z
  .object({
    capability: z
      .string()
      .min(1)
      .max(MAX_GRAPH_CAPABILITY_LENGTH)
      .refine((value) => normalizeGraphName(value).length >= 1, {
        message: "Capability must contain a normalizable character.",
      }),
    criterion: z.string().min(1).max(MAX_GRAPH_CRITERION_LENGTH),
    depth: graphDepthSchema,
    idempotencyKey: idempotencyKey.optional(),
  })
  .strict();
export type GraphSkillCreateInput = z.input<typeof graphSkillCreateInputSchema>;

export const graphDomainCreatedSchema = z
  .object({ domain: graphDomainSchema, replayed: z.boolean() })
  .strict();
export type GraphDomainCreated = z.infer<typeof graphDomainCreatedSchema>;
export const graphConceptCreatedSchema = z
  .object({ concept: graphConceptSchema, replayed: z.boolean() })
  .strict();
export type GraphConceptCreated = z.infer<typeof graphConceptCreatedSchema>;
export const graphSkillCreatedSchema = z
  .object({ skill: graphSkillSchema, replayed: z.boolean() })
  .strict();
export type GraphSkillCreated = z.infer<typeof graphSkillCreatedSchema>;

/** One stored relation, as it exists in exactly one relation table. */
const domainConceptRelationSchema = z
  .object({
    kind: z.literal("domain_concept"),
    domainId: uuid,
    conceptId: uuid,
    createdAt: z.iso.datetime(),
  })
  .strict();
const conceptSkillRelationSchema = z
  .object({
    kind: z.literal("concept_skill"),
    conceptId: uuid,
    skillId: uuid,
    createdAt: z.iso.datetime(),
  })
  .strict();
const prerequisiteRelationSchema = z
  .object({
    kind: z.literal("prerequisite"),
    prerequisiteSkillId: uuid,
    dependentSkillId: uuid,
    createdAt: z.iso.datetime(),
  })
  .strict();
const associationRelationSchema = z
  .object({
    kind: z.literal("association"),
    conceptAId: uuid,
    conceptBId: uuid,
    createdAt: z.iso.datetime(),
  })
  .strict();

export const graphRelationSchema = z.discriminatedUnion("kind", [
  domainConceptRelationSchema,
  conceptSkillRelationSchema,
  prerequisiteRelationSchema,
  associationRelationSchema,
]);
export type GraphRelation = z.infer<typeof graphRelationSchema>;

/** Request for one relation; existing nodes are referenced by id only. */
export const graphRelationInputSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("domain_concept"),
      domainId: uuid,
      conceptId: uuid,
      idempotencyKey: idempotencyKey.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("concept_skill"),
      conceptId: uuid,
      skillId: uuid,
      idempotencyKey: idempotencyKey.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("prerequisite"),
      prerequisiteSkillId: uuid,
      dependentSkillId: uuid,
      idempotencyKey: idempotencyKey.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("association"),
      conceptAId: uuid,
      conceptBId: uuid,
      idempotencyKey: idempotencyKey.optional(),
    })
    .strict(),
]);
export type GraphRelationInput = z.input<typeof graphRelationInputSchema>;

export const graphRelationCreatedSchema = z.discriminatedUnion("kind", [
  domainConceptRelationSchema.extend({ replayed: z.boolean() }),
  conceptSkillRelationSchema.extend({ replayed: z.boolean() }),
  prerequisiteRelationSchema.extend({ replayed: z.boolean() }),
  associationRelationSchema.extend({ replayed: z.boolean() }),
]);
export type GraphRelationCreated = z.infer<typeof graphRelationCreatedSchema>;

const graphRef = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, {
    message:
      "A batch ref is 1..64 characters of letters, digits, '.', '_' or '-'.",
  });

/**
 * A domain created inside one atomic graph addition. `parentRef` must name a
 * domain created earlier in the same batch; `parentId` must be an existing
 * domain of the same owner. The hierarchy is append-only, so a new domain can
 * never become its own ancestor.
 */
export const graphAdditionDomainSchema = z
  .object({
    ref: graphRef,
    name,
    description: z.string().max(MAX_GRAPH_DESCRIPTION_LENGTH).optional(),
    parentRef: graphRef.optional(),
    parentId: uuid.optional(),
  })
  .strict();
export type GraphAdditionDomain = z.input<typeof graphAdditionDomainSchema>;

export const graphAdditionConceptSchema = z
  .object({
    ref: graphRef,
    name,
    definition: z
      .string()
      .min(1)
      .max(MAX_GRAPH_DEFINITION_LENGTH)
      .refine((value) => normalizeGraphName(value).length >= 1, {
        message: "Definition must contain a normalizable character.",
      }),
    aliases: z.array(name).max(MAX_GRAPH_ALIASES).optional(),
  })
  .strict();
export type GraphAdditionConcept = z.input<typeof graphAdditionConceptSchema>;

export const graphAdditionSkillSchema = z
  .object({
    ref: graphRef,
    capability: z
      .string()
      .min(1)
      .max(MAX_GRAPH_CAPABILITY_LENGTH)
      .refine((value) => normalizeGraphName(value).length >= 1, {
        message: "Capability must contain a normalizable character.",
      }),
    criterion: z.string().min(1).max(MAX_GRAPH_CRITERION_LENGTH),
    depth: graphDepthSchema,
  })
  .strict();
export type GraphAdditionSkill = z.input<typeof graphAdditionSkillSchema>;

/** One relation inside an atomic addition; endpoints may be batch refs or existing ids. */
export const graphAdditionRelationSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("domain_concept"),
      domainRef: graphRef.optional(),
      domainId: uuid.optional(),
      conceptRef: graphRef.optional(),
      conceptId: uuid.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("concept_skill"),
      conceptRef: graphRef.optional(),
      conceptId: uuid.optional(),
      skillRef: graphRef.optional(),
      skillId: uuid.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("prerequisite"),
      prerequisiteSkillRef: graphRef.optional(),
      prerequisiteSkillId: uuid.optional(),
      dependentSkillRef: graphRef.optional(),
      dependentSkillId: uuid.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("association"),
      conceptARef: graphRef.optional(),
      conceptAId: uuid.optional(),
      conceptBRef: graphRef.optional(),
      conceptBId: uuid.optional(),
    })
    .strict(),
]);
export type GraphAdditionRelation = z.input<typeof graphAdditionRelationSchema>;

const additionArrays = {
  domains: z
    .array(graphAdditionDomainSchema)
    .max(MAX_GRAPH_ADDITION_DOMAINS)
    .default([]),
  concepts: z
    .array(graphAdditionConceptSchema)
    .max(MAX_GRAPH_ADDITION_CONCEPTS)
    .default([]),
  skills: z
    .array(graphAdditionSkillSchema)
    .max(MAX_GRAPH_ADDITION_SKILLS)
    .default([]),
  relations: z
    .array(graphAdditionRelationSchema)
    .max(MAX_GRAPH_ADDITION_RELATIONS)
    .default([]),
};

/**
 * One bounded, atomic graph addition: every node and relation in it commits
 * together or not at all. `idempotencyKey` is required, so a retried addition
 * with the same key and the same content replays its recorded result instead
 * of duplicating the graph.
 */
export const graphAdditionInputSchema = z
  .object({
    idempotencyKey,
    ...additionArrays,
  })
  .strict()
  .superRefine((input, ctx) => {
    const refs = new Set<string>();
    const duplicateRef = (ref: string, path: (string | number)[]) => {
      if (refs.has(ref)) {
        ctx.addIssue({
          code: "custom",
          path,
          message: `Batch ref "${ref}" is used more than once.`,
        });
      }
      refs.add(ref);
    };
    input.domains.forEach((domain, index) =>
      duplicateRef(domain.ref, ["domains", index, "ref"]),
    );
    input.concepts.forEach((concept, index) =>
      duplicateRef(concept.ref, ["concepts", index, "ref"]),
    );
    input.skills.forEach((skill, index) =>
      duplicateRef(skill.ref, ["skills", index, "ref"]),
    );
  });
export type GraphAdditionInput = z.input<typeof graphAdditionInputSchema>;

export const graphAdditionResultSchema = z
  .object({
    domains: z.array(graphDomainSchema),
    concepts: z.array(graphConceptSchema),
    skills: z.array(graphSkillSchema),
    relations: z.array(graphRelationSchema),
    replayed: z.boolean(),
  })
  .strict();
export type GraphAdditionResult = z.infer<typeof graphAdditionResultSchema>;

/** One page of a keyset-paginated list; `nextAfter` is null on the last page. */
export const graphDomainPageSchema = z
  .object({
    domains: z.array(graphDomainSchema).max(MAX_GRAPH_PAGE_SIZE),
    nextAfter: z.string().max(512).nullable(),
  })
  .strict();
export type GraphDomainPage = z.infer<typeof graphDomainPageSchema>;

export const graphSearchCandidateSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("domain"),
      domain: graphDomainSchema,
      match: graphMatchSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("concept"),
      concept: graphConceptSchema,
      match: graphMatchSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("skill"),
      skill: graphSkillSchema,
      match: graphMatchSchema,
    })
    .strict(),
]);
export type GraphSearchCandidate = z.infer<typeof graphSearchCandidateSchema>;

export const graphSearchPageSchema = z
  .object({
    candidates: z.array(graphSearchCandidateSchema).max(MAX_GRAPH_PAGE_SIZE),
    nextAfter: z.string().max(512).nullable(),
  })
  .strict();
export type GraphSearchPage = z.infer<typeof graphSearchPageSchema>;

export const graphDomainDetailSchema = z
  .object({
    domain: graphDomainSchema,
    parent: graphDomainSchema.nullable(),
    children: z.array(graphDomainSchema).max(MAX_GRAPH_NEIGHBORHOOD_SIZE),
    childrenTruncated: z.boolean(),
    concepts: z.array(graphConceptSchema).max(MAX_GRAPH_NEIGHBORHOOD_SIZE),
    conceptsTruncated: z.boolean(),
  })
  .strict();
export type GraphDomainDetail = z.infer<typeof graphDomainDetailSchema>;
export const graphConceptDetailSchema = z
  .object({
    concept: graphConceptSchema,
    domains: z.array(graphDomainSchema).max(MAX_GRAPH_NEIGHBORHOOD_SIZE),
    domainsTruncated: z.boolean(),
    skills: z.array(graphSkillSchema).max(MAX_GRAPH_NEIGHBORHOOD_SIZE),
    skillsTruncated: z.boolean(),
    associations: z
      .array(z.object({ conceptId: uuid, name: z.string() }).strict())
      .max(MAX_GRAPH_NEIGHBORHOOD_SIZE),
    associationsTruncated: z.boolean(),
  })
  .strict();
export type GraphConceptDetail = z.infer<typeof graphConceptDetailSchema>;

export const graphSkillNeighborSchema = z
  .object({
    skillId: uuid,
    capability: z.string(),
    depth: graphDepthSchema,
  })
  .strict();
export type GraphSkillNeighbor = z.infer<typeof graphSkillNeighborSchema>;

export const graphSkillDetailSchema = z
  .object({
    skill: graphSkillSchema,
    concepts: z.array(graphConceptSchema).max(MAX_GRAPH_NEIGHBORHOOD_SIZE),
    conceptsTruncated: z.boolean(),
    prerequisites: z
      .array(graphSkillNeighborSchema)
      .max(MAX_GRAPH_NEIGHBORHOOD_SIZE),
    prerequisitesTruncated: z.boolean(),
    dependents: z
      .array(graphSkillNeighborSchema)
      .max(MAX_GRAPH_NEIGHBORHOOD_SIZE),
    dependentsTruncated: z.boolean(),
  })
  .strict();
export type GraphSkillDetail = z.infer<typeof graphSkillDetailSchema>;
