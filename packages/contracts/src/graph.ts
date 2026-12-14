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
 * aliases are normalized deterministically (NFKC, lowercased, whitespace
 * collapsed) so the server can offer bounded, stably ordered candidates, and
 * the caller decides to reuse an existing id or deliberately propose a
 * distinct node. Similar text is a candidate signal, never proof of
 * equivalence, so nothing here merges or deduplicates automatically.
 *
 * Node ids are UUIDs with one canonical identity: every id in a request is
 * lowercased at this shared boundary, so ownership checks, batch references,
 * self-edge detection, association ordering and idempotency fingerprints all
 * see the same identity whatever casing the client sent, matching
 * PostgreSQL's canonical uuid text form. Pagination cursors are opaque
 * server artifacts bounded by MAX_GRAPH_CURSOR_LENGTH; a request carrying a
 * cursor that is not exactly a server-shaped cursor is rejected.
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
/**
 * Storage ceiling the migration places on the concept alias arrays:
 * CHECK (octet_length(aliases::text) <= 4000 AND octet_length(aliases_norm::text) <= 4000).
 */
export const MAX_GRAPH_ALIASES_BYTES = 4_000;
/**
 * Bound on one encoded pagination cursor, derived worst-case end to end so
 * that every server-generated cursor is accepted by both the response and
 * the request contracts:
 *  - the cursor's normalized sort key is at most MAX_GRAPH_CAPABILITY_LENGTH
 *    code points (the largest *_norm column a cursor sorts over, enforced by
 *    the migration's char_length CHECK and re-validated by the input
 *    contracts' normalized-length rule);
 *  - one code point costs at most six JSON bytes: a BMP control character
 *    escapes to \u00XX (six ASCII bytes), while a raw astral code point costs
 *    four bytes and a quote or backslash two;
 *  - the fixed envelope {"rank":3,"norm":"","id":""} (36-character uuid) is
 *    64 ASCII bytes, the larger of the listing and search forms;
 *  - base64url emits four characters per three bytes.
 * A 500-character ASCII capability_norm encodes to a 752-character cursor;
 * the reachable worst case (a 500-code-point norm of control characters) is
 * 4088, exactly the bound.
 *
 * P2.0-F2a R1: this is the native (agent/Pi) cursor contract bound and is
 * deliberately unchanged from pre-F2a main — the agent read input/result
 * schemas embed it, and therefore the admitted workspaceReadCapabilitySha256.
 * The learner-facing Atlas HTTP surface uses scoped cursors bounded by
 * MAX_GRAPH_SCOPED_CURSOR_LENGTH instead.
 */
const CURSOR_ENVELOPE_BYTES = 64;
export const MAX_GRAPH_CURSOR_LENGTH =
  4 * Math.ceil((CURSOR_ENVELOPE_BYTES + 6 * MAX_GRAPH_CAPABILITY_LENGTH) / 3);

/**
 * P2.0-F2a: bound on one encoded *scoped* cursor on the learner-facing Atlas
 * HTTP surface only. Same derivation as MAX_GRAPH_CURSOR_LENGTH, but the
 * envelope additionally carries the 64-character lowercase-hex scope digest
 * ({"rank":3,"norm":"","id":"","scope":""} = 140 ASCII bytes), so the
 * reachable worst case is 4188. Never used by the native agent schemas.
 */
const SCOPED_CURSOR_ENVELOPE_BYTES = 140;
export const MAX_GRAPH_SCOPED_CURSOR_LENGTH =
  4 *
  Math.ceil(
    (SCOPED_CURSOR_ENVELOPE_BYTES + 6 * MAX_GRAPH_CAPABILITY_LENGTH) / 3,
  );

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

const uuid = z
  .string()
  .uuid()
  .transform((value) => value.toLowerCase());
/**
 * PostgreSQL-compatible text well-formedness, the minimal rule every string
 * the graph persists, searches or paginates on must satisfy: PostgreSQL
 * `text` cannot store U+0000, and an unpaired UTF-16 surrogate cannot be
 * encoded to UTF-8 (the driver would silently replace it with U+FFFD,
 * mutating learner text). Failing values are rejected verbatim at the
 * shared boundary — never replaced, stripped or truncated — so they can
 * never reach SQL as an internal error or a silent mutation.
 */
export function isValidGraphText(value: string): boolean {
  if (value.includes(String.fromCharCode(0))) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xdc00 && code <= 0xdfff) return false; // lone low surrogate
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false; // lone high
      index += 1; // a well-formed pair advances as one code point
    }
  }
  return true;
}

/**
 * One learner-facing text field whose value is also a search key, validated
 * against the storage contract end to end before any SQL runs:
 *  - the raw input bound is the published limit (UTF-16 code units);
 *  - the normalized form must be non-empty and at most `normMax` code
 *    points, mirroring the migration's char_length CHECK on the *_norm
 *    column, because NFKC compatibility decomposition can expand text
 *    (U+FB03 "ﬃ" -> "ffi", U+2167 "Ⅷ" -> "viii") well beyond the raw bound;
 *  - nothing is truncated or rewritten: values that do not fit are rejected
 *    as controlled validation errors, never handed to the database.
 */
function graphTextField(inputMax: number, normMax: number, label: string) {
  return z
    .string()
    .min(1)
    .max(inputMax)
    .superRefine((value, ctx) => {
      if (!isValidGraphText(value)) {
        ctx.addIssue({
          code: "custom",
          message: `${label} must not contain NUL or unpaired surrogates.`,
        });
        return;
      }
      const norm = normalizeGraphName(value);
      if (norm.length === 0) {
        ctx.addIssue({
          code: "custom",
          message: `${label} must contain a normalizable character.`,
        });
      } else if (graphCharLength(norm) > normMax) {
        ctx.addIssue({
          code: "custom",
          message: `${label} normalizes to ${graphCharLength(norm)} characters, over the ${normMax}-character storage limit.`,
        });
      }
    });
}
const name = graphTextField(
  MAX_GRAPH_NAME_LENGTH,
  MAX_GRAPH_NAME_LENGTH,
  "Name",
);
const capability = graphTextField(
  MAX_GRAPH_CAPABILITY_LENGTH,
  MAX_GRAPH_CAPABILITY_LENGTH,
  "Capability",
);
const criterion = graphTextField(
  MAX_GRAPH_CRITERION_LENGTH,
  MAX_GRAPH_CRITERION_LENGTH,
  "Criterion",
);
const idempotencyKey = uuid;
/** A concept definition: raw-bound learner text with no normalized column. */
const definition = z
  .string()
  .min(1)
  .max(MAX_GRAPH_DEFINITION_LENGTH)
  .refine(isValidGraphText, {
    message: "Definition must not contain NUL or unpaired surrogates.",
  })
  .refine((value) => normalizeGraphName(value).length >= 1, {
    message: "Definition must contain a normalizable character.",
  });
/** A domain description: optional learner text with no normalized column. */
const description = z
  .string()
  .max(MAX_GRAPH_DESCRIPTION_LENGTH)
  .refine(isValidGraphText, {
    message: "Description must not contain NUL or unpaired surrogates.",
  });
const aliases = z
  .array(name)
  .max(MAX_GRAPH_ALIASES)
  .superRefine((list, ctx) => {
    // The migration ceilings the stored array literals in bytes, not per
    // element, so the whole array (raw and normalized) is measured with the
    // exact PostgreSQL array-output size before any SQL runs. Every alias
    // already carries a non-empty normalized form (the `name` field rule),
    // so the normalized array has the same length as the raw one.
    const norm = list.map((alias) => normalizeGraphName(alias));
    if (pgTextArrayBytes(list) > MAX_GRAPH_ALIASES_BYTES) {
      ctx.addIssue({
        code: "custom",
        message: `Aliases exceed the ${MAX_GRAPH_ALIASES_BYTES}-byte storage ceiling.`,
      });
    }
    if (pgTextArrayBytes(norm) > MAX_GRAPH_ALIASES_BYTES) {
      ctx.addIssue({
        code: "custom",
        message: `Aliases normalize to more than the ${MAX_GRAPH_ALIASES_BYTES}-byte storage ceiling.`,
      });
    }
  });

/**
 * Counts Unicode code points the way PostgreSQL's char_length does. A JS
 * string's .length counts UTF-16 code units, which diverges for astral text
 * (two units per code point); storage CHECKs count code points.
 */
export function graphCharLength(value: string): number {
  let count = 0;
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  for (const _ of value) count += 1;
  return count;
}

/**
 * Exact byte size of the PostgreSQL array literal that array_out produces
 * for one text[] value — the representation the migration's
 * octet_length(aliases::text) CHECK measures. Mirrors PostgreSQL's
 * array-output rule: an element is double-quoted iff it is empty, equals the
 * word NULL in any case, or contains an array delimiter or quote-worthy
 * character ({, }, ", comma, backslash or ASCII whitespace); inside quotes
 * a double quote or backslash is escaped by a preceding backslash. Non-ASCII
 * characters never trigger quoting and count in their UTF-8 width. A
 * differential test asserts byte equality against a real PostgreSQL.
 */
export function pgTextArrayBytes(elements: readonly string[]): number {
  let bytes = 2; // the surrounding braces
  for (let index = 0; index < elements.length; index += 1) {
    if (index > 0) bytes += 1; // the element separator
    const element = elements[index]!;
    const quoted =
      element.length === 0 ||
      element.toLowerCase() === "null" ||
      /[\t\n\v\f\r {}",\\]/.test(element);
    let elementBytes = 0;
    for (const char of element) {
      if (quoted && (char === '"' || char === "\\")) {
        elementBytes += 2; // escaped by a preceding backslash
      } else {
        const code = char.codePointAt(0)!;
        elementBytes +=
          code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
      }
    }
    bytes += elementBytes + (quoted ? 2 : 0);
  }
  return bytes;
}

/**
 * Deterministic name normalization shared by the server and every client:
 * Unicode NFKC, JavaScript toLowerCase (a simple case mapping, not full
 * Unicode case folding), whitespace collapsed to single spaces, trimmed.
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
    description: description.optional(),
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
    definition,
    aliases: aliases.optional(),
    idempotencyKey: idempotencyKey.optional(),
  })
  .strict();
export type GraphConceptCreateInput = z.input<
  typeof graphConceptCreateInputSchema
>;

export const graphSkillCreateInputSchema = z
  .object({
    capability,
    criterion,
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

export const graphRef = z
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
    description: description.optional(),
    parentRef: graphRef.optional(),
    parentId: uuid.optional(),
  })
  .strict();
export type GraphAdditionDomain = z.input<typeof graphAdditionDomainSchema>;

export const graphAdditionConceptSchema = z
  .object({
    ref: graphRef,
    name,
    definition,
    aliases: aliases.optional(),
  })
  .strict();
export type GraphAdditionConcept = z.input<typeof graphAdditionConceptSchema>;

export const graphAdditionSkillSchema = z
  .object({
    ref: graphRef,
    capability,
    criterion,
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
    nextAfter: z.string().max(MAX_GRAPH_CURSOR_LENGTH).nullable(),
  })
  .strict();
export type GraphDomainPage = z.infer<typeof graphDomainPageSchema>;

/**
 * P2.0-F2a: the learner-facing Atlas HTTP variant of the domain page. Identical
 * shape, but `nextAfter` may be a scoped cursor bounded by
 * MAX_GRAPH_SCOPED_CURSOR_LENGTH. The native agent result schema keeps
 * graphDomainPageSchema (and its pre-F2a fingerprint) untouched.
 */
export const atlasDomainPageSchema = z
  .object({
    domains: z.array(graphDomainSchema).max(MAX_GRAPH_PAGE_SIZE),
    nextAfter: z.string().max(MAX_GRAPH_SCOPED_CURSOR_LENGTH).nullable(),
  })
  .strict();
export type AtlasDomainPage = z.infer<typeof atlasDomainPageSchema>;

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
    nextAfter: z.string().max(MAX_GRAPH_CURSOR_LENGTH).nullable(),
  })
  .strict();
export type GraphSearchPage = z.infer<typeof graphSearchPageSchema>;

/**
 * P2.0-F2a: the learner-facing Atlas HTTP variant of the search page; see
 * atlasDomainPageSchema. The native agent result schema keeps
 * graphSearchPageSchema untouched.
 */
export const atlasSearchPageSchema = z
  .object({
    candidates: z.array(graphSearchCandidateSchema).max(MAX_GRAPH_PAGE_SIZE),
    nextAfter: z.string().max(MAX_GRAPH_SCOPED_CURSOR_LENGTH).nullable(),
  })
  .strict();
export type AtlasSearchPage = z.infer<typeof atlasSearchPageSchema>;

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

// ---------------------------------------------------------------------------
// P2.0-F2a: bounded collection reads and direct membership verification
// ---------------------------------------------------------------------------

/**
 * The eight collection-scoped one-hop relation pages of the Atlas read
 * foundation. Each kind names one relation and one direction; a page request
 * also names the source node, so every page is scoped to exactly one
 * collection of one owned entity.
 */
export const graphNeighborKindSchema = z.enum([
  "domain_children",
  "domain_concepts",
  "concept_domains",
  "concept_skills",
  "concept_associations",
  "skill_concepts",
  "skill_prerequisites",
  "skill_dependents",
]);
export type GraphNeighborKind = z.infer<typeof graphNeighborKindSchema>;

/** Default page size for the learner-facing neighbor collections. */
export const DEFAULT_GRAPH_NEIGHBOR_PAGE_SIZE = 25;

/** One associated concept reference (the other end of an association). */
export const graphConceptAssociationSchema = z
  .object({ conceptId: uuid, name: z.string() })
  .strict();
export type GraphConceptAssociation = z.infer<
  typeof graphConceptAssociationSchema
>;

const neighborNextAfter = z
  .string()
  .max(MAX_GRAPH_SCOPED_CURSOR_LENGTH)
  .nullable();

/**
 * One bounded page of one relation collection of one owned source node
 * (P2.0-F2a Atlas read foundation). Items are the full neighbor records,
 * ordered by the canonical (name_norm | capability_norm, id) keyset with a
 * unique id tie-breaker; `nextAfter` is null exactly on the last page. The
 * SQL LIMIT bounds the rows the statement returns to `limit + 1`; the rows
 * the planner examines are bounded by this source's own adjacency fanout,
 * never by another source's. The cursor is scoped to (kind, sourceId)
 * (MAX_GRAPH_SCOPED_CURSOR_LENGTH) and rejected when replayed against any
 * other collection. This schema is HTTP-only: the native agent neighbor
 * result schema keeps the pre-F2a MAX_GRAPH_CURSOR_LENGTH bound.
 */
export const graphNeighborPageSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("domain_children"),
      items: z.array(graphDomainSchema).max(MAX_GRAPH_PAGE_SIZE),
      nextAfter: neighborNextAfter,
    })
    .strict(),
  z
    .object({
      kind: z.literal("domain_concepts"),
      items: z.array(graphConceptSchema).max(MAX_GRAPH_PAGE_SIZE),
      nextAfter: neighborNextAfter,
    })
    .strict(),
  z
    .object({
      kind: z.literal("concept_domains"),
      items: z.array(graphDomainSchema).max(MAX_GRAPH_PAGE_SIZE),
      nextAfter: neighborNextAfter,
    })
    .strict(),
  z
    .object({
      kind: z.literal("concept_skills"),
      items: z.array(graphSkillSchema).max(MAX_GRAPH_PAGE_SIZE),
      nextAfter: neighborNextAfter,
    })
    .strict(),
  z
    .object({
      kind: z.literal("concept_associations"),
      items: z.array(graphConceptAssociationSchema).max(MAX_GRAPH_PAGE_SIZE),
      nextAfter: neighborNextAfter,
    })
    .strict(),
  z
    .object({
      kind: z.literal("skill_concepts"),
      items: z.array(graphConceptSchema).max(MAX_GRAPH_PAGE_SIZE),
      nextAfter: neighborNextAfter,
    })
    .strict(),
  z
    .object({
      kind: z.literal("skill_prerequisites"),
      items: z.array(graphSkillNeighborSchema).max(MAX_GRAPH_PAGE_SIZE),
      nextAfter: neighborNextAfter,
    })
    .strict(),
  z
    .object({
      kind: z.literal("skill_dependents"),
      items: z.array(graphSkillNeighborSchema).max(MAX_GRAPH_PAGE_SIZE),
      nextAfter: neighborNextAfter,
    })
    .strict(),
]);
export type GraphNeighborPage = z.infer<typeof graphNeighborPageSchema>;

/**
 * The direct relationship kinds a contextual breadcrumb must verify before
 * it is shown: a domain's direct parent, a domain↔concept membership, or a
 * concept↔skill membership. These are the only membership questions the
 * Atlas asks; each maps to one indexed row lookup, never a page scan and never
 * a foreign-identifier existence probe.
 */
export const graphMembershipKindSchema = z.enum([
  "domain_parent",
  "domain_concept",
  "concept_skill",
]);
export type GraphMembershipKind = z.infer<typeof graphMembershipKindSchema>;

/**
 * Answer of one direct membership verification. `exists` is always computed
 * under the caller's principal and RLS, so a foreign or nonexistent target id
 * simply yields false and never reveals whether the id exists elsewhere.
 */
export const graphMembershipResultSchema = z
  .object({
    kind: graphMembershipKindSchema,
    exists: z.boolean(),
  })
  .strict();
export type GraphMembershipResult = z.infer<typeof graphMembershipResultSchema>;
