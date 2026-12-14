import { sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import type { z } from "zod";
import {
  canonicalConceptPair,
  canonicalJson,
  DEFAULT_AGENT_READ_PAGE_SIZE,
  graphAdditionInputSchema,
  graphAdditionResultSchema,
  graphConceptCreatedSchema,
  graphConceptCreateInputSchema,
  graphConceptDetailSchema,
  atlasDomainPageSchema,
  atlasSearchPageSchema,
  graphDomainCreatedSchema,
  graphDomainCreateInputSchema,
  graphDomainDetailSchema,
  graphDomainPageSchema,
  graphMembershipResultSchema,
  graphRelationCreatedSchema,
  graphRelationInputSchema,
  graphSearchPageSchema,
  graphSkillCreatedSchema,
  graphSkillCreateInputSchema,
  graphSkillDetailSchema,
  graphSkillNeighborSchema,
  isValidGraphText,
  MAX_AGENT_READ_PAGE_SIZE,
  MAX_GRAPH_CAPABILITY_LENGTH,
  MAX_GRAPH_NAME_LENGTH,
  MAX_GRAPH_PAGE_SIZE,
  MAX_GRAPH_QUERY_LENGTH,
  normalizeGraphName,
  type GraphAdditionResult,
  type GraphConcept,
  type GraphConceptCreated,
  type GraphConceptDetail,
  type GraphDomain,
  type GraphDomainCreated,
  type GraphDomainDetail,
  type GraphDomainPage,
  type GraphMembershipKind,
  type GraphMembershipResult,
  type GraphRelation,
  type GraphRelationCreated,
  type GraphSearchKind,
  type GraphSearchPage,
  type GraphSkill,
  type GraphSkillCreated,
  type GraphSkillDetail,
  type GraphSkillNeighbor,
} from "@lemma/contracts";
import {
  withPrincipal,
  type DbExecutor,
  type Principal,
} from "../db/principal.js";
import { ApiError } from "../http/errors.js";
import { firstZodIssueMessage } from "../http/errors.js";
import { lockUserBanned } from "../worker/lifecycle.js";
import {
  associationsOfConcept,
  claimGraphOperation,
  childDomainsOf,
  conceptsOfDomain,
  conceptsOfSkill,
  conceptHasSkill,
  cursorScopeDigest,
  decodeCursor,
  dependentSkillsOf,
  domainHasConcept,
  domainHasParent,
  domainsOfConcept,
  findConcept,
  findDomain,
  findSkill,
  firstMissingConcept,
  firstMissingDomain,
  firstMissingSkill,
  conceptHasFoundationalSkill,
  existsSkillPath,
  insertAssociation,
  insertConcept,
  insertConceptSkill,
  insertDomain,
  insertDomainConcept,
  insertPrerequisite,
  insertSkill,
  listDomainPage,
  listNeighborPage,
  mapConcept,
  mapDomain,
  mapSkill,
  prerequisiteSkillsOf,
  searchConcepts,
  searchDomains,
  searchSkills,
  settleGraphOperation,
  skillsOfConcept,
  type CursorExpectation,
  type DomainRow,
  type GraphCursor,
  type GraphNeighborRelation,
  type GraphRepo,
} from "./store.js";

/**
 * Business operations of the personal knowledge graph. Every operation is a
 * typed, transport-free function over (repo, principal, input): the same
 * functions serve the HTTP API today and future owner-scoped agent tools
 * without duplicating domain logic. The owner identity always comes from the
 * trusted principal, never from request data.
 *
 * Mutation invariants, enforced here and re-checked by the database:
 *  - every mutation runs under this owner's transaction-local advisory lock
 *    (`lemma:graph-mutation:<owner>`), so prerequisite-edge insertions and
 *    their acyclicity check are serialized per owner: two concurrent writers
 *    can never jointly create a cycle;
 *  - a disabled owner cannot mutate the graph;
 *  - relations reference only this owner's existing nodes (composite owner
 *    keys make cross-owner references impossible even below this layer);
 *  - self-edges and duplicate relations are rejected;
 *  - mapping a concept to a domain requires an active foundational skill on
 *    the concept (the learning-core rule that every mapped concept has at
 *    least an elementary explain/restate skill);
 *  - mutations with an idempotency key are exactly-once: a retry with the
 *    same key and content replays the recorded result; a reused key with
 *    different content is rejected.
 *
 * P2.0-A deliberately exposes no update, merge, split or delete: node
 * identities are stable, and redefining an existing skill into a materially
 * different capability is not an operation this increment offers.
 */

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Default candidate count for one search page. */
const DEFAULT_SEARCH_LIMIT = 25;

function graphFingerprint(kind: string, input: unknown): string {
  return createHash("sha256")
    .update(canonicalJson({ kind, input }), "utf8")
    .digest("hex");
}

export type MutationOutcome = Record<string, unknown> & {
  replayed?: boolean;
};

/**
 * One owner-serialized graph mutation. Lock acquisition order is uniform
 * across every writer: the account row is taken with SELECT ... FOR SHARE
 * (lockUserBanned, the disabled-owner refusal), then the owner-wide
 * transaction-local advisory lock, then the idempotency claim and the graph
 * rows, then the settle and commit — so no graph mutation can deadlock with
 * another.
 *
 * Exported since P2.0-B: the evidence and mastery engine reuses this exact
 * protocol for its own mutations (same advisory lock, same idempotency
 * log), so graph and mastery writes of one owner serialize against each
 * other and share one claim-or-replay mechanism instead of a second
 * idempotency subsystem.
 */
export async function runMutation(
  repo: GraphRepo,
  principal: Principal,
  kind: string,
  input: unknown,
  opKey: string | undefined,
  apply: (tx: DbExecutor) => Promise<Record<string, unknown>>,
): Promise<MutationOutcome> {
  return withPrincipal(repo.db, principal, async (tx) =>
    runMutationTx(tx, principal, kind, input, opKey, apply),
  );
}

/**
 * P2.0-D3: the same mutation protocol inside an already-open caller
 * transaction, so a staged proposal can be applied atomically with the run's
 * fenced success publication (no nested independent transaction can commit
 * a mutation before run finalization). The caller owns the transaction —
 * and therefore the account/job/run/owner-mutation lock ordering — exactly
 * as the standalone path does: account row first, owner-wide advisory lock,
 * idempotency claim, apply, settle.
 */
export async function runMutationTx(
  tx: DbExecutor,
  principal: Principal,
  kind: string,
  input: unknown,
  opKey: string | undefined,
  apply: (tx: DbExecutor) => Promise<Record<string, unknown>>,
): Promise<MutationOutcome> {
  if (await lockUserBanned(tx, principal.id)) {
    throw new ApiError(
      403,
      "OWNER_DISABLED",
      "Account is disabled; the knowledge graph cannot be modified.",
    );
  }
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended('lemma:graph-mutation:' || ${principal.id}, 0))`,
  );
  if (opKey === undefined) {
    const result = await apply(tx);
    return { ...result, replayed: false };
  }
  const claim = await claimGraphOperation(
    tx,
    principal.id,
    opKey,
    kind,
    graphFingerprint(kind, input),
  );
  if (claim.status === "conflict") {
    throw new ApiError(
      409,
      "OPERATION_CONFLICT",
      "Operation key was reused with different content.",
    );
  }
  if (claim.status === "replay") {
    const recorded = claim.result;
    if (typeof recorded !== "object" || recorded === null) {
      throw new ApiError(
        409,
        "OPERATION_CONFLICT",
        "Recorded operation result is unreadable.",
      );
    }
    return { ...(recorded as Record<string, unknown>), replayed: true };
  }
  const result = await apply(tx);
  await settleGraphOperation(tx, principal.id, opKey, result);
  return { ...result, replayed: false };
}

function requireUuid(id: string, what: string): string {
  if (!UUID_RE.test(id)) {
    throw new ApiError(400, "INVALID_REQUEST", `${what} must be a uuid.`);
  }
  // PostgreSQL compares uuids case-insensitively and stores the canonical
  // lowercase text form; the service speaks that same canonical identity.
  return id.toLowerCase();
}

/**
 * Parses raw input against a shared contract schema at the transport-free
 * boundary and converts a schema failure into a controlled 400 validation
 * error (the HTTP layer's parseBody reports the same shape), so a caller
 * that bypasses the routes — a future owner-scoped agent tool — can never
 * turn invalid text into an internal error.
 */
function parseInput<S extends z.ZodType>(schema: S, raw: unknown): z.output<S> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new ApiError(
      400,
      "VALIDATION_ERROR",
      firstZodIssueMessage(parsed.error.issues, "input"),
    );
  }
  return parsed.data;
}

function normalizedAliases(aliases: readonly string[] | undefined): {
  aliases: string[];
  aliasesNorm: string[];
} {
  const raw = aliases ?? [];
  const aliasesNorm = raw
    .map((alias) => normalizeGraphName(alias))
    .filter((alias) => alias.length > 0);
  return { aliases: [...raw], aliasesNorm };
}

// ---------------------------------------------------------------------------
// Node creation
// ---------------------------------------------------------------------------

export async function createDomain(
  repo: GraphRepo,
  principal: Principal,
  raw: unknown,
): Promise<GraphDomainCreated> {
  const input = parseInput(graphDomainCreateInputSchema, raw);
  const result = await runMutation(
    repo,
    principal,
    "domain.create",
    input,
    input.idempotencyKey,
    async (tx) => {
      if (input.parentId !== undefined) {
        const parent = await findDomain(tx, principal.id, input.parentId);
        if (!parent) {
          throw new ApiError(404, "NOT_FOUND", "Parent domain not found.");
        }
      }
      const domain = await insertDomain(tx, {
        ownerId: principal.id,
        name: input.name,
        nameNorm: normalizeGraphName(input.name),
        description: input.description ?? null,
        parentId: input.parentId ?? null,
      });
      return { domain };
    },
  );
  return graphDomainCreatedSchema.parse(result);
}

export async function addConcept(
  repo: GraphRepo,
  principal: Principal,
  raw: unknown,
): Promise<GraphConceptCreated> {
  const input = parseInput(graphConceptCreateInputSchema, raw);
  const result = await runMutation(
    repo,
    principal,
    "concept.create",
    input,
    input.idempotencyKey,
    async (tx) => {
      const concept = await insertConcept(tx, {
        ownerId: principal.id,
        name: input.name,
        nameNorm: normalizeGraphName(input.name),
        definition: input.definition,
        ...normalizedAliases(input.aliases),
      });
      return { concept };
    },
  );
  return graphConceptCreatedSchema.parse(result);
}

export async function addSkill(
  repo: GraphRepo,
  principal: Principal,
  raw: unknown,
): Promise<GraphSkillCreated> {
  const input = parseInput(graphSkillCreateInputSchema, raw);
  const result = await runMutation(
    repo,
    principal,
    "skill.create",
    input,
    input.idempotencyKey,
    async (tx) => {
      const skill = await insertSkill(tx, {
        ownerId: principal.id,
        capability: input.capability,
        capabilityNorm: normalizeGraphName(input.capability),
        criterion: input.criterion,
        criterionNorm: normalizeGraphName(input.criterion),
        depth: input.depth,
      });
      return { skill };
    },
  );
  return graphSkillCreatedSchema.parse(result);
}

// ---------------------------------------------------------------------------
// Relations
// ---------------------------------------------------------------------------

export async function addRelation(
  repo: GraphRepo,
  principal: Principal,
  raw: unknown,
): Promise<GraphRelationCreated> {
  const input = parseInput(graphRelationInputSchema, raw);
  const result = await runMutation(
    repo,
    principal,
    `relation.${input.kind}`,
    input,
    input.idempotencyKey,
    (tx) => applyRelation(tx, principal.id, input),
  );
  return graphRelationCreatedSchema.parse(result);
}

/**
 * Applies one relation inside the caller's transaction. Duplicate relations
 * and self-edges are rejected; prerequisite edges are checked for acyclicity
 * after insertion, so a rejection rolls the whole enclosing mutation back.
 */
async function applyRelation(
  tx: DbExecutor,
  ownerId: string,
  input: ReturnType<typeof graphRelationInputSchema.parse>,
): Promise<Record<string, unknown>> {
  switch (input.kind) {
    case "domain_concept": {
      const domain = await findDomain(tx, ownerId, input.domainId);
      if (!domain) throw new ApiError(404, "NOT_FOUND", "Domain not found.");
      const concept = await findConcept(tx, ownerId, input.conceptId);
      if (!concept) throw new ApiError(404, "NOT_FOUND", "Concept not found.");
      await requireMappedConceptSkill(tx, ownerId, concept);
      const createdAt = await insertDomainConcept(
        tx,
        ownerId,
        domain.id,
        concept.id,
      );
      if (createdAt === null) {
        throw new ApiError(
          409,
          "DUPLICATE_RELATION",
          "The concept is already a member of this domain.",
        );
      }
      return {
        kind: "domain_concept",
        domainId: domain.id,
        conceptId: concept.id,
        createdAt,
      };
    }
    case "concept_skill": {
      const concept = await findConcept(tx, ownerId, input.conceptId);
      if (!concept) throw new ApiError(404, "NOT_FOUND", "Concept not found.");
      const skill = await findSkill(tx, ownerId, input.skillId);
      if (!skill) throw new ApiError(404, "NOT_FOUND", "Skill not found.");
      const createdAt = await insertConceptSkill(
        tx,
        ownerId,
        concept.id,
        skill.id,
      );
      if (createdAt === null) {
        throw new ApiError(
          409,
          "DUPLICATE_RELATION",
          "The skill is already linked to this concept.",
        );
      }
      return {
        kind: "concept_skill",
        conceptId: concept.id,
        skillId: skill.id,
        createdAt,
      };
    }
    case "prerequisite": {
      const prerequisite = await findSkill(
        tx,
        ownerId,
        input.prerequisiteSkillId,
      );
      if (!prerequisite) {
        throw new ApiError(404, "NOT_FOUND", "Prerequisite skill not found.");
      }
      const dependent = await findSkill(tx, ownerId, input.dependentSkillId);
      if (!dependent) {
        throw new ApiError(404, "NOT_FOUND", "Dependent skill not found.");
      }
      const createdAt = await insertPrerequisiteEdge(
        tx,
        ownerId,
        prerequisite.id,
        dependent.id,
      );
      return {
        kind: "prerequisite",
        prerequisiteSkillId: prerequisite.id,
        dependentSkillId: dependent.id,
        createdAt,
      };
    }
    case "association": {
      if (input.conceptAId === input.conceptBId) {
        throw new ApiError(
          400,
          "SELF_EDGE",
          "A concept cannot be associated with itself.",
        );
      }
      const conceptA = await findConcept(tx, ownerId, input.conceptAId);
      if (!conceptA) throw new ApiError(404, "NOT_FOUND", "Concept not found.");
      const conceptB = await findConcept(tx, ownerId, input.conceptBId);
      if (!conceptB) throw new ApiError(404, "NOT_FOUND", "Concept not found.");
      const pair = canonicalConceptPair(conceptA.id, conceptB.id);
      const createdAt = await insertAssociation(
        tx,
        ownerId,
        pair.conceptAId,
        pair.conceptBId,
      );
      if (createdAt === null) {
        throw new ApiError(
          409,
          "DUPLICATE_RELATION",
          "The concepts are already associated.",
        );
      }
      return {
        kind: "association",
        conceptAId: pair.conceptAId,
        conceptBId: pair.conceptBId,
        createdAt,
      };
    }
  }
}

/**
 * Inserts one prerequisite edge and proves it cannot close a cycle: after
 * insertion, a path from the dependent back to the prerequisite would be a
 * transitive prerequisite chain that the new edge closes into a loop. The
 * check runs inside the owner's advisory lock, so it sees every edge
 * committed or being committed by concurrent mutations of the same owner.
 */
async function insertPrerequisiteEdge(
  tx: DbExecutor,
  ownerId: string,
  prerequisiteSkillId: string,
  dependentSkillId: string,
): Promise<string> {
  if (prerequisiteSkillId === dependentSkillId) {
    throw new ApiError(
      400,
      "SELF_EDGE",
      "A skill cannot be its own prerequisite.",
    );
  }
  const createdAt = await insertPrerequisite(
    tx,
    ownerId,
    prerequisiteSkillId,
    dependentSkillId,
  );
  if (createdAt === null) {
    throw new ApiError(
      409,
      "DUPLICATE_RELATION",
      "The prerequisite edge already exists.",
    );
  }
  const closes = await existsSkillPath(
    tx,
    ownerId,
    /* from */ dependentSkillId,
    /* to */ prerequisiteSkillId,
  );
  if (closes) {
    throw new ApiError(
      409,
      "GRAPH_CYCLE",
      "Adding this prerequisite would create a cycle.",
    );
  }
  return createdAt;
}

/** Structural floor of the explain/restate rule for one mapped concept. */
async function requireMappedConceptSkill(
  tx: DbExecutor,
  ownerId: string,
  concept: GraphConcept,
): Promise<void> {
  const ok = await conceptHasFoundationalSkill(tx, ownerId, concept.id);
  if (!ok) {
    throw new ApiError(
      422,
      "CONCEPT_NEEDS_SKILL",
      `Concept "${concept.name}" needs at least one active foundational skill before it can be mapped to a domain.`,
    );
  }
}

// ---------------------------------------------------------------------------
// Atomic graph addition
// ---------------------------------------------------------------------------

export async function applyGraphAddition(
  repo: GraphRepo,
  principal: Principal,
  raw: unknown,
): Promise<GraphAdditionResult> {
  const input = parseInput(graphAdditionInputSchema, raw);
  const result = await runMutation(
    repo,
    principal,
    "graph.addition",
    input,
    input.idempotencyKey,
    async (tx) => applyAddition(tx, principal.id, input),
  );
  return graphAdditionResultSchema.parse(result);
}

/**
 * P2.0-D3: transaction-aware variant of `applyGraphAddition` for publication
 * inside the worker's fenced success transaction. The input must already be
 * parsed (the agent plan schema is a strict subset without the client-side
 * idempotency key); `opKey` is a server-derived operation identity, never a
 * model-generated key.
 */
export async function applyGraphAdditionTx(
  tx: DbExecutor,
  principal: Principal,
  input: Omit<AdditionInput, "idempotencyKey">,
  opKey: string,
): Promise<MutationOutcome> {
  return runMutationTx(tx, principal, "graph.addition", input, opKey, (tx2) =>
    applyAddition(tx2, principal.id, input),
  );
}

type AdditionInput = ReturnType<typeof graphAdditionInputSchema.parse>;

/**
 * Applies one bounded addition atomically: every node and relation commits
 * together or not at all. Batch refs are resolved to the nodes the same
 * batch creates; existing nodes are referenced by id and validated in one
 * pass per node type. Domain parents must already exist or be created
 * earlier in the same batch, so the hierarchy stays append-only and acyclic.
 */
async function applyAddition(
  tx: DbExecutor,
  ownerId: string,
  input: Omit<AdditionInput, "idempotencyKey">,
): Promise<Record<string, unknown>> {
  const domainByRef = new Map<string, string>();
  const conceptByRef = new Map<string, string>();
  const skillByRef = new Map<string, string>();
  const domains: GraphDomain[] = [];
  const concepts: GraphConcept[] = [];
  const skills: GraphSkill[] = [];
  const relations: GraphRelation[] = [];

  // Every existing-id parent is validated before any node is inserted: a
  // stale or cross-owner parent fails the whole batch with nothing applied.
  const parentIds = input.domains
    .filter((domain) => domain.parentId !== undefined)
    .map((domain) => domain.parentId!);
  const missingParent = await firstMissingDomain(tx, ownerId, parentIds);
  if (missingParent !== null) {
    throw new ApiError(404, "NOT_FOUND", "Parent domain not found.");
  }

  for (const domain of input.domains) {
    if (domain.parentRef !== undefined && domain.parentId !== undefined) {
      throw new ApiError(
        400,
        "VALIDATION_ERROR",
        `Batch domain "${domain.ref}" must name either parentRef or parentId, not both.`,
      );
    }
    let parentId: string | null = null;
    if (domain.parentRef !== undefined) {
      const resolved = domainByRef.get(domain.parentRef);
      if (resolved === undefined) {
        throw new ApiError(
          400,
          "VALIDATION_ERROR",
          `Batch domain "${domain.ref}" references parent ref "${domain.parentRef}", which is not created earlier in this batch.`,
        );
      }
      parentId = resolved;
    } else if (domain.parentId !== undefined) {
      parentId = domain.parentId;
    }
    const created = await insertDomain(tx, {
      ownerId,
      name: domain.name,
      nameNorm: normalizeGraphName(domain.name),
      description: domain.description ?? null,
      parentId,
    });
    domainByRef.set(domain.ref, created.id);
    domains.push(created);
  }

  for (const concept of input.concepts) {
    const created = await insertConcept(tx, {
      ownerId,
      name: concept.name,
      nameNorm: normalizeGraphName(concept.name),
      definition: concept.definition,
      ...normalizedAliases(concept.aliases),
    });
    conceptByRef.set(concept.ref, created.id);
    concepts.push(created);
  }

  for (const skill of input.skills) {
    const created = await insertSkill(tx, {
      ownerId,
      capability: skill.capability,
      capabilityNorm: normalizeGraphName(skill.capability),
      criterion: skill.criterion,
      criterionNorm: normalizeGraphName(skill.criterion),
      depth: skill.depth,
    });
    skillByRef.set(skill.ref, created.id);
    skills.push(created);
  }

  // Validate every existing-id endpoint in one pass per node type, before
  // any relation is inserted: a stale id fails the whole batch with nothing
  // applied. Batch-created ids are known to exist and are skipped.
  const existingDomains: string[] = [];
  const existingConcepts: string[] = [];
  const existingSkills: string[] = [];
  const mappedConceptIds: string[] = [];
  for (const relation of input.relations) {
    collectExistingIds(relation, {
      onDomain: (id) => existingDomains.push(id),
      onConcept: (id) => existingConcepts.push(id),
      onSkill: (id) => existingSkills.push(id),
    });
    if (relation.kind === "domain_concept") {
      mappedConceptIds.push(
        resolveEndpoint(
          relation.conceptRef,
          relation.conceptId,
          conceptByRef,
          "concept",
        ),
      );
    }
  }
  const missingDomain = await firstMissingDomain(tx, ownerId, existingDomains);
  if (missingDomain !== null) {
    throw new ApiError(404, "NOT_FOUND", `Domain ${missingDomain} not found.`);
  }
  const missingConcept = await firstMissingConcept(
    tx,
    ownerId,
    existingConcepts,
  );
  if (missingConcept !== null) {
    throw new ApiError(
      404,
      "NOT_FOUND",
      `Concept ${missingConcept} not found.`,
    );
  }
  const missingSkill = await firstMissingSkill(tx, ownerId, existingSkills);
  if (missingSkill !== null) {
    throw new ApiError(404, "NOT_FOUND", `Skill ${missingSkill} not found.`);
  }

  for (const relation of input.relations) {
    switch (relation.kind) {
      case "domain_concept": {
        const domainId = resolveEndpoint(
          relation.domainRef,
          relation.domainId,
          domainByRef,
          "domain",
        );
        const conceptId = resolveEndpoint(
          relation.conceptRef,
          relation.conceptId,
          conceptByRef,
          "concept",
        );
        const createdAt = await insertDomainConcept(
          tx,
          ownerId,
          domainId,
          conceptId,
        );
        if (createdAt === null) {
          throw new ApiError(
            409,
            "DUPLICATE_RELATION",
            "A domain_concept relation in this batch is duplicated.",
          );
        }
        relations.push({
          kind: "domain_concept",
          domainId,
          conceptId,
          createdAt,
        });
        break;
      }
      case "concept_skill": {
        const conceptId = resolveEndpoint(
          relation.conceptRef,
          relation.conceptId,
          conceptByRef,
          "concept",
        );
        const skillId = resolveEndpoint(
          relation.skillRef,
          relation.skillId,
          skillByRef,
          "skill",
        );
        const createdAt = await insertConceptSkill(
          tx,
          ownerId,
          conceptId,
          skillId,
        );
        if (createdAt === null) {
          throw new ApiError(
            409,
            "DUPLICATE_RELATION",
            "A concept_skill relation in this batch is duplicated.",
          );
        }
        relations.push({
          kind: "concept_skill",
          conceptId,
          skillId,
          createdAt,
        });
        break;
      }
      case "prerequisite": {
        const prerequisiteSkillId = resolveEndpoint(
          relation.prerequisiteSkillRef,
          relation.prerequisiteSkillId,
          skillByRef,
          "skill",
        );
        const dependentSkillId = resolveEndpoint(
          relation.dependentSkillRef,
          relation.dependentSkillId,
          skillByRef,
          "skill",
        );
        const createdAt = await insertPrerequisiteEdge(
          tx,
          ownerId,
          prerequisiteSkillId,
          dependentSkillId,
        );
        relations.push({
          kind: "prerequisite",
          prerequisiteSkillId,
          dependentSkillId,
          createdAt,
        });
        break;
      }
      case "association": {
        const conceptAId = resolveEndpoint(
          relation.conceptARef,
          relation.conceptAId,
          conceptByRef,
          "concept",
        );
        const conceptBId = resolveEndpoint(
          relation.conceptBRef,
          relation.conceptBId,
          conceptByRef,
          "concept",
        );
        if (conceptAId === conceptBId) {
          throw new ApiError(
            400,
            "SELF_EDGE",
            "A concept cannot be associated with itself.",
          );
        }
        const pair = canonicalConceptPair(conceptAId, conceptBId);
        const createdAt = await insertAssociation(
          tx,
          ownerId,
          pair.conceptAId,
          pair.conceptBId,
        );
        if (createdAt === null) {
          throw new ApiError(
            409,
            "DUPLICATE_RELATION",
            "An association relation in this batch is duplicated.",
          );
        }
        relations.push({
          kind: "association",
          conceptAId: pair.conceptAId,
          conceptBId: pair.conceptBId,
          createdAt,
        });
        break;
      }
    }
  }

  // The mapped-concept rule, checked once after every batch insert: every
  // concept this batch maps to a domain must have an active foundational
  // skill, either created in this batch or already present.
  for (const conceptId of new Set(mappedConceptIds)) {
    const ok = await conceptHasFoundationalSkill(tx, ownerId, conceptId);
    if (!ok) {
      throw new ApiError(
        422,
        "CONCEPT_NEEDS_SKILL",
        `A concept mapped by this batch (${conceptId}) needs at least one active foundational skill.`,
      );
    }
  }

  return { domains, concepts, skills, relations };
}

/**
 * Resolves one relation endpoint to a node id: either a batch ref created
 * earlier in this batch, or an existing node id. Exactly one must be given.
 */
function resolveEndpoint(
  ref: string | undefined,
  id: string | undefined,
  refMap: Map<string, string>,
  what: string,
): string {
  if ((ref !== undefined) === (id !== undefined)) {
    throw new ApiError(
      400,
      "VALIDATION_ERROR",
      `A relation endpoint must name exactly one of ref or id (${what}).`,
    );
  }
  if (ref !== undefined) {
    const resolved = refMap.get(ref);
    if (resolved === undefined) {
      throw new ApiError(
        400,
        "VALIDATION_ERROR",
        `Unknown batch ref "${ref}" (${what}).`,
      );
    }
    return resolved;
  }
  return id!;
}

/**
 * Collects the existing-id endpoints (endpoints given by id, not by batch
 * ref) of one relation, for the one-pass existence validation. Batch-created
 * nodes have server-generated ids no client can know, so every id endpoint
 * is checked.
 */
function collectExistingIds(
  relation: AdditionInput["relations"][number],
  sinks: {
    onDomain: (id: string) => void;
    onConcept: (id: string) => void;
    onSkill: (id: string) => void;
  },
): void {
  const idOf = (
    ref: string | undefined,
    id: string | undefined,
    sink: (id: string) => void,
  ) => {
    // Endpoints named by a batch ref resolve to nodes this batch creates;
    // endpoints named by id must already exist and are validated in bulk.
    if (id === undefined || ref !== undefined) return;
    sink(id);
  };
  switch (relation.kind) {
    case "domain_concept":
      idOf(relation.domainRef, relation.domainId, sinks.onDomain);
      idOf(relation.conceptRef, relation.conceptId, sinks.onConcept);
      break;
    case "concept_skill":
      idOf(relation.conceptRef, relation.conceptId, sinks.onConcept);
      idOf(relation.skillRef, relation.skillId, sinks.onSkill);
      break;
    case "prerequisite":
      idOf(
        relation.prerequisiteSkillRef,
        relation.prerequisiteSkillId,
        sinks.onSkill,
      );
      idOf(
        relation.dependentSkillRef,
        relation.dependentSkillId,
        sinks.onSkill,
      );
      break;
    case "association":
      idOf(relation.conceptARef, relation.conceptAId, sinks.onConcept);
      idOf(relation.conceptBRef, relation.conceptBId, sinks.onConcept);
      break;
  }
}

// ---------------------------------------------------------------------------
// Retrieval
// ---------------------------------------------------------------------------

function parseCursor(
  after: string | null | undefined,
  expectation: CursorExpectation,
): GraphCursor | null {
  if (after === undefined || after === null || after === "") return null;
  const cursor = decodeCursor(after, expectation);
  if (cursor === null) {
    throw new ApiError(400, "INVALID_REQUEST", "Pagination cursor is invalid.");
  }
  return cursor;
}

function parseLimit(limit: number | undefined, fallback: number): number {
  if (limit === undefined) return fallback;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_GRAPH_PAGE_SIZE) {
    throw new ApiError(
      400,
      "INVALID_REQUEST",
      `Limit must be an integer between 1 and ${MAX_GRAPH_PAGE_SIZE}.`,
    );
  }
  return limit;
}

/**
 * P2.0-F2a cursor scoping modes. The learner-facing Atlas HTTP surface passes
 * `scopeMode` and gets scope-bound cursors (wrong-scope replay rejected);
 * the native agent/Pi path passes nothing and keeps the exact pre-F2a
 * scope-less cursor encoding, decoding and continuation.
 */
export interface GraphCursorScopeMode {
  /** Scope-less (pre-F2a) cursors are accepted alongside scoped ones. */
  allowLegacy: boolean;
}

export async function listDomains(
  repo: GraphRepo,
  principal: Principal,
  query: {
    parentId?: string | null;
    after?: string | null;
    limit?: number;
    scopeMode?: GraphCursorScopeMode;
  },
): Promise<GraphDomainPage> {
  const parentId =
    query.parentId === undefined || query.parentId === null
      ? null
      : requireUuid(query.parentId, "Parent domain id");
  // P2.0-F2a: in Atlas HTTP mode the cursor is bound to the listing scope
  // (roots vs one parent), so a cursor issued for another parent is a
  // wrong-scope request and is rejected. Scope-less cursors from before this
  // read existed remain valid when the mode allows legacy.
  const scope =
    query.scopeMode === undefined
      ? undefined
      : cursorScopeDigest(`lemma:graph:domains:v1:${parentId ?? "roots"}`);
  const after = parseCursor(query.after, {
    mode: "listing",
    maxNorm: MAX_GRAPH_NAME_LENGTH,
    ...(scope === undefined
      ? {}
      : { scope, allowLegacyScope: query.scopeMode!.allowLegacy }),
  });
  const limit = parseLimit(query.limit, MAX_GRAPH_PAGE_SIZE);
  return withPrincipal(
    repo.db,
    principal,
    async (tx) => {
      const page = await listDomainPage(tx, principal.id, {
        parentId,
        after,
        limit,
        scope,
      });
      const result = { domains: page.domains, nextAfter: page.nextAfter };
      // The scoped Atlas response schema bounds nextAfter by
      // MAX_GRAPH_SCOPED_CURSOR_LENGTH; the native schema keeps the pre-F2a
      // MAX_GRAPH_CURSOR_LENGTH bound (and the admitted capability fingerprint).
      return scope === undefined
        ? graphDomainPageSchema.parse(result)
        : atlasDomainPageSchema.parse(result);
    },
    { accessMode: "read only" },
  );
}

const MATCH_LABELS: Record<GraphSearchKind, readonly string[]> = {
  domain: ["exact", "prefix", "contains"],
  concept: ["exact", "alias", "prefix", "contains"],
  skill: ["exact", "prefix", "contains", "criterion"],
};

export async function searchGraph(
  repo: GraphRepo,
  principal: Principal,
  query: {
    kind: GraphSearchKind;
    q: string;
    after?: string | null;
    limit?: number;
    scopeMode?: GraphCursorScopeMode;
  },
): Promise<GraphSearchPage> {
  if (query.q.length > MAX_GRAPH_QUERY_LENGTH) {
    throw new ApiError(
      400,
      "INVALID_REQUEST",
      `Search text must be at most ${MAX_GRAPH_QUERY_LENGTH} characters.`,
    );
  }
  if (!isValidGraphText(query.q)) {
    throw new ApiError(
      400,
      "INVALID_REQUEST",
      "Search text must not contain NUL or unpaired surrogates.",
    );
  }
  const q = normalizeGraphName(query.q);
  if (q.length === 0) {
    throw new ApiError(
      400,
      "INVALID_REQUEST",
      "Search text must contain a normalizable character.",
    );
  }
  const labels = MATCH_LABELS[query.kind];
  // P2.0-F2a: in Atlas HTTP mode a search cursor is bound to (kind, normalized
  // query), so a cursor issued for another query or kind is rejected as
  // wrong-scope. Scope-less cursors from before this read existed remain
  // valid when the mode allows legacy. The native agent path (no scopeMode)
  // keeps the exact pre-F2a behavior.
  const scope =
    query.scopeMode === undefined
      ? undefined
      : cursorScopeDigest(`lemma:graph:search:v1:${query.kind}:${q}`);
  const after = parseCursor(query.after, {
    mode: "search",
    maxRank: labels.length - 1,
    maxNorm:
      query.kind === "skill"
        ? MAX_GRAPH_CAPABILITY_LENGTH
        : MAX_GRAPH_NAME_LENGTH,
    ...(scope === undefined
      ? {}
      : { scope, allowLegacyScope: query.scopeMode!.allowLegacy }),
  });
  const limit = parseLimit(query.limit, DEFAULT_SEARCH_LIMIT);
  return withPrincipal(
    repo.db,
    principal,
    async (tx) => {
      const page =
        query.kind === "domain"
          ? await searchDomains(tx, principal.id, { q, after, limit, scope })
          : query.kind === "concept"
            ? await searchConcepts(tx, principal.id, { q, after, limit, scope })
            : await searchSkills(tx, principal.id, { q, after, limit, scope });
      const candidates = page.rows.map((row) => {
        const match = labels[Number(row["rank"])]!;
        if (query.kind === "domain") {
          return { kind: "domain" as const, domain: mapDomain(row), match };
        }
        if (query.kind === "concept") {
          return { kind: "concept" as const, concept: mapConcept(row), match };
        }
        return { kind: "skill" as const, skill: mapSkill(row), match };
      });
      const result = { candidates, nextAfter: page.nextAfter };
      return scope === undefined
        ? graphSearchPageSchema.parse(result)
        : atlasSearchPageSchema.parse(result);
    },
    { accessMode: "read only" },
  );
}

export async function getDomain(
  repo: GraphRepo,
  principal: Principal,
  id: string,
): Promise<GraphDomainDetail> {
  requireUuid(id, "Domain id");
  return withPrincipal(
    repo.db,
    principal,
    async (tx) => {
      const domain = await findDomain(tx, principal.id, id);
      if (!domain) throw new ApiError(404, "NOT_FOUND", "Domain not found.");
      const parent =
        domain.parentId === null
          ? null
          : await findDomain(tx, principal.id, domain.parentId);
      const children = await childDomainsOf(tx, principal.id, domain.id);
      const concepts = await conceptsOfDomain(tx, principal.id, domain.id);
      return graphDomainDetailSchema.parse({
        domain,
        parent,
        children: children.items,
        childrenTruncated: children.truncated,
        concepts: concepts.items,
        conceptsTruncated: concepts.truncated,
      });
    },
    { accessMode: "read only" },
  );
}

export async function getConcept(
  repo: GraphRepo,
  principal: Principal,
  id: string,
): Promise<GraphConceptDetail> {
  requireUuid(id, "Concept id");
  return withPrincipal(
    repo.db,
    principal,
    async (tx) => {
      const concept = await findConcept(tx, principal.id, id);
      if (!concept) throw new ApiError(404, "NOT_FOUND", "Concept not found.");
      const domains = await domainsOfConcept(tx, principal.id, concept.id);
      const skills = await skillsOfConcept(tx, principal.id, concept.id);
      const associations = await associationsOfConcept(
        tx,
        principal.id,
        concept.id,
      );
      return graphConceptDetailSchema.parse({
        concept,
        domains: domains.items,
        domainsTruncated: domains.truncated,
        skills: skills.items,
        skillsTruncated: skills.truncated,
        associations: associations.items,
        associationsTruncated: associations.truncated,
      });
    },
    { accessMode: "read only" },
  );
}

export async function getSkill(
  repo: GraphRepo,
  principal: Principal,
  id: string,
): Promise<GraphSkillDetail> {
  requireUuid(id, "Skill id");
  return withPrincipal(
    repo.db,
    principal,
    async (tx) => {
      const skill = await findSkill(tx, principal.id, id);
      if (!skill) throw new ApiError(404, "NOT_FOUND", "Skill not found.");
      const concepts = await conceptsOfSkill(tx, principal.id, skill.id);
      const prerequisites = await prerequisiteSkillsOf(
        tx,
        principal.id,
        skill.id,
      );
      const dependents = await dependentSkillsOf(tx, principal.id, skill.id);
      return graphSkillDetailSchema.parse({
        skill,
        concepts: concepts.items,
        conceptsTruncated: concepts.truncated,
        prerequisites: prerequisites.items.map((row) => ({
          skillId: String(row["id"]),
          capability: String(row["capability"]),
          depth: String(row["depth"]),
        })),
        prerequisitesTruncated: prerequisites.truncated,
        dependents: dependents.items.map((row) => ({
          skillId: String(row["id"]),
          capability: String(row["capability"]),
          depth: String(row["depth"]),
        })),
        dependentsTruncated: dependents.truncated,
      });
    },
    { accessMode: "read only" },
  );
}

export type GraphNeighborKind = GraphNeighborRelation;

export type GraphConceptAssociation = { conceptId: string; name: string };

export type GraphNeighborPage =
  | { kind: "domain_children"; items: GraphDomain[]; nextAfter: string | null }
  | { kind: "domain_concepts"; items: GraphConcept[]; nextAfter: string | null }
  | { kind: "concept_domains"; items: GraphDomain[]; nextAfter: string | null }
  | { kind: "concept_skills"; items: GraphSkill[]; nextAfter: string | null }
  | {
      kind: "concept_associations";
      items: GraphConceptAssociation[];
      nextAfter: string | null;
    }
  | { kind: "skill_concepts"; items: GraphConcept[]; nextAfter: string | null }
  | {
      kind: "skill_prerequisites";
      items: GraphSkillNeighbor[];
      nextAfter: string | null;
    }
  | {
      kind: "skill_dependents";
      items: GraphSkillNeighbor[];
      nextAfter: string | null;
    };

function neighborCursorNormMax(kind: GraphNeighborKind): number {
  switch (kind) {
    case "domain_children":
    case "domain_concepts":
    case "concept_domains":
    case "concept_associations":
    case "skill_concepts":
      return MAX_GRAPH_NAME_LENGTH;
    case "concept_skills":
    case "skill_prerequisites":
    case "skill_dependents":
      return MAX_GRAPH_CAPABILITY_LENGTH;
  }
}

function neighborSourceLabel(kind: GraphNeighborKind): string {
  switch (kind) {
    case "domain_children":
    case "domain_concepts":
      return "Domain id";
    case "concept_domains":
    case "concept_skills":
    case "concept_associations":
      return "Concept id";
    case "skill_concepts":
    case "skill_prerequisites":
    case "skill_dependents":
      return "Skill id";
  }
}

async function requireNeighborSource(
  tx: DbExecutor,
  ownerId: string,
  kind: GraphNeighborKind,
  id: string,
): Promise<void> {
  switch (kind) {
    case "domain_children":
    case "domain_concepts": {
      if (!(await findDomain(tx, ownerId, id))) {
        throw new ApiError(404, "NOT_FOUND", "Domain not found.");
      }
      return;
    }
    case "concept_domains":
    case "concept_skills":
    case "concept_associations": {
      if (!(await findConcept(tx, ownerId, id))) {
        throw new ApiError(404, "NOT_FOUND", "Concept not found.");
      }
      return;
    }
    case "skill_concepts":
    case "skill_prerequisites":
    case "skill_dependents": {
      if (!(await findSkill(tx, ownerId, id))) {
        throw new ApiError(404, "NOT_FOUND", "Skill not found.");
      }
      return;
    }
  }
}

function parseNeighborLimit(
  limit: number | undefined,
  bounds: { default: number; max: number },
): number {
  if (limit === undefined) return bounds.default;
  if (!Number.isInteger(limit) || limit < 1 || limit > bounds.max) {
    throw new ApiError(
      400,
      "INVALID_REQUEST",
      `Limit must be an integer between 1 and ${bounds.max}.`,
    );
  }
  return limit;
}

function neighborPageResult(
  kind: GraphNeighborKind,
  rows: DomainRow[],
  nextAfter: string | null,
): GraphNeighborPage {
  switch (kind) {
    case "domain_children":
      return { kind, items: rows.map(mapDomain), nextAfter };
    case "domain_concepts":
      return { kind, items: rows.map(mapConcept), nextAfter };
    case "concept_domains":
      return { kind, items: rows.map(mapDomain), nextAfter };
    case "concept_skills":
      return { kind, items: rows.map(mapSkill), nextAfter };
    case "concept_associations":
      return {
        kind,
        items: rows.map((row) => ({
          conceptId: String(row["id"]),
          name: String(row["name"]),
        })),
        nextAfter,
      };
    case "skill_concepts":
      return { kind, items: rows.map(mapConcept), nextAfter };
    case "skill_prerequisites":
      return {
        kind: "skill_prerequisites",
        items: rows.map((row) =>
          graphSkillNeighborSchema.parse({
            skillId: String(row["id"]),
            capability: String(row["capability"]),
            depth: String(row["depth"]),
          }),
        ),
        nextAfter,
      };
    case "skill_dependents":
      return {
        kind: "skill_dependents",
        items: rows.map((row) =>
          graphSkillNeighborSchema.parse({
            skillId: String(row["id"]),
            capability: String(row["capability"]),
            depth: String(row["depth"]),
          }),
        ),
        nextAfter,
      };
  }
}

/**
 * One bounded, deterministic page of one-hop neighbors of one owned node
 * (D2-A graph exploration). The kind selects the canonical relation and its
 * direction; pages sort by (name_norm | capability_norm, id) with a stable
 * keyset cursor and never read more than limit + 1 rows of one source's
 * adjacency. Cursor, limit and source id are validated before any SQL
 * reaches the database.
 */
export async function getGraphNeighborPage(
  repo: GraphRepo,
  principal: Principal,
  query: {
    kind: GraphNeighborKind;
    id: string;
    after?: string | null;
    limit?: number;
    /**
     * P2.0-F2a: the learner-facing HTTP surface pages with the graph contract's
     * bounds; the agent tool surface keeps its smaller D2-A bounds.
     */
    limits?: { default: number; max: number };
    /**
     * P2.0-F2a R2: when set (learner-facing Atlas HTTP only), cursors are
     * scope-bound to (relation, source). When absent — the native
     * get_graph_neighbors tool path — cursors keep the exact pre-F2a
     * scope-less encoding and decoding.
     */
    scopeMode?: GraphCursorScopeMode;
  },
): Promise<GraphNeighborPage> {
  const sourceId = requireUuid(query.id, neighborSourceLabel(query.kind));
  // P2.0-F2a: in Atlas HTTP mode every neighbor cursor is scoped to
  // (relation, source), so a cursor issued for another collection or another
  // node is rejected as a wrong-scope request. The native agent path passes
  // no scopeMode and keeps the pre-F2a behavior unchanged.
  const scope =
    query.scopeMode === undefined
      ? undefined
      : cursorScopeDigest(`lemma:graph:neighbors:v1:${query.kind}:${sourceId}`);
  const after = parseCursor(query.after, {
    mode: "listing",
    maxNorm: neighborCursorNormMax(query.kind),
    ...(scope === undefined
      ? {}
      : { scope, allowLegacyScope: query.scopeMode!.allowLegacy }),
  });
  const limit = parseNeighborLimit(
    query.limit,
    query.limits ?? {
      default: DEFAULT_AGENT_READ_PAGE_SIZE,
      max: MAX_AGENT_READ_PAGE_SIZE,
    },
  );
  return withPrincipal(
    repo.db,
    principal,
    async (tx) => {
      await requireNeighborSource(tx, principal.id, query.kind, sourceId);
      const page = await listNeighborPage(tx, principal.id, {
        kind: query.kind,
        sourceId,
        after,
        limit,
        scope,
      });
      return neighborPageResult(query.kind, page.rows, page.nextAfter);
    },
    { accessMode: "read only" },
  );
}

// ---------------------------------------------------------------------------
// P2.0-F2a: direct membership verification for contextual breadcrumbs
// ---------------------------------------------------------------------------

export type GraphMembershipQuery =
  | { kind: "domain_parent"; domainId: string; parentId: string }
  | { kind: "domain_concept"; domainId: string; conceptId: string }
  | { kind: "concept_skill"; conceptId: string; skillId: string };

/**
 * Verifies one direct relationship of one owned source node — the exact edge
 * a contextual breadcrumb needs — with a single indexed existence probe. The
 * source node must exist under the caller's principal (404 otherwise, the
 * same safe not-found as the detail read); the target id is only required to
 * be a well-formed uuid, and a foreign or nonexistent target yields
 * `exists: false` without ever revealing whether that id exists for another
 * learner. No page is scanned and no other relation is read.
 */
export async function checkGraphMembership(
  repo: GraphRepo,
  principal: Principal,
  query: GraphMembershipQuery,
): Promise<GraphMembershipResult> {
  const kind = query.kind satisfies GraphMembershipKind;
  switch (query.kind) {
    case "domain_parent": {
      const domainId = requireUuid(query.domainId, "Domain id");
      const parentId = requireUuid(query.parentId, "Parent domain id");
      return withPrincipal(
        repo.db,
        principal,
        async (tx) => {
          if (!(await findDomain(tx, principal.id, domainId))) {
            throw new ApiError(404, "NOT_FOUND", "Domain not found.");
          }
          const exists = await domainHasParent(
            tx,
            principal.id,
            domainId,
            parentId,
          );
          return graphMembershipResultSchema.parse({ kind, exists });
        },
        { accessMode: "read only" },
      );
    }
    case "domain_concept": {
      const domainId = requireUuid(query.domainId, "Domain id");
      const conceptId = requireUuid(query.conceptId, "Concept id");
      return withPrincipal(
        repo.db,
        principal,
        async (tx) => {
          if (!(await findDomain(tx, principal.id, domainId))) {
            throw new ApiError(404, "NOT_FOUND", "Domain not found.");
          }
          const exists = await domainHasConcept(
            tx,
            principal.id,
            domainId,
            conceptId,
          );
          return graphMembershipResultSchema.parse({ kind, exists });
        },
        { accessMode: "read only" },
      );
    }
    case "concept_skill": {
      const conceptId = requireUuid(query.conceptId, "Concept id");
      const skillId = requireUuid(query.skillId, "Skill id");
      return withPrincipal(
        repo.db,
        principal,
        async (tx) => {
          if (!(await findConcept(tx, principal.id, conceptId))) {
            throw new ApiError(404, "NOT_FOUND", "Concept not found.");
          }
          const exists = await conceptHasSkill(
            tx,
            principal.id,
            conceptId,
            skillId,
          );
          return graphMembershipResultSchema.parse({ kind, exists });
        },
        { accessMode: "read only" },
      );
    }
  }
}
