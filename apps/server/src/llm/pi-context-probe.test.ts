import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  AssistantEntry,
  Harness,
  createRegistry,
  type Conversation,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { Message } from "@earendil-works/pi-ai";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai/utils/transcript";
import { diagnosticModel, type DiagnosticModelRef } from "./pi.js";

/**
 * P2.0-D1 WP1 — executable qualification probes for the pinned
 * `@earendil-works/pi-durable@1.8.0` context-injection semantics, against real
 * on-disk Node SQLite storage and a deterministic fake OpenAI-compatible
 * provider that captures every request body (so the assertions cover the
 * actual model-facing system prompt, not a LEMMA mock). Scenarios A–F of the
 * D1 task: root re-creation, configure() persistence, the configure/submit
 * crash boundary, recorded-submission recovery, later personal-memory edits,
 * and unchanged-memory turns. No real provider is involved.
 */

interface CapturedBody {
  messages?: Array<{ role: string; content?: unknown }>;
  [key: string]: unknown;
}

interface FakeProvider {
  baseUrl: string;
  bodies: () => CapturedBody[];
  close(): Promise<void>;
}

async function startFakeProvider(answer = "ok"): Promise<FakeProvider> {
  const bodies: CapturedBody[] = [];
  const server: Server = createServer(
    async (req: IncomingMessage, res: ServerResponse) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      let body: CapturedBody;
      try {
        body = JSON.parse(raw) as CapturedBody;
      } catch {
        body = {};
      }
      bodies.push(body);
      const chunk = (content: string | undefined, finish: string | null) => ({
        id: "chatcmpl-fake",
        object: "chat.completion.chunk",
        model: "lemma-fake",
        choices: [
          {
            index: 0,
            delta: content === undefined ? {} : { content },
            finish_reason: finish,
          },
        ],
        usage: null,
      });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify(chunk("", null))}\n\n`);
      res.write(`data: ${JSON.stringify(chunk(answer, null))}\n\n`);
      res.write(
        `data: ${JSON.stringify({
          ...chunk(undefined, "stop"),
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
        })}\n\n`,
      );
      res.end("data: [DONE]\n\n");
    },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    bodies: () => bodies,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function refOf(baseUrl: string): DiagnosticModelRef {
  return {
    protocol: "openai_compatible",
    providerName: "fake",
    modelId: "lemma-fake",
    baseUrl,
    allowPrivateNetwork: true,
    apiKey: null,
    timeoutMs: 10_000,
    maxOutputTokens: 64,
    vision: false,
  };
}

interface Opened {
  harness: Harness;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  storage: any;
  model: { provider: string; modelId: string };
}

async function openHarness(
  dbPath: string,
  ref: DiagnosticModelRef,
): Promise<Opened> {
  const { models, model } = diagnosticModel(ref);
  const registry = createRegistry();
  const storage = await openNodeSqliteStorage(dbPath);
  const harness = await Harness.open(
    storage,
    {
      models,
      registry,
      settings: {
        afterFailedRun: "withdraw",
        retry: { enabled: true, maxRetries: 1, baseDelayMs: 1000 },
        restartLimit: 2,
        stream: { maxRetries: 0, timeoutMs: ref.timeoutMs, transport: "sse" },
      },
    },
    BACKGROUND_CONTEXT,
  );
  return {
    harness,
    storage,
    model: { provider: model.provider, modelId: model.id },
  };
}

async function rootWith(
  opened: Opened,
  instructions: string,
): Promise<Conversation> {
  return opened.harness.root(BACKGROUND_CONTEXT, {
    agent: {
      model: { provider: opened.model.provider, modelId: opened.model.modelId },
      instructions,
    },
  });
}

async function turn(
  conversation: Conversation,
  requestId: string,
  content: string,
): Promise<void> {
  const settled = await conversation
    .submit({ type: "input", content, requestId }, BACKGROUND_CONTEXT)
    .then((submission) => submission.wait(BACKGROUND_CONTEXT));
  expect(settled.status).toBe("done");
  await conversation.commit(
    (tx) => tx.entry(AssistantEntry, (settled as { answer: never }).answer),
    BACKGROUND_CONTEXT,
  );
}

/** The effective system prompt text the provider received in one request. */
function systemText(body: CapturedBody): string {
  const system = (body.messages ?? []).find((m) => m.role === "system");
  const content = system?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content
      .map((part) => String((part as { text?: string }).text ?? ""))
      .join("\n");
  return "";
}

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

async function entryKinds(conversation: Conversation): Promise<string[]> {
  const page = await conversation.entries(
    { order: "ascending" },
    200,
    undefined,
    BACKGROUND_CONTEXT,
  );
  return page.items.map((entry) => entry.kind);
}

async function entryIdsOfKind(
  conversation: Conversation,
  kind: string,
): Promise<string[]> {
  const page = await conversation.entries(
    { order: "ascending" },
    200,
    undefined,
    BACKGROUND_CONTEXT,
  );
  return page.items
    .filter((entry) => entry.kind === kind)
    .map((entry) => entry.id as unknown as string);
}

const INSTRUCTIONS_A = "Base rules A.\n\nMARKER-PROFILE-A v1";
const INSTRUCTIONS_B = "Base rules B.\n\nMARKER-PROFILE-B v2";

describe("P2.0-D1 WP1 native Pi Durable 1.8.0 context probes", () => {
  let dir: string;
  let fake: FakeProvider;
  let ref: DiagnosticModelRef;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "lemma-pi-probe-"));
    fake = await startFakeProvider();
    ref = refOf(fake.baseUrl);
  });

  afterEach(async () => {
    await fake.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("Probe A: Harness.root() on reopen does NOT replace existing root instructions", async () => {
    const db = join(dir, "a.sqlite");
    {
      const opened = await openHarness(db, ref);
      const conversation = await rootWith(opened, INSTRUCTIONS_A);
      await turn(conversation, randomUUID(), "first");
      await opened.harness.close(BACKGROUND_CONTEXT);
    }
    expect(fake.bodies()).toHaveLength(1);
    expect(systemText(fake.bodies()[0]!)).toContain("MARKER-PROFILE-A");

    {
      const opened = await openHarness(db, ref);
      try {
        const conversation = await rootWith(opened, INSTRUCTIONS_B);
        const agent = await conversation.agent(BACKGROUND_CONTEXT);
        // root() returned the existing conversation untouched: still A.
        expect(agent.instructions).toBe(INSTRUCTIONS_A);
        await turn(conversation, randomUUID(), "second");
      } finally {
        await opened.harness.close(BACKGROUND_CONTEXT);
      }
    }
    expect(fake.bodies()).toHaveLength(2);
    expect(systemText(fake.bodies()[1]!)).toContain("MARKER-PROFILE-A");
    expect(systemText(fake.bodies()[1]!)).not.toContain("MARKER-PROFILE-B");
  });

  it("Probe B: configure({instructions}) replaces instructions durably, preserves identity and messages, and identical reconfiguration adds no entries", async () => {
    const db = join(dir, "b.sqlite");
    let conversationId: unknown;
    {
      const opened = await openHarness(db, ref);
      const conversation = await rootWith(opened, INSTRUCTIONS_A);
      conversationId = conversation.id;
      await turn(conversation, randomUUID(), "turn one");
      const kindsBefore = await entryKinds(conversation);
      // configure is its own durable commit.
      await conversation.configure(
        { instructions: INSTRUCTIONS_B },
        BACKGROUND_CONTEXT,
      );
      const kindsAfter = await entryKinds(conversation);
      // No synthetic learner message and no transcript entry from configure.
      expect(kindsAfter).toEqual(kindsBefore);
      await opened.harness.close(BACKGROUND_CONTEXT);
    }
    {
      const opened = await openHarness(db, ref);
      try {
        const conversation = await rootWith(opened, INSTRUCTIONS_A); // ignored on reopen
        expect(conversation.id).toBe(conversationId);
        const agent = await conversation.agent(BACKGROUND_CONTEXT);
        expect(agent.instructions).toBe(INSTRUCTIONS_B); // persisted across close/reopen
        // Repeated identical configuration: no new entries.
        const before = await entryKinds(conversation);
        await conversation.configure(
          { instructions: INSTRUCTIONS_B },
          BACKGROUND_CONTEXT,
        );
        expect(await entryKinds(conversation)).toEqual(before);
        await turn(conversation, randomUUID(), "turn two");
        const view = await conversation.context(BACKGROUND_CONTEXT);
        expect(
          view.messages.filter((m: Message) => m.role === "user"),
        ).toHaveLength(2);
        expect(
          view.messages.filter((m: Message) => m.role === "assistant"),
        ).toHaveLength(2);
      } finally {
        await opened.harness.close(BACKGROUND_CONTEXT);
      }
    }
    expect(fake.bodies()).toHaveLength(2);
    const system = systemText(fake.bodies()[1]!);
    expect(system).toContain("MARKER-PROFILE-B");
    expect(system).not.toContain("MARKER-PROFILE-A");
    // Exactly one effective instructions section — no accumulation.
    expect(occurrences(system, "MARKER-PROFILE-B")).toBe(1);
  });

  it("Probe C: configure committed before a crash survives; the later submission sees exactly the configured instructions and no submission exists pre-submit", async () => {
    const db = join(dir, "c.sqlite");
    const requestId = randomUUID();
    let conversationId: unknown;
    {
      const opened = await openHarness(db, ref);
      const conversation = await rootWith(opened, INSTRUCTIONS_A);
      conversationId = conversation.id;
      await turn(conversation, randomUUID(), "turn one");
      // Simulated process termination after the configure commit, before
      // any submission of the next turn: close without submitting.
      await conversation.configure(
        { instructions: INSTRUCTIONS_B },
        BACKGROUND_CONTEXT,
      );
      await opened.harness.close(BACKGROUND_CONTEXT);
    }
    {
      const opened = await openHarness(db, ref);
      try {
        const conversation = await rootWith(opened, INSTRUCTIONS_A);
        expect(conversation.id).toBe(conversationId);
        // No native submission exists for the new request id.
        const prior = await opened.storage.submissionByRequest(
          conversationId,
          requestId,
          BACKGROUND_CONTEXT,
        );
        expect(prior).toBeUndefined();
        // The configuration commit survived.
        const agent = await conversation.agent(BACKGROUND_CONTEXT);
        expect(agent.instructions).toBe(INSTRUCTIONS_B);
        await turn(conversation, requestId, "turn two");
        const after = await opened.storage.submissionByRequest(
          conversationId,
          requestId,
          BACKGROUND_CONTEXT,
        );
        expect(after).toBeDefined();
      } finally {
        await opened.harness.close(BACKGROUND_CONTEXT);
      }
    }
    expect(fake.bodies()).toHaveLength(2);
    const system = systemText(fake.bodies()[1]!);
    expect(system).toContain("MARKER-PROFILE-B");
    expect(occurrences(system, "MARKER-PROFILE-B")).toBe(1);
  });

  it("Probe D: a recorded submission is reacquired by request id after reopen and resubmission reattaches without a new provider call", async () => {
    const db = join(dir, "d.sqlite");
    const requestId = randomUUID();
    let conversationId: unknown;
    {
      const opened = await openHarness(db, ref);
      const conversation = await rootWith(opened, INSTRUCTIONS_A);
      conversationId = conversation.id;
      await turn(conversation, requestId, "only turn");
      await opened.harness.close(BACKGROUND_CONTEXT);
    }
    expect(fake.bodies()).toHaveLength(1);
    {
      const opened = await openHarness(db, ref);
      try {
        const conversation = await rootWith(opened, INSTRUCTIONS_A);
        const prior = await opened.storage.submissionByRequest(
          conversationId,
          requestId,
          BACKGROUND_CONTEXT,
        );
        expect(prior).toBeDefined();
        expect(prior.type).toBe("input");
        expect(prior.status).toBe("done");
        const reacquired = await opened.harness.submission(
          prior.id,
          BACKGROUND_CONTEXT,
        );
        expect(reacquired).toBeDefined();
        // Redelivered request: same request id reattaches, no new request.
        const again = await conversation.submit(
          { type: "input", content: "only turn", requestId },
          BACKGROUND_CONTEXT,
        );
        expect(again.id).toBe(prior.id);
        const settled = await again.wait(BACKGROUND_CONTEXT);
        expect(settled.status).toBe("done");
        const view = await conversation.context(BACKGROUND_CONTEXT);
        expect(
          view.messages.filter((m: Message) => m.role === "user"),
        ).toHaveLength(1);
        expect(
          view.messages.filter((m: Message) => m.role === "assistant"),
        ).toHaveLength(1);
      } finally {
        await opened.harness.close(BACKGROUND_CONTEXT);
      }
    }
    // Still exactly one provider request.
    expect(fake.bodies()).toHaveLength(1);
  });

  it("Probe E: a later configure supersedes the active context; point-in-time inspection still exposes the earlier turn's context", async () => {
    const db = join(dir, "e.sqlite");
    let firstAssistantEntry: string;
    let currentEffective: string;
    let pastEffective: string;
    {
      const opened = await openHarness(db, ref);
      try {
        const conversation = await rootWith(opened, INSTRUCTIONS_A);
        await turn(conversation, randomUUID(), "turn one");
        firstAssistantEntry = (
          await entryIdsOfKind(conversation, "pi.assistant")
        )[0]!;
        await conversation.configure(
          { instructions: INSTRUCTIONS_B },
          BACKGROUND_CONTEXT,
        );
        await turn(conversation, randomUUID(), "turn two");
        // Current effective system prompt (all pi.system entries replayed in
        // order, exactly as pi-ai renders the provider request): B only.
        const current = await conversation.context(BACKGROUND_CONTEXT);
        currentEffective = getCurrentSystemPrompt(current.messages as never);
        // Point-in-time view at the first turn's assistant entry (after the
        // baseline pi.system entry of turn one): the earlier context A.
        const past = await conversation.context(BACKGROUND_CONTEXT, {
          at: firstAssistantEntry as never,
        });
        pastEffective = getCurrentSystemPrompt(past.messages as never);
      } finally {
        await opened.harness.close(BACKGROUND_CONTEXT);
      }
    }
    expect(currentEffective).toContain("MARKER-PROFILE-B");
    expect(currentEffective).not.toContain("MARKER-PROFILE-A");
    expect(pastEffective).toContain("MARKER-PROFILE-A");
    expect(pastEffective).not.toContain("MARKER-PROFILE-B");
    expect(fake.bodies()).toHaveLength(2);
    expect(systemText(fake.bodies()[0]!)).toContain("MARKER-PROFILE-A");
    expect(systemText(fake.bodies()[1]!)).toContain("MARKER-PROFILE-B");
    expect(systemText(fake.bodies()[1]!)).not.toContain("MARKER-PROFILE-A");
  });

  it("Probe F: consecutive turns with unchanged instructions add no context growth and no extra system entries", async () => {
    const db = join(dir, "f.sqlite");
    const opened = await openHarness(db, ref);
    const conversation = await rootWith(opened, INSTRUCTIONS_A);
    const systemCounts: number[] = [];
    for (let i = 0; i < 3; i++) {
      await turn(conversation, randomUUID(), `turn ${i}`);
      const system = systemText(fake.bodies()[i]!);
      systemCounts.push(occurrences(system, "MARKER-PROFILE-A"));
      expect(occurrences(system, "<instructions>")).toBe(1);
    }
    expect(systemCounts).toEqual([1, 1, 1]);
    // One baseline pi.system entry for all three turns: no per-turn patch.
    const kinds = await entryKinds(conversation);
    expect(kinds.filter((kind) => kind === "pi.system")).toHaveLength(1);
    // Identical explicit configure between turns changes nothing either.
    await conversation.configure(
      { instructions: INSTRUCTIONS_A },
      BACKGROUND_CONTEXT,
    );
    await turn(conversation, randomUUID(), "turn 3");
    const kindsAfter = await entryKinds(conversation);
    expect(kindsAfter.filter((kind) => kind === "pi.system")).toHaveLength(1);
    expect(occurrences(systemText(fake.bodies()[3]!), "MARKER-PROFILE-A")).toBe(
      1,
    );
    // System prompt length is stable across unchanged turns (no accumulation).
    const lengths = fake.bodies().map((body) => systemText(body).length);
    expect(Math.max(...lengths) - Math.min(...lengths)).toBeLessThan(200);
    await opened.harness.close(BACKGROUND_CONTEXT);
  });
});
