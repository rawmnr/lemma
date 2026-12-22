import { describe, expect, it } from "vitest";
import {
  accountCreateSchema,
  askInteractionListSchema,
  askInteractionSchema,
  capabilityRoleSchema,
  contextualAskRequestSchema,
  diagnosticRequestSchema,
  diagnosticResultSchema,
  documentAstSchema,
  documentGenerationRequestSchema,
  generatedDocumentSchema,
  passwordResetSchema,
  providerInputSchema,
  providerPatchSchema,
  providerTestResultSchema,
  providerSummarySchema,
  publishedDocumentSchema,
  runTypeSchema,
  startConversationRequestSchema,
  tutorConversationDetailSchema,
  tutorConversationListSchema,
  tutorConversationSchema,
  tutorTurnSchema,
} from "./index.js";

describe("diagnostic contracts", () => {
  it("accepts a UUID idempotency key and rejects client-supplied execution fields", () => {
    expect(
      diagnosticRequestSchema.safeParse({
        idempotencyKey: "de305d54-75b4-431b-adb2-eb6b9e546014",
      }).success,
    ).toBe(true);
    expect(
      diagnosticRequestSchema.safeParse({
        idempotencyKey: "de305d54-75b4-431b-adb2-eb6b9e546014",
        ownerId: "other-user",
      }).success,
    ).toBe(false);
  });

  it("bounds result text and rejects empty output", () => {
    expect(
      diagnosticResultSchema.safeParse({ text: "A skill is assessable." })
        .success,
    ).toBe(true);
    expect(diagnosticResultSchema.safeParse({ text: "" }).success).toBe(false);
  });
});

describe("document contracts", () => {
  const generated = {
    version: 1,
    title: "Energy conservation",
    summary: "A focused lesson.",
    blocks: [
      { type: "heading", level: 2, text: "The principle" },
      { type: "paragraph", text: "Energy changes form." },
      { type: "equation", latex: "E_k = \\frac{1}{2}mv^2" },
      {
        type: "code",
        language: "python",
        code: "energy = mass * speed**2 / 2",
      },
      {
        type: "example",
        title: "A falling object",
        text: "Potential energy becomes kinetic energy.",
      },
      { type: "exercise", prompt: "Calculate the speed after a 2 m fall." },
    ],
  };

  it("accepts every semantic block and server-owned stable IDs", () => {
    expect(generatedDocumentSchema.safeParse(generated).success).toBe(true);
    const ast = {
      ...generated,
      blocks: generated.blocks.map((block, index) => ({
        ...block,
        id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      })),
    };
    expect(documentAstSchema.safeParse(ast).success).toBe(true);
    expect(
      documentGenerationRequestSchema.safeParse({
        prompt: "Teach energy conservation",
        idempotencyKey: "de305d54-75b4-431b-adb2-eb6b9e546014",
      }).success,
    ).toBe(true);
    expect(
      publishedDocumentSchema.safeParse({
        id: "de305d54-75b4-431b-adb2-eb6b9e546014",
        revisionId: "de305d54-75b4-431b-adb2-eb6b9e546015",
        publishedAt: "2026-12-08T12:00:00.000Z",
        ast,
      }).success,
    ).toBe(true);
  });

  it("rejects unknown, executable, malformed, and duplicate-ID content", () => {
    for (const invalid of [
      { ...generated, blocks: [{ type: "html", content: "<script/>" }] },
      {
        ...generated,
        blocks: [{ type: "paragraph", text: "Injected", html: "<b>" }],
      },
      { ...generated, blocks: [{ type: "heading", level: 1, text: "Title" }] },
      { ...generated, blocks: [{ type: "code", code: " " }] },
      {
        ...generated,
        blocks: [{ type: "equation", latex: "x", execute: "alert(1)" }],
      },
      {
        ...generated,
        blocks: [
          {
            type: "paragraph",
            text: "Server-owned IDs",
            id: "de305d54-75b4-431b-adb2-eb6b9e546014",
          },
        ],
      },
    ])
      expect(generatedDocumentSchema.safeParse(invalid).success).toBe(false);
    const duplicate = {
      ...generated,
      blocks: generated.blocks.slice(0, 2).map((block) => ({
        ...block,
        id: "de305d54-75b4-431b-adb2-eb6b9e546014",
      })),
    };
    expect(documentAstSchema.safeParse(duplicate).success).toBe(false);
  });
});

describe("provider contracts", () => {
  it("accepts only HTTP(S) endpoints without URL credentials or fragments", () => {
    const base = {
      name: "Local inference",
      protocol: "openai_compatible",
    } as const;
    expect(
      providerInputSchema.safeParse({
        ...base,
        baseUrl: "https://llm.example/v1",
      }).success,
    ).toBe(true);
    expect(
      providerInputSchema.safeParse({
        name: "Native OpenAI",
        protocol: "pi_native",
        providerId: "openai",
        apiKey: "configured-secret",
      }).success,
    ).toBe(true);
    expect(
      providerInputSchema.safeParse({ ...base, baseUrl: "file:///etc/passwd" })
        .success,
    ).toBe(false);
    expect(
      providerInputSchema.safeParse({
        ...base,
        baseUrl: "https://user:pass@llm.example",
      }).success,
    ).toBe(false);
    expect(
      providerInputSchema.safeParse({
        ...base,
        baseUrl: "https://llm.example/#fragment",
      }).success,
    ).toBe(false);
  });

  it("rejects credentials in public provider summaries", () => {
    const publicSummary = {
      id: "de305d54-75b4-431b-adb2-eb6b9e546014",
      name: "Hosted provider",
      protocol: "openai_compatible",
      baseUrl: "https://llm.example/v1",
      providerId: null,
      allowPrivateNetwork: false,
      timeoutMs: 30_000,
      enabled: true,
      keyless: false,
      hasApiKey: true,
      health: "unknown",
      lastTestAt: null,
    };
    expect(providerSummarySchema.safeParse(publicSummary).success).toBe(true);
    expect(
      providerSummarySchema.safeParse({ ...publicSummary, apiKey: "secret" })
        .success,
    ).toBe(false);
  });

  it("accepts a native Pi provider without a custom endpoint", () => {
    expect(
      providerSummarySchema.safeParse({
        id: "de305d54-75b4-431b-adb2-eb6b9e546014",
        name: "Native OpenAI",
        protocol: "pi_native",
        providerId: "openai",
        baseUrl: null,
        timeoutMs: 30_000,
        enabled: true,
        keyless: false,
        hasApiKey: false,
        health: "unknown",
        lastTestAt: null,
      }).success,
    ).toBe(true);
  });
  it("accepts safe provider edits and rejects empty edits or secrets in test results", () => {
    expect(
      providerPatchSchema.safeParse({ apiKey: "replacement-key" }).success,
    ).toBe(true);
    expect(providerPatchSchema.safeParse({}).success).toBe(false);
    expect(
      providerPatchSchema.safeParse({
        baseUrl: "https://user:pass@llm.example",
      }).success,
    ).toBe(false);
    const result = {
      ok: false,
      checkedAt: "2026-12-07T12:00:00.000Z",
      latencyMs: 120,
      message: "Provider authentication failed.",
      errorCode: "INVALID_CREDENTIALS",
    };
    expect(providerTestResultSchema.safeParse(result).success).toBe(true);
    expect(
      providerTestResultSchema.safeParse({ ...result, apiKey: "secret" })
        .success,
    ).toBe(false);
  });
});
describe("account contracts", () => {
  it("requires a strong admin-provisioned password and a known role", () => {
    const account = {
      name: "Learner",
      email: "learner@example.test",
      password: "a-secure-passphrase",
      role: "learner",
    };
    expect(accountCreateSchema.safeParse(account).success).toBe(true);
    expect(
      accountCreateSchema.safeParse({ ...account, password: "short" }).success,
    ).toBe(false);
    expect(
      accountCreateSchema.safeParse({ ...account, role: "owner" }).success,
    ).toBe(false);
    expect(
      passwordResetSchema.safeParse({
        currentPassword: "administrator-password",
        password: "another-secure-passphrase",
      }).success,
    ).toBe(true);
  });
});

describe("contextual ask contracts", () => {
  const valid = {
    idempotencyKey: "de305d54-75b4-431b-adb2-eb6b9e546014",
    documentId: "20000000-0000-4000-8000-000000000001",
    revisionId: "30000000-0000-4000-8000-000000000001",
    blockId: "10000000-0000-4000-8000-000000000002",
    question: "Why does the total energy stay constant?",
  };
  it("accepts a full ask request and trims/bounds the question", () => {
    expect(contextualAskRequestSchema.safeParse(valid).success).toBe(true);
    const parsed = contextualAskRequestSchema.parse({
      ...valid,
      question: "  padded question  ",
    });
    expect(parsed.question).toBe("padded question");
    expect(
      contextualAskRequestSchema.safeParse({ ...valid, question: "" }).success,
    ).toBe(false);
    expect(
      contextualAskRequestSchema.safeParse({
        ...valid,
        question: "x".repeat(4001),
      }).success,
    ).toBe(false);
  });
  it("rejects extra client fields and non-UUID anchors", () => {
    expect(
      contextualAskRequestSchema.safeParse({ ...valid, ownerId: "other" })
        .success,
    ).toBe(false);
    expect(
      contextualAskRequestSchema.safeParse({ ...valid, blockId: "not-a-uuid" })
        .success,
    ).toBe(false);
  });
  it("accepts the contextual_ask run type and margin_tutoring role", () => {
    expect(runTypeSchema.safeParse("contextual_ask").success).toBe(true);
    expect(capabilityRoleSchema.safeParse("margin_tutoring").success).toBe(
      true,
    );
  });
  it("shapes interactions with answers only as text", () => {
    const base = {
      id: valid.idempotencyKey,
      documentId: valid.documentId,
      revisionId: valid.revisionId,
      blockId: valid.blockId,
      question: valid.question,
      attachments: [],
      status: "succeeded",
      answer: { text: "Because $E$ is conserved." },
      errorCode: null,
      createdAt: "2026-12-08T10:00:00.000Z",
      completedAt: "2026-12-08T10:00:05.000Z",
    };
    expect(askInteractionSchema.safeParse(base).success).toBe(true);
    expect(
      askInteractionSchema.safeParse({ ...base, answer: null }).success,
    ).toBe(true);
    expect(
      askInteractionSchema.safeParse({ ...base, answer: { text: "" } }).success,
    ).toBe(false);
    expect(
      askInteractionSchema.safeParse({ ...base, status: "bogus" }).success,
    ).toBe(false);
    expect(askInteractionListSchema.safeParse([base]).success).toBe(true);
  });
});

describe("tutor conversation contracts", () => {
  const ask = {
    idempotencyKey: "de305d54-75b4-431b-adb2-eb6b9e546014",
    documentId: "20000000-0000-4000-8000-000000000001",
    revisionId: "30000000-0000-4000-8000-000000000001",
    blockId: "10000000-0000-4000-8000-000000000002",
    question: "Why does the total energy stay constant?",
  };
  it("accepts an optional conversationId on ask requests", () => {
    expect(contextualAskRequestSchema.safeParse(ask).success).toBe(true);
    expect(
      contextualAskRequestSchema.safeParse({
        ...ask,
        conversationId: "50000000-0000-4000-8000-000000000001",
      }).success,
    ).toBe(true);
    expect(
      contextualAskRequestSchema.safeParse({ ...ask, conversationId: "nope" })
        .success,
    ).toBe(false);
  });
  it("validates conversation start and detail shapes", () => {
    const start = {
      documentId: ask.documentId,
      revisionId: ask.revisionId,
      blockId: ask.blockId,
    };
    expect(startConversationRequestSchema.safeParse(start).success).toBe(true);
    expect(
      startConversationRequestSchema.safeParse({ ...start, extra: 1 }).success,
    ).toBe(false);
    // P2.0-F: a global start may carry a typed Atlas subject; the id must be
    // a UUID and the kind must be one of domain/concept/skill.
    expect(
      startConversationRequestSchema.safeParse({
        intent: "learning",
        subject: { kind: "skill", id: "50000000-0000-4000-8000-000000000002" },
      }).success,
    ).toBe(true);
    expect(
      startConversationRequestSchema.safeParse({
        intent: "learning",
        subject: { kind: "domain", id: "not-a-uuid" },
      }).success,
    ).toBe(false);
    const conversation = {
      id: "50000000-0000-4000-8000-000000000001",
      kind: "block" as const,
      documentId: ask.documentId,
      revisionId: ask.revisionId,
      blockId: ask.blockId,
      intent: null,
      state: "active" as const,
      createdAt: "2026-12-08T10:00:00.000Z",
      updatedAt: "2026-12-08T10:00:00.000Z",
    };
    expect(tutorConversationSchema.safeParse(conversation).success).toBe(true);
    expect(
      tutorConversationSchema.safeParse({
        ...conversation,
        state: "inconsistent",
      }).success,
    ).toBe(true);
    // P2.0-F: a global conversation carries a nullable title and an optional
    // subject; a block one never does.
    const global = {
      id: "50000000-0000-4000-8000-000000000001",
      kind: "global" as const,
      documentId: null,
      revisionId: null,
      blockId: null,
      intent: "learning" as const,
      title: "Vent solaire",
      subject: { kind: "concept", id: ask.documentId },
      state: "active" as const,
      createdAt: "2026-12-08T10:00:00.000Z",
      updatedAt: "2026-12-08T10:00:00.000Z",
    };
    expect(tutorConversationSchema.safeParse(global).success).toBe(true);
    expect(
      tutorConversationSchema.safeParse({ ...conversation, title: "Nope" })
        .success,
    ).toBe(false);
    expect(
      tutorConversationSchema.safeParse({ ...conversation, state: "bogus" })
        .success,
    ).toBe(false);
    expect(tutorConversationListSchema.safeParse([conversation]).success).toBe(
      true,
    );
    const turn = {
      runId: ask.idempotencyKey,
      question: ask.question,
      attachments: [],
      answer: { text: "Because $E$ is conserved." },
      status: "succeeded",
      errorCode: null,
      createdAt: "2026-12-08T10:00:00.000Z",
      completedAt: "2026-12-08T10:00:05.000Z",
    };
    expect(tutorTurnSchema.safeParse(turn).success).toBe(true);
    expect(
      tutorTurnSchema.safeParse({
        ...turn,
        answer: null,
        status: "failed",
        errorCode: "PROVIDER_ERROR",
        completedAt: null,
      }).success,
    ).toBe(true);
    expect(
      tutorConversationDetailSchema.safeParse({
        conversation,
        turns: [turn],
      }).success,
    ).toBe(true);
  });

  it("#87: tutorTurnSchema accepts startedAt and usage (nullable, backward-compatible)", () => {
    const baseTurn = {
      runId: "70000000-0000-4000-8000-000000000001",
      question: "What is energy?",
      attachments: [],
      answer: { text: "Energy is conserved." },
      status: "succeeded",
      errorCode: null,
      createdAt: "2026-12-08T10:00:00.000Z",
      completedAt: "2026-12-08T10:00:05.000Z",
    };

    // Backward compatible: fields absent entirely.
    expect(tutorTurnSchema.safeParse(baseTurn).success).toBe(true);

    // Fields present as null.
    expect(
      tutorTurnSchema.safeParse({
        ...baseTurn,
        startedAt: null,
        usage: null,
      }).success,
    ).toBe(true);

    // Fields present with data.
    const withMetadata = tutorTurnSchema.safeParse({
      ...baseTurn,
      startedAt: "2026-12-08T10:00:01.000Z",
      usage: { inputTokens: 1500, outputTokens: 3000 },
    });
    expect(withMetadata.success).toBe(true);
    if (withMetadata.success) {
      expect(withMetadata.data.startedAt).toBe("2026-12-08T10:00:01.000Z");
      expect(withMetadata.data.usage).toEqual({
        inputTokens: 1500,
        outputTokens: 3000,
      });
    }

    // Partial usage: one direction null.
    expect(
      tutorTurnSchema.safeParse({
        ...baseTurn,
        usage: { inputTokens: 1500, outputTokens: null },
      }).success,
    ).toBe(true);
    expect(
      tutorTurnSchema.safeParse({
        ...baseTurn,
        usage: { inputTokens: null, outputTokens: 3000 },
      }).success,
    ).toBe(true);

    // Invalid: negative token counts are rejected.
    expect(
      tutorTurnSchema.safeParse({
        ...baseTurn,
        usage: { inputTokens: -1, outputTokens: 3000 },
      }).success,
    ).toBe(false);

    // Invalid: non-integer token counts are rejected.
    expect(
      tutorTurnSchema.safeParse({
        ...baseTurn,
        usage: { inputTokens: 1.5, outputTokens: 3000 },
      }).success,
    ).toBe(false);
  });
});
