import { describe, expect, it } from "vitest";
import {
  DEFAULT_SOUL_CONTENT,
  MAX_MEMORY_CURSOR_LENGTH,
  MAX_MEMORY_PAGE_SIZE,
  MAX_MEMORY_RATIONALE_LENGTH,
  MAX_SOUL_DOCUMENT_LENGTH,
  MAX_USER_DOCUMENT_LENGTH,
  MEMORY_DOCUMENT_NAMES,
  memoryAgentUpdateInputSchema,
  memoryDocumentSchema,
  memoryLearnerUpdateInputSchema,
  memoryMutationResultSchema,
  memoryRevisionMetaSchema,
  memoryRevisionPageSchema,
  memorySnapshotSchema,
  memoryDocumentKindSchema,
} from "./personal-memory.js";
import { randomUUID } from "node:crypto";

const key = () => randomUUID();

describe("personal-memory kind and origin contracts", () => {
  it("supports exactly the USER.md and SOUL.md kinds", () => {
    expect(memoryDocumentKindSchema.parse("user")).toBe("user");
    expect(memoryDocumentKindSchema.parse("soul")).toBe("soul");
    expect(memoryDocumentKindSchema.safeParse("profile").success).toBe(false);
    expect(memoryDocumentKindSchema.safeParse("USER.md").success).toBe(false);
    expect(memoryDocumentKindSchema.safeParse("").success).toBe(false);
    expect(MEMORY_DOCUMENT_NAMES["user"]).toBe("USER.md");
    expect(MEMORY_DOCUMENT_NAMES["soul"]).toBe("SOUL.md");
  });

  it("rejects owner ids and origins in every public input", () => {
    const base = {
      content: "# Hello",
      expectedRevision: 0,
      idempotencyKey: key(),
    };
    for (const extra of [
      { ownerId: "learner-1" },
      { owner_id: "learner-1" },
      { origin: "agent" },
      { sourceRunId: key() },
      { name: "USER.md" },
    ]) {
      expect(
        memoryLearnerUpdateInputSchema("user").safeParse({ ...base, ...extra })
          .success,
      ).toBe(false);
      expect(
        memoryAgentUpdateInputSchema.safeParse({
          ...base,
          kind: "user",
          rationale: "Observed during the turn.",
          runId: key(),
          ...extra,
        }).success,
      ).toBe(false);
    }
  });

  it("requires the expected revision and the idempotency key", () => {
    expect(
      memoryLearnerUpdateInputSchema("user").safeParse({
        content: "x",
        idempotencyKey: key(),
      }).success,
    ).toBe(false);
    expect(
      memoryLearnerUpdateInputSchema("user").safeParse({
        content: "x",
        expectedRevision: 0,
      }).success,
    ).toBe(false);
    expect(
      memoryLearnerUpdateInputSchema("user").safeParse({
        content: "x",
        expectedRevision: -1,
        idempotencyKey: key(),
      }).success,
    ).toBe(false);
    expect(
      memoryLearnerUpdateInputSchema("user").safeParse({
        content: "x",
        expectedRevision: 1.5,
        idempotencyKey: key(),
      }).success,
    ).toBe(false);
    // The revision is an int4 column: values past 2^31-1 are rejected.
    expect(
      memoryLearnerUpdateInputSchema("user").safeParse({
        content: "x",
        expectedRevision: 2_147_483_648,
        idempotencyKey: key(),
      }).success,
    ).toBe(false);
    expect(
      memoryLearnerUpdateInputSchema("user").safeParse({
        content: "x",
        expectedRevision: 0,
        idempotencyKey: "not-a-uuid",
      }).success,
    ).toBe(false);
  });
});

describe("personal-memory document content", () => {
  it("accepts empty documents", () => {
    for (const kind of ["user", "soul"] as const) {
      const parsed = memoryLearnerUpdateInputSchema(kind).parse({
        content: "",
        expectedRevision: 0,
        idempotencyKey: key(),
      });
      expect(parsed.content).toBe("");
    }
  });

  it("preserves Markdown formatting, line endings, whitespace and Unicode verbatim", () => {
    const content =
      "# Profile\r\n\r\n- **bold** _italic_ `code`\n- 𝔘𝔫𝔦𝔠𝔬𝔡é 🌱\n\n\tindented\t\n trailing  \n";
    const parsed = memoryLearnerUpdateInputSchema("user").parse({
      content,
      expectedRevision: 0,
      idempotencyKey: key(),
    });
    expect(parsed.content).toBe(content);
  });

  it("enforces the exact per-kind length boundaries in code points", () => {
    const userAt = "a".repeat(MAX_USER_DOCUMENT_LENGTH);
    const soulAt = "a".repeat(MAX_SOUL_DOCUMENT_LENGTH);
    expect(
      memoryLearnerUpdateInputSchema("user").safeParse({
        content: userAt,
        expectedRevision: 0,
        idempotencyKey: key(),
      }).success,
    ).toBe(true);
    expect(
      memoryLearnerUpdateInputSchema("user").safeParse({
        content: userAt + "a",
        expectedRevision: 0,
        idempotencyKey: key(),
      }).success,
    ).toBe(false);
    expect(
      memoryLearnerUpdateInputSchema("soul").safeParse({
        content: soulAt,
        expectedRevision: 0,
        idempotencyKey: key(),
      }).success,
    ).toBe(true);
    expect(
      memoryLearnerUpdateInputSchema("soul").safeParse({
        content: soulAt + "a",
        expectedRevision: 0,
        idempotencyKey: key(),
      }).success,
    ).toBe(false);
    // The SOUL.md bound also applies to the agent input, which targets USER.md.
    expect(
      memoryAgentUpdateInputSchema.safeParse({
        kind: "user",
        content: userAt + "a",
        expectedRevision: 0,
        idempotencyKey: key(),
        rationale: "r",
        runId: key(),
      }).success,
    ).toBe(false);
  });

  it("counts astral characters as one code point, exactly like char_length", () => {
    // 12,000 astral characters = 12,000 code points but 24,000 UTF-16 units:
    // accepted, because the storage bound counts code points.
    const astralAt = "🌱".repeat(MAX_USER_DOCUMENT_LENGTH);
    expect(astralAt.length).toBe(MAX_USER_DOCUMENT_LENGTH * 2); // UTF-16 units
    expect(
      memoryLearnerUpdateInputSchema("user").safeParse({
        content: astralAt,
        expectedRevision: 0,
        idempotencyKey: key(),
      }).success,
    ).toBe(true);
    // 11,999 astral + 2 BMP characters = 12,001 code points but exactly
    // 24,000 UTF-16 units: the raw unit bound passes, the code-point
    // storage bound must reject it.
    const overByCodePoint = "🌱".repeat(MAX_USER_DOCUMENT_LENGTH - 1) + "ab";
    expect(overByCodePoint.length).toBe(MAX_USER_DOCUMENT_LENGTH * 2);
    expect(
      memoryLearnerUpdateInputSchema("user").safeParse({
        content: overByCodePoint,
        expectedRevision: 0,
        idempotencyKey: key(),
      }).success,
    ).toBe(false);
  });

  it("rejects NUL and unpaired surrogates verbatim", () => {
    for (const bad of [
      "a\0b",
      "a\uD800b", // lone high surrogate
      "a\uDC00b", // lone low surrogate
    ]) {
      expect(
        memoryLearnerUpdateInputSchema("user").safeParse({
          content: bad,
          expectedRevision: 0,
          idempotencyKey: key(),
        }).success,
      ).toBe(false);
      expect(
        memoryLearnerUpdateInputSchema("soul").safeParse({
          content: bad,
          expectedRevision: 0,
          idempotencyKey: key(),
        }).success,
      ).toBe(false);
    }
    // A well-formed pair is preserved.
    const paired = "🌱";
    expect(
      memoryLearnerUpdateInputSchema("user").parse({
        content: paired,
        expectedRevision: 0,
        idempotencyKey: key(),
      }).content,
    ).toBe(paired);
  });

  it("bounds the optional rationale and rejects blank mandatory rationales", () => {
    const rationaleAt = "r".repeat(MAX_MEMORY_RATIONALE_LENGTH);
    expect(
      memoryLearnerUpdateInputSchema("user").safeParse({
        content: "x",
        expectedRevision: 0,
        idempotencyKey: key(),
        rationale: rationaleAt + "x",
      }).success,
    ).toBe(false);
    // Optional learner rationale may be empty or absent.
    expect(
      memoryLearnerUpdateInputSchema("user").parse({
        content: "x",
        expectedRevision: 0,
        idempotencyKey: key(),
        rationale: "",
      }).rationale,
    ).toBe("");
    // The agent rationale is mandatory and non-blank; whitespace is rejected.
    for (const rationale of [undefined, "", "   \n\t "]) {
      expect(
        memoryAgentUpdateInputSchema.safeParse({
          kind: "user",
          content: "x",
          expectedRevision: 0,
          idempotencyKey: key(),
          ...(rationale === undefined ? {} : { rationale }),
          runId: key(),
        }).success,
      ).toBe(false);
    }
    expect(
      memoryAgentUpdateInputSchema.safeParse({
        kind: "user",
        content: "x",
        expectedRevision: 0,
        idempotencyKey: key(),
        rationale: "  padded but meaningful  ",
        runId: key(),
      }).success,
    ).toBe(true);
  });
});

describe("personal-memory agent update contract", () => {
  const valid = () => ({
    kind: "user",
    content: "# USER.md",
    expectedRevision: 0,
    idempotencyKey: key(),
    rationale: "The learner stated an engineering background.",
    runId: key(),
  });

  it("cannot target SOUL.md", () => {
    expect(
      memoryAgentUpdateInputSchema.safeParse({ ...valid(), kind: "soul" })
        .success,
    ).toBe(false);
  });

  it("requires a valid source run identity", () => {
    const withoutRun = valid() as Record<string, unknown>;
    delete withoutRun["runId"];
    expect(memoryAgentUpdateInputSchema.safeParse(withoutRun).success).toBe(
      false,
    );
    expect(
      memoryAgentUpdateInputSchema.safeParse({ ...valid(), runId: "nope" })
        .success,
    ).toBe(false);
  });

  it("lowercases UUID identities to the canonical form", () => {
    const upper = key().toUpperCase();
    const parsed = memoryAgentUpdateInputSchema.parse({
      ...valid(),
      idempotencyKey: upper,
      runId: upper,
    });
    expect(parsed.idempotencyKey).toBe(upper.toLowerCase());
    expect(parsed.runId).toBe(upper.toLowerCase());
  });
});

describe("personal-memory result, revision and snapshot shapes", () => {
  it("carries no Markdown body in the mutation result", () => {
    const result = memoryMutationResultSchema.parse({
      kind: "user",
      revision: 3,
      origin: "agent",
      rationale: "r",
      sourceRunId: key(),
      createdAt: new Date().toISOString(),
      unchanged: false,
      replayed: true,
    });
    expect(result).not.toHaveProperty("content");
    expect(
      memoryMutationResultSchema.safeParse({
        kind: "user",
        revision: 3,
        origin: "agent",
        rationale: null,
        sourceRunId: null,
        createdAt: new Date().toISOString(),
        unchanged: false,
        replayed: false,
        content: "smuggled",
      }).success,
    ).toBe(false);
  });

  it("round-trips the default document distinction", () => {
    const fresh = memoryDocumentSchema.parse({
      kind: "soul",
      name: "SOUL.md",
      revision: 0,
      content: DEFAULT_SOUL_CONTENT,
      origin: null,
      rationale: null,
      sourceRunId: null,
      createdAt: null,
      isDefault: true,
    });
    expect(fresh.isDefault).toBe(true);
    expect(fresh.content).toBe(DEFAULT_SOUL_CONTENT);
    // An explicitly saved empty document at revision > 0 is not a default.
    const saved = memoryDocumentSchema.parse({
      kind: "user",
      name: "USER.md",
      revision: 1,
      content: "",
      origin: "learner",
      rationale: null,
      sourceRunId: null,
      createdAt: new Date().toISOString(),
      isDefault: false,
    });
    expect(saved.isDefault).toBe(false);
    expect(saved.content).toBe("");
  });

  it("bounds revision history pages and cursors", () => {
    const meta = memoryRevisionMetaSchema.parse({
      kind: "user",
      revision: 1,
      origin: "learner",
      rationale: null,
      sourceRunId: null,
      createdAt: new Date().toISOString(),
    });
    expect(
      memoryRevisionPageSchema.safeParse({
        revisions: new Array(MAX_MEMORY_PAGE_SIZE + 1).fill(meta),
        nextAfter: null,
      }).success,
    ).toBe(false);
    expect(
      memoryRevisionPageSchema.safeParse({
        revisions: [meta],
        nextAfter: "x".repeat(MAX_MEMORY_CURSOR_LENGTH + 1),
      }).success,
    ).toBe(false);
    expect(
      memoryRevisionPageSchema.safeParse({
        revisions: [meta],
        nextAfter: "x".repeat(MAX_MEMORY_CURSOR_LENGTH),
      }).success,
    ).toBe(true);
    // Revisions in history are positive integers.
    expect(
      memoryRevisionMetaSchema.safeParse({ ...meta, revision: 0 }).success,
    ).toBe(false);
    expect(
      memoryRevisionMetaSchema.safeParse({ ...meta, revision: 2.5 }).success,
    ).toBe(false);
  });

  it("round-trips the personal-context snapshot", () => {
    const now = new Date().toISOString();
    const snapshot = memorySnapshotSchema.parse({
      user: {
        kind: "user",
        name: "USER.md",
        revision: 2,
        content: "# Me",
        origin: "agent",
        rationale: "Observed.",
        sourceRunId: key(),
        createdAt: now,
        isDefault: false,
      },
      soul: {
        kind: "soul",
        name: "SOUL.md",
        revision: 0,
        content: DEFAULT_SOUL_CONTENT,
        origin: null,
        rationale: null,
        sourceRunId: null,
        createdAt: null,
        isDefault: true,
      },
    });
    expect(snapshot.user.kind).toBe("user");
    expect(snapshot.soul.isDefault).toBe(true);
  });
});
