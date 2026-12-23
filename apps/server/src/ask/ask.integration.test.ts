import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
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
  ensureRunQueues,
  ensurePgbossInstall,
  type BossRuntime,
} from "../worker/boss.js";
import { INTERACTIVE_QUEUE, BACKGROUND_QUEUE } from "../worker/queue.js";
import {
  handleDiagnosticJob,
  type WorkerContext,
} from "../worker/diagnostic-worker.js";
import { startRunWorkers } from "../worker.js";
import { reconcileRuns } from "../worker/reconcile.js";
import { publishDocument } from "../documents/documents.js";
import {
  createDocumentGenerationRun,
  requestCancelRun,
  type RunRepo,
} from "../runs/runs-service.js";
import {
  createContextualAsk,
  getConversationDetail,
  getRunAttachment,
  listBlockInteractions,
  startConversation,
} from "./ask-service.js";
import { canonicalJson } from "../ink/fingerprint.js";
import { makePng } from "../testing/png.js";
import {
  verifyLoadedAttachments,
  type StoredAttachment,
} from "./attachments.js";
import type { AskAttachment, AskAttachmentSummary } from "@lemma/contracts";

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

interface FakeProvider {
  url: string;
  bodies: () => unknown[];
  holdNext: (kind: "document" | "ask") => {
    reached(): boolean;
    release(): void;
  };
  close: () => Promise<void>;
}

/**
 * Fake OpenAI-compatible provider. Captures every request body and answers:
 * - document-author requests (system prompt marker) with a valid lesson JSON;
 * - margin-tutor requests (system prompt marker) with a deterministic answer
 *   echoing the question, so tests can prove which context reached the wire;
 * - everything else with a probe sentence.
 */
function startFakeProvider(): Promise<FakeProvider> {
  const bodies: unknown[] = [];
  let nextGate:
    | { kind: "document" | "ask"; reached(): void; released: Promise<void> }
    | undefined;
  let resolveClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  const respond = (text: string, inputTokens = 12, outputTokens = 9) => {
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
          prompt_tokens: inputTokens,
          completion_tokens: outputTokens,
          total_tokens: inputTokens + outputTokens,
        },
      },
      {
        id: "chatcmpl-fake",
        object: "chat.completion.chunk",
        model: "probe-model",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: null,
      },
    ];
    return chunks;
  };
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
    const document = systemText.includes("Write a focused scientific lesson");
    const ask = systemText.includes("margin tutor");
    if (nextGate && (nextGate.kind === "document" ? document : ask)) {
      const gate = nextGate;
      nextGate = undefined;
      gate.reached();
      await gate.released;
    }
    let text = "Probe is ready.";
    if (document) {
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
          {
            type: "example",
            title: "A falling ball",
            text: "Potential energy becomes kinetic energy.",
          },
        ],
      });
    } else if (ask) {
      const user = (
        payload.messages as { role: string; content?: unknown }[]
      ).find((message) => message.role === "user");
      let question: string;
      let blockText = "";
      try {
        const parsed = JSON.parse(String(user?.content)) as {
          question?: string;
          block?: { text?: string; latex?: string };
        };
        question = parsed.question ?? "";
        blockText = parsed.block?.text ?? parsed.block?.latex ?? "";
      } catch {
        question = String(user?.content ?? "");
      }
      text = `Margin answer. Question: ${question} Block starts: ${blockText.slice(0, 40)}`;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const chunk of respond(text)) {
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
        holdNext: (kind) => {
          let reached = false;
          let release = () => {};
          const released = new Promise<void>((resolve) => {
            release = resolve;
          });
          nextGate = {
            kind,
            reached: () => {
              reached = true;
            },
            released,
          };
          return {
            reached: () => reached,
            release: () => {
              nextGate = undefined;
              release();
            },
          };
        },
        close: () => {
          server.close();
          return closed;
        },
      });
    });
  });
}

describe.skipIf(!superUrl)("P1.2-A contextual ask on PostgreSQL", () => {
  const suffix = randomUUID().slice(0, 8);
  const dbName = `lemma_p1ask_${suffix}`;
  const roles = {
    migrator: `lemma_p1ask_migrator_${suffix}`,
    app: `lemma_p1ask_app_${suffix}`,
    pgboss: `lemma_p1ask_pgboss_${suffix}`,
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
  let fake: FakeProvider;
  let fastModelId: string;
  let visionModelId: string;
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

  /** Generates and publishes one lesson; returns anchors + block ids. */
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
    // Idempotent re-run of the additive ask migration.
    await apply("0008_ask.sql");
    await apply("0009_tutor_conversations.sql");
    await apply("0011_ask_attachments.sql");
    await apply("0012_ask_attachments_owner_sha_lookup.sql");

    appClient = new Client({ connectionString: appUrl });
    await appClient.connect();
    await appClient.query(`SELECT set_config('app.principal_id', '', true)`);
    appPool = createPool(appUrl, "lemma-test-ask-app");
    const db = createDb(appPool);
    repo = { db, boss: null as never };

    const ownerPool = createPool(
      connString(parsed, dbName, roles.pgboss, passwords.pgboss),
      "lemma-test-ask-pgboss-owner",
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

    const seed = async (
      name: string,
      baseUrl: string,
      capabilities = '{"text":true,"image":false,"tools":true,"structured":false}',
    ) => {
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
                 '${capabilities}'::jsonb, 128, true)`,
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
    fastModelId = await seed("ask-fake", `${fake.url}/v1`);
    visionModelId = await seed(
      "ask-fake-vision",
      `${fake.url}/v1`,
      '{"text":true,"image":true,"tools":true,"structured":false}',
    );
    deadModelId = await seed("ask-dead", "http://127.0.0.1:1/v1");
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
      log: (message: string) => console.log(`[ask-test-worker] ${message}`),
      piDurableDir: join(tmpdir(), `lemma-pi-ask-${suffix}`),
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
      await superClient.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      for (const role of Object.values(roles)) {
        await superClient.query(`DROP ROLE IF EXISTS ${role}`);
      }
    } catch {
      /* best effort */
    } finally {
      await superClient.end().catch(() => undefined);
    }
  });

  it("completes a contextual ask while document generation is blocked at the provider", async () => {
    const owner = ownerId();
    await createUser(owner);
    const document = await generateAndPublish(owner);
    const block = document.ast.blocks.find(
      (item) => item.type === "paragraph",
    )!;
    const controller = new AbortController();
    const gate = fake.holdNext("document");
    await startRunWorkers(
      { ...workerCtx, boss: bossRuntime.boss },
      { interactive: 3, background: 1 },
      controller.signal,
    );
    try {
      const { run: background } = await createDocumentGenerationRun(
        repo,
        principalOf(owner),
        randomUUID(),
        "Explain angular momentum",
        MAX_RUN_SECONDS,
        5,
      );
      await expect
        .poll(gate.reached, { timeout: 4_000, interval: 25 })
        .toBe(true);
      const { run: ask } = await createContextualAsk(
        repo,
        principalOf(owner),
        {
          idempotencyKey: randomUUID(),
          documentId: document.id,
          revisionId: document.revisionId,
          blockId: block.id,
          question: "Does this apply to an isolated system?",
        },
        MAX_RUN_SECONDS,
        5,
      );
      await expect
        .poll(() => readRun(ask.id, owner), { timeout: 4_000 })
        .toMatchObject({
          status: "succeeded",
          output: { text: expect.stringContaining("Margin answer.") },
        });
      expect((await readRun(background.id, owner)).status).toBe("running");
      gate.release();
      await expect
        .poll(() => readRun(background.id, owner), { timeout: 4_000 })
        .toMatchObject({
          status: "succeeded",
        });
    } finally {
      gate.release();
      controller.abort();
      await Promise.all([
        bossRuntime.boss.offWork(INTERACTIVE_QUEUE, { wait: true }),
        bossRuntime.boss.offWork(BACKGROUND_QUEUE, { wait: true }),
      ]);
    }
  }, 15_000);

  it("runs two independent asks concurrently on the interactive queue", async () => {
    const owner = ownerId();
    await createUser(owner);
    const document = await generateAndPublish(owner);
    const block = document.ast.blocks.find(
      (item) => item.type === "paragraph",
    )!;
    const send = async (question: string) =>
      (
        await createContextualAsk(
          repo,
          principalOf(owner),
          {
            idempotencyKey: randomUUID(),
            documentId: document.id,
            revisionId: document.revisionId,
            blockId: block.id,
            question,
          },
          MAX_RUN_SECONDS,
          5,
        )
      ).run;
    const controller = new AbortController();
    const gate = fake.holdNext("ask");
    try {
      await startRunWorkers(
        { ...workerCtx, boss: bossRuntime.boss },
        { interactive: 2, background: 1 },
        controller.signal,
      );
      const first = await send("Hold this Ask");
      await expect.poll(gate.reached, { timeout: 4_000 }).toBe(true);
      const second = await send("An independent Ask");
      await expect
        .poll(() => readRun(second.id, owner), { timeout: 4_000 })
        .toMatchObject({
          status: "succeeded",
          output: { text: expect.stringContaining("An independent Ask") },
        });
      expect((await readRun(first.id, owner)).status).toBe("running");
      gate.release();
      await expect
        .poll(() => readRun(first.id, owner), { timeout: 4_000 })
        .toMatchObject({
          status: "succeeded",
          output: { text: expect.stringContaining("Hold this Ask") },
        });
    } finally {
      gate.release();
      controller.abort();
      await Promise.all([
        bossRuntime.boss.offWork(INTERACTIVE_QUEUE, { wait: true }),
        bossRuntime.boss.offWork(BACKGROUND_QUEUE, { wait: true }),
      ]);
    }
  }, 15_000);

  it("purges real expired one-shot SQLite state but preserves a resumable conversation", async () => {
    const owner = ownerId();
    await createUser(owner);
    const document = await generateAndPublish(owner);
    const anchor = {
      documentId: document.id,
      revisionId: document.revisionId,
      blockId: document.ast.blocks.find((item) => item.type === "paragraph")!
        .id,
    };
    const conversation = await startConversation(
      repo,
      principalOf(owner),
      anchor,
    );
    const admit = async (
      conversationId?: string,
      question = "What persists after cleanup?",
    ) =>
      (
        await createContextualAsk(
          repo,
          principalOf(owner),
          {
            ...anchor,
            idempotencyKey: randomUUID(),
            question,
            ...(conversationId ? { conversationId } : {}),
          },
          MAX_RUN_SECONDS,
          5,
        )
      ).run.id;
    const directory = await mkdtemp(join(tmpdir(), "lemma-sqlite-retention-"));
    const retention = {
      ...workerCtx,
      piDurableDir: directory,
      sqliteRetention: { directory, hours: 24 },
    };
    const execute = async (id: string) => {
      const job = await fetchOwnJob(id);
      expect(job).not.toBeNull();
      await handleDiagnosticJob(
        retention,
        pseudoJob(job!),
        new AbortController().signal,
      );
      expect(await readRun(id, owner)).toMatchObject({ status: "succeeded" });
      return job!.id;
    };
    const file = (id: string) => `${id}.sqlite`;
    const kept = [file(conversation.id)];
    try {
      const old = await admit();
      const oldJob = await execute(old);
      const turn = await admit(conversation.id);
      await execute(turn);
      await asApp(
        `UPDATE app.agent_runs SET finished_at = now() - interval '25 hours'
         WHERE id = ANY($1::uuid[])`,
        { "app.principal_id": owner },
        [[old, turn]],
      );
      expect(await readdir(directory)).toEqual(
        expect.arrayContaining([file(old), ...kept]),
      );
      for (const suffix of ["-wal", "-shm"]) {
        await writeFile(join(directory, `${file(old)}${suffix}`), "");
      }
      // A terminal run row is not enough while its queue delivery can retry.
      await appClient.query(
        "UPDATE pgboss.job SET state = 'retry' WHERE id = $1",
        [oldJob],
      );
      expect((await reconcileRuns(retention)).sqlitePurged).toBe(0);
      expect(await readdir(directory)).toEqual(
        expect.arrayContaining([
          file(old),
          `${file(old)}-wal`,
          `${file(old)}-shm`,
        ]),
      );
      await appClient.query(
        "UPDATE pgboss.job SET state = 'completed' WHERE id = $1",
        [oldJob],
      );
      expect((await reconcileRuns(retention)).sqlitePurged).toBe(1);
      expect((await readdir(directory)).sort()).toEqual([...kept].sort());
      expect(await readRun(old, owner)).toMatchObject({
        status: "succeeded",
        output: { text: expect.stringContaining("Margin answer.") },
      });

      // A stranded sidecar still gets removed when the main file is absent.
      await writeFile(join(directory, `${file(old)}-shm`), "");
      expect((await reconcileRuns(retention)).sqlitePurged).toBe(1);
      expect((await readdir(directory)).sort()).toEqual([...kept].sort());

      const followUp = await admit(conversation.id, "Continue after purge");
      await execute(followUp);
      expect(JSON.stringify(fake.bodies().at(-1))).toContain(
        "What persists after cleanup?",
      );

      const admin = new Client({
        connectionString: connString(new URL(superUrl!), dbName),
      });
      await admin.connect();
      try {
        await admin.query(
          `UPDATE app.tutor_conversations SET archived_at = now() - interval '25 hours' WHERE id = $1`,
          [conversation.id],
        );
        await expect(
          admin.query(
            `UPDATE app.tutor_conversations SET archived_at = NULL WHERE id = $1`,
            [conversation.id],
          ),
        ).rejects.toMatchObject({ code: "23514" });
      } finally {
        await admin.end();
      }
      await expect(admit(conversation.id)).rejects.toMatchObject({
        code: "CONVERSATION_ARCHIVED",
      });
      expect((await reconcileRuns(retention)).sqlitePurged).toBe(1);
      expect(await readdir(directory)).toEqual([]);
      const detail = await getConversationDetail(
        repo,
        principalOf(owner),
        conversation.id,
      );
      expect(detail?.turns.map((item) => item.status)).toEqual([
        "succeeded",
        "succeeded",
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 15_000);

  it("asks about a selected block, persists the interaction, and reopens it", async () => {
    const owner = ownerId();
    await createUser(owner);
    const document = await generateAndPublish(owner);
    const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
    const revisionBefore = await asApp(
      `SELECT ast FROM app.document_revisions WHERE id = '${document.revisionId}'`,
      { "app.principal_id": owner },
    );

    const bodiesBefore = fake.bodies().length;
    const key = randomUUID();
    const { run, created } = await createContextualAsk(
      repo,
      principalOf(owner),
      {
        idempotencyKey: key,
        documentId: document.id,
        revisionId: document.revisionId,
        blockId: block.id,
        question: "Why is total energy constant?",
      },
      MAX_RUN_SECONDS,
      5,
    );
    expect(created).toBe(true);
    expect(run.runType).toBe("contextual_ask");

    // Retrying with the same key and same request must not duplicate anything.
    const replay = await createContextualAsk(
      repo,
      principalOf(owner),
      {
        idempotencyKey: key,
        documentId: document.id,
        revisionId: document.revisionId,
        blockId: block.id,
        question: "Why is total energy constant?",
      },
      MAX_RUN_SECONDS,
      5,
    );
    expect(replay.created).toBe(false);
    expect(replay.run.id).toBe(run.id);
    // A reused key with a different question is rejected.
    await expect(
      createContextualAsk(
        repo,
        principalOf(owner),
        {
          idempotencyKey: key,
          documentId: document.id,
          revisionId: document.revisionId,
          blockId: block.id,
          question: "A different question?",
        },
        MAX_RUN_SECONDS,
        5,
      ),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });

    await handleOwn(run.id);
    const after = await readRun(run.id, owner);
    expect(after.status).toBe("succeeded");
    expect(after.output?.text).toContain("Why is total energy constant?");

    // The provider received exactly the selected block and the question, not
    // the whole document.
    const askBodies = fake.bodies().slice(bodiesBefore);
    const askBody = askBodies[askBodies.length - 1] as {
      messages: { role: string; content?: unknown }[];
    };
    const serialized = JSON.stringify(askBody.messages);
    expect(serialized).toContain(
      "Total energy remains constant in a closed system.",
    );
    expect(serialized).toContain("Why is total energy constant?");
    expect(serialized).not.toContain(
      "Potential energy becomes kinetic energy.",
    );
    expect(serialized).toContain("margin tutor");

    // The interaction is listed with its answer (reopen path).
    const interactions = await listBlockInteractions(
      repo,
      principalOf(owner),
      document.id,
      block.id,
      document.revisionId,
    );
    expect(interactions).toHaveLength(1);
    expect(interactions[0]!.id).toBe(run.id);
    expect(interactions[0]!.status).toBe("succeeded");
    expect(interactions[0]!.answer?.text).toBe(after.output?.text);
    expect(interactions[0]!.question).toBe("Why is total energy constant?");
    // The revision is part of the anchor identity: a foreign revision sees
    // nothing, and omitting it lists across revisions.
    const otherRevision = await listBlockInteractions(
      repo,
      principalOf(owner),
      document.id,
      block.id,
      randomUUID(),
    );
    expect(otherRevision).toEqual([]);
    const unscoped = await listBlockInteractions(
      repo,
      principalOf(owner),
      document.id,
      block.id,
    );
    expect(unscoped).toHaveLength(1);

    // The immutable revision is untouched by the interaction.
    const revisionAfter = await asApp(
      `SELECT ast FROM app.document_revisions WHERE id = '${document.revisionId}'`,
      { "app.principal_id": owner },
    );
    expect(revisionAfter).toEqual(revisionBefore);
  });

  it("rejects invalid revision/block combinations and cross-account asks", async () => {
    const owner = ownerId();
    const other = ownerId();
    await createUser(owner);
    await createUser(other);
    const document = await generateAndPublish(owner);
    const block = document.ast.blocks[0]!;
    const base = {
      documentId: document.id,
      revisionId: document.revisionId,
      blockId: block.id,
      question: "What does this heading introduce?",
    };
    // Unknown revision.
    await expect(
      createContextualAsk(
        repo,
        principalOf(owner),
        { ...base, idempotencyKey: randomUUID(), revisionId: randomUUID() },
        MAX_RUN_SECONDS,
        5,
      ),
    ).rejects.toMatchObject({ status: 404, code: "DOCUMENT_NOT_FOUND" });
    // Unknown block in a valid revision.
    await expect(
      createContextualAsk(
        repo,
        principalOf(owner),
        { ...base, idempotencyKey: randomUUID(), blockId: randomUUID() },
        MAX_RUN_SECONDS,
        5,
      ),
    ).rejects.toMatchObject({ status: 404, code: "BLOCK_NOT_FOUND" });
    // Unknown document.
    await expect(
      createContextualAsk(
        repo,
        principalOf(owner),
        { ...base, idempotencyKey: randomUUID(), documentId: randomUUID() },
        MAX_RUN_SECONDS,
        5,
      ),
    ).rejects.toMatchObject({ status: 404, code: "DOCUMENT_NOT_FOUND" });
    // Cross-account: the other learner cannot see or ask about the document.
    await expect(
      createContextualAsk(
        repo,
        principalOf(other),
        { ...base, idempotencyKey: randomUUID() },
        MAX_RUN_SECONDS,
        5,
      ),
    ).rejects.toMatchObject({ status: 404, code: "DOCUMENT_NOT_FOUND" });
    const hidden = await listBlockInteractions(
      repo,
      principalOf(other),
      document.id,
      block.id,
      document.revisionId,
    );
    expect(hidden).toEqual([]);
    // No run rows were created for any rejected submission.
    const runs = await asApp(
      `SELECT count(*)::int AS n FROM app.agent_runs WHERE owner_id = '${other}'`,
      { "app.principal_id": other },
    );
    expect(Number((runs[0] as { n: number }).n)).toBe(0);
  });

  it("never publishes an answer for failed or cancelled ask runs", async () => {
    const owner = ownerId();
    await createUser(owner);
    const document = await generateAndPublish(owner);
    const block = document.ast.blocks[0]!;
    const base = {
      documentId: document.id,
      revisionId: document.revisionId,
      blockId: block.id,
    };

    // Failed run: route margin_tutoring to the dead provider.
    await setRoute("margin_tutoring", deadModelId);
    const failed = await createContextualAsk(
      repo,
      principalOf(owner),
      { ...base, idempotencyKey: randomUUID(), question: "Will this fail?" },
      MAX_RUN_SECONDS,
      5,
    );
    await handleOwn(failed.run.id, 2);
    expect((await readRun(failed.run.id, owner)).status).toBe("failed");
    await setRoute("margin_tutoring", fastModelId);

    // Cancelled run: cancel before the worker claims the job.
    const cancelled = await createContextualAsk(
      repo,
      principalOf(owner),
      { ...base, idempotencyKey: randomUUID(), question: "Will this cancel?" },
      MAX_RUN_SECONDS,
      5,
    );
    expect(
      (await requestCancelRun(repo, principalOf(owner), cancelled.run.id))
        .status,
    ).toBe("cancelled");

    const interactions = await listBlockInteractions(
      repo,
      principalOf(owner),
      document.id,
      block.id,
      document.revisionId,
    );
    expect(interactions).toHaveLength(2);
    for (const interaction of interactions) {
      expect(interaction.answer).toBeNull();
      expect(["failed", "cancelled"]).toContain(interaction.status);
    }
  });

  // ----- P1.2-D2 multimodal attachments -----

  const mmSnapshot = (
    documentId: string,
    revisionId: string,
    blockId: string,
    overrides: Record<string, unknown> = {},
  ) => {
    const { signature: signatureOverride, ...rest } = overrides;
    const base = {
      pageKey: {
        documentId,
        revisionId,
        layoutId: "boox-go103-v1",
        pageId: "page-1",
      },
      blocks: [blockId],
      strokes: [
        {
          id: "stroke-1",
          tool: "pen" as const,
          order: 0,
          samples: [
            [0.1, 0.2, 0, 0.5],
            [0.2, 0.3, 8, null],
          ] as [number, number, number | null, number | null][],
        },
      ],
      ...rest,
    };
    return {
      ...base,
      signature:
        typeof signatureOverride === "string"
          ? signatureOverride
          : createHash("sha256").update(canonicalJson(base)).digest("hex"),
    };
  };

  const mmImage = (width = 64, height = 48) => {
    const png = makePng(width, height);
    return {
      kind: "image" as const,
      mime: "image/png" as const,
      dataBase64: png.toString("base64"),
      width,
      height,
      sha256: createHash("sha256").update(png).digest("hex"),
    };
  };

  const attachmentRows = (runId: string, owner: string) =>
    asApp(
      `SELECT kind, mime, sha256, size_bytes,
              octet_length(data) AS data_len,
              payload IS NOT NULL AS has_payload
       FROM app.ask_attachments WHERE run_id = '${runId}' ORDER BY kind`,
      { "app.principal_id": owner },
    );

  it("admits a multimodal ask (ink + crop + transcription) and delivers it to the provider", async () => {
    const owner = ownerId();
    await createUser(owner);
    const document = await generateAndPublish(owner);
    const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
    await setRoute("margin_tutoring", visionModelId);
    try {
      const snapshot = mmSnapshot(document.id, document.revisionId, block.id);
      const image = mmImage();
      const transcription = {
        kind: "transcription" as const,
        text: "is my derivation right",
      };
      const key = randomUUID();
      const bodiesBefore = fake.bodies().length;
      const { run, created } = await createContextualAsk(
        repo,
        principalOf(owner),
        {
          idempotencyKey: key,
          documentId: document.id,
          revisionId: document.revisionId,
          blockId: block.id,
          question: "Is my derivation right?",
          attachments: [{ kind: "ink", snapshot }, image, transcription],
        },
        MAX_RUN_SECONDS,
        5,
      );
      expect(created).toBe(true);

      // Same key + identical payload converges on the same run; a reused key
      // with changed attachment bytes is rejected.
      const replay = await createContextualAsk(
        repo,
        principalOf(owner),
        {
          idempotencyKey: key,
          documentId: document.id,
          revisionId: document.revisionId,
          blockId: block.id,
          question: "Is my derivation right?",
          attachments: [{ kind: "ink", snapshot }, image, transcription],
        },
        MAX_RUN_SECONDS,
        5,
      );
      expect(replay.created).toBe(false);
      expect(replay.run.id).toBe(run.id);
      await expect(
        createContextualAsk(
          repo,
          principalOf(owner),
          {
            idempotencyKey: key,
            documentId: document.id,
            revisionId: document.revisionId,
            blockId: block.id,
            question: "Is my derivation right?",
            attachments: [
              { kind: "ink", snapshot },
              mmImage(32, 32),
              transcription,
            ],
          },
          MAX_RUN_SECONDS,
          5,
        ),
      ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });

      await handleOwn(run.id);
      const after = await readRun(run.id, owner);
      expect(after.status).toBe("succeeded");

      // The provider received a native image block and a text part carrying
      // the question, the resolved block and the original ink vectors.
      const askBodies = fake.bodies().slice(bodiesBefore);
      const askBody = askBodies[askBodies.length - 1] as {
        messages: { role: string; content?: unknown }[];
      };
      const user = askBody.messages.find((m) => m.role === "user");
      expect(Array.isArray(user?.content)).toBe(true);
      const parts = user!.content as Array<Record<string, unknown>>;
      const imagePart = parts.find((p) => p["type"] === "image_url") as {
        image_url: { url: string };
      };
      expect(imagePart.image_url.url).toBe(
        `data:image/png;base64,${image.dataBase64}`,
      );
      const text = String(parts.find((p) => p["type"] === "text")?.["text"]);
      expect(text).toContain("Is my derivation right?");
      expect(text).toContain("stroke-1");
      expect(text).toContain("Total energy remains constant");

      // Attachments are persisted immutably, one row per kind, before ack.
      const rows = (await attachmentRows(run.id, owner)) as Array<{
        kind: string;
        mime: string;
        size_bytes: number;
        data_len: number | null;
        has_payload: boolean;
      }>;
      expect(rows).toHaveLength(3);
      const byKind = Object.fromEntries(rows.map((r) => [r.kind, r]));
      expect(byKind["image"]!.data_len).toBe(makePng(64, 48).length);
      expect(byKind["ink"]!.has_payload).toBe(true);
      expect(byKind["transcription"]!.mime).toBe("text/plain");

      // DTOs expose the attachment summaries; the persisted crop is
      // fetchable by the owner only.
      const interactions = await listBlockInteractions(
        repo,
        principalOf(owner),
        document.id,
        block.id,
        document.revisionId,
      );
      expect(interactions[0]!.attachments).toHaveLength(3);
      expect(interactions[0]!.attachments.map((a) => a.kind).sort()).toEqual([
        "image",
        "ink",
        "transcription",
      ]);
      const fetched = await getRunAttachment(
        repo,
        principalOf(owner),
        run.id,
        "image",
      );
      expect(fetched?.data?.toString("base64")).toBe(image.dataBase64);
      const other = ownerId();
      await createUser(other);
      expect(
        await getRunAttachment(repo, principalOf(other), run.id, "image"),
      ).toBeNull();
    } finally {
      await setRoute("margin_tutoring", fastModelId);
    }
  });

  it("supports a handwritten-only submission with no typed question", async () => {
    const owner = ownerId();
    await createUser(owner);
    const document = await generateAndPublish(owner);
    const block = document.ast.blocks.find((b) => b.type === "equation")!;
    const snapshot = mmSnapshot(document.id, document.revisionId, block.id);
    const { run } = await createContextualAsk(
      repo,
      principalOf(owner),
      {
        idempotencyKey: randomUUID(),
        documentId: document.id,
        revisionId: document.revisionId,
        blockId: block.id,
        question: "",
        attachments: [{ kind: "ink", snapshot }],
      },
      MAX_RUN_SECONDS,
      5,
    );
    await handleOwn(run.id);
    expect((await readRun(run.id, owner)).status).toBe("succeeded");
    const interactions = await listBlockInteractions(
      repo,
      principalOf(owner),
      document.id,
      block.id,
      document.revisionId,
    );
    expect(interactions[0]!.question).toBe("");
    expect(interactions[0]!.attachments.map((a) => a.kind)).toEqual(["ink"]);
    expect(interactions[0]!.answer?.text).toBeTruthy();
    // Empty question without any attachment is still rejected.
    await expect(
      createContextualAsk(
        repo,
        principalOf(owner),
        {
          idempotencyKey: randomUUID(),
          documentId: document.id,
          revisionId: document.revisionId,
          blockId: block.id,
          question: "  ",
        },
        MAX_RUN_SECONDS,
        5,
      ),
    ).rejects.toThrow();
  });

  it("admits a new turn that re-attaches identical attachment bytes", async () => {
    // Regression (found on the physical BOOX): 0011 made (owner_id, sha256)
    // unique while storage never dedupes across runs, so a follow-up turn
    // attaching the unchanged pen selection failed with a unique violation.
    // 0012 replaces it with a plain lookup index; each run keeps its own
    // immutable copy.
    const owner = ownerId();
    await createUser(owner);
    const document = await generateAndPublish(owner);
    const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
    const snapshot = mmSnapshot(document.id, document.revisionId, block.id);
    const image = mmImage();
    const submit = () =>
      createContextualAsk(
        repo,
        principalOf(owner),
        {
          idempotencyKey: randomUUID(),
          documentId: document.id,
          revisionId: document.revisionId,
          blockId: block.id,
          question: "follow-up with the same ink",
          attachments: [{ kind: "ink", snapshot }, image],
        },
        MAX_RUN_SECONDS,
        5,
      );
    const first = await submit();
    expect(first.created).toBe(true);
    const second = await submit();
    expect(second.created).toBe(true);
    expect(second.run.id).not.toBe(first.run.id);
    for (const run of [first.run, second.run]) {
      const rows = await attachmentRows(run.id, owner);
      expect(rows.map((r) => (r as { kind: string }).kind).sort()).toEqual([
        "image",
        "ink",
      ]);
    }
  });

  it("fails explicitly with VISION_NOT_SUPPORTED when the routed model lacks image input", async () => {
    const owner = ownerId();
    await createUser(owner);
    const document = await generateAndPublish(owner);
    const block = document.ast.blocks[0]!;
    // fastModelId is routed and has capabilities.image = false.
    const { run } = await createContextualAsk(
      repo,
      principalOf(owner),
      {
        idempotencyKey: randomUUID(),
        documentId: document.id,
        revisionId: document.revisionId,
        blockId: block.id,
        question: "Look at this crop.",
        attachments: [mmImage()],
      },
      MAX_RUN_SECONDS,
      5,
    );
    await handleOwn(run.id);
    const after = await readRun(run.id, owner);
    expect(after.status).toBe("failed");
    expect(after.error_code).toBe("VISION_NOT_SUPPORTED");
    const interactions = await listBlockInteractions(
      repo,
      principalOf(owner),
      document.id,
      block.id,
      document.revisionId,
    );
    // The submitted context is retained on the failed turn; no answer is published.
    expect(interactions[0]!.answer).toBeNull();
    expect(interactions[0]!.attachments.map((a) => a.kind)).toEqual(["image"]);
  });

  it("rejects malformed, inconsistent or mismatched attachments", async () => {
    const owner = ownerId();
    await createUser(owner);
    const document = await generateAndPublish(owner);
    const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
    const base = {
      documentId: document.id,
      revisionId: document.revisionId,
      blockId: block.id,
    };
    const ask = (attachments: unknown[], question = "q") =>
      createContextualAsk(
        repo,
        principalOf(owner),
        {
          ...base,
          idempotencyKey: randomUUID(),
          question,
          attachments,
        } as never,
        MAX_RUN_SECONDS,
        5,
      );
    // Not a PNG.
    const notPngBytes = Buffer.from("definitely not a png........");
    await expect(
      ask([
        {
          ...mmImage(),
          dataBase64: notPngBytes.toString("base64"),
          sha256: createHash("sha256").update(notPngBytes).digest("hex"),
        },
      ]),
    ).rejects.toMatchObject({ status: 400, code: "VALIDATION_ERROR" });
    // sha256 mismatch.
    await expect(
      ask([{ ...mmImage(), sha256: "f".repeat(64) }]),
    ).rejects.toMatchObject({ status: 400, code: "VALIDATION_ERROR" });
    // Declared dimensions do not match the PNG header.
    await expect(
      ask([{ ...mmImage(64, 48), width: 32, height: 48 }]),
    ).rejects.toMatchObject({ status: 400, code: "VALIDATION_ERROR" });
    // Ink snapshot page identity does not match the ask anchor revision.
    await expect(
      ask([
        {
          kind: "ink",
          snapshot: mmSnapshot(document.id, randomUUID(), block.id),
        },
      ]),
    ).rejects.toMatchObject({
      status: 409,
      code: "ATTACHMENT_ANCHOR_MISMATCH",
    });
    // Snapshot references a block that is not in this revision.
    await expect(
      ask([
        {
          kind: "ink",
          snapshot: mmSnapshot(document.id, document.revisionId, randomUUID()),
        },
      ]),
    ).rejects.toMatchObject({ status: 400, code: "VALIDATION_ERROR" });
    // Snapshot does not include the primary anchor block.
    const otherBlock = document.ast.blocks.find((b) => b.id !== block.id)!;
    await expect(
      ask([
        {
          kind: "ink",
          snapshot: mmSnapshot(document.id, document.revisionId, otherBlock.id),
        },
      ]),
    ).rejects.toMatchObject({
      status: 409,
      code: "ATTACHMENT_ANCHOR_MISMATCH",
    });
    // Snapshot signature does not match its content.
    await expect(
      ask([
        {
          kind: "ink",
          snapshot: mmSnapshot(document.id, document.revisionId, block.id, {
            signature: "c".repeat(64),
          }),
        },
      ]),
    ).rejects.toMatchObject({ status: 400, code: "VALIDATION_ERROR" });
    // No contextual_ask run was admitted by any rejected submission.
    const runs = await asApp(
      `SELECT count(*)::int AS n FROM app.agent_runs WHERE owner_id = '${owner}' AND run_type = 'contextual_ask'`,
      { "app.principal_id": owner },
    );
    expect(Number((runs[0] as { n: number }).n)).toBe(0);
  });

  it("rejects forged, truncated and corrupt PNG crops", async () => {
    const owner = ownerId();
    await createUser(owner);
    const document = await generateAndPublish(owner);
    const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
    const ask = (image: unknown) =>
      createContextualAsk(
        repo,
        principalOf(owner),
        {
          idempotencyKey: randomUUID(),
          documentId: document.id,
          revisionId: document.revisionId,
          blockId: block.id,
          question: "q",
          attachments: [image],
        } as never,
        MAX_RUN_SECONDS,
        5,
      );
    const valid = makePng(64, 48);
    const forImage = (bytes: Buffer, width = 64, height = 48) => ({
      kind: "image" as const,
      mime: "image/png" as const,
      dataBase64: bytes.toString("base64"),
      width,
      height,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
    // Forged 24-byte prefix: PNG magic + the first 16 bytes of an IHDR chunk
    // (length, "IHDR", claimed dimensions) — passes the old magic/IHDR/dims
    // check but has no complete chunk, no IDAT and no IEND.
    const forged = Buffer.concat([
      valid.subarray(0, 8),
      (() => {
        const head = Buffer.alloc(16);
        head.writeUInt32BE(13, 0);
        head.write("IHDR", 4, "latin1");
        head.writeUInt32BE(64, 8);
        head.writeUInt32BE(48, 12);
        return head;
      })(),
    ]);
    await expect(ask(forImage(forged))).rejects.toMatchObject({
      status: 400,
      code: "VALIDATION_ERROR",
    });
    // Valid IHDR chunk (33 bytes) but nothing else: incomplete PNG.
    await expect(ask(forImage(valid.subarray(0, 33)))).rejects.toMatchObject({
      status: 400,
      code: "VALIDATION_ERROR",
    });
    // Truncated tail: drop the IEND chunk entirely.
    await expect(
      ask(forImage(valid.subarray(0, valid.length - 12))),
    ).rejects.toMatchObject({ status: 400, code: "VALIDATION_ERROR" });
    // Corrupt IDAT payload: flip one byte inside the image data (CRC mismatch).
    const corrupt = Buffer.from(valid);
    corrupt[corrupt.length - 20] = corrupt[corrupt.length - 20]! ^ 0xff;
    await expect(ask(forImage(corrupt))).rejects.toMatchObject({
      status: 400,
      code: "VALIDATION_ERROR",
    });
    // Trailing garbage after IEND.
    await expect(
      ask(forImage(Buffer.concat([valid, Buffer.from([0x00, 0x01])]))),
    ).rejects.toMatchObject({ status: 400, code: "VALIDATION_ERROR" });
    // Sanity: the untouched valid PNG is admitted.
    const ok = await ask(forImage(valid));
    expect(ok.created).toBe(true);
  });

  it("fails closed when a stored attachment is missing or drifted from the accepted manifest", () => {
    // Fingerprints are RECOMPUTED from the loaded content (binary or canonical
    // JSON), so the manifest below carries the true sha256/size of the rows.
    const imageBytes = Buffer.alloc(100, 7);
    const imageSha = createHash("sha256").update(imageBytes).digest("hex");
    const inkPayload = { blocks: ["block-1"], strokes: [] };
    const inkCanonical = canonicalJson(inkPayload);
    const inkSha = createHash("sha256").update(inkCanonical).digest("hex");
    const inkSize = Buffer.byteLength(inkCanonical, "utf8");
    const manifest: AskAttachmentSummary[] = [
      {
        kind: "image",
        mime: "image/png",
        sha256: imageSha,
        sizeBytes: imageBytes.length,
        width: 64,
        height: 48,
      },
      {
        kind: "ink",
        mime: "application/json",
        sha256: inkSha,
        sizeBytes: inkSize,
      },
    ];
    const imageRow: StoredAttachment = {
      kind: "image",
      mime: "image/png",
      sha256: imageSha,
      sizeBytes: imageBytes.length,
      data: imageBytes,
      payload: null,
    };
    const inkRow: StoredAttachment = {
      kind: "ink",
      mime: "application/json",
      sha256: inkSha,
      sizeBytes: inkSize,
      data: null,
      payload: inkPayload,
    };
    // Missing image row entirely.
    expect(() =>
      verifyLoadedAttachments(
        manifest,
        new Map<string, StoredAttachment | null>([["ink", inkRow]]),
      ),
    ).toThrowError(/missing/i);
    // Image content tampered while the metadata columns still match the
    // manifest: the recomputed fingerprint must catch it.
    const tampered = Buffer.from(imageBytes);
    tampered[0] = tampered[0]! ^ 0xff;
    expect(() =>
      verifyLoadedAttachments(
        manifest,
        new Map<string, StoredAttachment | null>([
          ["image", { ...imageRow, data: tampered }],
          ["ink", inkRow],
        ]),
      ),
    ).toThrowError(/manifest/i);
    // Ink payload swapped for different content (same length, columns intact).
    expect(() =>
      verifyLoadedAttachments(
        manifest,
        new Map<string, StoredAttachment | null>([
          ["image", imageRow],
          ["ink", { ...inkRow, payload: { blocks: ["block-2"], strokes: [] } }],
        ]),
      ),
    ).toThrowError(/manifest/i);
    // Image row present but without binary content.
    expect(() =>
      verifyLoadedAttachments(
        manifest,
        new Map<string, StoredAttachment | null>([
          ["image", { ...imageRow, data: null }],
          ["ink", inkRow],
        ]),
      ),
    ).toThrowError(/no binary content/i);
    // Ink row present but without payload.
    expect(() =>
      verifyLoadedAttachments(
        manifest,
        new Map<string, StoredAttachment | null>([
          ["image", imageRow],
          ["ink", { ...inkRow, payload: null }],
        ]),
      ),
    ).toThrowError(/no payload/i);
    // Mime drift from the accepted manifest.
    expect(() =>
      verifyLoadedAttachments(
        manifest,
        new Map<string, StoredAttachment | null>([
          ["image", { ...imageRow, mime: "image/jpeg" }],
          ["ink", inkRow],
        ]),
      ),
    ).toThrowError(/manifest/i);
    // Matching manifest passes.
    expect(() =>
      verifyLoadedAttachments(
        manifest,
        new Map<string, StoredAttachment | null>([
          ["image", imageRow],
          ["ink", inkRow],
        ]),
      ),
    ).not.toThrow();
  });

  it("finalizes post-claim attachment integrity failures with the exact code, no provider call and no answer", async () => {
    // Worker-level regression: a known attachment integrity failure after the
    // run claim must go through the fenced finalizePostClaim path with the
    // exact error code persisted — not escape as an ApiError (queue retry /
    // generic RUN_UNSETTLED reconciliation).
    const owner = ownerId();
    await createUser(owner);
    const document = await generateAndPublish(owner);
    const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
    const snapshot = mmSnapshot(document.id, document.revisionId, block.id);
    const image = mmImage();
    const submitAsk = (question: string) =>
      createContextualAsk(
        repo,
        principalOf(owner),
        {
          idempotencyKey: randomUUID(),
          documentId: document.id,
          revisionId: document.revisionId,
          blockId: block.id,
          question,
          attachments: [{ kind: "ink", snapshot }, image],
        },
        MAX_RUN_SECONDS,
        5,
      );
    const jobStateOf = async (runId: string) => {
      const result = await appClient.query(
        `SELECT state::text AS state FROM pgboss.job WHERE name = $1 AND data->>'runId' = $2`,
        [INTERACTIVE_QUEUE, runId],
      );
      return result.rows[0]?.["state"] as string | undefined;
    };
    // Storage-level tampering is simulated as the database superuser: the
    // table is FORCE RLS with no UPDATE/DELETE grants for the app role, and
    // the integrity check exists precisely for drift below the app layer.
    const superDb = new Client({
      connectionString: connString(new URL(superUrl!), dbName),
    });
    await superDb.connect();

    // (a) Missing attachment: the accepted image row is gone at worker time.
    const missing = await submitAsk("missing attachment");
    await superDb.query(
      `DELETE FROM app.ask_attachments WHERE run_id = $1 AND kind = 'image'`,
      [missing.run.id],
    );
    const bodiesBeforeMissing = fake.bodies().length;
    await handleOwn(missing.run.id);
    const missingAfter = await readRun(missing.run.id, owner);
    expect(missingAfter.status).toBe("failed");
    expect(missingAfter.error_code).toBe("ATTACHMENT_MISSING");
    expect(missingAfter.output).toBeNull();
    // No provider invocation, and the job is settled (not retried).
    expect(fake.bodies().length).toBe(bodiesBeforeMissing);
    expect(await jobStateOf(missing.run.id)).toBe("completed");
    const missingInteractions = await listBlockInteractions(
      repo,
      principalOf(owner),
      document.id,
      block.id,
      document.revisionId,
    );
    const missingTurn = missingInteractions.find(
      (item) => item.id === missing.run.id,
    )!;
    expect(missingTurn.answer).toBeNull();
    expect(missingTurn.attachments.map((a) => a.kind).sort()).toEqual([
      "image",
      "ink",
    ]);

    // (b) Content/manifest mismatch: the stored image bytes are tampered
    // (same length) while the metadata columns still match the accepted
    // manifest — the recomputed content fingerprint must catch it.
    const drifted = await submitAsk("drifted attachment");
    const tampered = Buffer.from(makePng(64, 48));
    tampered[10] = tampered[10]! ^ 0xff;
    await superDb.query(
      `UPDATE app.ask_attachments SET data = $1 WHERE run_id = $2 AND kind = 'image'`,
      [tampered, drifted.run.id],
    );
    const bodiesBeforeDrifted = fake.bodies().length;
    await handleOwn(drifted.run.id);
    const driftedAfter = await readRun(drifted.run.id, owner);
    expect(driftedAfter.status).toBe("failed");
    expect(driftedAfter.error_code).toBe("ATTACHMENT_MANIFEST_MISMATCH");
    expect(driftedAfter.output).toBeNull();
    expect(fake.bodies().length).toBe(bodiesBeforeDrifted);
    expect(await jobStateOf(drifted.run.id)).toBe("completed");
    const driftedInteractions = await listBlockInteractions(
      repo,
      principalOf(owner),
      document.id,
      block.id,
      document.revisionId,
    );
    const driftedTurn = driftedInteractions.find(
      (item) => item.id === drifted.run.id,
    )!;
    expect(driftedTurn.answer).toBeNull();
    await superDb.end();
  });

  it("delivers a multimodal first turn and a text follow-up in one conversation", async () => {
    const owner = ownerId();
    await createUser(owner);
    const document = await generateAndPublish(owner);
    const block = document.ast.blocks.find((b) => b.type === "equation")!;
    await setRoute("margin_tutoring", visionModelId);
    try {
      const conversation = await startConversation(repo, principalOf(owner), {
        documentId: document.id,
        revisionId: document.revisionId,
        blockId: block.id,
      });
      const snapshot = mmSnapshot(document.id, document.revisionId, block.id);
      const image = mmImage(48, 32);
      const bodiesBefore = fake.bodies().length;
      const turn1 = await createContextualAsk(
        repo,
        principalOf(owner),
        {
          idempotencyKey: randomUUID(),
          documentId: document.id,
          revisionId: document.revisionId,
          blockId: block.id,
          question: "What is wrong in my note?",
          conversationId: conversation.id,
          attachments: [{ kind: "ink", snapshot }, image],
        },
        MAX_RUN_SECONDS,
        5,
      );
      await handleOwn(turn1.run.id);
      expect((await readRun(turn1.run.id, owner)).status).toBe("succeeded");

      const turn2 = await createContextualAsk(
        repo,
        principalOf(owner),
        {
          idempotencyKey: randomUUID(),
          documentId: document.id,
          revisionId: document.revisionId,
          blockId: block.id,
          question: "And why?",
          conversationId: conversation.id,
        },
        MAX_RUN_SECONDS,
        5,
      );
      await handleOwn(turn2.run.id);
      expect((await readRun(turn2.run.id, owner)).status).toBe("succeeded");

      const bodies = fake.bodies().slice(bodiesBefore);
      expect(bodies).toHaveLength(2);
      const firstUser = (
        bodies[0] as { messages: { role: string; content?: unknown }[] }
      ).messages.find((m) => m.role === "user");
      expect(Array.isArray(firstUser?.content)).toBe(true);
      // Second provider call: the durable transcript replays the first turn
      // (image included exactly once) plus the new text-only follow-up.
      const secondMessages = (
        bodies[1] as { messages: { role: string; content?: unknown }[] }
      ).messages;
      const images = secondMessages
        .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
        .filter((p) => (p as Record<string, unknown>)["type"] === "image_url");
      expect(images).toHaveLength(1);
      const lastUser = secondMessages.filter((m) => m.role === "user").at(-1);
      expect(lastUser?.content).toBe("And why?");

      const detail = await getConversationDetail(
        repo,
        principalOf(owner),
        conversation.id,
      );
      expect(detail!.turns).toHaveLength(2);
      expect(detail!.turns[0]!.attachments.map((a) => a.kind).sort()).toEqual([
        "image",
        "ink",
      ]);
      expect(detail!.turns[1]!.attachments).toEqual([]);
      expect(detail!.turns[0]!.answer?.text).toBeTruthy();
      expect(detail!.turns[1]!.answer?.text).toBeTruthy();
    } finally {
      await setRoute("margin_tutoring", fastModelId);
    }
  });

  it("delivers each multimodal follow-up's own vectors and image in its new user message", async () => {
    // Provider-wire regression for P1.2-D2 review: text-only first turn, then
    // a multimodal follow-up with distinct stroke IDs, then a third turn after
    // the durable session is reopened (each handleOwn opens a fresh harness on
    // the same per-conversation SQLite). The NEW user message of each turn must
    // carry that turn's own ink vectors and image — not merely replay the
    // previous turn's image.
    const owner = ownerId();
    await createUser(owner);
    const document = await generateAndPublish(owner);
    const block = document.ast.blocks.find((b) => b.type === "equation")!;
    await setRoute("margin_tutoring", visionModelId);
    const strokesOf = (ids: string[]) =>
      ids.map((id, order) => ({
        id,
        tool: "pen" as const,
        order,
        samples: [
          [0.1 + order * 0.01, 0.2, 0, 0.5],
          [0.2 + order * 0.01, 0.3, 8, null],
        ] as [number, number, number | null, number | null][],
      }));
    try {
      const conversation = await startConversation(repo, principalOf(owner), {
        documentId: document.id,
        revisionId: document.revisionId,
        blockId: block.id,
      });
      const bodiesBefore = fake.bodies().length;
      const askTurn = (question: string, attachments?: AskAttachment[]) =>
        createContextualAsk(
          repo,
          principalOf(owner),
          {
            idempotencyKey: randomUUID(),
            documentId: document.id,
            revisionId: document.revisionId,
            blockId: block.id,
            question,
            conversationId: conversation.id,
            ...(attachments ? { attachments } : {}),
          },
          MAX_RUN_SECONDS,
          5,
        );

      // Turn 1: plain text only — legacy wire shape must be preserved.
      const turn1 = await askTurn("First question");
      await handleOwn(turn1.run.id);
      expect((await readRun(turn1.run.id, owner)).status).toBe("succeeded");

      // Turn 2: new multimodal attachment with distinct stroke IDs.
      const snapshot2 = mmSnapshot(document.id, document.revisionId, block.id, {
        strokes: strokesOf(["stroke-A", "stroke-B"]),
      });
      const image2 = mmImage(40, 24);
      const turn2 = await askTurn("Second?", [
        { kind: "ink", snapshot: snapshot2 },
        image2,
      ]);
      await handleOwn(turn2.run.id);
      expect((await readRun(turn2.run.id, owner)).status).toBe("succeeded");

      // Turn 3: fresh durable-session open, different stroke IDs and crop.
      const snapshot3 = mmSnapshot(document.id, document.revisionId, block.id, {
        strokes: strokesOf(["stroke-C"]),
      });
      const image3 = mmImage(32, 48);
      const turn3 = await askTurn("Third?", [
        { kind: "ink", snapshot: snapshot3 },
        image3,
      ]);
      await handleOwn(turn3.run.id);
      expect((await readRun(turn3.run.id, owner)).status).toBe("succeeded");

      const bodies = fake.bodies().slice(bodiesBefore) as {
        messages: { role: string; content?: unknown }[];
      }[];
      expect(bodies).toHaveLength(3);
      const lastUserOf = (body: (typeof bodies)[number]) =>
        body.messages.filter((m) => m.role === "user").at(-1);
      const imagePartsOf = (content: unknown) =>
        (Array.isArray(content) ? content : []).filter(
          (p) => (p as Record<string, unknown>)["type"] === "image_url",
        ) as { image_url: { url: string } }[];

      // Turn 1: legacy plain-text shape (JSON text part, no image blocks).
      const t1 = lastUserOf(bodies[0]!);
      expect(typeof t1?.content).toBe("string");
      expect(imagePartsOf(t1?.content)).toHaveLength(0);

      // Turn 2's NEW user message carries its own vectors + its own image.
      const t2 = lastUserOf(bodies[1]!);
      expect(Array.isArray(t2?.content)).toBe(true);
      const t2text = (t2!.content as { type: string; text?: string }[]).find(
        (p) => p.type === "text",
      )!.text!;
      expect(t2text).toContain("stroke-A");
      expect(t2text).toContain("stroke-B");
      expect(t2text).toContain("Second?");
      const t2images = imagePartsOf(t2!.content);
      expect(t2images).toHaveLength(1);
      expect(t2images[0]!.image_url.url).toBe(
        `data:image/png;base64,${image2.dataBase64}`,
      );

      // Turn 3 (session reopened): its NEW user message carries stroke-C and
      // the turn-3 crop — not turn-2's — while the transcript may still replay
      // turn 2's image earlier in the request.
      const t3 = lastUserOf(bodies[2]!);
      expect(Array.isArray(t3?.content)).toBe(true);
      const t3text = (t3!.content as { type: string; text?: string }[]).find(
        (p) => p.type === "text",
      )!.text!;
      expect(t3text).toContain("stroke-C");
      expect(t3text).not.toContain("stroke-A");
      expect(t3text).toContain("Third?");
      const t3images = imagePartsOf(t3!.content);
      expect(t3images).toHaveLength(1);
      expect(t3images[0]!.image_url.url).toBe(
        `data:image/png;base64,${image3.dataBase64}`,
      );

      const detail = await getConversationDetail(
        repo,
        principalOf(owner),
        conversation.id,
      );
      expect(detail!.turns).toHaveLength(3);
      expect(detail!.turns[0]!.attachments).toEqual([]);
      expect(detail!.turns[1]!.attachments.map((a) => a.kind).sort()).toEqual([
        "image",
        "ink",
      ]);
      expect(detail!.turns[2]!.attachments.map((a) => a.kind).sort()).toEqual([
        "image",
        "ink",
      ]);
    } finally {
      await setRoute("margin_tutoring", fastModelId);
    }
  });
});
