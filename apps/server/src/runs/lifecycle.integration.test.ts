import { randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import type { Pool } from "pg";
import type { Job } from "pg-boss";
import { createDb, createPool } from "../db/pool.js";
import { withPrincipal } from "../db/principal.js";
import { createEnvelope, type Envelope } from "../crypto/envelope.js";
import {
  createRuntimeBoss,
  ensureRunQueues,
  ensurePgbossInstall,
  type BossRuntime,
} from "../worker/boss.js";
import {
  BACKGROUND_QUEUE,
  INTERACTIVE_QUEUE,
  LEGACY_RUN_QUEUE,
  RUN_QUEUES,
} from "../worker/queue.js";
import { finalizeRun } from "../worker/lifecycle.js";
import { reconcileRuns } from "../worker/reconcile.js";
import {
  handleDiagnosticJob,
  type WorkerContext,
} from "../worker/diagnostic-worker.js";
import { discardDocument, publishDocument } from "../documents/documents.js";
import {
  createDiagnosticRun,
  createDocumentGenerationRun,
  requestCancelRun,
  type RunRepo,
} from "./runs-service.js";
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

function startCompletionStub(
  options: {
    text?: string;
    inputTokens?: number;
    outputTokens?: number;
    delayMs?: number;
    onRequest?: (count: number) => void;
  } = {},
): Promise<{
  url: string;
  requests(): number;
  close(): Promise<void>;
}> {
  let resolveClosed: () => void = () => {};
  const closed: Promise<void> = new Promise((resolve) => {
    resolveClosed = resolve;
  });
  const text = options.text ?? "Probe is ready.";
  const inputTokens = options.inputTokens ?? 12;
  const outputTokens = options.outputTokens ?? 9;
  let requests = 0;
  const server: Server = createServer(async (req, res) => {
    requests++;
    options.onRequest?.(requests);
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    const toolCall = payload.tools?.some(
      (tool: { function?: { name?: string } }) =>
        tool.function?.name === "diagnostic_acknowledgement",
    );
    const toolResult = payload.messages?.some(
      (message: { role?: string }) => message.role === "tool",
    );
    const documentRequest = payload.messages.some(
      (message: { role?: string; content?: string }) =>
        message.role === "system" &&
        typeof message.content === "string" &&
        message.content.includes("Write a focused scientific lesson"),
    );
    const invalidDocumentRequest = payload.messages.some(
      (message: { role?: string; content?: string }) =>
        message.role === "user" && message.content?.includes("INVALID_TEST"),
    );
    const responseText = documentRequest
      ? invalidDocumentRequest
        ? "not JSON"
        : JSON.stringify({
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
              { type: "code", language: "text", code: "potential -> kinetic" },
              {
                type: "example",
                title: "A falling ball",
                text: "Potential energy becomes kinetic energy.",
              },
              {
                type: "exercise",
                prompt: "Describe the energy transfer as a ball falls.",
              },
            ],
          })
      : text;
    const chunks =
      toolCall && !toolResult
        ? [
            {
              id: "chatcmpl-test",
              object: "chat.completion.chunk",
              model: "probe-model",
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "lemma-tool-call",
                        type: "function",
                        function: {
                          name: "diagnostic_acknowledgement",
                          arguments: "{}",
                        },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
              usage: null,
            },
            {
              id: "chatcmpl-test",
              object: "chat.completion.chunk",
              model: "probe-model",
              choices: [
                {
                  index: 0,
                  delta: {},
                  finish_reason: "tool_calls",
                },
              ],
              usage: {
                prompt_tokens: inputTokens,
                completion_tokens: outputTokens,
                total_tokens: inputTokens + outputTokens,
              },
            },
          ]
        : [
            {
              id: "chatcmpl-test",
              object: "chat.completion.chunk",
              model: "probe-model",
              choices: [
                {
                  index: 0,
                  delta: {
                    content: responseText,
                  },
                  finish_reason: null,
                },
              ],
              usage: null,
            },
            {
              id: "chatcmpl-test",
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
              id: "chatcmpl-test",
              object: "chat.completion.chunk",
              model: "probe-model",
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              usage: null,
            },
          ];
    res.writeHead(200, { "content-type": "text/event-stream" });
    void (async () => {
      if (options.delayMs !== undefined) {
        await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      }
      for (const chunk of chunks) {
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      }
      res.end("data: [DONE]\n\n");
    })();
  });
  server.on("close", resolveClosed);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        requests: () => requests,
        close: () => {
          server.close();
          return closed;
        },
      });
    });
  });
}

describe.skipIf(!superUrl)("S3/S4 durable run lifecycle on PostgreSQL", () => {
  const suffix = randomUUID().slice(0, 8);
  const dbName = `lemma_p1life_${suffix}`;
  const roles = {
    migrator: `lemma_p1life_migrator_${suffix}`,
    app: `lemma_p1life_app_${suffix}`,
    pgboss: `lemma_p1life_pgboss_${suffix}`,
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
  let stubFast: { url: string; requests(): number; close(): Promise<void> };
  let stubDelayed: { url: string; requests(): number; close(): Promise<void> };
  let firstRequestSeen: Promise<void>;
  let onDelayedRequest: (count: number) => void = () => {};
  let seeded: {
    fastModelId: string;
    delayedModelId: string;
    deadModelId: string;
  };

  /** Runs a statement as the app role, optionally with a tenant principal. */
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

  const ownerId = () => `learner-${randomUUID().slice(0, 8)}`;
  const createUser = async (id: string) =>
    appClient.query(
      `INSERT INTO public."user" (id, name, email, email_verified, role, banned, created_at, updated_at)
       VALUES ($1, 'Learner', $2, true, 'user', false, now(), now())`,
      [id, `${id}@lemma.test`],
    );
  const banUser = async (id: string) =>
    appClient.query(`UPDATE public."user" SET banned = true WHERE id = $1`, [
      id,
    ]);
  const principalOf = (id: string) => ({ id, role: "learner" as const });

  interface RunView {
    id: string;
    status: string | null;
    errorCode: string | null;
    attempt: number;
    deadlineAt: Date | null;
    startedAt: Date | null;
    finishedAt: Date | null;
    output: unknown;
    usage: unknown;
    jobId: string | null;
  }

  const toDate = (value: unknown): Date | null =>
    value === null || value === undefined
      ? null
      : value instanceof Date
        ? value
        : new Date(String(value));

  const readRun = async (id: string, owner: string): Promise<RunView> => {
    const rows = await asApp(
      `SELECT id, status, error_code, attempt, deadline_at, started_at, finished_at,
              output, usage, job_id
       FROM app.agent_runs WHERE id = '${id}'`,
      { "app.principal_id": owner },
    );
    const row = rows[0] as Record<string, unknown> | undefined;
    if (!row) throw new Error(`run ${id} not found`);
    return {
      id: String(row["id"]),
      status: row["status"] == null ? null : String(row["status"]),
      errorCode: row["error_code"] == null ? null : String(row["error_code"]),
      attempt: Number(row["attempt"] ?? 0),
      deadlineAt: toDate(row["deadline_at"]),
      startedAt: toDate(row["started_at"]),
      finishedAt: toDate(row["finished_at"]),
      output: row["output"],
      usage: row["usage"],
      jobId: row["job_id"] == null ? null : String(row["job_id"]),
    };
  };

  const jobState = async (jobId: string): Promise<string | null> => {
    const result = await appClient.query(
      `SELECT state::text AS state FROM pgboss.job WHERE id = $1`,
      [jobId],
    );
    return result.rows.length > 0
      ? (result.rows[0] as { state: string }).state
      : null;
  };
  const jobIdForRun = async (runId: string): Promise<string> => {
    const result = await appClient.query<{ id: string }>(
      `SELECT id::text AS id FROM pgboss.job
       WHERE name = $1 AND data->>'runId' = $2`,
      [INTERACTIVE_QUEUE, runId],
    );
    if (!result.rows[0]) throw new Error(`job for run ${runId} not found`);
    return result.rows[0].id;
  };
  const insertStagedProposal = async (
    owner: string,
    runId: string,
    taskId = `task-${randomUUID()}`,
  ) => {
    const proposalId = `proposal-${randomUUID()}`;
    const hash = "a".repeat(64);
    await asApp(
      `INSERT INTO app.workspace_mutation_proposals
       (owner_id, run_id, task_id, proposal_id, content_sha256, status, plan, receipt)
       VALUES ($1, $2, $3, $4, $5, 'staged', '{}'::jsonb, $6::jsonb)`,
      { "app.principal_id": owner },
      [
        owner,
        runId,
        taskId,
        proposalId,
        hash,
        JSON.stringify({
          status: "staged",
          proposalId,
          contentSha256: hash,
        }),
      ],
    );
    return taskId;
  };

  const createPersistedSqlite = (path: string) => {
    const database = new DatabaseSync(path);
    database.exec("CREATE TABLE probe (id integer)");
    database.close();
  };

  const createConversation = async (
    owner: string,
    conversationId = randomUUID(),
  ) => {
    const turnRunId = randomUUID();
    await asApp(
      `INSERT INTO app.agent_runs
       (id, owner_id, run_type, status, idempotency_key, request, finished_at)
       VALUES ($1, $2, 'contextual_ask', 'succeeded', $3, $4::jsonb, now())`,
      { "app.principal_id": owner },
      [turnRunId, owner, randomUUID(), JSON.stringify({ conversationId })],
    );
    await asApp(
      `INSERT INTO app.run_ownership (run_id, owner_id) VALUES ($1, $2)`,
      { "app.principal_id": owner },
      [turnRunId, owner],
    );
    await asApp(
      `INSERT INTO app.tutor_conversations
       (id, owner_id, kind, intent) VALUES ($1, $2, 'global', 'learning')`,
      { "app.principal_id": owner },
      [conversationId, owner],
    );
    await asApp(
      `INSERT INTO app.tutor_messages
       (conversation_id, owner_id, run_id, role, text)
       VALUES ($1, $2, $3, 'question', 'A persisted question')`,
      { "app.principal_id": owner },
      [conversationId, owner, turnRunId],
    );
    return conversationId;
  };

  const seedRetentionRuns = async (
    owner: string,
    rows: {
      id: string;
      status: "running" | "failed" | "succeeded";
      recent?: boolean;
    }[],
  ) => {
    const input = JSON.stringify(rows);
    await asApp(
      `WITH seeded AS (
         INSERT INTO app.agent_runs (id, owner_id, run_type, status, idempotency_key, request, finished_at)
         SELECT id, $1, 'diagnostic', status, gen_random_uuid(), '{}'::jsonb,
                CASE WHEN recent THEN now() ELSE now() - interval '2 hours' END
         FROM jsonb_to_recordset($2::jsonb) AS fixture(id uuid, status text, recent boolean)
         RETURNING id, owner_id, status
       )
       INSERT INTO app.run_ownership (run_id, owner_id, reconciliation_pending, last_proposal_cleanup_scan)
       SELECT id, owner_id, false, CASE WHEN status <> 'failed' THEN now() END FROM seeded`,
      { "app.principal_id": owner },
      [owner, input],
    );
  };

  interface FetchedJob {
    name: string;
    id: string;
    retryCount: number;
    data: { runId?: unknown };
  }

  /** Builds a shape the handler's Job parameter accepts. */
  const pseudoJob = (
    job: FetchedJob,
    retryCount?: number,
  ): Job<{ runId?: unknown }> => ({
    id: job.id,
    name: job.name,
    retryCount: retryCount ?? job.retryCount,
    data: job.data,
    expireInSeconds: MAX_RUN_SECONDS,
    heartbeatSeconds: null,
    signal: new AbortController().signal,
  });

  /**
   * Fetches the next ready job. Jobs left over from an earlier test (its run
   * already terminal) are cancelled and skipped so each test only handles the
   * job it created.
   */
  const fetchOwnJob = async (runId: string): Promise<FetchedJob | null> => {
    const result = await appClient.query<{ name: string }>(
      `SELECT name FROM pgboss.job WHERE name = ANY($1) AND data->>'runId' = $2`,
      [RUN_QUEUES, runId],
    );
    const queue = result.rows[0]?.name;
    if (!queue) return null;
    for (let attempt = 0; attempt < 8; attempt++) {
      const jobs = await bossRuntime.boss.fetch(queue, {
        batchSize: 1,
        includeMetadata: true,
      });
      const job: FetchedJob | undefined = jobs[0] as FetchedJob | undefined;
      if (!job) return null;
      if (String(job.data?.runId) === runId) return job;
      await bossRuntime.boss.cancel(queue, job.id);
    }
    return null;
  };

  /** Fetches, then handles, the current job for `runId`. */
  const handleOwn = async (
    runId: string,
    retryCount?: number,
  ): Promise<void> => {
    const job = await fetchOwnJob(runId);
    expect(job).not.toBeNull();
    await handleDiagnosticJob(
      workerCtx,
      pseudoJob(job!, retryCount),
      new AbortController().signal,
    );
  };

  const setRoute = async (modelId: string) => {
    await asApp(
      `UPDATE app.role_routes SET model_id = $1, updated_at = now()
       WHERE role = 'general_reasoning'`,
      { "app.principal_id": "system", "app.principal_role": "admin" },
      [modelId],
    );
  };

  const setDocumentRoute = async (modelId: string) => {
    await asApp(
      `UPDATE app.role_routes SET model_id = $1, updated_at = now()
       WHERE role = 'document_generation'`,
      { "app.principal_id": "system", "app.principal_role": "admin" },
      [modelId],
    );
  };

  const asAdmin = async (text: string) =>
    asApp(text, {
      "app.principal_id": "system",
      "app.principal_role": "admin",
    });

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
    // ensurePgbossInstall grants the pgboss schema to the verbatim lemma_app
    // role; make sure it exists (grants are database-local, so a real role of
    // that name on the shared cluster is not affected).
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
      const sqlText = substitute(
        readFileSync(join(MIGRATIONS_DIR, file), "utf8"),
      );
      const migrator = new Client({ connectionString: migratorUrl });
      await migrator.connect();
      try {
        await migrator.query(sqlText);
      } finally {
        await migrator.end();
      }
    };
    const applyList = [
      "0001_platform.sql",
      "0002_auth.sql",
      "0003_account_lifecycle.sql",
      "0004_lifecycle.sql",
      "0005_provider_keyless.sql",
      "0006_reconcile_pending.sql",
      "0007_documents.sql",
      "0008_ask.sql",
      "0009_tutor_conversations.sql",
      "0010_ink_annotations.sql",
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
      "0022_tutor_conversation_retention.sql",
    ];
    for (const file of applyList) {
      await apply(file);
      // Check idempotency before later migrations extend these constraints.
      if (
        [
          "0004_lifecycle.sql",
          "0006_reconcile_pending.sql",
          "0007_documents.sql",
        ].includes(file)
      ) {
        await apply(file);
      }
    }

    appClient = new Client({ connectionString: appUrl });
    await appClient.connect();
    await appClient.query(`SELECT set_config('app.principal_id', '', true)`);
    appPool = createPool(appUrl, "lemma-test-app");
    const db = createDb(appPool);
    repo = { db, boss: null as never };

    // pg-boss install (owner role) + grants for the random test app role
    // (the runtime role in deployment is lemma_app; here it is randomized).
    const ownerPool = createPool(
      connString(parsed, dbName, roles.pgboss, passwords.pgboss),
      "lemma-test-pgboss-owner",
    );
    try {
      await ensurePgbossInstall(ownerPool);
    } finally {
      await ownerPool.end();
    }
    // Grants are database-local: run them from a superuser session connected
    // to the throwaway database (like the other per-database grants above).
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

    // Local OpenAI-compatible completion stubs (fast + slow, for the race).
    stubFast = await startCompletionStub();
    let resolveFirstRequest: () => void = () => {};
    firstRequestSeen = new Promise<void>((resolve) => {
      resolveFirstRequest = resolve;
    });
    stubDelayed = await startCompletionStub({
      delayMs: 600,
      onRequest: (count) => {
        resolveFirstRequest();
        onDelayedRequest(count);
      },
    });

    // Provider configuration (admin side). The "dead" provider points nowhere
    // (base_url NULL is rejected by the CHECK, so use an unroutable address).
    const seed = async (
      name: string,
      baseUrl: string,
    ): Promise<{ providerId: string; modelId: string }> => {
      const providerId = randomUUID();
      await asAdmin(
        `INSERT INTO app.provider_connections
         (id, name, protocol, provider_id, base_url, allow_private_network, timeout_ms, enabled)
         VALUES ('${providerId}', '${name}', 'openai_compatible', NULL, '${baseUrl}',
                 true, 5000, true)`,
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
      await asApp(
        `INSERT INTO app.encrypted_secrets
         (provider_connection_id, kind, key_identifier, payload)
         VALUES ($1, 'api_key', 'test-key', $2)`,
        { "app.principal_id": "system", "app.principal_role": "admin" },
        [providerId, payload],
      );
      return { providerId, modelId };
    };

    const fast = await seed("probe-fast", `${stubFast.url}/v1`);
    const delayed = await seed("probe-delayed", `${stubDelayed.url}/v1`);
    const dead = await seed("probe-dead", "http://127.0.0.1:1/v1");
    seeded = {
      fastModelId: fast.modelId,
      delayedModelId: delayed.modelId,
      deadModelId: dead.modelId,
    };
    await asAdmin(
      `INSERT INTO app.role_routes (role, model_id)
       VALUES ('general_reasoning', '${fast.modelId}')`,
    );
    await asAdmin(
      `INSERT INTO app.role_routes (role, model_id)
       VALUES ('document_generation', '${fast.modelId}')`,
    );

    workerCtx = {
      db,
      boss: bossRuntime.boss,
      envelope,
      maxRunSeconds: MAX_RUN_SECONDS,
      maxActiveRunsPerOwner: 2,
      diagnosticMaxOutputTokens: 128,
      log: (message: string) => console.log(`[test-worker] ${message}`),
      piDurableDir: join(tmpdir(), `lemma-pi-durable-${suffix}`),
    };
  }, 120_000);

  afterAll(async () => {
    try {
      await bossRuntime?.stop();
    } catch {
      /* best effort */
    }
    try {
      await stubFast?.close();
    } catch {
      /* best effort */
    }
    try {
      await stubDelayed?.close();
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
    appPool?.on("error", (error) => {
      if ("code" in error && error.code === "57P01") return;
      throw error;
    });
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

  it("generates, privately stores, publishes once, and rejects revision mutation", async () => {
    const owner = ownerId();
    const otherOwner = ownerId();
    await createUser(owner);
    await createUser(otherOwner);
    const idempotencyKey = randomUUID();
    const { run } = await createDocumentGenerationRun(
      repo,
      principalOf(owner),
      idempotencyKey,
      "Explain energy conservation",
      MAX_RUN_SECONDS,
      2,
    );
    const replay = await createDocumentGenerationRun(
      repo,
      principalOf(owner),
      idempotencyKey,
      "Explain energy conservation",
      MAX_RUN_SECONDS,
      2,
    );
    expect(replay.created).toBe(false);
    expect(replay.run.id).toBe(run.id);
    const job = await fetchOwnJob(run.id);
    expect(job).not.toBeNull();
    await handleDiagnosticJob(
      workerCtx,
      pseudoJob(job!),
      new AbortController().signal,
    );
    const completed = await readRun(run.id, owner);
    expect(completed.status).toBe("succeeded");
    expect(completed.output).toBeNull();
    const draftRows = await asApp(
      `SELECT draft_ast FROM app.documents WHERE id = '${run.id}'`,
      { "app.principal_id": owner },
    );
    expect(draftRows).toHaveLength(1);
    const draft = draftRows[0] as { draft_ast: { blocks: { id: string }[] } };
    expect(new Set(draft.draft_ast.blocks.map((block) => block.id)).size).toBe(
      6,
    );
    const hiddenFromOther = await asApp(
      `SELECT id FROM app.documents WHERE id = '${run.id}'`,
      { "app.principal_id": otherOwner },
    );
    expect(hiddenFromOther).toEqual([]);
    const published = await publishDocument(repo, principalOf(owner), run.id);
    expect(published.kind).toBe("published");
    if (published.kind !== "published")
      throw new Error("Document was not published.");
    const retried = await publishDocument(repo, principalOf(owner), run.id);
    expect(retried.kind).toBe("published");
    if (retried.kind !== "published")
      throw new Error("Publication retry failed.");
    expect(retried.document.revisionId).toBe(published.document.revisionId);
    await expect(
      asApp(
        `UPDATE app.document_revisions SET ast = '{}' WHERE document_id = '${run.id}'`,
        { "app.principal_id": owner },
      ),
    ).rejects.toThrow();
    await handleDiagnosticJob(
      workerCtx,
      pseudoJob(job!),
      new AbortController().signal,
    );
    const revisions = await asApp(
      `SELECT id FROM app.document_revisions WHERE document_id = '${run.id}'`,
      { "app.principal_id": owner },
    );
    expect(revisions).toHaveLength(1);
  });

  it("rejects mismatched idempotency requests but normalizes prompt whitespace", async () => {
    const owner = ownerId();
    await createUser(owner);
    const idempotencyKey = randomUUID();
    const first = await createDocumentGenerationRun(
      repo,
      principalOf(owner),
      idempotencyKey,
      "  Explain energy conservation \n",
      MAX_RUN_SECONDS,
      1,
      1,
      1,
    );
    const replay = await createDocumentGenerationRun(
      repo,
      principalOf(owner),
      idempotencyKey,
      "Explain energy conservation",
      MAX_RUN_SECONDS,
      1,
      1,
      1,
    );
    expect(replay.created).toBe(false);
    expect(replay.run.id).toBe(first.run.id);
    await expect(
      createDocumentGenerationRun(
        repo,
        principalOf(owner),
        idempotencyKey,
        "Explain thermodynamics",
        MAX_RUN_SECONDS,
        1,
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: "IDEMPOTENCY_KEY_REUSED",
    });
    await expect(
      createDiagnosticRun(
        repo,
        principalOf(owner),
        idempotencyKey,
        MAX_RUN_SECONDS,
        1,
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: "IDEMPOTENCY_KEY_REUSED",
    });
    expect(
      (await requestCancelRun(repo, principalOf(owner), first.run.id)).status,
    ).toBe("cancelled");
  });

  it("does not create a draft when cancellation wins during generation", async () => {
    const owner = ownerId();
    await createUser(owner);
    await setDocumentRoute(seeded.delayedModelId);
    const requestCount = stubDelayed.requests() + 1;
    const requestSeen = new Promise<void>((resolve) => {
      onDelayedRequest = (count) => {
        if (count === requestCount) resolve();
      };
    });
    try {
      const { run } = await createDocumentGenerationRun(
        repo,
        principalOf(owner),
        randomUUID(),
        "Explain energy conservation",
        MAX_RUN_SECONDS,
        2,
      );
      const job = await fetchOwnJob(run.id);
      expect(job).not.toBeNull();
      const handling = handleDiagnosticJob(
        workerCtx,
        pseudoJob(job!),
        new AbortController().signal,
      );
      await requestSeen;
      const cancellation = await requestCancelRun(
        repo,
        principalOf(owner),
        run.id,
      );
      expect(["cancelled", "cancellation_requested"]).toContain(
        cancellation.status,
      );
      await handling;
      expect((await readRun(run.id, owner)).status).toBe("cancelled");
      const drafts = await asApp(
        `SELECT id FROM app.documents WHERE id = '${run.id}'`,
        { "app.principal_id": owner },
      );
      const revisions = await asApp(
        `SELECT id FROM app.document_revisions WHERE document_id = '${run.id}'`,
        { "app.principal_id": owner },
      );
      expect(drafts).toEqual([]);
      expect(revisions).toEqual([]);
    } finally {
      onDelayedRequest = () => {};
      await setDocumentRoute(seeded.fastModelId);
    }
  });

  it("does not persist a draft from a stale document-generation attempt", async () => {
    const owner = ownerId();
    await createUser(owner);
    await setDocumentRoute(seeded.delayedModelId);
    const requestCount = stubDelayed.requests() + 1;
    const requestSeen = new Promise<void>((resolve) => {
      onDelayedRequest = (count) => {
        if (count === requestCount) resolve();
      };
    });
    try {
      const { run } = await createDocumentGenerationRun(
        repo,
        principalOf(owner),
        randomUUID(),
        "Explain energy conservation",
        MAX_RUN_SECONDS,
        2,
      );
      const job = await fetchOwnJob(run.id);
      expect(job).not.toBeNull();
      const handling = handleDiagnosticJob(
        workerCtx,
        pseudoJob(job!),
        new AbortController().signal,
      );
      await requestSeen;
      await asApp(
        `UPDATE app.agent_runs SET attempt = attempt + 1 WHERE id = '${run.id}'`,
        { "app.principal_id": owner },
      );
      await handling;
      expect((await readRun(run.id, owner)).status).toBe("running");
      const drafts = await asApp(
        `SELECT id FROM app.documents WHERE id = '${run.id}'`,
        { "app.principal_id": owner },
      );
      const revisions = await asApp(
        `SELECT id FROM app.document_revisions WHERE document_id = '${run.id}'`,
        { "app.principal_id": owner },
      );
      expect(drafts).toEqual([]);
      expect(revisions).toEqual([]);
      await asApp(
        `UPDATE app.agent_runs
         SET status = 'failed', error_code = 'STALE_TEST_ATTEMPT', finished_at = now()
         WHERE id = '${run.id}'`,
        { "app.principal_id": owner },
      );
    } finally {
      onDelayedRequest = () => {};
      await setDocumentRoute(seeded.fastModelId);
    }
  });

  it("lets a fenced success beat concurrent cancellation before draft insertion", async () => {
    const owner = ownerId();
    await createUser(owner);
    await setDocumentRoute(seeded.fastModelId);
    const { run } = await createDocumentGenerationRun(
      repo,
      principalOf(owner),
      randomUUID(),
      "Explain energy conservation",
      MAX_RUN_SECONDS,
      2,
    );
    const job = await fetchOwnJob(run.id);
    expect(job).not.toBeNull();
    const adminUrl = new URL(superUrl!);
    adminUrl.pathname = `/${dbName}`;
    const gateClient = new Client({ connectionString: adminUrl.toString() });
    const gateKey = "718294031";
    let lockHeld = false;
    let triggerInstalled = false;
    let handling: Promise<void> | undefined;
    let cancellation: Promise<{ status: string }> | undefined;
    await gateClient.connect();
    try {
      // Pause insertion so cancellation races the fenced success transaction.
      await gateClient.query(`
        CREATE FUNCTION public.lemma_document_insert_gate()
        RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          PERFORM pg_advisory_xact_lock(${gateKey}::bigint);
          RETURN NEW;
        END;
        $$;
      `);
      await gateClient.query(`
        CREATE TRIGGER lemma_document_insert_gate
        BEFORE INSERT ON app.documents
        FOR EACH ROW EXECUTE FUNCTION public.lemma_document_insert_gate()
      `);
      triggerInstalled = true;
      await gateClient.query("SELECT pg_advisory_lock($1::bigint)", [gateKey]);
      lockHeld = true;

      handling = handleDiagnosticJob(
        workerCtx,
        pseudoJob(job!),
        new AbortController().signal,
      );
      let draftInsertWaiting = false;
      for (let attempt = 0; attempt < 300; attempt++) {
        const waiting = await gateClient.query(
          `SELECT 1 FROM pg_stat_activity
           WHERE datname = $1 AND pid <> pg_backend_pid()
             AND application_name = 'lemma-test-app'
             AND wait_event_type = 'Lock' AND wait_event = 'advisory'`,
          [dbName],
        );
        if (waiting.rows.length > 0) {
          draftInsertWaiting = true;
          break;
        }
      }
      expect(draftInsertWaiting).toBe(true);

      cancellation = requestCancelRun(repo, principalOf(owner), run.id);
      let cancellationWonBeforeRelease = false;
      let cancellationBlockedBySuccess = false;
      for (let attempt = 0; attempt < 300; attempt++) {
        if ((await readRun(run.id, owner)).status !== "running") {
          cancellationWonBeforeRelease = true;
          break;
        }
        const waiting = await gateClient.query(
          `SELECT 1 FROM pg_stat_activity
           WHERE datname = $1 AND pid <> pg_backend_pid()
             AND application_name = 'lemma-test-app'
             AND wait_event_type = 'Lock' AND wait_event <> 'advisory'`,
          [dbName],
        );
        if (waiting.rows.length > 0) {
          cancellationBlockedBySuccess = true;
          break;
        }
      }
      expect(cancellationWonBeforeRelease || cancellationBlockedBySuccess).toBe(
        true,
      );

      await gateClient.query("SELECT pg_advisory_unlock($1::bigint)", [
        gateKey,
      ]);
      lockHeld = false;
      if (!handling || !cancellation)
        throw new Error("Race worker did not start.");
      await handling;
      const cancellationResult = await cancellation;
      const after = await readRun(run.id, owner);
      const drafts = await asApp(
        `SELECT id FROM app.documents WHERE id = '${run.id}'`,
        { "app.principal_id": owner },
      );
      const revisions = await asApp(
        `SELECT id FROM app.document_revisions WHERE document_id = '${run.id}'`,
        { "app.principal_id": owner },
      );
      if (cancellationWonBeforeRelease) {
        expect(after.status).toBe("cancelled");
        expect(drafts).toEqual([]);
        expect(revisions).toEqual([]);
      } else {
        expect(cancellationResult.status).toBe("succeeded");
        expect(after.status).toBe("succeeded");
        expect(drafts).toHaveLength(1);
        expect(revisions).toEqual([]);
      }
    } finally {
      if (lockHeld) {
        await gateClient
          .query("SELECT pg_advisory_unlock($1::bigint)", [gateKey])
          .catch(() => undefined);
      }
      if (triggerInstalled) {
        await gateClient
          .query(
            "DROP TRIGGER IF EXISTS lemma_document_insert_gate ON app.documents",
          )
          .catch(() => undefined);
      }
      await gateClient
        .query("DROP FUNCTION IF EXISTS public.lemma_document_insert_gate()")
        .catch(() => undefined);
      await handling?.catch(() => undefined);
      await cancellation?.catch(() => undefined);
      await gateClient.end();
    }
  }, 30_000);
  it("fails malformed document output explicitly without creating a draft", async () => {
    const owner = ownerId();
    await createUser(owner);
    const { run } = await createDocumentGenerationRun(
      repo,
      principalOf(owner),
      randomUUID(),
      "INVALID_TEST",
      MAX_RUN_SECONDS,
      2,
    );
    const job = await fetchOwnJob(run.id);
    expect(job).not.toBeNull();
    await handleDiagnosticJob(
      workerCtx,
      pseudoJob(job!),
      new AbortController().signal,
    );
    const result = await readRun(run.id, owner);
    expect(result.status).toBe("failed");
    expect(result.errorCode).toBe("INVALID_OUTPUT");
    const drafts = await asApp(
      `SELECT id FROM app.documents WHERE id = '${run.id}'`,
      { "app.principal_id": owner },
    );
    expect(drafts).toEqual([]);
  });

  it("makes draft discard terminal and idempotent", async () => {
    const owner = ownerId();
    await createUser(owner);
    const { run } = await createDocumentGenerationRun(
      repo,
      principalOf(owner),
      randomUUID(),
      "Explain energy transfer",
      MAX_RUN_SECONDS,
      2,
    );
    const job = await fetchOwnJob(run.id);
    expect(job).not.toBeNull();
    await handleDiagnosticJob(
      workerCtx,
      pseudoJob(job!),
      new AbortController().signal,
    );
    expect(await discardDocument(repo, principalOf(owner), run.id)).toEqual({
      kind: "discarded",
    });
    expect(await discardDocument(repo, principalOf(owner), run.id)).toEqual({
      kind: "discarded",
    });
    expect(await publishDocument(repo, principalOf(owner), run.id)).toEqual({
      kind: "conflict",
    });
  });
  it("enforces owner, global-queue, and per-owner submission budgets", async () => {
    const owner = ownerId();
    await createUser(owner);
    const keyA = randomUUID();
    const keyB = randomUUID();
    const first = await createDiagnosticRun(
      repo,
      principalOf(owner),
      keyA,
      MAX_RUN_SECONDS,
      2,
    );
    const second = await createDiagnosticRun(
      repo,
      principalOf(owner),
      keyB,
      MAX_RUN_SECONDS,
      2,
    );
    expect(first.created).toBe(true);
    expect(second.created).toBe(true);
    // Third active run for the same owner is refused.
    await expect(
      createDiagnosticRun(
        repo,
        principalOf(owner),
        randomUUID(),
        MAX_RUN_SECONDS,
        2,
      ),
    ).rejects.toMatchObject({ code: "RUN_BUDGET_EXCEEDED" });
    // A replay of an existing key is idempotent and not budgeted.
    const replay = await createDiagnosticRun(
      repo,
      principalOf(owner),
      keyB,
      MAX_RUN_SECONDS,
      2,
    );
    expect(replay.created).toBe(false);
    expect(replay.run.id).toBe(second.run.id);
    // Settle both so no ready job leaks into later tests.
    expect(
      (await requestCancelRun(repo, principalOf(owner), first.run.id)).status,
    ).toBe("cancelled");
    expect(
      (await requestCancelRun(repo, principalOf(owner), second.run.id)).status,
    ).toBe("cancelled");
    const globalOwners = [ownerId(), ownerId()];
    await Promise.all(globalOwners.map(createUser));
    const queued = await appClient.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pgboss.job
       WHERE name = ANY($1) AND state IN ('created', 'retry', 'active')`,
      [RUN_QUEUES],
    );
    const oneMoreThanBaseline = queued.rows[0]!.n + 1;
    const globalRequests = globalOwners.map((owner) => ({
      owner,
      key: randomUUID(),
    }));
    const globalResults = await Promise.allSettled(
      globalRequests.map(({ owner, key }) =>
        createDiagnosticRun(
          repo,
          principalOf(owner),
          key,
          MAX_RUN_SECONDS,
          2,
          oneMoreThanBaseline,
          10,
        ),
      ),
    );
    const admitted = globalResults.flatMap((result, index) =>
      result.status === "fulfilled" ? [{ result, index }] : [],
    );
    expect(admitted).toHaveLength(1);
    const globalFailure = globalResults.find(
      (result) => result.status === "rejected",
    );
    expect(globalFailure).toMatchObject({
      reason: { code: "GLOBAL_QUEUE_FULL" },
    });
    const winner = admitted[0];
    if (!winner) throw new Error("Expected one globally admitted run.");
    const winnerRequest = globalRequests[winner.index]!;
    const replayAtCapacity = await createDiagnosticRun(
      repo,
      principalOf(winnerRequest.owner),
      winnerRequest.key,
      MAX_RUN_SECONDS,
      2,
      1,
      10,
    );
    expect(replayAtCapacity.created).toBe(false);
    expect(replayAtCapacity.run.id).toBe(winner.result.value.run.id);
    for (const { result, index } of admitted) {
      expect(
        (
          await requestCancelRun(
            repo,
            principalOf(globalRequests[index]!.owner),
            result.value.run.id,
          )
        ).status,
      ).toBe("cancelled");
    }

    const rateOwner = ownerId();
    await createUser(rateOwner);
    const rateKeys = [randomUUID(), randomUUID()];
    const rateRuns = [];
    for (const key of rateKeys) {
      rateRuns.push(
        await createDiagnosticRun(
          repo,
          principalOf(rateOwner),
          key,
          MAX_RUN_SECONDS,
          10,
          100,
          2,
        ),
      );
    }
    await expect(
      createDiagnosticRun(
        repo,
        principalOf(rateOwner),
        randomUUID(),
        MAX_RUN_SECONDS,
        10,
        100,
        2,
      ),
    ).rejects.toMatchObject({ code: "RUN_RATE_LIMITED" });
    const rateReplay = await createDiagnosticRun(
      repo,
      principalOf(rateOwner),
      rateKeys[0]!,
      MAX_RUN_SECONDS,
      10,
      100,
      2,
    );
    expect(rateReplay.created).toBe(false);
    for (const { run } of rateRuns) {
      expect(
        (await requestCancelRun(repo, principalOf(rateOwner), run.id)).status,
      ).toBe("cancelled");
    }
  });

  it("rejects a banned owner (races admin disable)", async () => {
    const owner = ownerId();
    await createUser(owner);
    await banUser(owner);
    await expect(
      createDiagnosticRun(
        repo,
        principalOf(owner),
        randomUUID(),
        MAX_RUN_SECONDS,
        2,
      ),
    ).rejects.toMatchObject({ code: "OWNER_DISABLED" });
    const rows = await asApp(`SELECT count(*)::int AS n FROM app.agent_runs`, {
      "app.principal_id": owner,
    });
    expect((rows[0] as { n: number }).n).toBe(0);
  });

  it("persists the deadline and honours it at claim", async () => {
    const owner = ownerId();
    await createUser(owner);
    const { run } = await createDiagnosticRun(
      repo,
      principalOf(owner),
      randomUUID(),
      MAX_RUN_SECONDS,
      2,
    );
    const row = await readRun(run.id, owner);
    expect(row.deadlineAt).toBeTruthy();
    // Move the persisted deadline into the past (deterministic: no wall-clock
    // sleep — the deadline is a DB-side timestamp the claim compares against).
    await asApp(
      `UPDATE app.agent_runs SET deadline_at = now() - interval '1 second'
       WHERE id = '${run.id}'`,
      { "app.principal_id": owner },
    );
    await handleOwn(run.id);
    const after = await readRun(run.id, owner);
    expect(after.status).toBe("failed");
    expect(after.errorCode).toBe("RUN_TIMEOUT");
    expect(after.startedAt).toBeNull(); // never claimed
  });

  it("refuses to claim when the per-owner budget is exhausted", async () => {
    const owner = ownerId();
    await createUser(owner);
    await createDiagnosticRun(
      repo,
      principalOf(owner),
      randomUUID(),
      MAX_RUN_SECONDS,
      5,
    );
    await createDiagnosticRun(
      repo,
      principalOf(owner),
      randomUUID(),
      MAX_RUN_SECONDS,
      5,
    );
    // Claim with a shrunken budget (config change): the first fetched run sees
    // the other queued run and fails; the surviving job leaks into no later
    // test because fetchOwnJob settles foreign jobs.
    const tightCtx = { ...workerCtx, maxActiveRunsPerOwner: 1 };
    const runs = await asApp(
      `SELECT id FROM app.agent_runs ORDER BY created_at`,
      { "app.principal_id": owner },
    );
    const firstRunId = String((runs[0] as { id: string }).id);
    const jobA = await fetchOwnJob(firstRunId);
    expect(jobA).not.toBeNull();
    await handleDiagnosticJob(
      tightCtx,
      pseudoJob(jobA!),
      new AbortController().signal,
    );
    const all = await asApp(
      `SELECT status, error_code FROM app.agent_runs ORDER BY created_at`,
      { "app.principal_id": owner },
    );
    const failed = all.find(
      (r) => (r as { error_code: string }).error_code === "RUN_BUDGET_EXCEEDED",
    );
    expect(failed).toBeTruthy();
    expect((failed as { status: string }).status).toBe("failed");
  });

  it("cancels a run whose cancellation was requested before claim", async () => {
    const owner = ownerId();
    await createUser(owner);
    const { run } = await createDiagnosticRun(
      repo,
      principalOf(owner),
      randomUUID(),
      MAX_RUN_SECONDS,
      2,
    );
    await asApp(
      `UPDATE app.agent_runs SET status = 'cancellation_requested', cancel_requested_at = now()
       WHERE id = '${run.id}'`,
      { "app.principal_id": owner },
    );
    await handleOwn(run.id);
    const after = await readRun(run.id, owner);
    expect(after.status).toBe("cancelled");
  });

  it("cancels a queued run transactionally (job and run settle together)", async () => {
    const owner = ownerId();
    await createUser(owner);
    const { run } = await createDiagnosticRun(
      repo,
      principalOf(owner),
      randomUUID(),
      MAX_RUN_SECONDS,
      2,
    );
    const taskId = await insertStagedProposal(owner, run.id);
    await bossRuntime.boss.createQueue("diagnostic-dlq");
    await bossRuntime.boss.createQueue(LEGACY_RUN_QUEUE, {
      retryLimit: 2,
      retryBackoff: true,
      retryDelay: 5,
      deadLetter: "diagnostic-dlq",
    });
    await bossRuntime.boss.send(BACKGROUND_QUEUE, { runId: run.id });
    await bossRuntime.boss.send(LEGACY_RUN_QUEUE, { runId: run.id });
    const officialJob = await jobIdForRun(run.id);
    await appClient.query(
      `UPDATE pgboss.job SET data = '{}'::jsonb WHERE id = $1`,
      [officialJob],
    );

    const cancelled = await requestCancelRun(repo, principalOf(owner), run.id);
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.jobId).toBeTruthy();
    const jobs = await appClient.query<{ name: string; state: string }>(
      `SELECT name, state::text AS state FROM pgboss.job
       WHERE name = ANY($1) AND (data->>'runId' = $2 OR id = $3)`,
      [
        [INTERACTIVE_QUEUE, BACKGROUND_QUEUE, LEGACY_RUN_QUEUE],
        run.id,
        officialJob,
      ],
    );
    expect(jobs.rows).toHaveLength(3);
    expect(jobs.rows.every((job) => job.state === "cancelled")).toBe(true);
    const proposal = await asApp(
      `SELECT status, outcome FROM app.workspace_mutation_proposals
       WHERE run_id = $1 AND task_id = $2`,
      { "app.principal_id": owner },
      [run.id, taskId],
    );
    expect(proposal).toEqual([
      {
        status: "rejected",
        outcome: { published: false, reason: "RUN_ABANDONED" },
      },
    ]);
  });

  it("lets a mid-flight admin disable win over success", async () => {
    const owner = ownerId();
    await createUser(owner);
    await setRoute(seeded.delayedModelId);
    const { run } = await createDiagnosticRun(
      repo,
      principalOf(owner),
      randomUUID(),
      MAX_RUN_SECONDS,
      2,
    );
    const job = await fetchOwnJob(run.id);
    expect(job).not.toBeNull();
    const handling = handleDiagnosticJob(
      workerCtx,
      pseudoJob(job!),
      new AbortController().signal,
    );
    // The disable lands while the provider call is still streaming: wait for
    // the stub to have received the request (a real signal), then ban.
    await firstRequestSeen;
    await banUser(owner);
    await handling;
    await setRoute(seeded.fastModelId);
    const after = await readRun(run.id, owner);
    expect(after.status).toBe("cancelled");
    expect(after.output).toBeNull();
  });

  it("persists output and usage atomically and settles the job on success", async () => {
    const owner = ownerId();
    await createUser(owner);
    const { run } = await createDiagnosticRun(
      repo,
      principalOf(owner),
      randomUUID(),
      MAX_RUN_SECONDS,
      2,
    );
    await handleOwn(run.id);
    const after = await readRun(run.id, owner);
    expect(after.status).toBe("succeeded");
    expect(after.errorCode).toBeNull();
    expect(after.startedAt).toBeTruthy();
    expect(after.finishedAt).toBeTruthy();
    expect((after.output as { text: string }).text).toBe("Probe is ready.");
    const durable = new DatabaseSync(
      join(workerCtx.piDurableDir, `${run.id}.sqlite`),
      { readOnly: true },
    );
    try {
      const result = durable
        .prepare(
          "SELECT count(*) AS count FROM entries WHERE json_extract(record, '$.kind') = 'pi.tool-result'",
        )
        .get() as { count: number };
      expect(Number(result.count)).toBe(1);
    } finally {
      durable.close();
    }
    const usage = after.usage as {
      inputTokens: number;
      outputTokens: number;
      costUsd: number | null;
    };
    expect(usage.inputTokens).toBe(12);
    expect(usage.outputTokens).toBe(9);
    expect(usage.costUsd).toBeNull();
    expect(await jobState(String(after.jobId))).toBe("completed");
    const events = await asApp(
      `SELECT input_tokens, output_tokens FROM app.usage_events WHERE run_id = '${run.id}'`,
      { "app.principal_id": owner },
    );
    expect(events.length).toBe(1);
    expect((events[0] as { input_tokens: number }).input_tokens).toBe(12);
    expect((events[0] as { output_tokens: number }).output_tokens).toBe(9);
  });

  it("resumes a committed Pi tool result after process termination", async () => {
    const owner = ownerId();
    await createUser(owner);
    await setRoute(seeded.delayedModelId);
    const { run } = await createDiagnosticRun(
      repo,
      principalOf(owner),
      randomUUID(),
      MAX_RUN_SECONDS,
      2,
    );
    const job = await fetchOwnJob(run.id);
    expect(job).not.toBeNull();
    const databasePath = join(workerCtx.piDurableDir, `${run.id}.sqlite`);
    const ref = {
      protocol: "openai_compatible",
      providerName: "probe-delayed",
      modelId: "probe-model",
      baseUrl: `${stubDelayed.url}/v1`,
      allowPrivateNetwork: true,
      apiKey: "test-api-key",
      timeoutMs: 5000,
      maxOutputTokens: 128,
    };
    const script = `
      import { runDurableDiagnostic } from "./src/llm/pi-durable.ts";
      await runDurableDiagnostic(
        JSON.parse(process.env.LEMMA_DURABLE_REF),
        process.env.LEMMA_RUN_ID,
        process.env.LEMMA_DURABLE_DB,
        new AbortController().signal,
      );
    `;
    const nextRequest = stubDelayed.requests() + 2;
    let resolveCheckpoint: () => void = () => {};
    const toolCheckpointReached = new Promise<void>((resolve) => {
      resolveCheckpoint = resolve;
    });
    onDelayedRequest = (count) => {
      if (count === nextRequest) resolveCheckpoint();
    };
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          LEMMA_DURABLE_REF: JSON.stringify(ref),
          LEMMA_RUN_ID: run.id,
          LEMMA_DURABLE_DB: databasePath,
        },
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    const childExit = new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    await Promise.race([
      toolCheckpointReached,
      childExit.then(({ code, signal }) => {
        throw new Error(
          `Durable child exited before checkpoint: ${code}/${signal} ${stderr}`,
        );
      }),
    ]);
    expect(child.kill()).toBe(true);
    const killed = await childExit;
    expect(killed.signal).toBe("SIGTERM");
    const durable = new DatabaseSync(databasePath, { readOnly: true });
    try {
      const result = durable
        .prepare(
          "SELECT count(*) AS count FROM entries WHERE json_extract(record, '$.kind') = 'pi.tool-result'",
        )
        .get() as { count: number };
      expect(Number(result.count)).toBe(1);
    } finally {
      durable.close();
    }
    onDelayedRequest = () => {};
    await bossRuntime.boss.fail(INTERACTIVE_QUEUE, {
      id: job!.id,
      retryCount: job!.retryCount,
    });
    await bossRuntime.boss.retry(INTERACTIVE_QUEUE, job!.id);
    let resumedJob: FetchedJob | null = null;
    for (let attempt = 0; attempt < 100 && !resumedJob; attempt++) {
      resumedJob = await fetchOwnJob(run.id);
      if (!resumedJob) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(resumedJob).not.toBeNull();
    await handleDiagnosticJob(
      workerCtx,
      pseudoJob(resumedJob!),
      new AbortController().signal,
    );
    const after = await readRun(run.id, owner);
    expect(after.status).toBe("succeeded");
    const resumed = new DatabaseSync(databasePath, { readOnly: true });
    try {
      const result = resumed
        .prepare(
          "SELECT count(*) AS count FROM entries WHERE json_extract(record, '$.kind') = 'pi.tool-result'",
        )
        .get() as { count: number };
      expect(Number(result.count)).toBe(1);
    } finally {
      resumed.close();
    }
  }, 30_000);

  it("isolates SQLite agent sessions for two learners", async () => {
    const owners = [ownerId(), ownerId()];
    const runs = await Promise.all(
      owners.map(async (owner) => {
        await createUser(owner);
        return createDiagnosticRun(
          repo,
          principalOf(owner),
          randomUUID(),
          MAX_RUN_SECONDS,
          2,
        );
      }),
    );
    for (const { run } of runs) await handleOwn(run.id);
    const requestIds = runs.map(({ run }) => {
      const durable = new DatabaseSync(
        join(workerCtx.piDurableDir, `${run.id}.sqlite`),
        { readOnly: true },
      );
      try {
        return durable
          .prepare("SELECT request_id FROM submissions")
          .all()
          .map((row) => row["request_id"]);
      } finally {
        durable.close();
      }
    });
    expect(requestIds).toEqual([[runs[0]!.run.id], [runs[1]!.run.id]]);
  });

  it("persists only a stable code for provider failures (no raw text)", async () => {
    const owner = ownerId();
    await createUser(owner);
    await setRoute(seeded.deadModelId);
    const { run } = await createDiagnosticRun(
      repo,
      principalOf(owner),
      randomUUID(),
      MAX_RUN_SECONDS,
      2,
    );
    // Final attempt (retryCount == RETRY_LIMIT) so the failure is terminal.
    await handleOwn(run.id, 2);
    await setRoute(seeded.fastModelId);
    const after = await readRun(run.id, owner);
    expect(after.status).toBe("failed");
    expect(after.errorCode).toBe("PROVIDER_ERROR");
    expect(after.output).toBeNull();
    expect(after.usage).toBeNull();
  });

  it("fences finalization by attempt and exact job", async () => {
    const owner = ownerId();
    await createUser(owner);
    const { run } = await createDiagnosticRun(
      repo,
      principalOf(owner),
      randomUUID(),
      MAX_RUN_SECONDS,
      2,
    );
    const row = await readRun(run.id, owner);
    const jobId = String(row.jobId);

    // A foreign job (different id) can never settle this run.
    const foreign = await withPrincipal(
      repo.db,
      principalOf(owner),
      async (tx) =>
        finalizeRun(workerCtx, tx, run.id, "failed", "X", {
          jobId: "00000000-0000-0000-0000-000000000000",
          jobRetryCount: 0,
          requireClaim: false,
        }),
    );
    expect(foreign).toBe(false);
    expect((await readRun(run.id, owner)).status).toBe("queued");

    // A stale attempt (claim lost to a newer one) cannot settle either.
    const stale = await withPrincipal(repo.db, principalOf(owner), async (tx) =>
      finalizeRun(workerCtx, tx, run.id, "failed", "X", {
        jobId,
        jobRetryCount: 1,
        requireClaim: true,
      }),
    );
    expect(stale).toBe(false);
    expect((await readRun(run.id, owner)).status).toBe("queued");

    // The matching attempt settles it.
    const matching = await withPrincipal(
      repo.db,
      principalOf(owner),
      async (tx) =>
        finalizeRun(workerCtx, tx, run.id, "failed", "FENCED_OK", {
          jobId,
          jobRetryCount: 0,
          requireClaim: true,
        }),
    );
    expect(matching).toBe(true);
    const after = await readRun(run.id, owner);
    expect(after.status).toBe("failed");
    expect(after.errorCode).toBe("FENCED_OK");
  });

  it("cancels at claim when the owner was disabled meanwhile", async () => {
    const owner = ownerId();
    await createUser(owner);
    const { run } = await createDiagnosticRun(
      repo,
      principalOf(owner),
      randomUUID(),
      MAX_RUN_SECONDS,
      2,
    );
    // The disable lands after publication but before the worker claims; the
    // claim's locked user-row check must win over execution.
    await banUser(owner);
    await handleOwn(run.id);
    const after = await readRun(run.id, owner);
    expect(after.status).toBe("cancelled");
    expect(after.startedAt).toBeNull();
  });

  it("reconciles a disabled owner's queued work (no legacy pending runs)", async () => {
    const owner = ownerId();
    await createUser(owner);
    const { run } = await createDiagnosticRun(
      repo,
      principalOf(owner),
      randomUUID(),
      MAX_RUN_SECONDS,
      2,
    );
    await banUser(owner);
    const result = await reconcileRuns(workerCtx);
    expect(result.disabled).toBeGreaterThanOrEqual(1);
    const after = await readRun(run.id, owner);
    expect(after.status).toBe("cancelled");
    expect(await jobState(String(after.jobId))).toBe("cancelled");
  });

  it("ignores expired and terminal legacy duplicates while the official job publishes", async () => {
    const owner = ownerId();
    await createUser(owner);
    const { run } = await createDiagnosticRun(
      repo,
      principalOf(owner),
      randomUUID(),
      MAX_RUN_SECONDS,
      2,
    );
    const official = await fetchOwnJob(run.id);
    expect(official).not.toBeNull();
    await bossRuntime.boss.createQueue(LEGACY_RUN_QUEUE);
    const duplicateId = await bossRuntime.boss.send(LEGACY_RUN_QUEUE, {
      runId: run.id,
    });
    const [duplicate] = await bossRuntime.boss.fetch(LEGACY_RUN_QUEUE, {
      includeMetadata: true,
    });
    expect(duplicate?.id).toBe(duplicateId);

    let reachedPublication = () => {};
    let releasePublication = () => {};
    const publishing = new Promise<void>((resolve) => {
      reachedPublication = resolve;
    });
    const finish = new Promise<void>((resolve) => {
      releasePublication = resolve;
    });
    const processing = handleDiagnosticJob(
      {
        ...workerCtx,
        onNativeSubmissionDone: () => {
          reachedPublication();
          return finish;
        },
      },
      pseudoJob(official!),
      new AbortController().signal,
    );
    try {
      await Promise.race([
        publishing,
        processing.then(() => {
          throw new Error("Official job did not reach publication");
        }),
      ]);
      await appClient.query(
        `UPDATE pgboss.job SET started_on = now() - interval '2 hours' WHERE id = $1`,
        [duplicateId],
      );
      await reconcileRuns(workerCtx);
      expect(await readRun(run.id, owner)).toMatchObject({
        status: "running",
        errorCode: null,
      });

      await bossRuntime.boss.complete(LEGACY_RUN_QUEUE, duplicateId!, null);
      await reconcileRuns(workerCtx);
      expect(await readRun(run.id, owner)).toMatchObject({
        status: "running",
        errorCode: null,
      });
    } finally {
      releasePublication();
      await processing;
    }
    expect(await readRun(run.id, owner)).toMatchObject({
      status: "succeeded",
      output: { text: expect.any(String) },
    });
    expect(await jobState(official!.id)).toBe("completed");
  });

  it("reconciles expired active jobs to RUN_TIMEOUT", async () => {
    const owner = ownerId();
    await createUser(owner);
    const { run } = await createDiagnosticRun(
      repo,
      principalOf(owner),
      randomUUID(),
      MAX_RUN_SECONDS,
      2,
    );
    const job = await fetchOwnJob(run.id);
    expect(job).not.toBeNull();
    // Simulate a worker that died mid-attempt: rewind started_on past expiry.
    await appClient.query(
      `UPDATE pgboss.job SET started_on = now() - interval '2 hours' WHERE id = $1`,
      [job!.id],
    );
    const result = await reconcileRuns(workerCtx);
    expect(result.expired).toBeGreaterThanOrEqual(1);
    const after = await readRun(run.id, owner);
    expect(after.status).toBe("failed");
    expect(after.errorCode).toBe("RUN_TIMEOUT");
  });

  it("reconciles terminal jobs whose run never settled", async () => {
    const owner = ownerId();
    await createUser(owner);
    // Cancelled job with an unsettled run.
    const first = await createDiagnosticRun(
      repo,
      principalOf(owner),
      randomUUID(),
      MAX_RUN_SECONDS,
      2,
    );
    const jobA = await fetchOwnJob(first.run.id);
    expect(jobA).not.toBeNull();
    await bossRuntime.boss.cancel(INTERACTIVE_QUEUE, jobA!.id);
    // Completed job with an unsettled run.
    const second = await createDiagnosticRun(
      repo,
      principalOf(owner),
      randomUUID(),
      MAX_RUN_SECONDS,
      2,
    );
    const jobB = await fetchOwnJob(second.run.id);
    expect(jobB).not.toBeNull();
    await bossRuntime.boss.complete(INTERACTIVE_QUEUE, jobB!.id, null);
    const result = await reconcileRuns(workerCtx);
    expect(result.terminal).toBeGreaterThanOrEqual(2);
    const afterA = await readRun(first.run.id, owner);
    expect(afterA.status).toBe("cancelled");
    const afterB = await readRun(second.run.id, owner);
    expect(afterB.status).toBe("failed");
    expect(afterB.errorCode).toBe("RUN_UNSETTLED");
  });
  it("advances terminal reconciliation past over 25 already-settled jobs", async () => {
    const staleCount = 26;
    const owners = Array.from({ length: staleCount }, ownerId);
    await Promise.all(owners.map(createUser));
    const settledRuns = await Promise.all(
      owners.map((owner) =>
        createDiagnosticRun(
          repo,
          principalOf(owner),
          randomUUID(),
          MAX_RUN_SECONDS,
          2,
        ),
      ),
    );
    const runIds = settledRuns.map(({ run }) => run.id);
    const jobIds = await Promise.all(runIds.map(jobIdForRun));
    await asApp(
      `UPDATE app.agent_runs
       SET status = 'succeeded', finished_at = now()
       WHERE id = ANY($1::uuid[])`,
      { "app.principal_id": "system", "app.principal_role": "admin" },
      [runIds],
    );
    await appClient.query(
      `UPDATE app.run_ownership
       SET reconciliation_pending = true WHERE run_id = ANY($1::uuid[])`,
      [runIds],
    );
    await appClient.query(
      `UPDATE pgboss.job
       SET state = 'completed', completed_on = now() - interval '1 minute'
       WHERE id = ANY($1::uuid[])`,
      [jobIds],
    );

    const owner = ownerId();
    await createUser(owner);
    const { run } = await createDiagnosticRun(
      repo,
      principalOf(owner),
      randomUUID(),
      MAX_RUN_SECONDS,
      2,
    );
    const unresolvedJob = await fetchOwnJob(run.id);
    expect(unresolvedJob).not.toBeNull();
    await bossRuntime.boss.complete(INTERACTIVE_QUEUE, unresolvedJob!.id, null);

    const first = await reconcileRuns(workerCtx);
    expect(first.terminal).toBe(25);
    expect((await readRun(run.id, owner)).status).toBe("queued");

    await reconcileRuns(workerCtx);
    const after = await readRun(run.id, owner);
    expect(after.status).toBe("failed");
    expect(after.errorCode).toBe("RUN_UNSETTLED");
  });

  it("advances disabled-owner reconciliation past over 25 settled runs", async () => {
    const owners = Array.from({ length: 26 }, ownerId);
    await Promise.all(owners.map(createUser));
    const settledRuns = await Promise.all(
      owners.map((owner) =>
        createDiagnosticRun(
          repo,
          principalOf(owner),
          randomUUID(),
          MAX_RUN_SECONDS,
          2,
        ),
      ),
    );
    const runIds = settledRuns.map(({ run }) => run.id);
    const jobIds = await Promise.all(runIds.map(jobIdForRun));
    await asApp(
      `UPDATE app.agent_runs
       SET status = 'succeeded', finished_at = now()
       WHERE id = ANY($1::uuid[])`,
      { "app.principal_id": "system", "app.principal_role": "admin" },
      [runIds],
    );
    await appClient.query(
      `UPDATE app.run_ownership
       SET reconciliation_pending = true WHERE run_id = ANY($1::uuid[])`,
      [runIds],
    );
    await appClient.query(
      `UPDATE pgboss.job
       SET state = 'completed', created_on = now() - interval '1 minute'
       WHERE id = ANY($1::uuid[])`,
      [jobIds],
    );
    await Promise.all(owners.map(banUser));

    const owner = ownerId();
    await createUser(owner);
    const { run } = await createDiagnosticRun(
      repo,
      principalOf(owner),
      randomUUID(),
      MAX_RUN_SECONDS,
      2,
    );
    const jobId = await jobIdForRun(run.id);
    await appClient.query(
      `UPDATE pgboss.job SET created_on = now() + interval '1 minute'
       WHERE id = $1`,
      [jobId],
    );
    await banUser(owner);

    const first = await reconcileRuns(workerCtx);
    expect(first.disabled).toBe(25);
    expect((await readRun(run.id, owner)).status).toBe("queued");

    await reconcileRuns(workerCtx);
    const after = await readRun(run.id, owner);
    expect(after.status).toBe("cancelled");
    expect(await jobState(String(after.jobId))).toBe("cancelled");
  });

  it("settles abandoned staged receipts in bounded batches but preserves pending ones", async () => {
    const owner = ownerId();
    await createUser(owner);
    const history = Array.from({ length: 26 }, () => randomUUID());
    const pending = randomUUID();
    const succeeded = randomUUID();
    await appClient.query(
      `UPDATE app.run_ownership SET last_proposal_cleanup_scan = now()`,
    );
    await seedRetentionRuns(owner, [
      ...history.map((id) => ({ id, status: "failed" as const })),
      { id: pending, status: "running" },
      { id: succeeded, status: "succeeded" },
    ]);
    const gucs = { "app.principal_id": owner };
    await asApp(
      `INSERT INTO app.workspace_mutation_proposals
        (owner_id, run_id, task_id, proposal_id, content_sha256, status, plan, receipt)
       SELECT $1, id, id::text, id::text, repeat('a', 64), 'staged', '{}', '{}'
       FROM unnest($2::uuid[]) AS fixture(id)`,
      gucs,
      [owner, [...history, pending, succeeded]],
    );

    expect((await reconcileRuns(workerCtx)).abandonedProposalsSettled).toBe(25);
    expect((await reconcileRuns(workerCtx)).abandonedProposalsSettled).toBe(1);
    const receipts = await asApp(
      `SELECT run_id, status, outcome FROM app.workspace_mutation_proposals`,
      gucs,
    );
    expect(receipts).toHaveLength(28);
    expect(receipts).toEqual(
      expect.arrayContaining([
        ...history.map((run_id) => ({
          run_id,
          status: "rejected",
          outcome: { published: false, reason: "RUN_ABANDONED" },
        })),
        { run_id: pending, status: "staged", outcome: null },
        { run_id: succeeded, status: "staged", outcome: null },
      ]),
    );
  });

  it("advances SQLite cleanup past bad candidates and over 25 files", async () => {
    const directory = join(tmpdir(), `lemma-retention-${randomUUID()}`);
    await mkdir(directory, { recursive: true });
    try {
      const owner = ownerId();
      await createUser(owner);
      const eligible = Array.from({ length: 26 }, () => randomUUID());
      const running = randomUUID();
      const recent = randomUUID();
      await seedRetentionRuns(owner, [
        ...eligible.map((id) => ({ id, status: "succeeded" as const })),
        { id: running, status: "running" },
        { id: recent, status: "succeeded", recent: true },
      ]);
      for (const id of [...eligible, running, recent]) {
        createPersistedSqlite(join(directory, `${id}.sqlite`));
      }

      const scan: NonNullable<Parameters<typeof reconcileRuns>[1]> = {};
      const retention = {
        ...workerCtx,
        sqliteRetention: { directory, hours: 1 },
      };
      let removed = 0;
      for (let pass = 0; pass < 6 && removed < eligible.length; pass++) {
        const result = await reconcileRuns(retention, scan);
        expect(result.sqlitePurged).toBeLessThanOrEqual(25);
        removed += result.sqlitePurged;
        expect(result.sqliteFailed).toBe(0);
      }
      expect(removed).toBe(26);
      expect((await readdir(directory)).sort()).toEqual(
        [`${recent}.sqlite`, `${running}.sqlite`].sort(),
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }

    const errorDirectory = join(
      tmpdir(),
      `lemma-retention-error-${randomUUID()}`,
    );
    await mkdir(errorDirectory, { recursive: true });
    try {
      const makeOldRun = async (owner: string) => {
        await createUser(owner);
        const { run } = await createDiagnosticRun(
          repo,
          principalOf(owner),
          randomUUID(),
          MAX_RUN_SECONDS,
          2,
        );
        const jobId = await jobIdForRun(run.id);
        await asApp(
          `UPDATE app.agent_runs
           SET status = 'succeeded', finished_at = now() - interval '2 hours'
           WHERE id = $1`,
          { "app.principal_id": owner },
          [run.id],
        );
        await asApp(
          `UPDATE app.run_ownership SET reconciliation_pending = false
           WHERE run_id = $1`,
          { "app.principal_id": owner },
          [run.id],
        );
        await appClient.query(
          `UPDATE pgboss.job SET state = 'completed', completed_on = now()
           WHERE id = $1`,
          [jobId],
        );
        return run.id;
      };
      const badId = await makeOldRun(ownerId());
      const goodId = await makeOldRun(ownerId());
      const badPath = join(errorDirectory, `${badId}.sqlite`);
      await mkdir(badPath);
      await writeFile(join(badPath, "keep"), "x");
      const goodPath = join(errorDirectory, `${goodId}.sqlite`);
      createPersistedSqlite(goodPath);

      const logs: string[] = [];
      const result = await reconcileRuns(
        {
          ...workerCtx,
          sqliteRetention: { directory: errorDirectory, hours: 1 },
          log: (message) => logs.push(message),
        },
        {},
      );
      expect(result.sqliteFailed).toBe(1);
      expect(result.sqlitePurged).toBe(1);
      expect(
        logs.some((line) =>
          line.startsWith("reconcile sqlite cleanup failed ("),
        ),
      ).toBe(true);
      expect(existsSync(badPath)).toBe(true);
      expect(existsSync(goodPath)).toBe(false);
    } finally {
      await rm(errorDirectory, { recursive: true, force: true });
    }
  });

  it("purges archived conversation files only after associated work settles", async () => {
    const directory = join(
      tmpdir(),
      `lemma-conversation-retention-${randomUUID()}`,
    );
    await mkdir(directory, { recursive: true });
    try {
      const owner = ownerId();
      await createUser(owner);
      const conversationId = await createConversation(owner);
      await asApp(
        `UPDATE app.tutor_conversations
         SET archived_at = now() - interval '2 hours' WHERE id = $1`,
        { "app.principal_id": owner },
        [conversationId],
      );
      const path = join(directory, `${conversationId.toUpperCase()}.sqlite`);
      createPersistedSqlite(path);
      await writeFile(`${path}-wal`, "wal");
      await writeFile(`${path}-shm`, "shm");

      const live = await createDiagnosticRun(
        repo,
        principalOf(owner),
        randomUUID(),
        MAX_RUN_SECONDS,
        2,
      );
      await asApp(
        `UPDATE app.agent_runs SET request = $2::jsonb,
           status = 'failed', finished_at = now() - interval '2 hours'
         WHERE id = $1`,
        { "app.principal_id": owner },
        [
          live.run.id,
          JSON.stringify({ conversationId: conversationId.toUpperCase() }),
        ],
      );
      const jobId = await jobIdForRun(live.run.id);
      await appClient.query(
        `UPDATE pgboss.job SET state = 'retry' WHERE id = $1`,
        [jobId],
      );
      const scan: NonNullable<Parameters<typeof reconcileRuns>[1]> = {};
      const retention = {
        ...workerCtx,
        sqliteRetention: { directory, hours: 1 },
      };
      const whileRetrying = await reconcileRuns(retention, scan);
      expect(whileRetrying.sqlitePurged).toBe(0);
      expect(existsSync(path)).toBe(true);

      await appClient.query(
        `UPDATE pgboss.job SET state = 'cancelled', completed_on = now()
         WHERE id = $1`,
        [jobId],
      );
      const afterSettle = await reconcileRuns(retention, scan);
      expect(afterSettle.sqlitePurged).toBe(1);
      expect(existsSync(path)).toBe(false);
      expect(existsSync(`${path}-wal`)).toBe(false);
      expect(existsSync(`${path}-shm`)).toBe(false);
      const transcript = await asApp(
        `SELECT m.text FROM app.tutor_messages m
         WHERE m.conversation_id = $1 AND m.owner_id = $2`,
        { "app.principal_id": owner },
        [conversationId, owner],
      );
      expect(transcript).toEqual([{ text: "A persisted question" }]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("preserves SQLite files when a conversation UUID collides with another owner's run", async () => {
    const directory = join(
      tmpdir(),
      `lemma-collision-retention-${randomUUID()}`,
    );
    await mkdir(directory, { recursive: true });
    try {
      const conversationOwner = ownerId();
      const runOwner = ownerId();
      await createUser(conversationOwner);
      await createUser(runOwner);
      const conversationId = randomUUID();
      await createConversation(conversationOwner, conversationId);
      await asApp(
        `UPDATE app.tutor_conversations
         SET archived_at = now() - interval '2 hours' WHERE id = $1`,
        { "app.principal_id": conversationOwner },
        [conversationId],
      );
      await asApp(
        `INSERT INTO app.agent_runs
         (id, owner_id, run_type, status, idempotency_key, request, finished_at)
         VALUES ($1, $2, 'diagnostic', 'succeeded', $3, '{}'::jsonb,
                 now() - interval '2 hours')`,
        { "app.principal_id": runOwner },
        [conversationId, runOwner, randomUUID()],
      );
      await asApp(
        `INSERT INTO app.run_ownership (run_id, owner_id) VALUES ($1, $2)`,
        { "app.principal_id": runOwner },
        [conversationId, runOwner],
      );
      const path = join(directory, `${conversationId}.sqlite`);
      createPersistedSqlite(path);
      const result = await reconcileRuns(
        { ...workerCtx, sqliteRetention: { directory, hours: 1 } },
        {},
      );
      expect(result.sqlitePurged).toBe(0);
      expect(existsSync(path)).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
