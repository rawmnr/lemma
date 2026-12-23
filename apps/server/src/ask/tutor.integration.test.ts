import { randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { readdir, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness, LiveDoc } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { Client } from "pg";
import type { Pool } from "pg";
import type { Job } from "pg-boss";
import { createDb, createPool } from "../db/pool.js";
import { createEnvelope, type Envelope } from "../crypto/envelope.js";
import {
  createRuntimeBoss,
  ensureRunQueues,
  ensurePgbossInstall,
  type BossRuntime,
} from "../worker/boss.js";
import { INTERACTIVE_QUEUE, BACKGROUND_QUEUE } from "../worker/queue.js";
import {
  handleDiagnosticJob,
  type WorkerContext,
} from "../worker/diagnostic-worker.js";
import {
  diagnosticModel,
  MAX_LEARNER_OUTPUT_TOKENS,
  type DiagnosticModelRef,
} from "../llm/pi.js";
import { runDurableConversationTurn } from "../llm/pi-durable.js";
import type { DocumentAst } from "@lemma/contracts";
import { publishDocument } from "../documents/documents.js";
import {
  createDocumentGenerationRun,
  requestCancelRun,
  type RunRepo,
} from "../runs/runs-service.js";
import {
  createContextualAsk,
  getConversationDetail,
  listConversations,
  startConversation,
} from "./ask-service.js";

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
 * Fake OpenAI-compatible provider. Captures every request body; margin-tutor
 * requests get a deterministic answer echoing the question so tests can
 * prove which conversation context reached the wire.
 */
function startFakeProvider(): Promise<{
  url: string;
  bodies: () => unknown[];
  holdNextStream: () => Promise<void>;
  close: () => Promise<void>;
}> {
  let onStream: (() => void) | undefined;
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
    let text = "Probe is ready.";
    if (systemText.includes("Write a focused scientific lesson")) {
      text = JSON.stringify({
        version: 1,
        title: "Energy conservation",
        summary: "Energy is conserved as it changes form.",
        blocks: [
          { type: "heading", level: 2, text: "The principle" },
          {
            type: "paragraph",
            text: "Total energy remains constant in a closed system.",
          },
          { type: "equation", latex: "E_{total}=constant" },
        ],
      });
    } else if (systemText.includes("margin tutor")) {
      const user = (payload.messages as { role: string; content?: unknown }[])
        .filter((message) => message.role === "user")
        .map((message) => String(message.content ?? ""))
        .join("\n---\n");
      const lastUser = user.split("\n---\n").pop() ?? "";
      let question = lastUser;
      try {
        question =
          (JSON.parse(lastUser) as { question?: string }).question ?? lastUser;
      } catch {
        /* plain-text follow-up */
      }
      text = `Margin answer. Question: ${question}`;
    }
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
        usage: { prompt_tokens: 12, completion_tokens: 9, total_tokens: 21 },
      },
      {
        id: "chatcmpl-fake",
        object: "chat.completion.chunk",
        model: "probe-model",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: null,
      },
    ];
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (onStream) {
      const notify = onStream;
      onStream = undefined;
      res.write(`data: ${JSON.stringify(chunks[0])}\n\n`);
      notify();
      return;
    }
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
        holdNextStream: () =>
          new Promise<void>((resolve) => {
            onStream = resolve;
          }),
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
  "P1.2-B persistent tutor conversations on PostgreSQL",
  () => {
    const suffix = randomUUID().slice(0, 8);
    const dbName = `lemma_p1tutor_${suffix}`;
    const roles = {
      migrator: `lemma_p1tutor_migrator_${suffix}`,
      app: `lemma_p1tutor_app_${suffix}`,
      pgboss: `lemma_p1tutor_pgboss_${suffix}`,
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
    let fastModelId: string;
    let deadModelId: string;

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
    const createUser = (id: string) =>
      appClient.query(
        `INSERT INTO public."user" (id, name, email, email_verified, role, banned, created_at, updated_at)
       VALUES ($1, 'Learner', $2, true, 'user', false, now(), now())`,
        [id, `${id}@lemma.test`],
      );
    const principalOf = (id: string) => ({ id, role: "learner" as const });

    interface FetchedJob {
      name?: string;
      id: string;
      retryCount: number;
      data: { runId?: unknown };
    }
    const pseudoJob = (job: FetchedJob): Job<{ runId?: unknown }> => ({
      id: job.id,
      name: job.name ?? INTERACTIVE_QUEUE,
      retryCount: job.retryCount,
      data: job.data,
      expireInSeconds: MAX_RUN_SECONDS,
      heartbeatSeconds: null,
      signal: new AbortController().signal,
    });
    const fetchOwnJob = async (
      runId: string,
      queue: string = INTERACTIVE_QUEUE,
    ): Promise<FetchedJob | null> => {
      for (let attempt = 0; attempt < 8; attempt++) {
        const jobs = await bossRuntime.boss.fetch(queue, {
          batchSize: 1,
          includeMetadata: true,
        });
        const job = jobs[0] as FetchedJob | undefined;
        if (!job) return null;
        if (String(job.data?.runId) === runId) return job;
        await bossRuntime.boss.cancel(queue, job.id);
      }
      return null;
    };
    const handleOwn = async (
      runId: string,
      retryCount?: number,
      queue?: string,
    ): Promise<void> => {
      const job = await fetchOwnJob(runId, queue);
      expect(job).not.toBeNull();
      await handleDiagnosticJob(
        workerCtx,
        pseudoJob(retryCount === undefined ? job! : { ...job!, retryCount }),
        new AbortController().signal,
      );
    };

    const requeueJob = async (runId: string) => {
      const row = await appClient.query<{ id: string }>(
        `SELECT id::text AS id FROM pgboss.job WHERE name = $1 AND data->>'runId' = $2`,
        [INTERACTIVE_QUEUE, runId],
      );
      const jobId = row.rows[0]?.id;
      if (!jobId) throw new Error("pg-boss job not found");
      await bossRuntime.boss.fail(INTERACTIVE_QUEUE, {
        id: jobId,
        retryCount: 0,
      });
      await bossRuntime.boss.retry(INTERACTIVE_QUEUE, jobId);
    };

    const handleOwnPolling = async (runId: string): Promise<void> => {
      for (let attempt = 0; attempt < 100; attempt++) {
        const job = await fetchOwnJob(runId);
        if (job) {
          await handleDiagnosticJob(
            workerCtx,
            pseudoJob(job),
            new AbortController().signal,
          );
          return;
        }
        // pg-boss persists its retry delay using the real database clock.
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error(`requeued job for ${runId} was not fetched`);
    };

    const runInChildUntilNativeCompletion = async (
      runId: string,
    ): Promise<number> => {
      const childScript = `
        import { createPool, createDb } from "./src/db/pool.ts";
        import { createRuntimeBoss, ensureRunQueues } from "./src/worker/boss.ts";
        import { INTERACTIVE_QUEUE } from "./src/worker/queue.ts";
        import { handleDiagnosticJob } from "./src/worker/diagnostic-worker.ts";
        import { createEnvelope } from "./src/crypto/envelope.ts";
        const pool = createPool(process.env.LEMMA_APP_URL, "tutor-q1-child");
        const db = createDb(pool);
        const runtime = await createRuntimeBoss(pool);
        await ensureRunQueues(runtime.boss);
        let job;
        for (let i = 0; i < 32 && !job; i++) {
          const jobs = await runtime.boss.fetch(INTERACTIVE_QUEUE, { batchSize: 1, includeMetadata: true });
          const fetched = jobs[0];
          if (!fetched) break;
          if (fetched.data?.runId === process.env.LEMMA_RUN_ID) job = fetched;
          else await runtime.boss.cancel(INTERACTIVE_QUEUE, fetched.id);
        }
        if (!job) throw new Error("child: tutor job not found");
        await handleDiagnosticJob({
          db,
          boss: runtime.boss,
          envelope: createEnvelope(Buffer.alloc(32).fill(7), "test-key"),
          maxRunSeconds: ${MAX_RUN_SECONDS},
          maxActiveRunsPerOwner: 5,
          diagnosticMaxOutputTokens: 128,
          log: () => {},
          piDurableDir: process.env.LEMMA_PI_DIR,
          onNativeSubmissionDone: () => process.exit(86),
        }, job, new AbortController().signal);
        process.exit(0);
      `;
      const child = spawn(
        process.execPath,
        ["--import", "tsx", "--input-type=module", "-e", childScript],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            LEMMA_APP_URL: appUrl,
            LEMMA_RUN_ID: runId,
            LEMMA_PI_DIR: workerCtx.piDurableDir,
          },
          stdio: ["ignore", "ignore", "pipe"],
        },
      );
      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr += chunk;
      });
      const exited = await new Promise<{
        code: number | null;
        signal: string | null;
      }>((resolve) => {
        child.once("exit", (code, signal) => resolve({ code, signal }));
      });
      if (exited.code !== 86)
        throw new Error(stderr || "Child did not stop at native completion.");
      return exited.code;
    };

    const readRun = async (id: string, owner: string) => {
      const rows = await asApp(
        `SELECT id, status, error_code, output FROM app.agent_runs WHERE id = '${id}'`,
        { "app.principal_id": owner },
      );
      return rows[0] as {
        id: string;
        status: string;
        error_code: string | null;
        output: { text: string } | null;
      };
    };
    const setRoute = async (role: string, modelId: string | null) => {
      await asAdmin(
        `UPDATE app.role_routes SET model_id = $1, updated_at = now() WHERE role = $2`,
        [modelId, role],
      );
    };

    const generateAndPublish = async (owner: string) => {
      const { run } = await createDocumentGenerationRun(
        repo,
        principalOf(owner),
        randomUUID(),
        "Explain energy conservation",
        MAX_RUN_SECONDS,
        5,
      );
      await handleOwn(run.id, undefined, BACKGROUND_QUEUE);
      const published = await publishDocument(repo, principalOf(owner), run.id);
      expect(published.kind).toBe("published");
      if (published.kind !== "published") throw new Error("unpublished");
      return published.document;
    };

    const askTurn = async (
      owner: string,
      document: { id: string; revisionId: string },
      blockId: string,
      question: string,
      conversationId?: string,
      idempotencyKey = randomUUID(),
    ) =>
      createContextualAsk(
        repo,
        principalOf(owner),
        {
          idempotencyKey,
          documentId: document.id,
          revisionId: document.revisionId,
          blockId,
          question,
          ...(conversationId === undefined ? {} : { conversationId }),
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
        "0022_tutor_conversation_retention.sql",
      ]) {
        await apply(file);
      }
      await apply("0009_tutor_conversations.sql");
      await apply("0011_ask_attachments.sql");
      await apply("0012_ask_attachments_owner_sha_lookup.sql");

      appClient = new Client({ connectionString: appUrl });
      await appClient.connect();
      await appClient.query(`SELECT set_config('app.principal_id', '', true)`);
      appPool = createPool(appUrl, "lemma-test-tutor-app");
      const db = createDb(appPool);
      repo = { db, boss: null as never };

      const ownerPool = createPool(
        connString(parsed, dbName, roles.pgboss, passwords.pgboss),
        "lemma-test-tutor-pgboss-owner",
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
      await ensureRunQueues(bossRuntime.boss);

      envelope = createEnvelope(Buffer.alloc(32).fill(7), "test-key");
      fake = await startFakeProvider();

      const seed = async (name: string, baseUrl: string) => {
        const providerId = randomUUID();
        await asAdmin(
          `INSERT INTO app.provider_connections
         (id, name, protocol, provider_id, base_url, allow_private_network, timeout_ms, enabled)
         VALUES ('${providerId}', '${name}', 'openai_compatible', NULL, '${baseUrl}', true, 5000, true)`,
        );
        const modelId = randomUUID();
        await asAdmin(
          `INSERT INTO app.models
         (id, provider_connection_id, model_id, display_name, capabilities, output_limit, enabled)
         VALUES ('${modelId}', '${providerId}', 'probe-model', 'Probe',
                 '{"text":true,"image":false,"tools":true,"structured":false}'::jsonb, 128, true)`,
        );
        const context = `lemma:v1:provider-secret:${providerId}:api_key`;
        const payload = envelope.seal("test-api-key", context);
        await asAdmin(
          `INSERT INTO app.encrypted_secrets
         (provider_connection_id, kind, key_identifier, payload)
         VALUES ($1, 'api_key', 'test-key', $2)`,
          [providerId, payload],
        );
        return modelId;
      };
      fastModelId = await seed("tutor-fake", `${fake.url}/v1`);
      deadModelId = await seed("tutor-dead", "http://127.0.0.1:1/v1");
      for (const role of [
        "general_reasoning",
        "document_generation",
        "margin_tutoring",
      ]) {
        await asAdmin(
          `INSERT INTO app.role_routes (role, model_id) VALUES ('${role}', '${fastModelId}')`,
        );
      }

      workerCtx = {
        db,
        boss: bossRuntime.boss,
        envelope,
        maxRunSeconds: MAX_RUN_SECONDS,
        maxActiveRunsPerOwner: 5,
        diagnosticMaxOutputTokens: 128,
        log: (message: string) => console.log(`[tutor-test-worker] ${message}`),
        piDurableDir: join(tmpdir(), `lemma-pi-tutor-${suffix}`),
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

    it("runs a multi-turn conversation with continuity and committed messages", async () => {
      const owner = ownerId();
      await createUser(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;

      const conversation = await startConversation(repo, principalOf(owner), {
        documentId: document.id,
        revisionId: document.revisionId,
        blockId: block.id,
      });
      expect(conversation.blockId).toBe(block.id);

      // Turn 1.
      const bodiesBefore = fake.bodies().length;
      const turn1 = await askTurn(
        owner,
        document,
        block.id,
        "Why is total energy constant?",
        conversation.id,
      );
      // Idempotent retry: same key, same turn — no duplicate.
      const replay = await createContextualAsk(
        repo,
        principalOf(owner),
        {
          idempotencyKey: (turn1.run.request as { idempotencyKey: string })
            .idempotencyKey,
          documentId: document.id,
          revisionId: document.revisionId,
          blockId: block.id,
          question: "Why is total energy constant?",
          conversationId: conversation.id,
        },
        MAX_RUN_SECONDS,
        5,
      );
      expect(replay.created).toBe(false);
      expect(replay.run.id).toBe(turn1.run.id);

      await handleOwn(turn1.run.id);
      expect((await readRun(turn1.run.id, owner)).status).toBe("succeeded");

      // Turn 2 (follow-up) — only admitted after turn 1 settled.
      const turn2 = await askTurn(
        owner,
        document,
        block.id,
        "And what about kinetic energy?",
        conversation.id,
      );
      await handleOwn(turn2.run.id);
      expect((await readRun(turn2.run.id, owner)).status).toBe("succeeded");

      // The provider's second request carried the first turn's question AND
      // answer in the transcript: continuity without prompt reconstruction.
      const turnBodies = fake.bodies().slice(bodiesBefore);
      const marginBodies = turnBodies.filter((body) =>
        JSON.stringify((body as { messages?: unknown[] }).messages).includes(
          "margin tutor",
        ),
      );
      expect(marginBodies).toHaveLength(2);
      const second = JSON.stringify(
        (marginBodies[1] as { messages: unknown[] }).messages,
      );
      expect(second).toContain("Why is total energy constant?");
      expect(second).toContain(
        "Margin answer. Question: Why is total energy constant?",
      );
      expect(second).toContain("And what about kinetic energy?");
      // The follow-up itself is a plain user message, not a rebuilt context blob.
      const lastUser =
        (
          marginBodies[1] as { messages: { role: string; content?: unknown }[] }
        ).messages
          .filter((m) => m.role === "user")
          .pop()?.content ?? "";
      expect(lastUser).toBe("And what about kinetic energy?");

      // PostgreSQL detail: chronological turns with committed answers.
      const detail = await getConversationDetail(
        repo,
        principalOf(owner),
        conversation.id,
      );
      expect(detail).not.toBeNull();
      expect(detail!.turns).toHaveLength(2);
      expect(detail!.turns[0]!.question).toBe("Why is total energy constant?");
      expect(detail!.turns[0]!.answer?.text).toContain(
        "Margin answer. Question: Why is total energy constant?",
      );
      expect(detail!.turns[1]!.question).toBe("And what about kinetic energy?");
      expect(detail!.turns[1]!.answer?.text).toContain(
        "Margin answer. Question: And what about kinetic energy?",
      );
      const messages = await asApp(
        `SELECT role, text FROM app.tutor_messages WHERE conversation_id = '${conversation.id}' ORDER BY created_at`,
        { "app.principal_id": owner },
      );
      expect(messages.map((m) => (m as { role: string }).role)).toEqual([
        "question",
        "answer",
        "question",
        "answer",
      ]);

      const listed = await listConversations(
        repo,
        principalOf(owner),
        document.id,
        block.id,
        document.revisionId,
      );
      expect(listed.map((c) => c.id)).toContain(conversation.id);
    });

    it("uses the learner output ceiling for standalone contextual Ask", async () => {
      const owner = ownerId();
      await createUser(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      await asAdmin(`UPDATE app.models SET output_limit = $1 WHERE id = $2`, [
        MAX_LEARNER_OUTPUT_TOKENS,
        fastModelId,
      ]);
      try {
        const before = fake.bodies().length;
        const turn = await askTurn(
          owner,
          document,
          block.id,
          "Explain inertia without a persistent conversation.",
        );
        await handleOwn(turn.run.id);

        expect(await readRun(turn.run.id, owner)).toMatchObject({
          status: "succeeded",
          error_code: null,
        });
        expect(fake.bodies().slice(before)).toMatchObject([
          { max_tokens: MAX_LEARNER_OUTPUT_TOKENS },
        ]);
      } finally {
        await asAdmin(
          `UPDATE app.models SET output_limit = 128 WHERE id = $1`,
          [fastModelId],
        );
      }
    });

    it("resends after streaming cancellation without exposing the cancelled turn", async () => {
      const owner = ownerId();
      await createUser(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const principal = principalOf(owner);
      const { id } = await startConversation(repo, principal, {
        documentId: document.id,
        revisionId: document.revisionId,
        blockId: block.id,
      });
      const first = await askTurn(owner, document, block.id, "Committed?", id);
      await handleOwn(first.run.id);
      const cancelled = await askTurn(
        owner,
        document,
        block.id,
        "Resend me?",
        id,
      );
      const started = fake.holdNextStream();
      const processing = handleOwn(cancelled.run.id);
      await Promise.race([
        started,
        processing.then(() => {
          throw new Error("Worker stopped before streaming");
        }),
      ]);
      const boss = repo.boss;
      repo.boss = { cancel: async () => ({ affected: 0 }) } as never;
      try {
        const resendRequest = () =>
          createContextualAsk(
            repo,
            principal,
            {
              idempotencyKey: randomUUID(),
              documentId: document.id,
              revisionId: document.revisionId,
              blockId: block.id,
              question: "Resend me?",
              conversationId: id,
            },
            MAX_RUN_SECONDS,
            5,
          );
        const [cancelResult, retryA, retryB] = await Promise.allSettled([
          requestCancelRun(repo, principal, cancelled.run.id),
          resendRequest(),
          resendRequest(),
        ]);
        expect(cancelResult).toMatchObject({
          status: "fulfilled",
          value: { status: "cancellation_requested" },
        });
        expect(retryA).toMatchObject({
          status: "rejected",
          reason: { code: "CONVERSATION_BUSY" },
        });
        expect(retryB).toMatchObject({
          status: "rejected",
          reason: { code: "CONVERSATION_BUSY" },
        });
      } finally {
        repo.boss = boss;
      }
      await processing;
      expect((await readRun(cancelled.run.id, owner)).status).toBe("cancelled");

      const resent = await askTurn(owner, document, block.id, "Resend me?", id);
      await handleOwn(resent.run.id);
      expect(await readRun(resent.run.id, owner)).toMatchObject({
        status: "succeeded",
        error_code: null,
      });
      const wire = JSON.stringify(marginBodies().at(-1));
      expect(wire).toContain("Margin answer. Question: Committed?");
      expect(wire.split("Resend me?")).toHaveLength(2);

      const next = await askTurn(owner, document, block.id, "Continue?", id);
      await handleOwn(next.run.id);
      const detail = await getConversationDetail(repo, principal, id);
      expect(detail!.conversation.state).toBe("active");
      expect(
        detail!.turns.map((turn) => [turn.status, turn.answer?.text]),
      ).toEqual([
        ["succeeded", "Margin answer. Question: Committed?"],
        ["cancelled", undefined],
        ["succeeded", "Margin answer. Question: Resend me?"],
        ["succeeded", "Margin answer. Question: Continue?"],
      ]);
    });

    it("releases a cancelled waiter without letting its successor overtake the SQLite holder", async () => {
      const owner = ownerId();
      await createUser(owner);
      const principal = principalOf(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const conversation = await startConversation(repo, principal, {
        documentId: document.id,
        revisionId: document.revisionId,
        blockId: block.id,
      });
      const first = await askTurn(
        owner,
        document,
        block.id,
        "Held",
        conversation.id,
      );
      let release = () => {};
      let reached = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const nativeDone = new Promise<void>((resolve) => {
        reached = resolve;
      });
      const job = await fetchOwnJob(first.run.id);
      expect(job).not.toBeNull();
      const processing = handleDiagnosticJob(
        {
          ...workerCtx,
          onNativeSubmissionDone: async () => {
            reached();
            await held;
          },
        },
        pseudoJob(job!),
        new AbortController().signal,
      );
      let successor: Promise<void> | undefined;
      let waiting: Promise<void> | undefined;
      try {
        await Promise.race([
          nativeDone,
          processing.then(() => {
            throw new Error("Holder did not reach native completion");
          }),
        ]);
        expect(
          (await requestCancelRun(repo, principal, first.run.id)).status,
        ).toBe("cancelled");

        const queued = await askTurn(
          owner,
          document,
          block.id,
          "Wait and cancel",
          conversation.id.toUpperCase(),
        );
        const waitingJob = await fetchOwnJob(queued.run.id);
        expect(waitingJob).not.toBeNull();
        let waiterDone = false;
        let enterWait = () => {};
        const waiterBlocked = new Promise<void>((resolve) => {
          enterWait = resolve;
        });
        waiting = handleDiagnosticJob(
          { ...workerCtx, onSqliteWait: enterWait },
          pseudoJob(waitingJob!),
          new AbortController().signal,
        ).then(() => {
          waiterDone = true;
        });
        await Promise.race([
          waiterBlocked,
          waiting.then(() => {
            throw new Error("Successor did not wait for the SQLite holder");
          }),
        ]);
        expect(
          (await requestCancelRun(repo, principal, queued.run.id)).status,
        ).toBe("cancelled");
        await expect.poll(() => waiterDone, { timeout: 4_000 }).toBe(true);

        const next = await askTurn(
          owner,
          document,
          block.id,
          "Next",
          conversation.id,
        );
        const successorJob = await fetchOwnJob(next.run.id);
        expect(successorJob).not.toBeNull();
        let enterNextWait = () => {};
        const nextWaiting = new Promise<void>((resolve) => {
          enterNextWait = resolve;
        });
        successor = handleDiagnosticJob(
          { ...workerCtx, onSqliteWait: enterNextWait },
          pseudoJob(successorJob!),
          new AbortController().signal,
        );
        await Promise.race([
          nextWaiting,
          successor.then(() => {
            throw new Error("Successor overtook the SQLite holder");
          }),
        ]);
        const independent = await askTurn(
          owner,
          document,
          block.id,
          "Independent",
        );
        await handleOwn(independent.run.id);
        expect(await readRun(independent.run.id, owner)).toMatchObject({
          status: "succeeded",
        });
        expect(await readRun(next.run.id, owner)).toMatchObject({
          status: "queued",
        });
        release();
        await successor;
        expect(await readRun(next.run.id, owner)).toMatchObject({
          status: "succeeded",
        });
      } finally {
        release();
        await Promise.all([processing, successor, waiting]);
      }
    }, 12_000);

    it("aborts a blocked provider after nominal cancellation", async () => {
      const owner = ownerId();
      await createUser(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const turn = await askTurn(owner, document, block.id, "Blocked provider");
      const streaming = fake.holdNextStream();
      const processing = handleOwn(turn.run.id);
      await Promise.race([
        streaming,
        processing.then(() => {
          throw new Error("Provider did not start streaming");
        }),
      ]);
      expect(
        (await requestCancelRun(repo, principalOf(owner), turn.run.id)).status,
      ).toBe("cancelled");
      await processing;
      expect(await readRun(turn.run.id, owner)).toMatchObject({
        status: "cancelled",
      });
    }, 8_000);

    it("keeps two conversations on the same block independent", async () => {
      const owner = ownerId();
      await createUser(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const convA = await startConversation(repo, principalOf(owner), {
        documentId: document.id,
        revisionId: document.revisionId,
        blockId: block.id,
      });
      const convB = await startConversation(repo, principalOf(owner), {
        documentId: document.id,
        revisionId: document.revisionId,
        blockId: block.id,
      });
      expect(convA.id).not.toBe(convB.id);

      const turnA = await askTurn(
        owner,
        document,
        block.id,
        "Question for A?",
        convA.id,
      );
      const turnB = await askTurn(
        owner,
        document,
        block.id,
        "Question for B?",
        convB.id,
      );
      await handleOwn(turnA.run.id);
      await handleOwn(turnB.run.id);

      const detailA = await getConversationDetail(
        repo,
        principalOf(owner),
        convA.id,
      );
      const detailB = await getConversationDetail(
        repo,
        principalOf(owner),
        convB.id,
      );
      expect(detailA!.turns.map((t) => t.question)).toEqual([
        "Question for A?",
      ]);
      expect(detailB!.turns.map((t) => t.question)).toEqual([
        "Question for B?",
      ]);
      expect(detailA!.turns[0]!.answer?.text).toContain("Question for A?");
      expect(detailB!.turns[0]!.answer?.text).toContain("Question for B?");
    });

    it("serializes turns within a conversation and rejects anchor mismatch", async () => {
      const owner = ownerId();
      await createUser(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const otherBlock = document.ast.blocks.find((b) => b.type === "heading")!;
      const conversation = await startConversation(repo, principalOf(owner), {
        documentId: document.id,
        revisionId: document.revisionId,
        blockId: block.id,
      });

      const key = randomUUID();
      const turn1 = await askTurn(
        owner,
        document,
        block.id,
        "First turn?",
        conversation.id,
        key,
      );
      // Simulate a turn admitted before UUID spellings were canonicalized.
      await asApp(
        `UPDATE app.agent_runs
         SET request = jsonb_set(request, '{conversationId}', to_jsonb($1::text))
         WHERE id = $2`,
        { "app.principal_id": owner },
        [conversation.id.toUpperCase(), turn1.run.id],
      );
      const replay = await askTurn(
        owner,
        document,
        block.id,
        "First turn?",
        conversation.id,
        key,
      );
      expect(replay).toMatchObject({
        created: false,
        run: { id: turn1.run.id },
      });
      // A second active turn is refused even against a noncanonical stored UUID.
      await expect(
        askTurn(
          owner,
          document,
          block.id,
          "Second while busy?",
          conversation.id,
        ),
      ).rejects.toMatchObject({ code: "CONVERSATION_BUSY" });
      // A turn whose anchors do not match the conversation is refused.
      await expect(
        askTurn(
          owner,
          document,
          otherBlock.id,
          "Wrong block?",
          conversation.id,
        ),
      ).rejects.toMatchObject({ code: "CONVERSATION_ANCHOR_MISMATCH" });

      // Exercise an actual historical database written under the uppercase name.
      await handleOwn(turn1.run.id);
      const primary = `${conversation.id}.sqlite`;
      for (const file of await readdir(workerCtx.piDurableDir)) {
        if (file !== primary && !file.startsWith(`${primary}-`)) continue;
        const temp = join(workerCtx.piDurableDir, `${file}.rename`);
        await rename(join(workerCtx.piDurableDir, file), temp);
        await rename(
          temp,
          join(
            workerCtx.piDurableDir,
            `${conversation.id.toUpperCase()}${file.slice(conversation.id.length)}`,
          ),
        );
      }
      const turn2 = await askTurn(
        owner,
        document,
        block.id,
        "Second after settle?",
        conversation.id.toUpperCase(),
      );
      await handleOwn(turn2.run.id);
      expect(await readRun(turn2.run.id, owner)).toMatchObject({
        status: "succeeded",
      });
      expect(JSON.stringify(fake.bodies().at(-1))).toContain(
        "Margin answer. Question: First turn?",
      );
      const detail = await getConversationDetail(
        repo,
        principalOf(owner),
        conversation.id,
      );
      expect(detail!.turns).toHaveLength(2);
      expect(detail!.turns[1]!.question).toBe("Second after settle?");
      expect(detail!.turns[1]!.answer).not.toBeNull();

      // Cancelled turn: no answer message is ever committed.
      const turn3 = await askTurn(
        owner,
        document,
        block.id,
        "Will cancel?",
        conversation.id,
      );
      expect(
        (await requestCancelRun(repo, principalOf(owner), turn3.run.id)).status,
      ).toBe("cancelled");
      const afterCancel = await getConversationDetail(
        repo,
        principalOf(owner),
        conversation.id,
      );
      expect(afterCancel!.turns).toHaveLength(3);
      expect(afterCancel!.turns[2]!.status).toBe("cancelled");
      expect(afterCancel!.turns[2]!.answer).toBeNull();
    });

    it("never commits an answer for a failed turn", async () => {
      const owner = ownerId();
      await createUser(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const conversation = await startConversation(repo, principalOf(owner), {
        documentId: document.id,
        revisionId: document.revisionId,
        blockId: block.id,
      });
      await setRoute("margin_tutoring", deadModelId);
      const turn = await askTurn(
        owner,
        document,
        block.id,
        "Will fail?",
        conversation.id,
      );
      await handleOwn(turn.run.id, 2);
      await setRoute("margin_tutoring", fastModelId);
      expect((await readRun(turn.run.id, owner)).status).toBe("failed");
      const detail = await getConversationDetail(
        repo,
        principalOf(owner),
        conversation.id,
      );
      expect(detail!.turns).toHaveLength(1);
      expect(detail!.turns[0]!.status).toBe("failed");
      expect(detail!.turns[0]!.answer).toBeNull();
      const answers = await asApp(
        `SELECT count(*)::int AS n FROM app.tutor_messages WHERE conversation_id = '${conversation.id}' AND role = 'answer'`,
        { "app.principal_id": owner },
      );
      expect(Number((answers[0] as { n: number }).n)).toBe(0);
    });

    it("a provider outage fails closed but a later explicit turn recovers the same conversation", async () => {
      const owner = ownerId();
      await createUser(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const conversation = await startConversation(repo, principalOf(owner), {
        documentId: document.id,
        revisionId: document.revisionId,
        blockId: block.id,
      });
      // Same model route, but the provider endpoint is unreachable: a pure
      // outage with no route or model change (Q2 R-08 scenario).
      await asAdmin(
        `UPDATE app.provider_connections SET base_url = 'http://127.0.0.1:1/v1' WHERE name = 'tutor-fake'`,
      );
      const turn = await askTurn(
        owner,
        document,
        block.id,
        "Will fail?",
        conversation.id,
      );
      await handleOwn(turn.run.id, 2);
      await asAdmin(
        `UPDATE app.provider_connections SET base_url = '${fake.url}/v1' WHERE name = 'tutor-fake'`,
      );
      const failed = await readRun(turn.run.id, owner);
      expect(failed).toMatchObject({
        status: "failed",
        error_code: "PROVIDER_ERROR",
      });
      const detail = await getConversationDetail(
        repo,
        principalOf(owner),
        conversation.id,
      );
      expect(detail!.turns).toHaveLength(1);
      expect(detail!.turns[0]!.answer).toBeNull();

      // The failed turn has no committed PostgreSQL answer. A later explicit
      // turn withdraws its native question before resuming the same session.
      const callsBefore = marginBodies().length;
      const followUp = await askTurn(
        owner,
        document,
        block.id,
        "Retry after outage?",
        conversation.id,
      );
      await handleOwn(followUp.run.id);
      expect(await readRun(followUp.run.id, owner)).toMatchObject({
        status: "succeeded",
        error_code: null,
      });
      const followUpBodies = marginBodies();
      expect(followUpBodies).toHaveLength(callsBefore + 1);
      expect(
        JSON.stringify(
          (followUpBodies.at(-1) as { messages?: unknown[] }).messages,
        ),
      ).not.toContain("Will fail?");
      const recoveredDetail = await getConversationDetail(
        repo,
        principalOf(owner),
        conversation.id,
      );
      expect(recoveredDetail!.turns).toHaveLength(2);
      expect(recoveredDetail!.turns[0]!.status).toBe("failed");
      expect(recoveredDetail!.turns[0]!.answer).toBeNull();
      expect(recoveredDetail!.turns[1]!.status).toBe("succeeded");
      expect(recoveredDetail!.turns[1]!.answer).not.toBeNull();

      // A fresh conversation also succeeds once the route is restored.
      const fresh = await startConversation(repo, principalOf(owner), {
        documentId: document.id,
        revisionId: document.revisionId,
        blockId: block.id,
      });
      const recovered = await askTurn(
        owner,
        document,
        block.id,
        "Fresh conversation after outage?",
        fresh.id,
      );
      await handleOwn(recovered.run.id);
      expect((await readRun(recovered.run.id, owner)).status).toBe("succeeded");
    }, 60_000);

    // DiagnosticModelRef matching the seeded fake provider route, for
    // driving the Pi Durable layer directly (simulates a worker that
    // completed the durable turn but crashed before the SQL fence).
    const tutorRef = (): DiagnosticModelRef => ({
      protocol: "openai_compatible",
      providerName: "tutor-fake",
      modelId: "probe-model",
      baseUrl: `${fake.url}/v1`,
      allowPrivateNetwork: true,
      apiKey: "test-api-key",
      timeoutMs: 5000,
      maxOutputTokens: 128,
    });
    const marginBodies = () =>
      fake
        .bodies()
        .filter((body) =>
          JSON.stringify((body as { messages?: unknown[] }).messages).includes(
            "margin tutor",
          ),
        );
    const executeTurnDirectly = (
      conversationId: string,
      runId: string,
      block: DocumentAst["blocks"][number],
      documentTitle: string,
      question: string,
      committedAnswers: readonly { runId: string; text: string }[],
      withdrawnRunIds?: readonly string[],
      ref = tutorRef(),
    ) =>
      runDurableConversationTurn(
        ref,
        runId,
        join(workerCtx.piDurableDir, `${conversationId}.sqlite`),
        {
          question,
          documentTitle,
          block,
          committedAnswers,
          ...(withdrawnRunIds === undefined ? {} : { withdrawnRunIds }),
        },
        AbortSignal.timeout(10_000),
      );

    const withdrawalKind = "lemma.cancelled-turn-withdrawal";
    const cancellationFixture = async () => {
      const owner = ownerId();
      const principal = principalOf(owner);
      await createUser(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const { id } = await startConversation(repo, principal, {
        documentId: document.id,
        revisionId: document.revisionId,
        blockId: block.id,
      });
      const ask = (question: string) =>
        askTurn(owner, document, block.id, question, id);
      const committed: { runId: string; text: string }[] = [];
      const cancelled: string[] = [];
      const complete = (runId: string, question: string) =>
        executeTurnDirectly(
          id,
          runId,
          block,
          document.ast.title,
          question,
          committed,
          cancelled,
        );
      const cancel = async (runId: string) => {
        expect((await requestCancelRun(repo, principal, runId)).status).toBe(
          "cancelled",
        );
        cancelled.push(runId);
      };
      const commit = async (runId: string) => {
        await handleOwn(runId);
        const row = await readRun(runId, owner);
        expect(row).toMatchObject({ status: "succeeded", error_code: null });
        committed.push({ runId, text: row.output!.text });
      };
      return {
        id,
        ask,
        committed,
        cancelled,
        complete,
        cancel,
        commit,
        document,
        block,
      };
    };

    const openTutorSession = async (conversationId: string) => {
      const storage = await openNodeSqliteStorage(
        join(workerCtx.piDurableDir, `${conversationId}.sqlite`),
      );
      const { models } = diagnosticModel(tutorRef());
      const harness = await Harness.open(
        storage,
        { models, registry: createRegistry() },
        BACKGROUND_CONTEXT,
      );
      const conversation = await harness.root(BACKGROUND_CONTEXT);
      return { storage, harness, conversation };
    };

    const withdrawalMarkers = async (conversationId: string) => {
      const { harness, conversation } = await openTutorSession(conversationId);
      try {
        return (await conversation.context(BACKGROUND_CONTEXT)).entries.filter(
          ({ kind }) => kind === withdrawalKind,
        );
      } finally {
        await harness.close(BACKGROUND_CONTEXT);
      }
    };

    it("R1 appends only the new withdrawal and reuses both markers on later turns", async () => {
      const session = await cancellationFixture();
      const first = await session.ask("Cancelled answer one?");
      await session.complete(first.run.id, "Cancelled answer one?");
      await session.cancel(first.run.id);

      const kept = await session.ask("Keep this committed answer?");
      await session.commit(kept.run.id);
      const [firstMarker] = await withdrawalMarkers(session.id);
      expect(firstMarker?.edits).toHaveLength(2);

      const second = await session.ask("Cancelled answer two?");
      await session.complete(second.run.id, "Cancelled answer two?");
      await session.cancel(second.run.id);

      const resend = await session.ask("Explicit next question?");
      await session.commit(resend.run.id);
      const markers = await withdrawalMarkers(session.id);
      expect(markers).toHaveLength(2);
      expect(markers[0]).toEqual(firstMarker);
      expect(markers[1]?.edits).toHaveLength(2);
      expect(
        new Set(
          markers.flatMap((marker) =>
            marker.edits!.map(({ target }) => target),
          ),
        ).size,
      ).toBe(4);
      const wire = JSON.stringify(marginBodies().at(-1));
      expect(wire).toContain(
        "Margin answer. Question: Keep this committed answer?",
      );
      expect(wire).not.toContain("Cancelled answer one?");
      expect(wire).not.toContain("Cancelled answer two?");

      const later = await session.ask("Later question?");
      await session.commit(later.run.id);
      expect(await withdrawalMarkers(session.id)).toEqual(markers);
    }, 30_000);

    it("R2 recovers the current completed submission after a historical withdrawal", async () => {
      const session = await cancellationFixture();
      const cancelled = await session.ask("Do not replay this answer?");
      await session.complete(cancelled.run.id, "Do not replay this answer?");
      await session.cancel(cancelled.run.id);

      const current = await session.ask("Recover exactly this answer?");
      const completed = await session.complete(
        current.run.id,
        "Recover exactly this answer?",
      );
      const markers = await withdrawalMarkers(session.id);
      expect(markers).toHaveLength(1);
      const calls = marginBodies().length;

      await session.commit(current.run.id);
      expect(session.committed[0]?.text).toBe(completed.text);
      expect(marginBodies()).toHaveLength(calls);
      expect(await withdrawalMarkers(session.id)).toEqual(markers);
    }, 30_000);

    it.each([
      "lineage",
      "route",
      "route without committed answers",
      "stale live identity",
    ] as const)(
      "R3 rejects %s mismatch before appending a withdrawal",
      async (mismatch) => {
        const session = await cancellationFixture();
        if (mismatch !== "route without committed answers") {
          const kept = await session.ask("Committed native answer?");
          await session.commit(kept.run.id);
        }
        const cancelled = await session.ask("Unpublished native answer?");
        await session.complete(cancelled.run.id, "Unpublished native answer?");
        await session.cancel(cancelled.run.id);
        if (mismatch === "stale live identity") {
          const native = await openTutorSession(session.id);
          try {
            const submission = await native.storage.submissionByRequest(
              native.conversation.id,
              cancelled.run.id,
              BACKGROUND_CONTEXT,
            );
            if (submission?.type !== "input" || submission.status !== "done")
              throw new Error("Missing cancelled native submission");
            await native.conversation.commit(async (tx) => {
              const live = await tx.doc(LiveDoc, native.conversation.id);
              live.run = {
                taskId: "stale-task" as never,
                inputs: [submission.id],
                turns: 0,
                first: (submission.entry + 1) as never,
              };
            }, BACKGROUND_CONTEXT);
          } finally {
            await native.harness.close(BACKGROUND_CONTEXT);
          }
        }
        const calls = fake.bodies().length;

        const lineage = mismatch === "lineage";
        await expect(
          executeTurnDirectly(
            session.id,
            randomUUID(),
            session.block,
            session.document.ast.title,
            "Do not execute?",
            lineage
              ? session.committed.map(({ runId }) => ({
                  runId,
                  text: "Wrong committed answer",
                }))
              : session.committed,
            session.cancelled,
            lineage || mismatch === "stale live identity"
              ? tutorRef()
              : { ...tutorRef(), modelId: "other-model" },
          ),
        ).rejects.toMatchObject({
          code:
            lineage || mismatch === "stale live identity"
              ? "SESSION_INCONSISTENT"
              : "SESSION_MODEL_MISMATCH",
        });
        expect(await withdrawalMarkers(session.id)).toEqual([]);
        expect(fake.bodies()).toHaveLength(calls);
      },
      30_000,
    );

    it("re-initializes from the anchor when the first turn was cancelled before execution", async () => {
      const owner = ownerId();
      await createUser(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const conversation = await startConversation(repo, principalOf(owner), {
        documentId: document.id,
        revisionId: document.revisionId,
        blockId: block.id,
      });

      // First turn admitted, then cancelled before the worker claimed it: the
      // question row exists but the Pi session was never initialized.
      const turn1 = await askTurn(
        owner,
        document,
        block.id,
        "Cancelled before start?",
        conversation.id,
      );
      expect(
        (await requestCancelRun(repo, principalOf(owner), turn1.run.id)).status,
      ).toBe("cancelled");

      // The follow-up must still see the authorized anchor context, not a
      // bare question against an empty session.
      const bodiesBefore = marginBodies().length;
      const turn2 = await askTurn(
        owner,
        document,
        block.id,
        "What is conserved?",
        conversation.id,
      );
      await handleOwn(turn2.run.id);
      expect((await readRun(turn2.run.id, owner)).status).toBe("succeeded");

      const bodies = marginBodies().slice(bodiesBefore);
      expect(bodies).toHaveLength(1);
      const userMessages = (
        bodies[0] as { messages: { role: string; content?: unknown }[] }
      ).messages.filter((m) => m.role === "user");
      expect(userMessages).toHaveLength(1);
      const anchor = JSON.parse(String(userMessages[0]!.content));
      expect(anchor.question).toBe("What is conserved?");
      expect(anchor.block.id).toBe(block.id);
      expect(anchor.documentTitle).toBe(document.ast.title);

      const detail = await getConversationDetail(
        repo,
        principalOf(owner),
        conversation.id,
      );
      expect(detail!.turns).toHaveLength(2);
      expect(detail!.turns[0]!.status).toBe("cancelled");
      expect(detail!.turns[0]!.answer).toBeNull();
      expect(detail!.turns[1]!.answer?.text).toContain(
        "Margin answer. Question: What is conserved?",
      );
    });

    it("recovers a durably completed turn on redelivery without another provider call", async () => {
      const owner = ownerId();
      await createUser(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const conversation = await startConversation(repo, principalOf(owner), {
        documentId: document.id,
        revisionId: document.revisionId,
        blockId: block.id,
      });
      const turn1 = await askTurn(
        owner,
        document,
        block.id,
        "First?",
        conversation.id,
      );
      await handleOwn(turn1.run.id);
      expect((await readRun(turn1.run.id, owner)).status).toBe("succeeded");

      // Turn 2: the worker completes the durable turn, then "crashes" before
      // the PostgreSQL success fence — the run stays running in PG.
      const turn2 = await askTurn(
        owner,
        document,
        block.id,
        "Second?",
        conversation.id,
      );
      const bodiesBefore = marginBodies().length;
      const outcome = await executeTurnDirectly(
        conversation.id,
        turn2.run.id,
        block,
        document.ast.title,
        "Second?",
        [
          {
            runId: turn1.run.id,
            text: "Margin answer. Question: First?",
          },
        ],
      );
      expect(outcome.text).toContain("Margin answer. Question: Second?");
      expect(marginBodies().length).toBe(bodiesBefore + 1);

      // pg-boss redelivers the same job: the worker must recover the committed
      // answer from the durable session, not call the provider again.
      await handleOwn(turn2.run.id);
      expect((await readRun(turn2.run.id, owner)).status).toBe("succeeded");
      expect(marginBodies().length).toBe(bodiesBefore + 1);
      const detail = await getConversationDetail(
        repo,
        principalOf(owner),
        conversation.id,
      );
      expect(detail!.turns[1]!.answer?.text).toContain(
        "Margin answer. Question: Second?",
      );

      // The next turn's on-wire transcript contains each committed answer
      // exactly once — no duplicated durable entries.
      const turn3 = await askTurn(
        owner,
        document,
        block.id,
        "Third?",
        conversation.id,
      );
      await handleOwn(turn3.run.id);
      const last = marginBodies().at(-1)!;
      const wire = JSON.stringify((last as { messages: unknown[] }).messages);
      expect(wire).toContain("Margin answer. Question: Second?");
      expect(wire.split("Margin answer. Question: Second?").length - 1).toBe(1);
      expect(wire).toContain("Third?");
    });

    // NOTE on crash evidence: the recovery/divergence tests below simulate
    // the crash boundary by executing the durable turn directly and then
    // handling the still-pending pg-boss job (redelivery), not by an actual
    // process kill. An actual process-termination recovery test exists for
    // run-local Pi sessions ("resumes a committed Pi tool result after process
    // termination"); the same storage machinery backs both.
    it("continues after native completion was cancelled before SQL finalization", async () => {
      const owner = ownerId();
      await createUser(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const conversation = await startConversation(repo, principalOf(owner), {
        documentId: document.id,
        revisionId: document.revisionId,
        blockId: block.id,
      });
      const turn1 = await askTurn(
        owner,
        document,
        block.id,
        "Will diverge?",
        conversation.id,
      );
      // Durable completion happens, then the run is cancelled before the
      // fenced SQL success: the session holds an uncommitted answer.
      await executeTurnDirectly(
        conversation.id,
        turn1.run.id,
        block,
        document.ast.title,
        "Will diverge?",
        [],
      );
      expect(
        (await requestCancelRun(repo, principalOf(owner), turn1.run.id)).status,
      ).toBe("cancelled");

      // Identical question text is a new explicit request, not an automatic
      // replay of the cancelled request. Native context edits hide the
      // uncommitted question/answer while preserving the original transcript.
      const bodiesBefore = marginBodies().length;
      const turn2 = await askTurn(
        owner,
        document,
        block.id,
        "Will diverge?",
        conversation.id,
      );
      expect(turn2.run.id).not.toBe(turn1.run.id);
      await handleOwn(turn2.run.id);
      expect(await readRun(turn2.run.id, owner)).toMatchObject({
        status: "succeeded",
        error_code: null,
      });
      const wire = JSON.stringify(marginBodies().at(-1));
      expect(marginBodies().length).toBe(bodiesBefore + 1);
      expect(wire.split("Will diverge?")).toHaveLength(2);
      expect(wire).not.toContain("Margin answer. Question: Will diverge?");
      const turn3 = await askTurn(
        owner,
        document,
        block.id,
        "Subsequent turn?",
        conversation.id,
      );
      await handleOwn(turn3.run.id);
      const detail = await getConversationDetail(
        repo,
        principalOf(owner),
        conversation.id,
      );
      expect(detail!.conversation.state).toBe("active");
      expect(detail!.turns.map((turn) => turn.status)).toEqual([
        "cancelled",
        "succeeded",
        "succeeded",
      ]);
      expect(detail!.turns[0]!.answer).toBeNull();
      expect(detail!.turns[1]!.answer?.text).toBe(
        "Margin answer. Question: Will diverge?",
      );
      expect(detail!.turns[2]!.answer?.text).toContain(
        "Margin answer. Question: Subsequent turn?",
      );
    });

    it("recovers a cancelled native completion after worker process exit", async () => {
      const owner = ownerId();
      await createUser(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const principal = principalOf(owner);
      const conversation = await startConversation(repo, principal, {
        documentId: document.id,
        revisionId: document.revisionId,
        blockId: block.id,
      });
      const first = await askTurn(
        owner,
        document,
        block.id,
        "Committed before worker restart?",
        conversation.id,
      );
      await handleOwn(first.run.id);
      const cancelled = await askTurn(
        owner,
        document,
        block.id,
        "Resend after worker restart?",
        conversation.id,
      );
      expect(await runInChildUntilNativeCompletion(cancelled.run.id)).toBe(86);
      const boss = repo.boss;
      repo.boss = null as never;
      try {
        expect(
          (await requestCancelRun(repo, principal, cancelled.run.id)).status,
        ).toBe("cancellation_requested");
      } finally {
        repo.boss = boss;
      }
      await requeueJob(cancelled.run.id);
      await handleOwnPolling(cancelled.run.id);
      expect((await readRun(cancelled.run.id, owner)).status).toBe("cancelled");

      const resent = await askTurn(
        owner,
        document,
        block.id,
        "Resend after worker restart?",
        conversation.id,
      );
      await handleOwn(resent.run.id);
      const next = await askTurn(
        owner,
        document,
        block.id,
        "Continue after worker restart?",
        conversation.id,
      );
      await handleOwn(next.run.id);
      const detail = await getConversationDetail(
        repo,
        principal,
        conversation.id,
      );
      expect(detail!.conversation.state).toBe("active");
      expect(detail!.turns.map((turn) => turn.status)).toEqual([
        "succeeded",
        "cancelled",
        "succeeded",
        "succeeded",
      ]);
      expect(detail!.turns[0]!.answer?.text).toContain(
        "Committed before worker restart?",
      );
      expect(detail!.turns[1]!.answer).toBeNull();
      expect(detail!.turns[2]!.answer?.text).toContain(
        "Resend after worker restart?",
      );
      expect(detail!.turns[3]!.answer?.text).toContain(
        "Continue after worker restart?",
      );
    }, 30_000);

    it("fails closed on an uncommitted native turn with no PostgreSQL lineage", async () => {
      const owner = ownerId();
      await createUser(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const conversation = await startConversation(repo, principalOf(owner), {
        documentId: document.id,
        revisionId: document.revisionId,
        blockId: block.id,
      });
      const committed = await askTurn(
        owner,
        document,
        block.id,
        "Committed turn?",
        conversation.id,
      );
      await handleOwn(committed.run.id);
      const committedAnswer = (await readRun(committed.run.id, owner)).output!;
      await executeTurnDirectly(
        conversation.id,
        randomUUID(),
        block,
        document.ast.title,
        "Unowned native input",
        [{ runId: committed.run.id, text: committedAnswer.text }],
      );
      const callsBefore = marginBodies().length;

      const next = await askTurn(
        owner,
        document,
        block.id,
        "Must fail closed?",
        conversation.id,
      );
      await handleOwn(next.run.id);
      expect(await readRun(next.run.id, owner)).toMatchObject({
        status: "failed",
        error_code: "SESSION_INCONSISTENT",
      });
      expect(marginBodies()).toHaveLength(callsBefore);
      const detail = await getConversationDetail(
        repo,
        principalOf(owner),
        conversation.id,
      );
      expect(detail!.conversation.state).toBe("inconsistent");
      expect(detail!.turns.map((turn) => turn.status)).toEqual([
        "succeeded",
        "failed",
      ]);
    });

    it("refuses continuation when the routed model changed under the conversation", async () => {
      const owner = ownerId();
      await createUser(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const conversation = await startConversation(repo, principalOf(owner), {
        documentId: document.id,
        revisionId: document.revisionId,
        blockId: block.id,
      });
      const turn1 = await askTurn(
        owner,
        document,
        block.id,
        "First?",
        conversation.id,
      );
      await handleOwn(turn1.run.id);
      expect((await readRun(turn1.run.id, owner)).status).toBe("succeeded");

      // Admin re-routes margin_tutoring to a different provider/model.
      await setRoute("margin_tutoring", deadModelId);
      const bodiesBefore = marginBodies().length;
      const turn2 = await askTurn(
        owner,
        document,
        block.id,
        "After re-route?",
        conversation.id,
      );
      await handleOwn(turn2.run.id);
      await setRoute("margin_tutoring", fastModelId);
      const failed = await readRun(turn2.run.id, owner);
      expect(failed.status).toBe("failed");
      expect(failed.error_code).toBe("SESSION_MODEL_MISMATCH");
      expect(marginBodies().length).toBe(bodiesBefore);
      const detail = await getConversationDetail(
        repo,
        principalOf(owner),
        conversation.id,
      );
      expect(detail!.conversation.state).toBe("inconsistent");
    });

    it("enforces composite owner FKs and the updated_at-only update grant", async () => {
      const owner = ownerId();
      const other = ownerId();
      await createUser(owner);
      await createUser(other);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const conversation = await startConversation(repo, principalOf(owner), {
        documentId: document.id,
        revisionId: document.revisionId,
        blockId: block.id,
      });
      const turn = await askTurn(
        owner,
        document,
        block.id,
        "FK probe?",
        conversation.id,
      );

      // Composite (run_id, owner_id) FK: another owner's id must be rejected.
      await expect(
        asApp(
          `INSERT INTO app.tutor_messages (conversation_id, owner_id, run_id, role, text)
           VALUES ('${conversation.id}', '${other}', '${turn.run.id}', 'answer', 'forged')`,
          { "app.principal_id": other },
        ),
      ).rejects.toThrow();
      // Composite (conversation_id, owner_id) FK: mismatched owner rejected.
      await expect(
        asApp(
          `INSERT INTO app.tutor_messages (conversation_id, owner_id, run_id, role, text)
           VALUES ('${conversation.id}', '${owner}', '${turn.run.id}', 'answer', 'x')
           ON CONFLICT DO NOTHING`,
          { "app.principal_id": owner },
        ),
      ).resolves.toBeDefined();
      await expect(
        asApp(
          `INSERT INTO app.tutor_messages (conversation_id, owner_id, run_id, role, text)
           VALUES ('${conversation.id}', '${owner}', '${randomUUID()}', 'question', 'x')`,
          { "app.principal_id": owner },
        ),
      ).rejects.toThrow();

      // UPDATE grant is restricted to updated_at: anchor columns are denied.
      await expect(
        asApp(
          `UPDATE app.tutor_conversations SET block_id = '${block.id}' WHERE id = '${conversation.id}'`,
          { "app.principal_id": owner },
        ),
      ).rejects.toThrow();
      await expect(
        asApp(
          `UPDATE app.tutor_conversations SET updated_at = now() WHERE id = '${conversation.id}'`,
          { "app.principal_id": owner },
        ),
      ).resolves.toBeDefined();
    });

    it("rejects cross-account conversation access", async () => {
      const owner = ownerId();
      const other = ownerId();
      await createUser(owner);
      await createUser(other);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;

      // The other learner cannot start a conversation on the owner's document.
      await expect(
        startConversation(repo, principalOf(other), {
          documentId: document.id,
          revisionId: document.revisionId,
          blockId: block.id,
        }),
      ).rejects.toMatchObject({ code: "DOCUMENT_NOT_FOUND" });

      const conversation = await startConversation(repo, principalOf(owner), {
        documentId: document.id,
        revisionId: document.revisionId,
        blockId: block.id,
      });
      // Cannot submit a turn to someone else's conversation.
      await expect(
        askTurn(other, document, block.id, "Sneaky turn?", conversation.id),
      ).rejects.toMatchObject({ code: "DOCUMENT_NOT_FOUND" });
      // Cannot read the conversation detail.
      expect(
        await getConversationDetail(repo, principalOf(other), conversation.id),
      ).toBeNull();
      expect(
        await listConversations(
          repo,
          principalOf(other),
          document.id,
          block.id,
        ),
      ).toEqual([]);
    });
  },
);
