import { describe, expect, it } from "vitest";
import { agentSearchLibraryInputSchema } from "./agent-document-read.js";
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
  agentGetPersonalMemoryInputSchema,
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
