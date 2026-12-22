import { randomBytes, randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import type { Pool } from "pg";
import type { Job } from "pg-boss";
import {
  MAX_INTERNAL_RUN_RESULT_LENGTH,
  MAX_LEARNER_ANSWER_LENGTH,
  runDetailSchema,
} from "@lemma/contracts";
import { createDb, createPool } from "../db/pool.js";
import { createEnvelope, type Envelope } from "../crypto/envelope.js";
import {
  createRuntimeBoss,
  ensureDiagnosticQueue,
  ensurePgbossInstall,
  type BossRuntime,
} from "../worker/boss.js";
import { DIAGNOSTIC_QUEUE, DIAGNOSTIC_QUEUE_POLICY } from "../worker/queue.js";
import {
  handleDiagnosticJob,
  type WorkerContext,
} from "../worker/diagnostic-worker.js";
import type { DiagnosticModelRef } from "../llm/pi.js";
import { runDurableConversationTurn } from "../llm/pi-durable.js";
import {
  createDiagnosticRun,
  getRun,
  toRunDetail,
  type RunRepo,
} from "../runs/runs-service.js";
import {
  createContextualAsk,
  getConversationDetail,
  startConversation,
} from "./ask-service.js";

/**
 * PR #128 remediation R5: end-to-end regression for the learner answer
 * budget through the REAL worker (handleDiagnosticJob), the REAL pg-boss
 * queue, REAL Pi Durable sessions and REAL PostgreSQL persistence, against a
 * deterministic in-process fake OpenAI-compatible provider. No real provider,
 * no real credentials.
 *
 * Before the remediation a 15_000-code-point learner answer was silently
 * truncated to 12_000 at the pi.ts stream cap (diagnosticModel wraps the
 * streamSimple the durable harness generation calls) and persisted as a
 * succeeded run; the worker also validated every non-document outcome
 * against the 12_000 internal schema. These tests pin the corrected chain:
 * per-run-type stream budgets counted in code points, fail-closed over-budget
 * rejection (never a silently truncated persisted answer), per-run-type
 * result schemas, and run detail retrieval under the run type's own budget.
 */

const MIGRATIONS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "migrations",
);

const superUrl = process.env["TEST_DATABASE_URL"];

function connString(
  url: URL,
  database: string,
  user?: string,
  password?: string,
): string {
  const u = new URL(url.toString());
  u.pathname = `/${database}`;
  if (user !== undefined) u.username = encodeURIComponent(user);
  if (password !== undefined) u.password = encodeURIComponent(password);
  return u.toString();
}

/**
 * Fake OpenAI-compatible provider. Every request gets one deterministic SSE
 * answer: the configured answer text, or a short valid title when the request
 * is the bounded conversation-title generation (its system prompt names the
 * title assistant). Captures every request body so tests can count provider
 * calls exactly.
 */
function startFakeProvider(): Promise<{
  url: string;
  bodies: () => unknown[];
  setAnswer: (
    text: string,
    finish?: "stop" | "length",
    tokens?: number,
  ) => void;
  close: () => Promise<void>;
}> {
  let answerText = "OK";
  let answerFinish: "stop" | "length" = "stop";
  let answerTokens = 9;
  const bodies: unknown[] = [];
  let resolveClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  const server: Server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    bodies.push(payload);
    const system = (
      payload.messages as { role: string; content?: unknown }[]
    ).find((message) => message.role === "system");
    const systemText =
      typeof system?.content === "string"
        ? system.content
        : Array.isArray(system?.content)
          ? system.content
              .map((part) => String((part as { text?: string }).text ?? ""))
              .join("\n")
          : "";
    const title = systemText.includes("conversation-title");
    const text = title ? "Limit test" : answerText;
    const tokens = title ? 9 : answerTokens;
    const chunks = [
      {
        id: "chatcmpl-fake",
        object: "chat.completion.chunk",
        model: "probe-model",
        choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
        usage: null,
      },
      {
        id: "chatcmpl-fake",
        object: "chat.completion.chunk",
        model: "probe-model",
        choices: [],
        usage: {
          prompt_tokens: 12,
          completion_tokens: tokens,
          total_tokens: 12 + tokens,
        },
      },
      {
        id: "chatcmpl-fake",
        object: "chat.completion.chunk",
        model: "probe-model",
        choices: [
          { index: 0, delta: {}, finish_reason: title ? "stop" : answerFinish },
        ],
        usage: null,
      },
    ];
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const chunk of chunks) {
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    }
    res.end("data: [DONE]\n\n");
  });
  server.on("close", resolveClosed);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        bodies: () => bodies,
        setAnswer: (text, finish = "stop", tokens = 9) => {
          answerText = text;
          answerFinish = finish;
          answerTokens = tokens;
        },
        close: () => {
          server.close();
          server.closeAllConnections();
          return closed;
        },
      });
    });
  });
}

describe.skipIf(!superUrl)(
  "PR #128 R5 — learner answer limits through the real worker and PostgreSQL",
  () => {
    const suffix = randomUUID().slice(0, 8);
    const dbName = `lemma_lal_${suffix}`;
    const roles = {
      migrator: `lemma_lal_migrator_${suffix}`,
      app: `lemma_lal_app_${suffix}`,
      pgboss: `lemma_lal_pgboss_${suffix}`,
    };
    const passwords = {
      migrator: randomBytes(16).toString("hex"),
      app: randomBytes(16).toString("hex"),
      pgboss: randomBytes(16).toString("hex"),
    };
    const MAX_RUN_SECONDS = 60;

    let superClient: Client;
    let appClient: Client;
    let appUrl: string;
    let appPool: Pool;
    let bossRuntime: BossRuntime;
    let envelope: Envelope;
    let repo: RunRepo;
    let workerCtx: WorkerContext;
    let fake: Awaited<ReturnType<typeof startFakeProvider>>;
    let routedModelId: string;

    const asApp = async (
      text: string,
      gucs: Record<string, string> = {},
      values: unknown[] = [],
    ): Promise<unknown[]> => {
      await appClient.query("BEGIN");
      for (const [key, value] of Object.entries(gucs)) {
        await appClient.query(`SELECT set_config('${key}', $1, true)`, [value]);
      }
      try {
        const result = await appClient.query(text, values);
        return result.rows;
      } finally {
        await appClient.query("COMMIT").catch(() => undefined);
      }
    };
    const asAdmin = (text: string, values: unknown[] = []) =>
      asApp(
        text,
        { "app.principal_id": "system", "app.principal_role": "admin" },
        values,
      );
    const ownerId = () => `learner-${randomUUID().slice(0, 8)}`;
    const usageFor = (runId: string, owner: string) =>
      asApp(
        `SELECT input_tokens, output_tokens, cost_usd, duration_ms
         FROM app.usage_events WHERE run_id = $1`,
        { "app.principal_id": owner },
        [runId],
      );
    const setOutputLimit = (limit: number | null) =>
      asAdmin(`UPDATE app.models SET output_limit = $1 WHERE id = $2`, [
        limit,
        routedModelId,
      ]);
    const createUser = (id: string) =>
      appClient.query(
        `INSERT INTO public."user" (id, name, email, email_verified, role, banned, created_at, updated_at)
       VALUES ($1, 'Learner', $2, true, 'user', false, now(), now())`,
        [id, `${id}@lemma.test`],
      );
    const principalOf = (id: string) => ({ id, role: "learner" as const });

    interface FetchedJob {
      id: string;
      retryCount: number;
      data: { runId?: unknown };
    }
    const pseudoJob = (job: FetchedJob): Job<{ runId?: unknown }> => ({
      id: job.id,
      name: DIAGNOSTIC_QUEUE,
      retryCount: job.retryCount,
      data: job.data,
      expireInSeconds: MAX_RUN_SECONDS,
      heartbeatSeconds: null,
      signal: new AbortController().signal,
    });
    const fetchOwnJob = async (runId: string): Promise<FetchedJob | null> => {
      for (let attempt = 0; attempt < 8; attempt++) {
        const jobs = await bossRuntime.boss.fetch(DIAGNOSTIC_QUEUE, {
          batchSize: 1,
          includeMetadata: true,
        });
        const job = jobs[0] as FetchedJob | undefined;
        if (!job) return null;
        if (String(job.data?.runId) === runId) return job;
        await bossRuntime.boss.cancel(DIAGNOSTIC_QUEUE, job.id);
      }
      return null;
    };
    const handleOwn = async (runId: string): Promise<void> => {
      const job = await fetchOwnJob(runId);
      expect(job).not.toBeNull();
      await handleDiagnosticJob(
        workerCtx,
        pseudoJob(job!),
        new AbortController().signal,
      );
    };

    /** DiagnosticModelRef matching the seeded fake provider route. */
    const directRef = (): DiagnosticModelRef => ({
      protocol: "openai_compatible",
      providerName: "lal-fake",
      modelId: "probe-model",
      baseUrl: `${fake.url}/v1`,
      allowPrivateNetwork: true,
      apiKey: "test-api-key",
      timeoutMs: 5_000,
      maxOutputTokens: 1_000_000,
      vision: false,
    });

    const readRun = async (id: string, owner: string) => {
      const run = await getRun(repo, principalOf(owner), id);
      expect(run).not.toBeNull();
      return run!;
    };

    /** Starts a global learning conversation (no document anchors). */
    const startGlobal = async (owner: string) =>
      startConversation(repo, principalOf(owner), { intent: "learning" });

    /** Admits one turn of a global conversation. */
    const globalTurn = async (
      owner: string,
      conversationId: string,
      question: string,
    ) =>
      createContextualAsk(
        repo,
        principalOf(owner),
        {
          idempotencyKey: randomUUID(),
          conversationId,
          intent: "learning",
          question,
        },
        MAX_RUN_SECONDS,
        5,
      );

    beforeAll(async () => {
      superClient = new Client({ connectionString: superUrl });
      await superClient.connect();
      const parsed = new URL(superUrl!);
      await superClient.query(`CREATE DATABASE ${dbName}`);
      const migratorUrl = connString(
        parsed,
        dbName,
        roles.migrator,
        passwords.migrator,
      );
      appUrl = connString(parsed, dbName, roles.app, passwords.app);
      for (const [key, value] of Object.entries(roles)) {
        await superClient.query(
          `CREATE ROLE ${value} LOGIN PASSWORD '${passwords[key as keyof typeof passwords]}'`,
        );
      }
      await superClient.query(
        `GRANT CREATE ON DATABASE ${dbName} TO ${roles.migrator}`,
      );
      await superClient.query(
        `GRANT CONNECT ON DATABASE ${dbName} TO ${roles.migrator}, ${roles.app}, ${roles.pgboss}`,
      );
      await superClient.query(
        `GRANT CREATE ON DATABASE ${dbName} TO ${roles.pgboss}`,
      );
      await superClient.query(
        `DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'lemma_app') THEN BEGIN CREATE ROLE lemma_app; EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END; END IF; END $$`,
      );
      const adminDb = new Client({
        connectionString: connString(parsed, dbName),
      });
      await adminDb.connect();
      await adminDb.query(
        `GRANT USAGE, CREATE ON SCHEMA public TO ${roles.migrator}`,
      );
      await adminDb.end();

      const substitute = (sqlText: string) =>
        sqlText
          .replaceAll("lemma_migrator", roles.migrator)
          .replaceAll("lemma_app", roles.app)
          .replaceAll("lemma_pgboss", roles.pgboss);
      const apply = async (file: string) => {
        const migrator = new Client({ connectionString: migratorUrl });
        await migrator.connect();
        try {
          await migrator.query(
            substitute(readFileSync(join(MIGRATIONS_DIR, file), "utf8")),
          );
        } finally {
          await migrator.end();
        }
      };
      for (const file of [
        "0001_platform.sql",
        "0002_auth.sql",
        "0003_account_lifecycle.sql",
        "0004_lifecycle.sql",
        "0005_provider_keyless.sql",
        "0006_reconcile_pending.sql",
        "0007_documents.sql",
        "0008_ask.sql",
        "0009_tutor_conversations.sql",
        "0011_ask_attachments.sql",
        "0012_ask_attachments_owner_sha_lookup.sql",
        "0013_learning_graph.sql",
        "0014_evidence_mastery.sql",
        "0015_personal_memory.sql",
        "0016_workspace_read_budget.sql",
        "0017_workspace_mutation.sql",
        "0018_reflection.sql",
        "0019_reflection_review.sql",
        "0020_onboarding.sql",
        "0021_conversation_metadata.sql",
      ]) {
        await apply(file);
      }

      appClient = new Client({ connectionString: appUrl });
      await appClient.connect();
      await appClient.query(`SELECT set_config('app.principal_id', '', true)`);
      appPool = createPool(appUrl, "lemma-test-lal-app");
      const db = createDb(appPool);
      repo = { db, boss: null as never };

      const ownerPool = createPool(
        connString(parsed, dbName, roles.pgboss, passwords.pgboss),
        "lemma-test-lal-pgboss-owner",
      );
      try {
        await ensurePgbossInstall(ownerPool);
      } finally {
        await ownerPool.end();
      }
      const pgbossAdmin = new Client({
        connectionString: connString(parsed, dbName),
      });
      await pgbossAdmin.connect();
      try {
        await pgbossAdmin.query(`GRANT USAGE ON SCHEMA pgboss TO ${roles.app}`);
        await pgbossAdmin.query(
          `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA pgboss TO ${roles.app}`,
        );
        await pgbossAdmin.query(
          `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA pgboss TO ${roles.app}`,
        );
        await pgbossAdmin.query(
          `GRANT UPDATE (cron_on, flow_on, reindex_on, monitor_backoff_on) ON pgboss.version TO ${roles.app}`,
        );
      } finally {
        await pgbossAdmin.end();
      }

      bossRuntime = await createRuntimeBoss(appPool);
      repo.boss = bossRuntime.boss;
      await ensureDiagnosticQueue(bossRuntime.boss, DIAGNOSTIC_QUEUE_POLICY);

      envelope = createEnvelope(Buffer.alloc(32).fill(7), "test-key");
      fake = await startFakeProvider();

      const providerId = randomUUID();
      await asAdmin(
        `INSERT INTO app.provider_connections
       (id, name, protocol, provider_id, base_url, allow_private_network, timeout_ms, enabled)
       VALUES ('${providerId}', 'lal-fake', 'openai_compatible', NULL, '${fake.url}/v1', true, 5000, true)`,
      );
      routedModelId = randomUUID();
      // A high output limit: the fake provider ignores max_tokens, and the
      // long deterministic answers must not be constrained by it.
      await asAdmin(
        `INSERT INTO app.models
       (id, provider_connection_id, model_id, display_name, capabilities, output_limit, enabled)
       VALUES ('${routedModelId}', '${providerId}', 'probe-model', 'Probe',
               '{"text":true,"image":false,"tools":true,"structured":false}'::jsonb, 1000000, true)`,
      );
      const context = `lemma:v1:provider-secret:${providerId}:api_key`;
      const payload = envelope.seal("test-api-key", context);
      await asAdmin(
        `INSERT INTO app.encrypted_secrets
       (provider_connection_id, kind, key_identifier, payload)
       VALUES ($1, 'api_key', 'test-key', $2)`,
        [providerId, payload],
      );
      for (const role of ["general_reasoning", "margin_tutoring"]) {
        await asAdmin(
          `INSERT INTO app.role_routes (role, model_id) VALUES ('${role}', '${routedModelId}')`,
        );
      }

      workerCtx = {
        db,
        boss: bossRuntime.boss,
        envelope,
        maxRunSeconds: MAX_RUN_SECONDS,
        maxActiveRunsPerOwner: 5,
        diagnosticMaxOutputTokens: 128,
        log: () => undefined,
        piDurableDir: join(tmpdir(), `lemma-pi-lal-${suffix}`),
      };
    }, 120_000);

    afterAll(async () => {
      try {
        await bossRuntime?.stop();
      } catch {
        /* best effort */
      }
      try {
        await fake?.close();
      } catch {
        /* best effort */
      }
      if (workerCtx) {
        await rm(workerCtx.piDurableDir, { recursive: true, force: true });
      }
      try {
        await appPool?.end();
      } catch {
        /* best effort */
      }
      try {
        await appClient?.end();
      } catch {
        /* best effort */
      }
      try {
        await superClient.query(
          `DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`,
        );
        for (const role of Object.values(roles)) {
          await superClient.query(`DROP ROLE IF EXISTS ${role}`);
        }
      } catch {
        /* best effort */
      } finally {
        await superClient.end().catch(() => undefined);
      }
    });

    it("uses the learner token budget on the provider wire", async () => {
      const owner = ownerId();
      await createUser(owner);
      const conversation = await startGlobal(owner);
      const turn = await globalTurn(owner, conversation.id, "Explain inertia.");
      fake.setAnswer("An object maintains its velocity without a net force.");
      const before = fake.bodies().length;
      await handleOwn(turn.run.id);

      expect(fake.bodies().slice(before)).toMatchObject([
        { max_tokens: 16_384 },
        { max_tokens: 512 },
      ]);
    });

    it("uses the learner task ceiling when the model has no output_limit", async () => {
      await setOutputLimit(null);
      try {
        const owner = ownerId();
        await createUser(owner);
        const conversation = await startGlobal(owner);
        const turn = await globalTurn(
          owner,
          conversation.id,
          "Explain inertia.",
        );
        fake.setAnswer("A null per-model cap uses the learner task profile.");
        const before = fake.bodies().length;
        await handleOwn(turn.run.id);
        expect(fake.bodies().slice(before)).toMatchObject([
          { max_tokens: 16_384 },
          { max_tokens: 512 },
        ]);
        expect((await readRun(turn.run.id, owner)).status).toBe("succeeded");
      } finally {
        await setOutputLimit(1_000_000);
      }
    });

    it("does not raise a configured output limit below sixteen tokens", async () => {
      await setOutputLimit(10);
      try {
        const owner = ownerId();
        await createUser(owner);
        const conversation = await startGlobal(owner);
        const turn = await globalTurn(owner, conversation.id, "Short cap.");
        fake.setAnswer("A short answer.");
        const before = fake.bodies().length;
        await handleOwn(turn.run.id);
        expect(fake.bodies().slice(before)).toMatchObject([
          { max_tokens: 10 },
          { max_tokens: 10 },
        ]);
        expect((await readRun(turn.run.id, owner)).status).toBe("succeeded");
      } finally {
        await setOutputLimit(1_000_000);
      }
    });

    it("accepts completed learner generations both under and over 4096 output tokens", async () => {
      for (const outputTokens of [3_500, 5_000]) {
        const owner = ownerId();
        await createUser(owner);
        const conversation = await startGlobal(owner);
        const turn = await globalTurn(
          owner,
          conversation.id,
          `Complete with ${outputTokens} output tokens.`,
        );
        const answer = `Completed output ${outputTokens}.`;
        fake.setAnswer(answer, "stop", outputTokens);
        const before = fake.bodies().length;
        await handleOwn(turn.run.id);

        expect(await readRun(turn.run.id, owner)).toMatchObject({
          status: "succeeded",
          output: { text: answer },
          usage: { inputTokens: 12, outputTokens, costUsd: null },
        });
        expect(fake.bodies().slice(before)).toMatchObject([
          { max_tokens: 16_384 },
          { max_tokens: 512 },
        ]);
      }
    });

    it("does not publish partial learner text at provider exhaustion", async () => {
      const owner = ownerId();
      await createUser(owner);
      const conversation = await startGlobal(owner);
      const turn = await globalTurn(owner, conversation.id, "Explain entropy.");
      fake.setAnswer("Entropy measures the number of", "length", 4096);
      const before = fake.bodies().length;
      await handleOwn(turn.run.id);

      expect(await readRun(turn.run.id, owner)).toMatchObject({
        status: "failed",
        errorCode: "OUTPUT_TRUNCATED",
        output: null,
        usage: { inputTokens: 12, outputTokens: 4096, costUsd: null },
      });
      expect(fake.bodies().slice(before)).toHaveLength(1);
      expect(fake.bodies().slice(before)[0]).toMatchObject({
        max_tokens: 16_384,
      });
      const events = await usageFor(turn.run.id, owner);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        input_tokens: 12,
        output_tokens: 4096,
        cost_usd: null,
      });
      const firstEvent = events[0];
      expect(firstEvent).not.toBeUndefined();
      if (
        typeof firstEvent !== "object" ||
        firstEvent === null ||
        !("duration_ms" in firstEvent) ||
        typeof firstEvent.duration_ms !== "number"
      )
        throw new Error("The failed usage event has no duration.");
      expect(firstEvent.duration_ms).toBeGreaterThanOrEqual(0);
    });

    it("rejects empty provider output with length as OUTPUT_TRUNCATED", async () => {
      const owner = ownerId();
      await createUser(owner);
      const conversation = await startGlobal(owner);
      const turn = await globalTurn(owner, conversation.id, "Continue.");
      fake.setAnswer("", "length", 4096);
      const before = fake.bodies().length;
      await handleOwn(turn.run.id);

      expect(await readRun(turn.run.id, owner)).toMatchObject({
        status: "failed",
        errorCode: "OUTPUT_TRUNCATED",
        output: null,
        usage: { inputTokens: 12, outputTokens: 4096 },
      });
      expect(fake.bodies().slice(before)).toHaveLength(1);
      expect(await usageFor(turn.run.id, owner)).toHaveLength(1);
    });

    it("keeps empty non-exhausted output as INVALID_OUTPUT", async () => {
      const owner = ownerId();
      await createUser(owner);
      const conversation = await startGlobal(owner);
      const turn = await globalTurn(
        owner,
        conversation.id,
        "Return an answer.",
      );
      fake.setAnswer("", "stop", 9);
      const before = fake.bodies().length;
      await handleOwn(turn.run.id);

      expect(await readRun(turn.run.id, owner)).toMatchObject({
        status: "failed",
        errorCode: "INVALID_OUTPUT",
        output: null,
        usage: { inputTokens: 12, outputTokens: 9, costUsd: null },
      });
      expect(fake.bodies().slice(before)).toHaveLength(1);
      expect(await usageFor(turn.run.id, owner)).toHaveLength(1);
    });

    it("rejects an incomplete SVG at provider length without publishing markup", async () => {
      const owner = ownerId();
      await createUser(owner);
      const conversation = await startGlobal(owner);
      const turn = await globalTurn(owner, conversation.id, "Draw a lens.");
      fake.setAnswer(
        '```svg\\n<svg viewBox="0 0 10 10"><circle',
        "length",
        4096,
      );
      const before = fake.bodies().length;
      await handleOwn(turn.run.id);

      expect(await readRun(turn.run.id, owner)).toMatchObject({
        status: "failed",
        errorCode: "OUTPUT_TRUNCATED",
        output: null,
      });
      expect(fake.bodies().slice(before)).toHaveLength(1);
      expect(await usageFor(turn.run.id, owner)).toHaveLength(1);
      const detail = await getConversationDetail(
        repo,
        principalOf(owner),
        conversation.id,
      );
      expect(detail!.turns[0]!.answer).toBeNull();
    });

    it("recovers a failed length turn without re-inference and withdraws it before explicit follow-up", async () => {
      const owner = ownerId();
      await createUser(owner);
      const conversation = await startGlobal(owner);
      const question = "Explain the incomplete answer.";
      const partial = "Only the first part of this answer was generated.";
      const failedTurn = await globalTurn(owner, conversation.id, question);
      fake.setAnswer(partial, "length", 4096);
      const before = fake.bodies().length;
      await expect(
        runDurableConversationTurn(
          directRef(),
          failedTurn.run.id,
          join(workerCtx.piDurableDir, `${conversation.id}.sqlite`),
          {
            question,
            documentTitle: null,
            block: null,
            intent: "learning",
            committedAnswers: [],
            withdrawnRunIds: [],
            ink: null,
            image: null,
            contextBlocks: [],
          },
          AbortSignal.timeout(10_000),
        ),
      ).rejects.toMatchObject({
        name: "DurableOutputValidationError",
        code: "OUTPUT_TRUNCATED",
      });
      expect(fake.bodies()).toHaveLength(before + 1);

      // Redelivery reads the completed native submission and finalizes its
      // failure without asking the provider a second time or publishing text.
      await handleOwn(failedTurn.run.id);
      expect(fake.bodies()).toHaveLength(before + 1);
      expect(await readRun(failedTurn.run.id, owner)).toMatchObject({
        status: "failed",
        errorCode: "OUTPUT_TRUNCATED",
        output: null,
      });
      expect(await usageFor(failedTurn.run.id, owner)).toHaveLength(1);

      // A fresh explicit turn withdraws the failed native question and answer
      // through Pi Durable ContextEdit; neither reaches the later provider.
      const followUp = await globalTurn(
        owner,
        conversation.id,
        "Please answer the question afresh.",
      );
      fake.setAnswer("A complete answer after recovery.");
      const beforeFollowUp = fake.bodies().length;
      await handleOwn(followUp.run.id);
      expect(fake.bodies()).toHaveLength(beforeFollowUp + 2);
      const followUpBody = fake
        .bodies()
        .slice(beforeFollowUp)
        .find((body) => !JSON.stringify(body).includes("conversation-title"));
      const wire = JSON.stringify(followUpBody);
      expect(wire).toContain("Please answer the question afresh.");
      expect(wire).not.toContain(question);
      expect(wire).not.toContain(partial);
      expect(await readRun(followUp.run.id, owner)).toMatchObject({
        status: "succeeded",
        output: { text: "A complete answer after recovery." },
      });
      const detail = await getConversationDetail(
        repo,
        principalOf(owner),
        conversation.id,
      );
      expect(detail!.turns[0]!.answer).toBeNull();
      expect(detail!.turns[1]!.answer?.text).toBe(
        "A complete answer after recovery.",
      );
    }, 30_000);

    it("continues from a historical committed answer that ended with provider length", async () => {
      const owner = ownerId();
      await createUser(owner);
      const conversation = await startGlobal(owner);
      const oldQuestion = "Legacy question?";
      const legacyAnswer = "A historical answer retained for compatibility.";
      const legacyTurn = await globalTurn(owner, conversation.id, oldQuestion);
      fake.setAnswer(legacyAnswer, "length", 4096);
      await expect(
        runDurableConversationTurn(
          directRef(),
          legacyTurn.run.id,
          join(workerCtx.piDurableDir, `${conversation.id}.sqlite`),
          {
            question: oldQuestion,
            documentTitle: null,
            block: null,
            intent: "learning",
            committedAnswers: [],
            withdrawnRunIds: [],
            ink: null,
            image: null,
            contextBlocks: [],
          },
          AbortSignal.timeout(10_000),
        ),
      ).rejects.toMatchObject({ code: "OUTPUT_TRUNCATED" });

      // Recreate the PostgreSQL success that historical length-terminated
      // runs already have; the Pi transcript itself is left untouched.
      const principalGucs = {
        "app.principal_id": owner,
        "app.principal_role": "learner",
      };
      const updated = await asApp(
        `UPDATE app.agent_runs
         SET status = 'succeeded', error_code = NULL, output = $1::jsonb,
             finished_at = now()
         WHERE id = $2 AND owner_id = $3
         RETURNING id`,
        principalGucs,
        [JSON.stringify({ text: legacyAnswer }), legacyTurn.run.id, owner],
      );
      expect(updated).toHaveLength(1);
      await asApp(
        `INSERT INTO app.tutor_messages
           (conversation_id, owner_id, run_id, role, text)
         VALUES ($1, $2, $3, 'answer', $4)`,
        principalGucs,
        [conversation.id, owner, legacyTurn.run.id, legacyAnswer],
      );

      const next = await globalTurn(owner, conversation.id, "Continue.");
      fake.setAnswer("The continuation remains available.");
      const before = fake.bodies().length;
      await handleOwn(next.run.id);
      const continuation = fake
        .bodies()
        .slice(before)
        .find((body) => !JSON.stringify(body).includes("conversation-title"));
      expect(JSON.stringify(continuation)).toContain(legacyAnswer);
      expect(await readRun(next.run.id, owner)).toMatchObject({
        status: "succeeded",
        output: { text: "The continuation remains available." },
      });
      const detail = await getConversationDetail(
        repo,
        principalOf(owner),
        conversation.id,
      );
      expect(detail!.turns[0]!.answer?.text).toBe(legacyAnswer);
    }, 30_000);

    it("commits a deterministic 15_000-code-point learner answer byte-for-byte and serves it back", async () => {
      const owner = ownerId();
      await createUser(owner);
      const answer = "a".repeat(15_000);
      fake.setAnswer(answer);
      const conversation = await startGlobal(owner);
      const turn = await globalTurn(
        owner,
        conversation.id,
        "Give a long answer.",
      );
      await handleOwn(turn.run.id);

      // The run succeeded and persisted the FULL answer — before the
      // remediation the pi.ts stream cap silently truncated it to 12_000.
      const run = await readRun(turn.run.id, owner);
      expect(run.status).toBe("succeeded");
      expect(run.output).not.toBeNull();
      expect(run.output!.text).toBe(answer);

      // Run detail retrieval validates under the run type's own budget
      // (PR #128 R2) — the production serialization path.
      const detail = runDetailSchema.parse(toRunDetail(run));
      expect(detail.result).not.toBeNull();
      expect(detail.result!.text).toBe(answer);

      // Conversation reload returns the committed answer byte-for-byte.
      const reloaded = await getConversationDetail(
        repo,
        principalOf(owner),
        conversation.id,
      );
      expect(reloaded).not.toBeNull();
      expect(reloaded!.turns[0]!.answer?.text).toBe(answer);
      // The bounded title generation over the same provider route still works.
      expect(reloaded!.conversation.title).toBe("Limit test");
    }, 30_000);

    it("accepts the learner boundary matrix and rejects one code point over the budget", async () => {
      const cases = [
        { length: 12_000, accepted: true },
        { length: 12_001, accepted: true },
        { length: 30_000, accepted: true },
        { length: MAX_LEARNER_ANSWER_LENGTH, accepted: true },
        { length: MAX_LEARNER_ANSWER_LENGTH + 1, accepted: false },
      ];
      for (const { length, accepted } of cases) {
        const owner = ownerId();
        await createUser(owner);
        const answer = "b".repeat(length);
        fake.setAnswer(answer);
        const conversation = await startGlobal(owner);
        const turn = await globalTurn(
          owner,
          conversation.id,
          `Answer of length ${length}.`,
        );
        await handleOwn(turn.run.id);
        const run = await readRun(turn.run.id, owner);
        if (accepted) {
          expect(run.status).toBe("succeeded");
          expect(run.output!.text).toBe(answer);
          const detail = runDetailSchema.parse(toRunDetail(run));
          expect(detail.result!.text).toBe(answer);
        } else {
          // Fail closed: over-budget answers are rejected, never truncated
          // into a persisted succeeded run.
          expect(run.status).toBe("failed");
          expect(run.errorCode).toBe("OUTPUT_TOO_LARGE");
          expect(run.output).toBeNull();
          expect(await usageFor(turn.run.id, owner)).toHaveLength(1);
          const reloaded = await getConversationDetail(
            repo,
            principalOf(owner),
            conversation.id,
          );
          expect(reloaded!.turns[0]!.answer).toBeNull();
        }
      }
    }, 30_000);

    it("keeps the independent 12_000 internal budget on diagnostic runs", async () => {
      const diagnosticBefore = fake.bodies().length;
      const atLimit = ownerId();
      await createUser(atLimit);
      fake.setAnswer("d".repeat(MAX_INTERNAL_RUN_RESULT_LENGTH));
      const okRun = await createDiagnosticRun(
        repo,
        principalOf(atLimit),
        randomUUID(),
        MAX_RUN_SECONDS,
        5,
      );
      await handleOwn(okRun.run.id);
      const ok = await readRun(okRun.run.id, atLimit);
      expect(ok.status).toBe("succeeded");
      expect(ok.output!.text).toBe("d".repeat(MAX_INTERNAL_RUN_RESULT_LENGTH));

      const overLimit = ownerId();
      await createUser(overLimit);
      fake.setAnswer("d".repeat(MAX_INTERNAL_RUN_RESULT_LENGTH + 1));
      const badRun = await createDiagnosticRun(
        repo,
        principalOf(overLimit),
        randomUUID(),
        MAX_RUN_SECONDS,
        5,
      );
      await handleOwn(badRun.run.id);
      const bad = await readRun(badRun.run.id, overLimit);
      expect(bad.status).toBe("failed");
      expect(bad.errorCode).toBe("OUTPUT_TOO_LARGE");
      expect(bad.output).toBeNull();
      // The run detail of a diagnostic run still validates under the
      // internal budget (null result on failure).
      expect(() => runDetailSchema.parse(toRunDetail(bad))).not.toThrow();
      expect(fake.bodies().slice(diagnosticBefore)).toMatchObject([
        { max_tokens: 4_096 },
        { max_tokens: 4_096 },
      ]);
      expect(await usageFor(badRun.run.id, overLimit)).toHaveLength(1);
    }, 30_000);

    it("accepts exactly 65,536 astral code points and rejects one over", async () => {
      const owner = ownerId();
      await createUser(owner);
      const answer = "😀".repeat(MAX_LEARNER_ANSWER_LENGTH);
      expect([...answer]).toHaveLength(MAX_LEARNER_ANSWER_LENGTH);
      expect(answer.length).toBe(MAX_LEARNER_ANSWER_LENGTH * 2);
      fake.setAnswer(answer);
      const conversation = await startGlobal(owner);
      const turn = await globalTurn(owner, conversation.id, "Emojis?");
      await handleOwn(turn.run.id);
      const run = await readRun(turn.run.id, owner);
      expect(run.status).toBe("succeeded");
      expect(run.output!.text).toBe(answer);
      expect(runDetailSchema.parse(toRunDetail(run)).result!.text).toBe(answer);
      expect(await usageFor(turn.run.id, owner)).toHaveLength(1);

      // One astral code point above the boundary is rejected, not truncated.
      const overOwner = ownerId();
      await createUser(overOwner);
      fake.setAnswer("😀".repeat(MAX_LEARNER_ANSWER_LENGTH + 1));
      const overConversation = await startGlobal(overOwner);
      const overTurn = await globalTurn(
        overOwner,
        overConversation.id,
        "Too many emojis?",
      );
      await handleOwn(overTurn.run.id);
      const overRun = await readRun(overTurn.run.id, overOwner);
      expect(overRun.status).toBe("failed");
      expect(overRun.errorCode).toBe("OUTPUT_TOO_LARGE");
      expect(overRun.output).toBeNull();
      expect(await usageFor(overTurn.run.id, overOwner)).toHaveLength(1);
    }, 30_000);

    it("preserves a long SVG-containing answer byte-for-byte through commit, retrieval, reload and continuation", async () => {
      const owner = ownerId();
      await createUser(owner);
      const svg =
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">' +
        '<circle cx="50" cy="50" r="40" stroke="black" fill="none"/>' +
        '<line x1="10" y1="50" x2="90" y2="50" stroke="black"/>' +
        "</svg>";
      // No leading/trailing whitespace: the worker persists the trimmed
      // outcome text (pre-existing behavior), so the deterministic answer is
      // constructed trim-stable for the byte-for-byte assertions.
      const answer =
        "Here is the diagram. ".repeat(400) + svg + " Explained.".repeat(400);
      expect([...answer].length).toBeGreaterThan(12_000);
      fake.setAnswer(answer);
      const conversation = await startGlobal(owner);
      const turn = await globalTurn(owner, conversation.id, "Draw it.");
      await handleOwn(turn.run.id);
      const run = await readRun(turn.run.id, owner);
      expect(run.status).toBe("succeeded");
      expect(run.output!.text).toBe(answer);
      expect(runDetailSchema.parse(toRunDetail(run)).result!.text).toBe(answer);
      expect(await usageFor(turn.run.id, owner)).toHaveLength(1);
      const reloaded = await getConversationDetail(
        repo,
        principalOf(owner),
        conversation.id,
      );
      expect(reloaded!.turns[0]!.answer?.text).toBe(answer);

      // Continuation: the next turn admits against the committed long answer
      // and the on-wire transcript carries it exactly once. Quote-free probes
      // (the serialized wire escapes the SVG's quotes).
      fake.setAnswer("Short follow-up.");
      const bodiesBefore = fake.bodies().length;
      const turn2 = await globalTurn(owner, conversation.id, "And now?");
      await handleOwn(turn2.run.id);
      expect((await readRun(turn2.run.id, owner)).status).toBe("succeeded");
      // One provider call for the turn (the title was already set).
      expect(fake.bodies().length).toBe(bodiesBefore + 1);
      const wire = JSON.stringify(
        (fake.bodies().at(-1) as { messages: unknown[] }).messages,
      );
      // The full prior answer appears exactly once: 400 repetitions of its
      // opening sentence, and one occurrence of the quote-free SVG fragment.
      expect(wire.split("Here is the diagram.").length - 1).toBe(400);
      expect(wire.split("<circle cx=").length - 1).toBe(1);
    }, 30_000);

    it("recovers a durably completed long turn on job delivery without another provider call", async () => {
      const owner = ownerId();
      await createUser(owner);
      const answer = "r".repeat(15_000);
      fake.setAnswer(answer);
      const conversation = await startGlobal(owner);
      const question = "Long?";
      const turn = await globalTurn(owner, conversation.id, question);

      const isTitleCall = (body: unknown) =>
        JSON.stringify(body).includes("conversation-title");
      const turnCallCount = () =>
        fake.bodies().filter((body) => !isTitleCall(body)).length;

      // Crash boundary (same simulation as the tutor suite): the durable turn
      // completes — the native session commits the long answer — while the
      // PostgreSQL run stays unpublished because the worker process died
      // before the publication fence.
      const turnCallsBefore = turnCallCount();
      const outcome = await runDurableConversationTurn(
        directRef(),
        turn.run.id,
        join(workerCtx.piDurableDir, `${conversation.id}.sqlite`),
        {
          question,
          documentTitle: null,
          block: null,
          intent: "learning",
          committedAnswers: [],
          withdrawnRunIds: [],
          ink: null,
          image: null,
          contextBlocks: [],
        },
        AbortSignal.timeout(10_000),
      );
      expect(outcome.text).toBe(answer);
      expect(turnCallCount()).toBe(turnCallsBefore + 1);

      // The pending job is delivered: the worker recovers the committed long
      // answer from the durable session instead of calling the provider
      // again. The only new request is the bounded first-answer title
      // generation, never a re-execution of the turn.
      const bodiesBefore = fake.bodies().length;
      await handleOwn(turn.run.id);
      expect(turnCallCount()).toBe(turnCallsBefore + 1);
      expect(fake.bodies().length).toBe(bodiesBefore + 1);
      expect(isTitleCall(fake.bodies().at(-1))).toBe(true);

      const run = await readRun(turn.run.id, owner);
      expect(run.status).toBe("succeeded");
      expect(run.output!.text).toBe(answer);
      expect(runDetailSchema.parse(toRunDetail(run)).result!.text).toBe(answer);
      expect(await usageFor(turn.run.id, owner)).toHaveLength(1);
      const reloaded = await getConversationDetail(
        repo,
        principalOf(owner),
        conversation.id,
      );
      expect(reloaded!.turns[0]!.answer?.text).toBe(answer);
    }, 60_000);
  },
);
