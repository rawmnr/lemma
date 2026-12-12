import { z } from "zod";
import {
  graphCharLength,
  graphConceptSchema,
  graphDomainPageSchema,
  graphDomainSchema,
  graphSearchPageSchema,
  graphSkillNeighborSchema,
  graphSkillSchema,
  isValidGraphText,
  MAX_GRAPH_CURSOR_LENGTH,
  MAX_GRAPH_NAME_LENGTH,
  MAX_GRAPH_CAPABILITY_LENGTH,
} from "./graph.js";
import {
  MAX_MASTERY_BATCH_SIZE,
  MAX_MASTERY_CURSOR_LENGTH,
  masteryBatchResultSchema,
  masteryObservationPageSchema,
  masteryProjectionSchema,
} from "./mastery.js";
import {
  MAX_MEMORY_CURSOR_LENGTH,
  MAX_MEMORY_RATIONALE_LENGTH,
  memoryDocumentContentMax,
  memoryDocumentContentSchema,
  memoryDocumentKindSchema,
  MEMORY_DOCUMENT_NAMES,
  memoryRevisionPageSchema,
} from "./personal-memory.js";

/** Maximum serialized UTF-8 bytes returned by one agent read operation. */
export const MAX_AGENT_READ_RESULT_BYTES = 32 * 1024;
export const DEFAULT_AGENT_READ_PAGE_SIZE = 20;
export const MAX_AGENT_READ_PAGE_SIZE = 50;

const uuid = z.uuid();
const limit = z.number().int().min(1).max(MAX_AGENT_READ_PAGE_SIZE);
const cursor = (max: number) => z.string().min(1).max(max);
export const MAX_AGENT_MASTERY_BATCH_SIZE = Math.min(
  50,
  MAX_MASTERY_BATCH_SIZE,
);

export const agentListDomainsInputSchema = z.strictObject({
  parentId: uuid.nullable().optional(),
  after: cursor(MAX_GRAPH_CURSOR_LENGTH).nullable().optional(),
  limit: limit.default(DEFAULT_AGENT_READ_PAGE_SIZE),
});
export const agentListDomainsResultSchema = graphDomainPageSchema;

export const agentSearchGraphInputSchema = z.strictObject({
  kind: z.enum(["domain", "concept", "skill"]),
  q: z
    .string()
    .min(1)
    .max(200)
    .refine(isValidGraphText, "Invalid Unicode text."),
  after: cursor(MAX_GRAPH_CURSOR_LENGTH).nullable().optional(),
  limit: limit.default(DEFAULT_AGENT_READ_PAGE_SIZE),
});
export const agentSearchGraphResultSchema = graphSearchPageSchema;

export const agentGetGraphEntityInputSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("domain"), id: uuid }),
  z.strictObject({ kind: z.literal("concept"), id: uuid }),
  z.strictObject({ kind: z.literal("skill"), id: uuid }),
]);
export const MAX_AGENT_GRAPH_DETAIL_RELATIONS = 2;
export const MAX_AGENT_GRAPH_NEIGHBOR_PAGE_SIZE = 8;
const neighborLimit = z
  .number()
  .int()
  .min(1)
  .max(MAX_AGENT_GRAPH_NEIGHBOR_PAGE_SIZE);
const domainReference = z.strictObject({
  id: uuid,
  name: z.string().max(MAX_GRAPH_NAME_LENGTH),
});
const conceptReference = z.strictObject({
  id: uuid,
  name: z.string().max(MAX_GRAPH_NAME_LENGTH),
});
const skillReference = z.strictObject({
  id: uuid,
  capability: z.string().max(MAX_GRAPH_CAPABILITY_LENGTH),
});
const associationReference = z.strictObject({
  conceptId: uuid,
  name: z.string().max(MAX_GRAPH_NAME_LENGTH),
});

export const agentGetGraphEntityResultSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("domain"),
    detail: z.strictObject({
      domain: graphDomainSchema,
      children: z.array(domainReference).max(MAX_AGENT_GRAPH_DETAIL_RELATIONS),
      childrenTruncated: z.boolean(),
      concepts: z.array(conceptReference).max(MAX_AGENT_GRAPH_DETAIL_RELATIONS),
      conceptsTruncated: z.boolean(),
    }),
  }),
  z.strictObject({
    kind: z.literal("concept"),
    detail: z.strictObject({
      concept: graphConceptSchema,
      domains: z.array(domainReference).max(MAX_AGENT_GRAPH_DETAIL_RELATIONS),
      domainsTruncated: z.boolean(),
      skills: z.array(skillReference).max(MAX_AGENT_GRAPH_DETAIL_RELATIONS),
      skillsTruncated: z.boolean(),
      associations: z
        .array(associationReference)
        .max(MAX_AGENT_GRAPH_DETAIL_RELATIONS),
      associationsTruncated: z.boolean(),
    }),
  }),
  z.strictObject({
    kind: z.literal("skill"),
    detail: z.strictObject({
      skill: graphSkillSchema,
      concepts: z.array(conceptReference).max(MAX_AGENT_GRAPH_DETAIL_RELATIONS),
      conceptsTruncated: z.boolean(),
      prerequisites: z
        .array(graphSkillNeighborSchema)
        .max(MAX_AGENT_GRAPH_DETAIL_RELATIONS),
      prerequisitesTruncated: z.boolean(),
      dependents: z
        .array(graphSkillNeighborSchema)
        .max(MAX_AGENT_GRAPH_DETAIL_RELATIONS),
      dependentsTruncated: z.boolean(),
    }),
  }),
]);

export const agentGetGraphNeighborsInputSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("domain_children"),
    id: uuid,
    after: cursor(MAX_GRAPH_CURSOR_LENGTH).nullable().optional(),
    limit: neighborLimit.default(MAX_AGENT_GRAPH_NEIGHBOR_PAGE_SIZE),
  }),
  z.strictObject({
    kind: z.literal("domain_concepts"),
    id: uuid,
    after: cursor(MAX_GRAPH_CURSOR_LENGTH).nullable().optional(),
    limit: neighborLimit.default(MAX_AGENT_GRAPH_NEIGHBOR_PAGE_SIZE),
  }),
  z.strictObject({
    kind: z.literal("concept_domains"),
    id: uuid,
    after: cursor(MAX_GRAPH_CURSOR_LENGTH).nullable().optional(),
    limit: neighborLimit.default(MAX_AGENT_GRAPH_NEIGHBOR_PAGE_SIZE),
  }),
  z.strictObject({
    kind: z.literal("concept_skills"),
    id: uuid,
    after: cursor(MAX_GRAPH_CURSOR_LENGTH).nullable().optional(),
    limit: neighborLimit.default(MAX_AGENT_GRAPH_NEIGHBOR_PAGE_SIZE),
  }),
  z.strictObject({
    kind: z.literal("concept_associations"),
    id: uuid,
    after: cursor(MAX_GRAPH_CURSOR_LENGTH).nullable().optional(),
    limit: neighborLimit.default(MAX_AGENT_GRAPH_NEIGHBOR_PAGE_SIZE),
  }),
  z.strictObject({
    kind: z.literal("skill_concepts"),
    id: uuid,
    after: cursor(MAX_GRAPH_CURSOR_LENGTH).nullable().optional(),
    limit: neighborLimit.default(MAX_AGENT_GRAPH_NEIGHBOR_PAGE_SIZE),
  }),
  z.strictObject({
    kind: z.literal("skill_prerequisites"),
    id: uuid,
    after: cursor(MAX_GRAPH_CURSOR_LENGTH).nullable().optional(),
    limit: neighborLimit.default(MAX_AGENT_GRAPH_NEIGHBOR_PAGE_SIZE),
  }),
  z.strictObject({
    kind: z.literal("skill_dependents"),
    id: uuid,
    after: cursor(MAX_GRAPH_CURSOR_LENGTH).nullable().optional(),
    limit: neighborLimit.default(MAX_AGENT_GRAPH_NEIGHBOR_PAGE_SIZE),
  }),
]);
export const agentGetGraphNeighborsResultSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("domain_children"),
    items: z.array(domainReference).max(MAX_AGENT_GRAPH_NEIGHBOR_PAGE_SIZE),
    nextAfter: z.string().max(MAX_GRAPH_CURSOR_LENGTH).nullable(),
  }),
  z.strictObject({
    kind: z.literal("domain_concepts"),
    items: z.array(conceptReference).max(MAX_AGENT_GRAPH_NEIGHBOR_PAGE_SIZE),
    nextAfter: z.string().max(MAX_GRAPH_CURSOR_LENGTH).nullable(),
  }),
  z.strictObject({
    kind: z.literal("concept_domains"),
    items: z.array(domainReference).max(MAX_AGENT_GRAPH_NEIGHBOR_PAGE_SIZE),
    nextAfter: z.string().max(MAX_GRAPH_CURSOR_LENGTH).nullable(),
  }),
  z.strictObject({
    kind: z.literal("concept_skills"),
    items: z.array(skillReference).max(MAX_AGENT_GRAPH_NEIGHBOR_PAGE_SIZE),
    nextAfter: z.string().max(MAX_GRAPH_CURSOR_LENGTH).nullable(),
  }),
  z.strictObject({
    kind: z.literal("concept_associations"),
    items: z
      .array(associationReference)
      .max(MAX_AGENT_GRAPH_NEIGHBOR_PAGE_SIZE),
    nextAfter: z.string().max(MAX_GRAPH_CURSOR_LENGTH).nullable(),
  }),
  z.strictObject({
    kind: z.literal("skill_concepts"),
    items: z.array(conceptReference).max(MAX_AGENT_GRAPH_NEIGHBOR_PAGE_SIZE),
    nextAfter: z.string().max(MAX_GRAPH_CURSOR_LENGTH).nullable(),
  }),
  z.strictObject({
    kind: z.literal("skill_prerequisites"),
    items: z
      .array(graphSkillNeighborSchema)
      .max(MAX_AGENT_GRAPH_NEIGHBOR_PAGE_SIZE),
    nextAfter: z.string().max(MAX_GRAPH_CURSOR_LENGTH).nullable(),
  }),
  z.strictObject({
    kind: z.literal("skill_dependents"),
    items: z
      .array(graphSkillNeighborSchema)
      .max(MAX_AGENT_GRAPH_NEIGHBOR_PAGE_SIZE),
    nextAfter: z.string().max(MAX_GRAPH_CURSOR_LENGTH).nullable(),
  }),
]);
export type AgentGraphNeighborInput = z.input<
  typeof agentGetGraphNeighborsInputSchema
>;
export type AgentGraphNeighborResult = z.infer<
  typeof agentGetGraphNeighborsResultSchema
>;

export const agentGetMasteryInputSchema = z
  .strictObject({
    skillIds: z.array(uuid).min(1).max(MAX_AGENT_MASTERY_BATCH_SIZE),
  })
  .refine((value) => new Set(value.skillIds).size === value.skillIds.length, {
    message: "Skill ids must be unique.",
    path: ["skillIds"],
  });
export const agentGetMasteryResultSchema = masteryBatchResultSchema;
export const agentGetMasteryProjectionSchema = masteryProjectionSchema;

export const agentListEvidenceInputSchema = z.strictObject({
  skillId: uuid,
  after: cursor(MAX_MASTERY_CURSOR_LENGTH).nullable().optional(),
  limit: z.number().int().min(1).max(25).default(DEFAULT_AGENT_READ_PAGE_SIZE),
});
export const agentListEvidenceResultSchema = masteryObservationPageSchema;

const memoryContentPage = {
  offset: z.number().int().min(0).max(12_000).default(0),
  limit: z.number().int().min(1).max(4_000).default(4_000),
};
const memoryTextField = (max: number, label: string) =>
  z
    .string()
    .max(max * 2)
    .superRefine((value, ctx) => {
      if (value.length === 0) return;
      if (!isValidGraphText(value)) {
        ctx.addIssue({
          code: "custom",
          message: `${label} must not contain NUL or unpaired surrogates.`,
        });
        return;
      }
      if (graphCharLength(value) > max) {
        ctx.addIssue({
          code: "custom",
          message: `${label} exceeds the ${max}-character limit.`,
        });
      }
    });
export const agentGetPersonalMemoryInputSchema = z.discriminatedUnion("mode", [
  z.strictObject({
    mode: z.literal("current"),
    kind: memoryDocumentKindSchema,
    ...memoryContentPage,
  }),
  z.strictObject({
    mode: z.literal("revision"),
    kind: memoryDocumentKindSchema,
    revision: z.number().int().min(1).max(2_147_483_647),
    ...memoryContentPage,
  }),
]);
export const agentGetPersonalMemoryResultSchema = z
  .strictObject({
    mode: z.enum(["current", "revision"]),
    kind: memoryDocumentKindSchema,
    name: z.enum(["USER.md", "SOUL.md"]),
    revision: z.number().int().nonnegative().max(2_147_483_647),
    isDefault: z.boolean(),
    content: memoryTextField(4_000, "Content"),
    offset: z.number().int().nonnegative().max(12_000),
    contentLength: z.number().int().nonnegative().max(12_000),
    nextOffset: z.number().int().nonnegative().max(12_000).nullable(),
    origin: z.enum(["learner", "agent"]).nullable(),
    rationale: memoryTextField(
      MAX_MEMORY_RATIONALE_LENGTH,
      "Rationale",
    ).nullable(),
    sourceRunId: uuid.nullable(),
    createdAt: z.iso.datetime().nullable(),
  })
  .superRefine((page, ctx) => {
    if (
      page.name !== MEMORY_DOCUMENT_NAMES[page.kind] ||
      page.contentLength > memoryDocumentContentMax(page.kind) ||
      (page.mode === "revision" && page.revision === 0) ||
      page.isDefault !== (page.mode === "current" && page.revision === 0)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["contentLength"],
        message: "Memory page metadata does not match its document kind.",
      });
    }
    if (
      !memoryDocumentContentSchema(page.kind).safeParse(page.content).success
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["content"],
        message: "Invalid memory content.",
      });
    }
    const pageEnd = page.offset + graphCharLength(page.content);
    if (
      (page.nextOffset !== null &&
        (page.nextOffset !== pageEnd ||
          page.nextOffset >= page.contentLength)) ||
      (page.nextOffset === null &&
        page.offset < page.contentLength &&
        pageEnd < page.contentLength)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["nextOffset"],
        message: "Invalid memory page continuation.",
      });
    }
  });

export const agentListMemoryRevisionsInputSchema = z.strictObject({
  kind: memoryDocumentKindSchema,
  after: cursor(MAX_MEMORY_CURSOR_LENGTH).nullable().optional(),
  limit: z.number().int().min(1).max(50).default(DEFAULT_AGENT_READ_PAGE_SIZE),
});
export const agentListMemoryRevisionsResultSchema = memoryRevisionPageSchema;

/** Catalogue names are stable integration identifiers, not a runtime dispatcher. */
export const agentReadOperationNames = [
  "list_domains",
  "search_graph",
  "get_graph_entity",
  "get_graph_neighbors",
  "get_mastery",
  "list_evidence",
  "get_personal_memory",
  "list_memory_revisions",
  "search_library",
  "read_document",
  "list_conversations",
  "read_conversation",
] as const;
export const agentReadOperationNameSchema = z.enum(agentReadOperationNames);
export type AgentReadOperationName = z.infer<
  typeof agentReadOperationNameSchema
>;

export const agentReadErrorCodeSchema = z.enum([
  "INVALID_INPUT",
  "NOT_FOUND",
  "INVALID_CURSOR",
  "UNAUTHORIZED_PRINCIPAL",
  "RESULT_TOO_LARGE",
  "EXECUTION_TIMEOUT",
  "INTERNAL_ERROR",
]);
export type AgentReadErrorCode = z.infer<typeof agentReadErrorCodeSchema>;

export const agentReadErrorSchema = z.strictObject({
  code: agentReadErrorCodeSchema,
  message: z.string().max(240),
});

export const agentReadBounds = {
  maxResultBytes: MAX_AGENT_READ_RESULT_BYTES,
  defaultPageSize: DEFAULT_AGENT_READ_PAGE_SIZE,
  maxPageSize: MAX_AGENT_READ_PAGE_SIZE,
};
