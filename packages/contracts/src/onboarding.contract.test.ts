import { describe, expect, it } from "vitest";
import {
  contextualAskRequestSchema,
  conversationIntentSchema,
  globalConversationTurnSchema,
  onboardingStartResultSchema,
  onboardingStateSchema,
  startConversationRequestSchema,
  tutorConversationSchema,
} from "./index.js";

const uuid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

describe("P2.0-E conversation intent and global conversation contracts", () => {
  it("accepts onboarding/learning intents only", () => {
    expect(conversationIntentSchema.safeParse("onboarding").success).toBe(true);
    expect(conversationIntentSchema.safeParse("learning").success).toBe(true);
    expect(conversationIntentSchema.safeParse("quiz").success).toBe(false);
  });

  it("keeps block ask requests valid and accepts anchor-less global turns", () => {
    const blockAsk = {
      idempotencyKey: uuid(1),
      documentId: uuid(2),
      revisionId: uuid(3),
      blockId: uuid(4),
      question: "Why?",
    };
    expect(contextualAskRequestSchema.safeParse(blockAsk).success).toBe(true);

    const globalTurn = {
      idempotencyKey: uuid(1),
      conversationId: uuid(5),
      intent: "onboarding",
      question: "Tell me about yourself options",
    };
    expect(contextualAskRequestSchema.safeParse(globalTurn).success).toBe(true);

    // Anchors must be all-or-nothing.
    expect(
      contextualAskRequestSchema.safeParse({
        idempotencyKey: uuid(1),
        documentId: uuid(2),
        question: "q",
      }).success,
    ).toBe(false);
    // A standalone ask without anchors is rejected.
    expect(
      contextualAskRequestSchema.safeParse({
        idempotencyKey: uuid(1),
        question: "q",
      }).success,
    ).toBe(false);
    // An intent requires a conversation.
    expect(
      contextualAskRequestSchema.safeParse({
        idempotencyKey: uuid(1),
        documentId: uuid(2),
        revisionId: uuid(3),
        blockId: uuid(4),
        intent: "learning",
        question: "q",
      }).success,
    ).toBe(false);
  });

  it("accepts block and global conversation starts", () => {
    expect(
      startConversationRequestSchema.safeParse({
        documentId: uuid(2),
        revisionId: uuid(3),
        blockId: uuid(4),
      }).success,
    ).toBe(true);
    expect(
      startConversationRequestSchema.safeParse({ intent: "onboarding" })
        .success,
    ).toBe(true);
    expect(
      startConversationRequestSchema.safeParse({ intent: "learning" }).success,
    ).toBe(true);
    expect(
      startConversationRequestSchema.safeParse({ intent: "nope" }).success,
    ).toBe(false);
    expect(
      startConversationRequestSchema.safeParse({
        intent: "learning",
        documentId: uuid(2),
      }).success,
    ).toBe(false);
  });

  it("shapes block and global conversations", () => {
    const block = {
      id: uuid(5),
      kind: "block",
      documentId: uuid(2),
      revisionId: uuid(3),
      blockId: uuid(4),
      intent: null,
      state: "active",
      createdAt: "2026-12-08T10:00:00.000Z",
      updatedAt: "2026-12-08T10:00:00.000Z",
    };
    expect(tutorConversationSchema.safeParse(block).success).toBe(true);
    const global = {
      id: uuid(6),
      kind: "global",
      documentId: null,
      revisionId: null,
      blockId: null,
      intent: "onboarding",
      state: "active",
      createdAt: "2026-12-08T10:00:00.000Z",
      updatedAt: "2026-12-08T10:00:00.000Z",
    };
    expect(tutorConversationSchema.safeParse(global).success).toBe(true);
    // A global conversation must carry an intent; a block one must not.
    expect(
      tutorConversationSchema.safeParse({ ...global, intent: null }).success,
    ).toBe(false);
    expect(
      tutorConversationSchema.safeParse({ ...block, intent: "learning" })
        .success,
    ).toBe(false);
  });

  it("shapes a global conversation turn response", () => {
    const turn = {
      id: uuid(7),
      conversationId: uuid(5),
      intent: "learning",
      question: "What is Bernoulli's principle?",
      attachments: [],
      status: "succeeded",
      answer: { text: "Pressure drops where speed rises." },
      errorCode: null,
      createdAt: "2026-12-08T10:00:00.000Z",
      completedAt: "2026-12-08T10:00:05.000Z",
    };
    expect(globalConversationTurnSchema.safeParse(turn).success).toBe(true);
    expect(
      globalConversationTurnSchema.safeParse({ ...turn, status: "bogus" })
        .success,
    ).toBe(false);
    expect(
      globalConversationTurnSchema.safeParse({ ...turn, answer: null }).success,
    ).toBe(true);
  });
});

describe("P2.0-E onboarding state contracts", () => {
  it("accepts every explicit status and rejects inferred ones", () => {
    for (const status of ["not_started", "active", "completed", "skipped"]) {
      expect(
        onboardingStateSchema.safeParse({
          status,
          conversationId: null,
          updatedAt: "2026-12-08T10:00:00.000Z",
        }).success,
      ).toBe(true);
    }
    expect(
      onboardingStateSchema.safeParse({
        status: "done",
        conversationId: null,
        updatedAt: "2026-12-08T10:00:00.000Z",
      }).success,
    ).toBe(false);
  });

  it("shapes the start result with its conversation", () => {
    const result = {
      state: {
        status: "active",
        conversationId: uuid(5),
        updatedAt: "2026-12-08T10:00:00.000Z",
      },
      conversation: {
        id: uuid(5),
        kind: "global",
        documentId: null,
        revisionId: null,
        blockId: null,
        intent: "onboarding",
        state: "active",
        createdAt: "2026-12-08T10:00:00.000Z",
        updatedAt: "2026-12-08T10:00:00.000Z",
      },
    };
    expect(onboardingStartResultSchema.safeParse(result).success).toBe(true);
    expect(
      onboardingStartResultSchema.safeParse({
        ...result,
        conversation: { ...result.conversation, intent: "learning" },
      }).success,
    ).toBe(true); // shape-valid; admission semantics live server-side
  });
});
