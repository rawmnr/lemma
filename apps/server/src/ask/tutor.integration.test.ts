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
  close: () => Promise<void>;
}> {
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
        close: () => {
          server.close();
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
    let appPool: Pool;
    let bossRuntime: BossRuntime;
    let envelope: Envelope;
    let repo: RunRepo;
    let workerCtx: WorkerContext;
    let fake: {
      url: string;
      bodies: () => unknown[];
      close: () => Promise<void>;
    };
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
    const handleOwn = async (
      runId: string,
      retryCount?: number,
    ): Promise<void> => {
      const job = await fetchOwnJob(runId);
      expect(job).not.toBeNull();
      await handleDiagnosticJob(
        workerCtx,
        pseudoJob(retryCount === undefined ? job! : { ...job!, retryCount }),
        new AbortController().signal,
      );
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
      await handleOwn(run.id);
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
    ) =>
      createContextualAsk(
        repo,
        principalOf(owner),
        {
          idempotencyKey: randomUUID(),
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
      const appUrl = connString(parsed, dbName, roles.app, passwords.app);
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
      ]) {
        await apply(file);
      }
      await apply("0009_tutor_conversations.sql");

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
      await ensureDiagnosticQueue(bossRuntime.boss, DIAGNOSTIC_QUEUE_POLICY);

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

      const turn1 = await askTurn(
        owner,
        document,
        block.id,
        "First turn?",
        conversation.id,
      );
      // A second active turn for the same conversation is refused.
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

      // After the first turn settles, a new turn is admitted.
      await handleOwn(turn1.run.id);
      const turn2 = await askTurn(
        owner,
        document,
        block.id,
        "Second after settle?",
        conversation.id,
      );
      await handleOwn(turn2.run.id);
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
