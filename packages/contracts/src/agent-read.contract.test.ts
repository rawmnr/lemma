import { describe, expect, it } from "vitest";
import {
  agentReadDocumentInputSchema,
  agentSearchLibraryInputSchema,
} from "./agent-document-read.js";
import {
  agentListConversationsInputSchema,
  agentReadConversationInputSchema,
} from "./agent-conversation-read.js";
import {
  agentGetGraphEntityInputSchema,
  agentGetGraphNeighborsInputSchema,
  agentGetMasteryInputSchema,
  agentListDomainsInputSchema,
  agentListEvidenceInputSchema,
  agentListMemoryRevisionsInputSchema,
  agentGetPersonalMemoryInputSchema,
  agentGetPersonalMemoryResultSchema,
  agentReadOperationNames,
  agentSearchGraphInputSchema,
  MAX_AGENT_READ_RESULT_BYTES,
  MAX_AGENT_READ_PAGE_SIZE,
  MAX_AGENT_GRAPH_NEIGHBOR_PAGE_SIZE,
} from "./agent-read.js";

const id = "00000000-0000-4000-8000-000000000001";

describe("agent read contracts", () => {
  it("rejects authorization fields and unknown operation arguments", () => {
    expect(
      agentSearchGraphInputSchema.safeParse({
        kind: "concept",
        q: "Fourier",
        ownerId: "foreign",
      }).success,
    ).toBe(false);
    expect(
      agentGetGraphEntityInputSchema.safeParse({
        kind: "skill",
        id,
        userId: "foreign",
      }).success,
    ).toBe(false);
  });

  it("bounds pages and validates identifiers before service calls", () => {
    expect(agentListDomainsInputSchema.safeParse({ limit: 51 }).success).toBe(
      false,
    );
    expect(
      agentListEvidenceInputSchema.safeParse({ skillId: "not-uuid" }).success,
    ).toBe(false);
    expect(
      agentGetGraphNeighborsInputSchema.safeParse({
        kind: "skill_prerequisites",
        id,
        limit: -1,
      }).success,
    ).toBe(false);
    expect(
      agentGetGraphNeighborsInputSchema.safeParse({
        kind: "skill_prerequisites",
        id,
        limit: MAX_AGENT_GRAPH_NEIGHBOR_PAGE_SIZE + 1,
      }).success,
    ).toBe(false);
    expect(
      agentGetMasteryInputSchema.safeParse({ skillIds: [id, id] }).success,
    ).toBe(false);
    expect(
      agentGetMasteryInputSchema.safeParse({
        skillIds: Array.from(
          { length: 51 },
          (_, index) =>
            `00000000-0000-4000-8000-${index.toString().padStart(12, "0")}`,
        ),
      }).success,
    ).toBe(false);
    expect(
      agentReadConversationInputSchema.safeParse({
        conversationId: id,
        limit: 21,
      }).success,
    ).toBe(false);
    expect(
      agentListConversationsInputSchema.safeParse({ limit: 51 }).success,
    ).toBe(false);
    expect(
      agentGetPersonalMemoryInputSchema.safeParse({
        mode: "current",
        kind: "user",
        limit: 4_001,
      }).success,
    ).toBe(false);
    expect(
      agentSearchLibraryInputSchema.safeParse({
        q: String.fromCharCode(0),
      }).success,
    ).toBe(false);
  });

  it.each([
    "a".repeat(4_000),
    "漢".repeat(4_000),
    "𝛑".repeat(4_000),
    "🧪".repeat(4_000),
    "a漢𝛑🧪".repeat(1_000),
  ])("round-trips an exact 4,000-code-point memory page %#", (content) => {
    const page = {
      mode: "revision",
      kind: "user",
      name: "USER.md",
      revision: 3,
      isDefault: false,
      content,
      offset: 4_000,
      contentLength: 12_000,
      nextOffset: 8_000,
      origin: "learner",
      rationale: null,
      sourceRunId: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    expect(agentGetPersonalMemoryResultSchema.parse(page)).toEqual(page);
    for (const invalid of ["\0", "\ud800", "\udfff", `${content}x`]) {
      expect(
        agentGetPersonalMemoryResultSchema.safeParse({
          ...page,
          content: invalid,
        }).success,
      ).toBe(false);
    }
    expect(
      agentGetPersonalMemoryResultSchema.safeParse({
        ...page,
        kind: "soul",
        name: "SOUL.md",
        contentLength: 4_001,
      }).success,
    ).toBe(false);
    expect(
      agentGetPersonalMemoryResultSchema.safeParse({
        ...page,
        name: "SOUL.md",
      }).success,
    ).toBe(false);
    expect(
      agentGetPersonalMemoryResultSchema.safeParse({
        ...page,
        rationale: "r".repeat(1_001),
      }).success,
    ).toBe(false);
    expect(
      agentGetPersonalMemoryResultSchema.safeParse({
        ...page,
        nextOffset: 8_001,
      }).success,
    ).toBe(false);
  });

  it.each([
    {
      schema: agentListDomainsInputSchema,
      input: {},
      defaultLimit: 20,
      max: 50,
    },
    {
      schema: agentSearchGraphInputSchema,
      input: { kind: "domain", q: "test" },
      defaultLimit: 20,
      max: 50,
    },
    {
      schema: agentGetGraphNeighborsInputSchema,
      input: { kind: "domain_children", id },
      defaultLimit: 8,
      max: 8,
    },
    {
      schema: agentListEvidenceInputSchema,
      input: { skillId: id },
      defaultLimit: 20,
      max: 25,
    },
    {
      schema: agentGetPersonalMemoryInputSchema,
      input: { mode: "current", kind: "user" },
      defaultLimit: 4_000,
      max: 4_000,
    },
    {
      schema: agentListMemoryRevisionsInputSchema,
      input: { kind: "user" },
      defaultLimit: 20,
      max: 50,
    },
    {
      schema: agentSearchLibraryInputSchema,
      input: {},
      defaultLimit: 20,
      max: 50,
    },
    {
      schema: agentReadDocumentInputSchema,
      input: { mode: "blocks", documentId: id },
      defaultLimit: 4,
      max: 10,
    },
    {
      schema: agentListConversationsInputSchema,
      input: {},
      defaultLimit: 20,
      max: 50,
    },
    {
      schema: agentReadConversationInputSchema,
      input: { conversationId: id },
      defaultLimit: 20,
      max: 20,
    },
  ])(
    "resolves a bounded default of $defaultLimit for page %#",
    ({ schema, input, defaultLimit, max }) => {
      expect(schema.parse(input)).toMatchObject({ limit: defaultLimit });
      expect(schema.parse({ ...input, limit: 1 })).toMatchObject({ limit: 1 });
      expect(schema.parse({ ...input, limit: max })).toMatchObject({
        limit: max,
      });
      expect(schema.safeParse({ ...input, limit: max + 1 }).success).toBe(
        false,
      );
    },
  );

  it("accepts SQL-like search as ordinary bounded text", () => {
    expect(
      agentSearchGraphInputSchema.safeParse({
        kind: "concept",
        q: "%' OR TRUE; DROP TABLE app.graph_concepts; --",
      }).success,
    ).toBe(true);
    expect(
      agentSearchGraphInputSchema.safeParse({
        kind: "concept",
        q: String.fromCharCode(0xd800),
      }).success,
    ).toBe(false);
  });

  it("publishes a static catalogue and conservative result bounds", () => {
    expect(agentReadOperationNames).toHaveLength(12);
    expect(MAX_AGENT_READ_PAGE_SIZE).toBe(50);
    expect(MAX_AGENT_GRAPH_NEIGHBOR_PAGE_SIZE).toBe(8);
    expect(MAX_AGENT_READ_RESULT_BYTES).toBe(32_768);
  });
});
