import { describe, expect, it } from "vitest";
import {
  agentConversationDescriptorSchema,
  agentListConversationsInputSchema,
  agentReadConversationInputSchema,
} from "./agent-conversation-read.js";

const ID = "123e4567-e89b-42d3-a456-426614174000";
const ID2 = "123e4567-e89b-42d3-a456-426614174001";
const AT = "2026-12-13T10:00:00.000Z";

describe("P2.0-E R1 conversation read contracts cover block and global kinds", () => {
  it("accepts a block descriptor with its anchor triple and no intent", () => {
    const parsed = agentConversationDescriptorSchema.parse({
      id: ID,
      kind: "block",
      documentId: ID,
      revisionId: ID,
      blockId: ID,
      intent: null,
      state: "active",
      documentTitle: "Doc",
      createdAt: AT,
      updatedAt: AT,
    });
    expect(parsed.kind).toBe("block");
    expect(parsed.intent).toBeNull();
  });

  it("accepts a global descriptor with intent and null anchors/title", () => {
    const parsed = agentConversationDescriptorSchema.parse({
      id: ID,
      kind: "global",
      documentId: null,
      revisionId: null,
      blockId: null,
      intent: "onboarding",
      state: "inconsistent",
      documentTitle: null,
      createdAt: AT,
      updatedAt: AT,
    });
    expect(parsed.kind).toBe("global");
    expect(parsed.intent).toBe("onboarding");
    expect(parsed.state).toBe("inconsistent");
  });

  it("rejects a block descriptor with a null anchor or an intent", () => {
    const base = {
      id: ID,
      kind: "block",
      documentId: ID,
      revisionId: ID,
      blockId: ID,
      intent: null,
      state: "active",
      documentTitle: null,
      createdAt: AT,
      updatedAt: AT,
    };
    expect(
      agentConversationDescriptorSchema.safeParse({
        ...base,
        blockId: null,
      }).success,
    ).toBe(false);
    expect(
      agentConversationDescriptorSchema.safeParse({
        ...base,
        intent: "learning",
      }).success,
    ).toBe(false);
  });

  it("rejects a global descriptor with anchors or without an intent", () => {
    const base = {
      id: ID,
      kind: "global",
      documentId: null,
      revisionId: null,
      blockId: null,
      intent: "learning",
      state: "active",
      documentTitle: null,
      createdAt: AT,
      updatedAt: AT,
    };
    expect(
      agentConversationDescriptorSchema.safeParse({
        ...base,
        documentId: ID2,
        revisionId: ID2,
        blockId: ID2,
      }).success,
    ).toBe(false);
    expect(
      agentConversationDescriptorSchema.safeParse({ ...base, intent: null })
        .success,
    ).toBe(false);
  });

  it("accepts an optional kind filter on discovery and rejects unknown kinds", () => {
    expect(
      agentListConversationsInputSchema.parse({ kind: "global", limit: 5 })
        .kind,
    ).toBe("global");
    expect(
      agentListConversationsInputSchema.parse({ documentId: ID }).kind,
    ).toBeUndefined();
    expect(
      agentListConversationsInputSchema.safeParse({ kind: "other" }).success,
    ).toBe(false);
  });

  it("keeps retrieval input strict: conversationId plus optional runId/cursor/limit", () => {
    expect(
      agentReadConversationInputSchema.parse({ conversationId: ID }).runId,
    ).toBeUndefined();
    expect(
      agentReadConversationInputSchema.parse({
        conversationId: ID,
        runId: ID2,
        limit: 3,
      }).runId,
    ).toBe(ID2);
    expect(
      agentReadConversationInputSchema.safeParse({
        conversationId: ID,
        kind: "global",
      }).success,
    ).toBe(false);
  });
});
