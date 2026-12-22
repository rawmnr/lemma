import { describe, expect, it } from "vitest";

import {
  agentTutorMessageSchema,
  MAX_AGENT_CONVERSATION_MESSAGE_TEXT,
} from "./agent-conversation-read.js";
import {
  diagnosticResultSchema,
  learnerAnswerResultSchema,
  runDetailSchema,
} from "./index.js";
import {
  codePointLength,
  MAX_INTERNAL_RUN_RESULT_LENGTH,
  MAX_LEARNER_ANSWER_LENGTH,
} from "./limits.js";

/**
 * PR #128 remediation (R1–R3): the shared length metric is Unicode code
 * points, enforced identically by the Zod contracts (`.max()`) and the
 * runtime enforcement points (codePointLength). These tests pin the metric
 * and the per-run-type result budgets with identical ASCII, CJK and astral
 * inputs through both layers.
 */

const runDetailBase = {
  id: "de305d54-75b4-431b-adb2-eb6b9e546014",
  status: "succeeded",
  createdAt: "2026-01-01T00:00:00.000Z",
  providerName: "fake",
  modelName: "fake-model",
  startedAt: "2026-01-01T00:00:00.000Z",
  completedAt: "2026-01-01T00:00:01.000Z",
  errorCode: null,
  usage: null,
};

describe("codePointLength — the shared length metric", () => {
  it("counts ASCII characters one-to-one", () => {
    expect(codePointLength("abc")).toBe(3);
    expect(codePointLength("a".repeat(12_000))).toBe(12_000);
  });

  it("counts CJK (BMP) characters one-to-one", () => {
    expect(codePointLength("你好你")).toBe(3);
    expect(codePointLength("漢".repeat(12_000))).toBe(12_000);
  });

  it("counts astral characters as one code point, not two UTF-16 units", () => {
    const emojis = "😀".repeat(3);
    expect(emojis.length).toBe(6); // UTF-16 code units
    expect(codePointLength(emojis)).toBe(3); // code points
  });

  it("counts mixed BMP and astral text by code points", () => {
    expect(codePointLength("a😀漢b")).toBe(4);
  });
});

describe("learnerAnswerResultSchema (PR #128 R1)", () => {
  it("accepts an answer at exactly MAX_LEARNER_ANSWER_LENGTH code points", () => {
    const text = "a".repeat(MAX_LEARNER_ANSWER_LENGTH);
    expect(learnerAnswerResultSchema.safeParse({ text }).success).toBe(true);
  });

  it("rejects an answer one code point over MAX_LEARNER_ANSWER_LENGTH", () => {
    const text = "a".repeat(MAX_LEARNER_ANSWER_LENGTH + 1);
    expect(learnerAnswerResultSchema.safeParse({ text }).success).toBe(false);
  });

  it("measures astral answers in code points, not UTF-16 units", () => {
    // MAX_LEARNER_ANSWER_LENGTH emojis = 2× UTF-16 units but exactly the
    // code point budget: accepted. One more emoji: rejected.
    const atLimit = "😀".repeat(MAX_LEARNER_ANSWER_LENGTH);
    expect(atLimit.length).toBe(2 * MAX_LEARNER_ANSWER_LENGTH);
    expect(learnerAnswerResultSchema.safeParse({ text: atLimit }).success).toBe(
      true,
    );
    const overLimit = "😀".repeat(MAX_LEARNER_ANSWER_LENGTH + 1);
    expect(
      learnerAnswerResultSchema.safeParse({ text: overLimit }).success,
    ).toBe(false);
  });

  it("rejects empty text and non-strict shapes", () => {
    expect(learnerAnswerResultSchema.safeParse({ text: "" }).success).toBe(
      false,
    );
    expect(
      learnerAnswerResultSchema.safeParse({ text: "ok", extra: 1 }).success,
    ).toBe(false);
  });
});

describe("diagnosticResultSchema keeps its independent internal budget", () => {
  it("accepts exactly MAX_INTERNAL_RUN_RESULT_LENGTH and rejects one over", () => {
    expect(
      diagnosticResultSchema.safeParse({
        text: "a".repeat(MAX_INTERNAL_RUN_RESULT_LENGTH),
      }).success,
    ).toBe(true);
    expect(
      diagnosticResultSchema.safeParse({
        text: "a".repeat(MAX_INTERNAL_RUN_RESULT_LENGTH + 1),
      }).success,
    ).toBe(false);
  });

  it("is not widened by the learner answer budget", () => {
    const text = "a".repeat(MAX_INTERNAL_RUN_RESULT_LENGTH + 1);
    expect(learnerAnswerResultSchema.safeParse({ text }).success).toBe(true);
    expect(diagnosticResultSchema.safeParse({ text }).success).toBe(false);
  });
});

describe("runDetailSchema result budget follows the run type (PR #128 R2)", () => {
  const detail = (runType: string, text: string | null) => ({
    ...runDetailBase,
    runType,
    result: text === null ? null : { text },
  });

  it("accepts a long learner answer on a contextual_ask run", () => {
    const text = "a".repeat(30_000);
    expect(
      runDetailSchema.safeParse(detail("contextual_ask", text)).success,
    ).toBe(true);
  });

  it("accepts a contextual_ask result at exactly the learner budget and rejects one over", () => {
    expect(
      runDetailSchema.safeParse(
        detail("contextual_ask", "a".repeat(MAX_LEARNER_ANSWER_LENGTH)),
      ).success,
    ).toBe(true);
    expect(
      runDetailSchema.safeParse(
        detail("contextual_ask", "a".repeat(MAX_LEARNER_ANSWER_LENGTH + 1)),
      ).success,
    ).toBe(false);
  });

  it("keeps the internal budget on diagnostic runs", () => {
    expect(
      runDetailSchema.safeParse(
        detail("diagnostic", "a".repeat(MAX_INTERNAL_RUN_RESULT_LENGTH)),
      ).success,
    ).toBe(true);
    expect(
      runDetailSchema.safeParse(
        detail("diagnostic", "a".repeat(MAX_INTERNAL_RUN_RESULT_LENGTH + 1)),
      ).success,
    ).toBe(false);
    // A length the learner budget would allow still fails here.
    expect(
      runDetailSchema.safeParse(detail("diagnostic", "a".repeat(30_000)))
        .success,
    ).toBe(false);
  });

  it("keeps the internal budget on reflection runs", () => {
    expect(
      runDetailSchema.safeParse(detail("reflection", "a".repeat(30_000)))
        .success,
    ).toBe(false);
    expect(
      runDetailSchema.safeParse(
        detail("reflection", "a".repeat(MAX_INTERNAL_RUN_RESULT_LENGTH)),
      ).success,
    ).toBe(true);
  });

  it("accepts a null result on any run type (document generation persists an AST)", () => {
    for (const runType of [
      "diagnostic",
      "document_generation",
      "contextual_ask",
      "reflection",
    ]) {
      expect(runDetailSchema.safeParse(detail(runType, null)).success).toBe(
        true,
      );
    }
  });

  it("measures the run-type budget in code points for astral text", () => {
    // 12_001 emojis = 12_001 code points (24_002 UTF-16 units): over the
    // internal budget, under the learner budget.
    const text = "😀".repeat(MAX_INTERNAL_RUN_RESULT_LENGTH + 1);
    expect(runDetailSchema.safeParse(detail("diagnostic", text)).success).toBe(
      false,
    );
    expect(
      runDetailSchema.safeParse(detail("contextual_ask", text)).success,
    ).toBe(true);
  });
});

describe("cross-layer metric agreement (PR #128 R3)", () => {
  // Identical inputs through both layers: the Zod contract decision and the
  // runtime codePointLength measurement must agree on every string.
  const samples = [
    { label: "ASCII", unit: "a" },
    { label: "CJK", unit: "漢" },
    { label: "astral", unit: "😀" },
  ];

  it.each(samples)("agrees on $label text at both budgets", ({ unit }) => {
    for (const budget of [
      MAX_INTERNAL_RUN_RESULT_LENGTH,
      MAX_LEARNER_ANSWER_LENGTH,
    ]) {
      const schema =
        budget === MAX_INTERNAL_RUN_RESULT_LENGTH
          ? diagnosticResultSchema
          : learnerAnswerResultSchema;
      for (const delta of [-1, 0, 1]) {
        const text = unit.repeat(budget + delta);
        const expected = codePointLength(text) <= budget;
        expect(schema.safeParse({ text }).success).toBe(expected);
      }
    }
  });
});

describe("agent conversation read ceiling (PR #128 R4)", () => {
  it("aligns the message text ceiling on the learner answer budget", () => {
    expect(MAX_AGENT_CONVERSATION_MESSAGE_TEXT).toBe(MAX_LEARNER_ANSWER_LENGTH);
  });

  it("accepts a committed answer longer than the old 12_000 ceiling", () => {
    const message = {
      id: "de305d54-75b4-431b-adb2-eb6b9e546014",
      runId: "de305d54-75b4-431b-adb2-eb6b9e546014",
      role: "answer",
      status: "succeeded",
      errorCode: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      text: "a".repeat(30_000),
      omitted: null,
    };
    expect(agentTutorMessageSchema.safeParse(message).success).toBe(true);
  });
});
