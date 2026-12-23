import { createHash, randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import type { Pool } from "pg";
import type { Job } from "pg-boss";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  ROOT_CONVERSATION_ID,
  ToolResultEntry,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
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
import { createContextualAsk, startConversation } from "../ask/ask-service.js";
import {
  createDocumentGenerationRun,
  type RunRepo,
} from "../runs/runs-service.js";
import { publishDocument } from "../documents/documents.js";
import { applyGraphAddition } from "../graph/graph-service.js";
import { updatePersonalMemoryDocument } from "../memory/memory-service.js";
import { requestCancelRun } from "../runs/runs-service.js";
import { canonicalJson } from "@lemma/contracts";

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

type Reply =
  | { text: string }
  | { toolCalls: { id: string; name: string; args: unknown }[] };

/**
 * Deterministic wire-capturing fake provider. Replies are scripted per
 * learner question; a document-generation system prompt gets a fixed lesson
 * JSON. `onRequest` fires on every request so tests can interleave state
 * changes (learner edits, cancellation) at exact wire boundaries.
 */
function startScriptedProvider(): Promise<{
  url: string;
  bodies: () => unknown[];
  script: (question: string, replies: Reply[]) => void;
  onRequest: (
    hook: (count: number, payload: unknown) => void | Promise<void>,
  ) => void;
  close: () => Promise<void>;
}> {
  const bodies: unknown[] = [];
  const scripts = new Map<string, { replies: Reply[]; index: number }>();
  let hook: ((count: number, payload: unknown) => void | Promise<void>) | null =
    null;
  let resolveClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  const server: Server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const payload = JSON.parse(raw) as {
      messages?: { role: string; content?: unknown }[];
    };
    bodies.push(payload);
    // Awaited so a test hook can land a deterministic state change (e.g. a
    // store-level tamper) before the worker receives this response.
    await hook?.(bodies.length, payload);
    const systemText = (payload.messages ?? [])
      .filter((m) => m.role === "system")
      .map((m) => String(m.content ?? ""))
      .join("\n");
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (delta: object, finish: string | null, usage?: object) => {
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-fake",
          object: "chat.completion.chunk",
          model: "probe-model",
          choices: [{ index: 0, delta, finish_reason: finish }],
          usage: usage ?? null,
        })}\n\n`,
      );
    };
    if (systemText.includes("Write a focused scientific lesson")) {
      chunk(
        {
          content: JSON.stringify({
            version: 1,
            title: "Wave optics",
            summary: "Diffraction shapes what a lens can resolve.",
            blocks: [
              { type: "heading", level: 2, text: "Diffraction" },
              {
                type: "paragraph",
                text: "A lens images a point source to an Airy disk because of diffraction.",
              },
              {
                type: "equation",
                latex: "I(\\theta) = I_0 \\left(\\frac{2J_1(x)}{x}\\right)^2",
              },
            ],
          }),
        },
        null,
      );
      chunk({}, "stop", {
        prompt_tokens: 12,
        completion_tokens: 9,
        total_tokens: 21,
      });
      res.end("data: [DONE]\n\n");
      return;
    }
    let key = "default";
    for (const message of payload.messages ?? []) {
      if (message.role !== "user" || typeof message.content !== "string")
        continue;
      try {
        const parsed = JSON.parse(message.content) as { question?: unknown };
        if (typeof parsed.question === "string") key = parsed.question;
      } catch {
        if (message.content.length < 200) key = message.content;
      }
    }
    const script = scripts.get(key);
    const reply: Reply = script
      ? script.replies[Math.min(script.index++, script.replies.length - 1)]!
      : { text: "ok" };
    if ("toolCalls" in reply) {
      chunk(
        {
          tool_calls: reply.toolCalls.map((call, index) => ({
            id: call.id,
            index,
            type: "function",
            function: {
              name: call.name,
              arguments:
                typeof call.args === "string"
                  ? call.args
                  : JSON.stringify(call.args),
            },
          })),
        },
        null,
      );
      chunk({}, "tool_calls", {
        prompt_tokens: 10,
        completion_tokens: 5,
        total_tokens: 15,
      });
    } else {
      chunk({ content: reply.text }, null);
      chunk({}, "stop", {
        prompt_tokens: 10,
        completion_tokens: 5,
        total_tokens: 15,
      });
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
        script: (question, replies) =>
          scripts.set(question, { replies, index: 0 }),
        onRequest: (next) => {
          hook = next;
        },
        close: () => {
          server.close();
          return closed;
        },
      });
    });
  });
}

describe.skipIf(!superUrl)(
  "P2.0-D3 validated mutation tools (real PostgreSQL)",
  () => {
    const suffix = randomUUID().slice(0, 8);
    const dbName = `lemma_d3_${suffix}`;
    const roles = {
      migrator: `lemma_d3_migrator_${suffix}`,
      app: `lemma_d3_app_${suffix}`,
      pgboss: `lemma_d3_pgboss_${suffix}`,
    };
    const passwords = {
      migrator: randomBytes(16).toString("hex"),
      app: randomBytes(16).toString("hex"),
      pgboss: randomBytes(16).toString("hex"),
    };
    const MAX_RUN_SECONDS = 60;
    const ALL_MIGRATIONS = [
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
      "0021_conversation_metadata.sql",
      "0022_tutor_conversation_retention.sql",
    ];

    let superClient: Client;
    let appClient: Client;
    let appPool: Pool;
    let appUrl: string;
    let bossRuntime: BossRuntime;
    let envelope: Envelope;
    let repo: RunRepo;
    let workerCtx: WorkerContext;
    let fake: Awaited<ReturnType<typeof startScriptedProvider>>;
    let modelId: string;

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
        return (await appClient.query(text, values)).rows;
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
    const asOwner = (owner: string, text: string, values: unknown[] = []) =>
      asApp(
        text,
        { "app.principal_id": owner, "app.principal_role": "learner" },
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

    const readRun = async (id: string, owner: string) => {
      const rows = await asOwner(
        owner,
        `SELECT id, status, error_code, output, job_id, attempt FROM app.agent_runs WHERE id = '${id}'`,
      );
      return rows[0] as {
        id: string;
        status: string;
        error_code: string | null;
        output: { text: string } | null;
        job_id: string;
        attempt: number;
      };
    };

    interface FetchedJob {
      name?: string;
      id: string;
      retryCount: number;
      data: { runId?: unknown };
    }
    const pseudoJob = (
      job: FetchedJob,
      retryCount?: number,
    ): Job<{ runId?: unknown }> => ({
      id: job.id,
      name: job.name ?? INTERACTIVE_QUEUE,
      retryCount: retryCount ?? job.retryCount,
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
    const jobIdForRun = async (runId: string): Promise<string> => {
      const result = await appClient.query<{ id: string }>(
        `SELECT id::text AS id FROM pgboss.job WHERE name = $1 AND data->>'runId' = $2`,
        [INTERACTIVE_QUEUE, runId],
      );
      if (!result.rows[0]) throw new Error(`job for run ${runId} not found`);
      return result.rows[0].id;
    };
    const handleOwn = async (
      runId: string,
      retryCount?: number,
      queue?: string,
    ) => {
      const job = await fetchOwnJob(runId, queue);
      expect(job).not.toBeNull();
      await handleDiagnosticJob(
        workerCtx,
        pseudoJob(job!, retryCount),
        new AbortController().signal,
      );
    };
    /** Redelivery of a job by id without re-fetching (stale-attempt fence). */
    const redeliver = async (runId: string, retryCount: number) => {
      const jobId = await jobIdForRun(runId);
      await handleDiagnosticJob(
        workerCtx,
        pseudoJob({ id: jobId, retryCount: 0, data: { runId } }, retryCount),
        new AbortController().signal,
      );
    };

    const seedGraph = async (owner: string) => {
      const result = await applyGraphAddition(
        { db: createDb(appPool) },
        principalOf(owner),
        {
          idempotencyKey: randomUUID(),
          domains: [{ ref: "math", name: "Mathematics" }],
          concepts: [
            {
              ref: "fourier",
              name: "Fourier analysis",
              definition: "Decomposing signals into sinusoidal components.",
            },
          ],
          skills: [
            {
              ref: "fourier-transform",
              capability: "Compute Fourier transforms of standard signals",
              criterion: "Correct transform pairs and properties",
              depth: "foundational",
            },
          ],
          relations: [
            {
              kind: "domain_concept",
              domainRef: "math",
              conceptRef: "fourier",
            },
            {
              kind: "concept_skill",
              conceptRef: "fourier",
              skillRef: "fourier-transform",
            },
          ],
        },
      );
      return {
        domainId: result.domains[0]!.id,
        conceptId: result.concepts[0]!.id,
        skillId: result.skills[0]!.id,
      };
    };

    const generateAndPublish = async (owner: string) => {
      const { run } = await createDocumentGenerationRun(
        repo,
        principalOf(owner),
        randomUUID(),
        "Explain diffraction and the Airy disk",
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

    const proposalsOf = async (owner: string, runId: string) =>
      (await asOwner(
        owner,
        `SELECT task_id, proposal_id, content_sha256, status, outcome, plan FROM app.workspace_mutation_proposals WHERE run_id = '${runId}' ORDER BY created_at`,
      )) as {
        task_id: string;
        proposal_id: string;
        content_sha256: string;
        status: string;
        outcome: { published?: boolean; reason?: string } | null;
        plan: unknown;
      }[];

    const budgetOpsOf = async (owner: string, runId: string) =>
      (
        await asOwner(
          owner,
          `SELECT operation, count(*)::int AS n FROM app.workspace_read_tool_calls WHERE run_id = '${runId}' GROUP BY operation ORDER BY operation`,
        )
      ).map(
        (row) =>
          `${(row as { operation: string }).operation}:${(row as { n: number }).n}`,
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
      for (const file of ALL_MIGRATIONS) {
        const migrator = new Client({ connectionString: migratorUrl });
        await migrator.connect();
        try {
          await migrator.query(
            substitute(readFileSync(join(MIGRATIONS_DIR, file), "utf8")),
          );
        } finally {
          await migrator.end();
        }
      }

      appClient = new Client({ connectionString: appUrl });
      await appClient.connect();
      await appClient.query(`SELECT set_config('app.principal_id', '', true)`);
      appPool = createPool(appUrl, "lemma-d3-app");
      const db = createDb(appPool);
      repo = { db, boss: null as never };

      const ownerPool = createPool(
        connString(parsed, dbName, roles.pgboss, passwords.pgboss),
        "lemma-d3-pgboss-owner",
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

      envelope = createEnvelope(Buffer.alloc(32).fill(7), "d3-test");
      fake = await startScriptedProvider();

      // One keyless provider so child processes can run the worker without an
      // envelope.
      const providerId = randomUUID();
      await asAdmin(
        `INSERT INTO app.provider_connections
       (id, name, protocol, provider_id, base_url, allow_private_network, timeout_ms, enabled, keyless)
       VALUES ('${providerId}', 'd3-fake', 'openai_compatible', NULL, '${fake.url}/v1', true, 10000, true, true)`,
      );
      modelId = randomUUID();
      await asAdmin(
        `INSERT INTO app.models
       (id, provider_connection_id, model_id, display_name, capabilities, output_limit, enabled)
       VALUES ('${modelId}', '${providerId}', 'probe-model', 'Probe',
               '{"text":true,"image":false,"tools":true,"structured":false}'::jsonb, 512, true)`,
      );
      await asAdmin(
        `INSERT INTO app.role_routes (role, model_id) VALUES ('margin_tutoring', '${modelId}')`,
      );
      await asAdmin(
        `INSERT INTO app.role_routes (role, model_id) VALUES ('document_generation', '${modelId}')`,
      );
      await asAdmin(
        `INSERT INTO app.role_routes (role, model_id) VALUES ('general_reasoning', '${modelId}')`,
      );

      workerCtx = {
        db,
        boss: bossRuntime.boss,
        envelope,
        maxRunSeconds: MAX_RUN_SECONDS,
        maxActiveRunsPerOwner: 5,
        diagnosticMaxOutputTokens: 512,
        log: () => {},
        piDurableDir: await mkdtemp(join(tmpdir(), `lemma-d3-pi-${suffix}-`)),
      };
    }, 180_000);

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
      appPool?.on("error", (error) => {
        if ("code" in error && error.code === "57P01") return;
        throw error;
      });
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

    const proposeCall = (id: string, plan: unknown) => ({
      id,
      name: "propose_workspace_update",
      args: { plan },
    });

    /** Superuser connection to the test database (store-level tampering only). */
    const asSuper = async (text: string, values: unknown[] = []) => {
      const client = new Client({
        connectionString: connString(new URL(superUrl!), dbName),
      });
      await client.connect();
      try {
        return (await client.query(text, values)).rows;
      } finally {
        await client.end();
      }
    };

    /**
     * Spawns a REAL worker child process running the production
     * `handleDiagnosticJob` against the real PostgreSQL and Pi Durable
     * stores. Env seams (test-only, never set by production worker.ts):
     * LEMMA_D3_ABORT_AFTER_SETTLE=1 aborts the child right after the staging
     * transaction commits (native tool result not yet durable);
     * LEMMA_D3_ABORT_AT_PUBLICATION=1 aborts inside the fenced publication
     * transaction before commit.
     */
    const spawnWorkerChild = (
      runId: string,
      extraEnv: Record<string, string> = {},
    ) => {
      const childScript = `
      import { createPool, createDb } from "./src/db/pool.ts";
      import { createRuntimeBoss, ensureRunQueues } from "./src/worker/boss.ts";
      import { INTERACTIVE_QUEUE } from "./src/worker/queue.ts";
      import { handleDiagnosticJob } from "./src/worker/diagnostic-worker.ts";
      const pool = createPool(process.env.LEMMA_APP_URL, "d3-child");
      const db = createDb(pool);
      const runtime = await createRuntimeBoss(pool);
      await ensureRunQueues(runtime.boss);
      // Fetch in a loop, cancelling leftover jobs of other runs, until ours appears.
      let job = null;
      for (let i = 0; i < 16 && !job; i++) {
        const jobs = await runtime.boss.fetch(INTERACTIVE_QUEUE, { batchSize: 1, includeMetadata: true });
        const fetched = jobs[0];
        if (!fetched) break;
        if (fetched.data?.runId === process.env.LEMMA_RUN_ID) job = fetched;
        else await runtime.boss.cancel(INTERACTIVE_QUEUE, fetched.id);
      }
      if (!job) throw new Error("child: job not found");
      await handleDiagnosticJob(
        {
          db,
          boss: runtime.boss,
          envelope: null,
          maxRunSeconds: 60,
          maxActiveRunsPerOwner: 5,
          diagnosticMaxOutputTokens: 512,
          log: () => {},
          piDurableDir: process.env.LEMMA_PI_DIR,
          ...(process.env.LEMMA_D3_ABORT_AFTER_SETTLE === "1" ? { onProposalSettled: () => process.abort() } : {}),
          ...(process.env.LEMMA_D3_ABORT_AT_PUBLICATION === "1" ? { onPublicationFence: () => process.abort() } : {}),
          ...(process.env.LEMMA_D3_ABORT_AFTER_MUTATION ? { onPublicationMutation: (step) => { if (step === process.env.LEMMA_D3_ABORT_AFTER_MUTATION) process.abort(); } } : {}),
        },
        { id: job.id, name: INTERACTIVE_QUEUE, retryCount: job.retryCount, data: job.data, expireInSeconds: 60, heartbeatSeconds: null, signal: new AbortController().signal },
        new AbortController().signal,
      );
      // Natural completion: exit explicitly (the pg pool would otherwise keep
      // the child's event loop alive). Test-abort seams fire before this.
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
            ...extraEnv,
          },
          stdio: ["ignore", "ignore", "pipe"],
        },
      );
      let childStderr = "";
      child.stderr.setEncoding("utf8").on("data", (c: string) => {
        childStderr += c;
      });
      const exit = new Promise<{ code: number | null; signal: string | null }>(
        (resolve) => {
          child.once("exit", (code, signal) => resolve({ code, signal }));
        },
      );
      return { child, exit, stderr: () => childStderr };
    };

    /** Native durable state of a run's Pi SQLite: submission status + tool result texts. */
    const nativeStateOf = async (conversationId: string, runId: string) => {
      const storage = await openNodeSqliteStorage(
        join(workerCtx.piDurableDir, `${conversationId}.sqlite`),
      );
      try {
        const submission = await storage.submissionByRequest(
          ROOT_CONVERSATION_ID,
          runId,
          BACKGROUND_CONTEXT,
        );
        const toolResults: string[] = [];
        let cursor: Awaited<ReturnType<typeof storage.scanEntries>>["next"];
        do {
          const page = await storage.scanEntries(
            {
              conversationId: ROOT_CONVERSATION_ID,
              order: "ascending",
            },
            64,
            cursor,
            BACKGROUND_CONTEXT,
          );
          for (const entry of page.items) {
            if (ToolResultEntry.is(entry)) {
              const message = entry.model?.[0];
              const text =
                message?.role === "toolResult"
                  ? message.content.find((item) => item.type === "text")
                  : undefined;
              toolResults.push(text?.type === "text" ? text.text : "");
            }
          }
          cursor = page.next;
        } while (cursor !== undefined);
        return { status: submission?.status ?? null, toolResults };
      } finally {
        await storage.close(BACKGROUND_CONTEXT);
      }
    };

    /** Business-mutation counters for one owner (seed baseline: 1 skill, 2 relations, 1 op). */
    const mutationCounts = async (owner: string) => {
      const one = async (text: string) =>
        Number(((await asOwner(owner, text))[0] as { n: number }).n);
      return {
        skills: await one(`SELECT count(*)::int AS n FROM app.graph_skills`),
        relations: await one(
          `SELECT (SELECT count(*)::int FROM app.graph_domain_concepts)
                 + (SELECT count(*)::int FROM app.graph_concept_skills)
                 + (SELECT count(*)::int FROM app.graph_skill_prerequisites)
                 + (SELECT count(*)::int FROM app.graph_concept_associations) AS n`,
        ),
        observations: await one(
          `SELECT count(*)::int AS n FROM app.skill_observations`,
        ),
        mastery: await one(`SELECT count(*)::int AS n FROM app.skill_mastery`),
        memory: await one(
          `SELECT count(*)::int AS n FROM app.personal_memory_revisions WHERE kind = 'user'`,
        ),
        operations: await one(
          `SELECT count(*)::int AS n FROM app.graph_operations`,
        ),
      };
    };

    /** A test-seam termination is a real process kill: SIGABRT on POSIX, exit code 134 on Windows. */
    const expectSeamTermination = (
      result: { code: number | null; signal: string | null },
      stderrText: string,
    ) =>
      expect(
        result.signal === "SIGABRT" || result.code === 134,
        `expected seam termination, got ${JSON.stringify(result)}; child stderr: ${stderrText}`,
      ).toBe(true);

    const ledgerRowsOf = async (owner: string, runId: string) =>
      (await asOwner(
        owner,
        `SELECT task_id, operation, result_bytes FROM app.workspace_read_tool_calls WHERE run_id = '${runId}' ORDER BY task_id`,
      )) as { task_id: string; operation: string; result_bytes: number }[];

    const wireToolTextsSince = (from: number) =>
      fake
        .bodies()
        .slice(from)
        .flatMap(
          (b) =>
            (b as { messages?: { role: string; content?: unknown }[] })
              .messages ?? [],
        )
        .filter((m) => m.role === "tool")
        .map((m) => String(m.content));

    it("publishes one staged plan atomically with a succeeded conversation turn", async () => {
      const owner = ownerId();
      await createUser(owner);
      const graph = await seedGraph(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const conversation = await startConversation(repo, principalOf(owner), {
        documentId: document.id,
        revisionId: document.revisionId,
        blockId: block.id,
      });

      const question = `Q-functional-${randomUUID().slice(0, 8)}`;
      const plan = {
        graphAddition: {
          domains: [{ ref: "optics", name: "Optics" }],
          concepts: [
            {
              ref: "psf",
              name: "Point spread function",
              definition: "The diffraction image of a point source.",
            },
          ],
          skills: [
            {
              ref: "explain-psf",
              capability: "Explain what a point spread function is",
              criterion:
                "Correct qualitative explanation of the diffraction image",
              depth: "foundational",
            },
            {
              ref: "derive-psf",
              capability: "Derive the point spread function of a lens",
              criterion: "Correct Airy-disk derivation from the wave equation",
              depth: "advanced",
            },
          ],
          relations: [
            { kind: "domain_concept", domainRef: "optics", conceptRef: "psf" },
            {
              kind: "concept_skill",
              conceptRef: "psf",
              skillRef: "explain-psf",
            },
            {
              kind: "concept_skill",
              conceptRef: "psf",
              skillRef: "derive-psf",
            },
            // Reuse the existing Fourier concept across domains.
            {
              kind: "domain_concept",
              domainRef: "optics",
              conceptId: graph.conceptId,
            },
            // Reuse the existing Fourier skill as a prerequisite.
            {
              kind: "prerequisite",
              prerequisiteSkillId: graph.skillId,
              dependentSkillRef: "derive-psf",
            },
          ],
        },
        observations: [
          {
            kind: "inferred",
            skillId: graph.skillId,
            estimate: "acquired",
            rationale:
              "The learner applied Fourier transforms correctly in the profile.",
            expectedRevision: 0,
          },
          {
            kind: "demonstrated",
            skillRef: "derive-psf",
            source: { kind: "tutor_question", runId: "current" },
            outcome: "correct",
            autonomy: "independent",
            rationale: "The learner independently derived the Airy pattern.",
          },
        ],
        memoryUpdate: {
          content: "# USER.md\n\nCurrently exploring wave optics.",
          expectedRevision: 0,
          rationale: "The learner engaged deeply with diffraction content.",
        },
      };
      fake.script(question, [
        {
          toolCalls: [
            {
              id: "c-search",
              name: "search_graph",
              args: { kind: "concept", q: "Fourier" },
            },
            proposeCall("c-propose", plan),
          ],
        },
        { text: "The Airy disk comes from diffraction at the aperture." },
      ]);

      const turn = await askTurn(
        owner,
        document,
        block.id,
        question,
        conversation.id,
      );
      await handleOwn(turn.run.id);

      const run = await readRun(turn.run.id, owner);
      expect(run.status).toBe("succeeded");
      expect(run.output?.text).toBe(
        "The Airy disk comes from diffraction at the aperture.",
      );

      // The answer message is committed for the conversation.
      const messages = await asOwner(
        owner,
        `SELECT role, text, run_id FROM app.tutor_messages WHERE conversation_id = '${conversation.id}' ORDER BY created_at`,
      );
      expect(
        messages.some(
          (m) =>
            (m as { role: string }).role === "answer" &&
            (m as { run_id: string }).run_id === turn.run.id,
        ),
      ).toBe(true);

      // Graph publication: new domain/concept/skill, reused concept in Optics,
      // prerequisite edge — all from the one plan.
      const domains = await asOwner(
        owner,
        `SELECT id, name FROM app.graph_domains WHERE name IN ('Optics')`,
      );
      expect(domains).toHaveLength(1);
      const opticsId = (domains[0] as { id: string }).id;
      const psf = await asOwner(
        owner,
        `SELECT id, name FROM app.graph_concepts WHERE name = 'Point spread function'`,
      );
      expect(psf).toHaveLength(1);
      const psfId = (psf[0] as { id: string }).id;
      const skill = await asOwner(
        owner,
        `SELECT id, capability, depth FROM app.graph_skills WHERE capability LIKE 'Derive the point spread function%'`,
      );
      expect(skill).toHaveLength(1);
      const psfSkillId = (skill[0] as { id: string }).id;
      const domainConcepts = await asOwner(
        owner,
        `SELECT domain_id, concept_id FROM app.graph_domain_concepts WHERE domain_id = '${opticsId}' ORDER BY concept_id`,
      );
      expect(
        domainConcepts
          .map((r) => (r as { concept_id: string }).concept_id)
          .sort(),
      ).toEqual([graph.conceptId, psfId].sort());
      const prereqs = await asOwner(
        owner,
        `SELECT prerequisite_skill_id, dependent_skill_id FROM app.graph_skill_prerequisites WHERE dependent_skill_id = '${psfSkillId}'`,
      );
      expect(prereqs).toEqual([
        {
          prerequisite_skill_id: graph.skillId,
          dependent_skill_id: psfSkillId,
        },
      ]);

      // Mastery: inferred acquired on the Fourier skill; demonstrated acquired
      // on the new skill with the current run as source.
      const mastery = await asOwner(
        owner,
        `SELECT skill_id, state, provenance, revision FROM app.skill_mastery ORDER BY skill_id`,
      );
      const bySkill = new Map(
        (
          mastery as {
            skill_id: string;
            state: string;
            provenance: string;
            revision: number;
          }[]
        ).map((m) => [m.skill_id, m]),
      );
      expect(bySkill.get(graph.skillId)).toMatchObject({
        state: "acquired",
        provenance: "inferred",
        revision: 1,
      });
      expect(bySkill.get(psfSkillId)).toMatchObject({
        state: "acquired",
        provenance: "demonstrated",
        revision: 1,
      });
      const observations = await asOwner(
        owner,
        `SELECT skill_id, provenance, source_kind, source_run_id, outcome, autonomy FROM app.skill_observations ORDER BY seq`,
      );
      expect(observations).toHaveLength(2);
      const demonstrated = observations.find(
        (o) => (o as { provenance: string }).provenance === "demonstrated",
      ) as {
        source_run_id: string;
        source_kind: string;
        outcome: string;
        autonomy: string;
        skill_id: string;
      };
      expect(demonstrated.source_run_id).toBe(turn.run.id);
      expect(demonstrated.source_kind).toBe("tutor_question");
      expect(demonstrated.outcome).toBe("correct");
      expect(demonstrated.autonomy).toBe("independent");
      expect(demonstrated.skill_id).toBe(psfSkillId);

      // USER.md revision 1, agent origin, authoritative source run.
      const revisions = await asOwner(
        owner,
        `SELECT revision, origin, source_run_id, content, rationale FROM app.personal_memory_revisions WHERE kind = 'user'`,
      );
      expect(revisions).toHaveLength(1);
      expect(revisions[0]).toMatchObject({
        revision: 1,
        origin: "agent",
        source_run_id: turn.run.id,
        content: "# USER.md\n\nCurrently exploring wave optics.",
      });

      // The proposal row is the server-authoritative receipt: published once,
      // with committed identities and the plan content hash.
      const proposals = await proposalsOf(owner, turn.run.id);
      expect(proposals).toHaveLength(1);
      expect(proposals[0]!.status).toBe("published");
      expect(proposals[0]!.outcome?.published).toBe(true);
      expect(proposals[0]!.proposal_id).toBe(
        `${turn.run.id}:${proposals[0]!.task_id}`,
      );
      expect(proposals[0]!.content_sha256).toMatch(/^[0-9a-f]{64}$/);

      // The D2-B ledger accounts both the read and the proposal attempt.
      expect(await budgetOpsOf(owner, turn.run.id)).toEqual([
        "propose_workspace_update:1",
        "search_graph:1",
      ]);

      // graph_operations idempotency records were settled inside the final tx.
      const ops = await asOwner(
        owner,
        `SELECT kind, outcome FROM app.graph_operations ORDER BY created_at`,
      );
      expect(
        ops.filter((o) => (o as { outcome: string }).outcome === "applied"),
      ).toHaveLength(5); // seed + graph.addition + 2 observations + memory update

      // Terminal redelivery creates no duplicate business publication.
      await redeliver(turn.run.id, 1);
      const after = await readRun(turn.run.id, owner);
      expect(after.status).toBe("succeeded");
      const proposalsAfter = await proposalsOf(owner, turn.run.id);
      expect(proposalsAfter).toHaveLength(1);
      const obsAfter = await asOwner(
        owner,
        `SELECT count(*)::int AS n FROM app.skill_observations`,
      );
      expect(Number((obsAfter[0] as { n: number }).n)).toBe(2);
      const memAfter = await asOwner(
        owner,
        `SELECT count(*)::int AS n FROM app.personal_memory_revisions WHERE kind = 'user'`,
      );
      expect(Number((memAfter[0] as { n: number }).n)).toBe(1);
      const skillsAfter = await asOwner(
        owner,
        `SELECT count(*)::int AS n FROM app.graph_skills`,
      );
      expect(Number((skillsAfter[0] as { n: number }).n)).toBe(3);
    });

    it("rejects foreign references at staging without touching business state", async () => {
      const owner = ownerId();
      const other = ownerId();
      await createUser(owner);
      await createUser(other);
      const otherGraph = await seedGraph(other);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;

      const question = `Q-foreign-${randomUUID().slice(0, 8)}`;
      fake.script(question, [
        {
          toolCalls: [
            proposeCall("c-propose", {
              observations: [
                {
                  kind: "inferred",
                  skillId: otherGraph.skillId,
                  estimate: "acquired",
                  rationale: "Foreign skill.",
                  expectedRevision: 0,
                },
              ],
            }),
          ],
        },
        { text: "I cannot record that." },
      ]);
      const turn = await askTurn(owner, document, block.id, question);
      await handleOwn(turn.run.id);
      const run = await readRun(turn.run.id, owner);
      expect(run.status).toBe("succeeded");
      const proposals = await proposalsOf(owner, turn.run.id);
      expect(proposals).toHaveLength(1);
      expect(proposals[0]!.status).toBe("rejected");
      expect(proposals[0]!.outcome).toBeNull(); // staging rejection has no publication outcome
      const obs = await asOwner(
        owner,
        `SELECT count(*)::int AS n FROM app.skill_observations`,
      );
      expect(Number((obs[0] as { n: number }).n)).toBe(0);
      // The wire receipt told the model exactly why.
      const toolMessage = fake
        .bodies()
        .flatMap(
          (b) =>
            (b as { messages?: { role: string; content?: unknown }[] })
              .messages ?? [],
        )
        .filter((m) => m.role === "tool")
        .map((m) => String(m.content))
        .find((c) => c.includes("FOREIGN_REFERENCE"));
      expect(toolMessage).toBeTruthy();
    });

    it("rejects a fabricated source run at staging", async () => {
      const owner = ownerId();
      await createUser(owner);
      const graph = await seedGraph(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const question = `Q-fabricated-${randomUUID().slice(0, 8)}`;
      fake.script(question, [
        {
          toolCalls: [
            proposeCall("c-propose", {
              observations: [
                {
                  kind: "demonstrated",
                  skillId: graph.skillId,
                  source: { kind: "tutor_question", runId: randomUUID() },
                  outcome: "correct",
                  autonomy: "independent",
                  rationale: "Fabricated run id.",
                },
              ],
            }),
          ],
        },
        { text: "No." },
      ]);
      const turn = await askTurn(owner, document, block.id, question);
      await handleOwn(turn.run.id);
      expect((await readRun(turn.run.id, owner)).status).toBe("succeeded");
      const proposals = await proposalsOf(owner, turn.run.id);
      expect(proposals[0]!.status).toBe("rejected");
      const obs = await asOwner(
        owner,
        `SELECT count(*)::int AS n FROM app.skill_observations`,
      );
      expect(Number((obs[0] as { n: number }).n)).toBe(0);
    });

    it("rejects the whole plan at publication when a learner edit raced the staging snapshot", async () => {
      const owner = ownerId();
      await createUser(owner);
      const graph = await seedGraph(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const question = `Q-stale-${randomUUID().slice(0, 8)}`;
      const plan = {
        observations: [
          {
            kind: "inferred",
            skillId: graph.skillId,
            estimate: "partial",
            rationale: "Some exposure.",
            expectedRevision: 0,
          },
        ],
        memoryUpdate: {
          content: "# USER.md\n\nAgent-proposed content.",
          expectedRevision: 0,
          rationale: "Proposed.",
        },
      };
      fake.script(question, [
        { toolCalls: [proposeCall("c-propose", plan)] },
        { text: "Noted." },
      ]);
      // The learner edits USER.md while the worker is between staging and
      // publication (the final provider request is in flight).
      let edited = false;
      fake.onRequest((_count, payload) => {
        const messages =
          (payload as { messages?: { role: string; content?: unknown }[] })
            .messages ?? [];
        const hasToolResult = messages.some((m) => m.role === "tool");
        if (!edited && hasToolResult) {
          edited = true;
          void updatePersonalMemoryDocument(
            { db: createDb(appPool) },
            principalOf(owner),
            "user",
            {
              content: "# USER.md\n\nLearner's own edit.",
              expectedRevision: 0,
              idempotencyKey: randomUUID(),
              rationale: "Learner edit.",
            },
          );
        }
      });
      const turn = await askTurn(owner, document, block.id, question);
      await handleOwn(turn.run.id);
      const run = await readRun(turn.run.id, owner);
      // The run answer still commits; the stale plan is rejected all-or-nothing.
      expect(run.status).toBe("succeeded");
      // Answer publication survived the controlled rejection.
      expect(run.output?.text).toBe("Noted.");
      const proposals = await proposalsOf(owner, turn.run.id);
      expect(proposals).toHaveLength(1);
      expect(proposals[0]!.status).toBe("rejected");
      expect(proposals[0]!.outcome?.published).toBe(false);
      expect(proposals[0]!.outcome?.reason).toBe("STALE_REVISION");
      // No graph-operation claim for the rejected plan survived (seed +
      // the learner's own racing memory edit only).
      const ops = await asOwner(
        owner,
        `SELECT count(*)::int AS n FROM app.graph_operations`,
      );
      expect(Number((ops[0] as { n: number }).n)).toBe(2);
      // No observation was recorded (the plan rolled back as one unit).
      const obs = await asOwner(
        owner,
        `SELECT count(*)::int AS n FROM app.skill_observations`,
      );
      expect(Number((obs[0] as { n: number }).n)).toBe(0);
      // USER.md holds only the learner's own revision.
      const revisions = await asOwner(
        owner,
        `SELECT revision, origin, content FROM app.personal_memory_revisions WHERE kind = 'user'`,
      );
      expect(revisions).toHaveLength(1);
      expect(revisions[0]).toMatchObject({
        revision: 1,
        origin: "learner",
        content: "# USER.md\n\nLearner's own edit.",
      });
      fake.onRequest(() => {});
    });

    it("rejects a cyclic plan at publication with no partial graph addition", async () => {
      const owner = ownerId();
      await createUser(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const question = `Q-cycle-${randomUUID().slice(0, 8)}`;
      fake.script(question, [
        {
          toolCalls: [
            proposeCall("c-propose", {
              graphAddition: {
                skills: [
                  {
                    ref: "s1",
                    capability: "Skill one",
                    criterion: "c1",
                    depth: "foundational",
                  },
                  {
                    ref: "s2",
                    capability: "Skill two",
                    criterion: "c2",
                    depth: "foundational",
                  },
                ],
                relations: [
                  {
                    kind: "prerequisite",
                    prerequisiteSkillRef: "s1",
                    dependentSkillRef: "s2",
                  },
                  {
                    kind: "prerequisite",
                    prerequisiteSkillRef: "s2",
                    dependentSkillRef: "s1",
                  },
                ],
              },
            }),
          ],
        },
        { text: "That graph would loop." },
      ]);
      const turn = await askTurn(owner, document, block.id, question);
      await handleOwn(turn.run.id);
      expect((await readRun(turn.run.id, owner)).status).toBe("succeeded");
      const proposals = await proposalsOf(owner, turn.run.id);
      expect(proposals[0]!.status).toBe("rejected");
      expect(proposals[0]!.outcome?.reason).toBe("GRAPH_CYCLE");
      const skills = await asOwner(
        owner,
        `SELECT count(*)::int AS n FROM app.graph_skills`,
      );
      expect(Number((skills[0] as { n: number }).n)).toBe(0);
      const edges = await asOwner(
        owner,
        `SELECT count(*)::int AS n FROM app.graph_skill_prerequisites`,
      );
      expect(Number((edges[0] as { n: number }).n)).toBe(0);
    });

    it("accepts only one plan per run and publishes the first", async () => {
      const owner = ownerId();
      await createUser(owner);
      const graph = await seedGraph(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const question = `Q-oneplan-${randomUUID().slice(0, 8)}`;
      fake.script(question, [
        {
          toolCalls: [
            proposeCall("c-first", {
              observations: [
                {
                  kind: "inferred",
                  skillId: graph.skillId,
                  estimate: "partial",
                  rationale: "First plan.",
                  expectedRevision: 0,
                },
              ],
            }),
            proposeCall("c-second", {
              memoryUpdate: {
                content: "# USER.md\n\nSecond plan.",
                expectedRevision: 0,
                rationale: "Second plan.",
              },
            }),
          ],
        },
        { text: "Recorded the first plan only." },
      ]);
      const turn = await askTurn(owner, document, block.id, question);
      await handleOwn(turn.run.id);
      expect((await readRun(turn.run.id, owner)).status).toBe("succeeded");
      const proposals = await proposalsOf(owner, turn.run.id);
      // Both attempts are recorded; exactly one is staged/published.
      expect(proposals).toHaveLength(2);
      const published = proposals.filter((p) => p.status === "published");
      expect(published).toHaveLength(1);
      const rejected = proposals.filter((p) => p.status === "rejected");
      expect(rejected).toHaveLength(1);
      const obs = await asOwner(
        owner,
        `SELECT count(*)::int AS n FROM app.skill_observations`,
      );
      const revisions = await asOwner(
        owner,
        `SELECT count(*)::int AS n FROM app.personal_memory_revisions WHERE kind = 'user'`,
      );
      // Exactly one business effect: whichever of the two plans staged first.
      expect(
        Number((obs[0] as { n: number }).n) +
          Number((revisions[0] as { n: number }).n),
      ).toBe(1);
      // Exactly one of the two attempts got PLAN_ALREADY_STAGED on the wire
      // (parallel execution order is not deterministic).
      const proposalReceipts = fake
        .bodies()
        .flatMap(
          (b) =>
            (
              b as {
                messages?: {
                  role: string;
                  content?: unknown;
                  tool_call_id?: string;
                }[];
              }
            ).messages ?? [],
        )
        .filter(
          (m) =>
            m.role === "tool" &&
            (m.tool_call_id === "c-first" || m.tool_call_id === "c-second"),
        )
        .map((m) => String(m.content));
      expect(proposalReceipts).toHaveLength(2);
      expect(
        proposalReceipts.filter((c) => c.includes("PLAN_ALREADY_STAGED")),
      ).toHaveLength(1);
      expect(
        proposalReceipts.filter((c) => c.includes('"status":"staged"')),
      ).toHaveLength(1);
      // Two proposal attempts consumed budget.
      expect(await budgetOpsOf(owner, turn.run.id)).toEqual([
        "propose_workspace_update:2",
      ]);
    });

    it("publishes nothing for a cancelled run even when a proposal was staged", async () => {
      const owner = ownerId();
      await createUser(owner);
      const graph = await seedGraph(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const question = `Q-cancel-${randomUUID().slice(0, 8)}`;
      fake.script(question, [
        {
          toolCalls: [
            proposeCall("c-propose", {
              observations: [
                {
                  kind: "inferred",
                  skillId: graph.skillId,
                  estimate: "acquired",
                  rationale: "Will be cancelled.",
                  expectedRevision: 0,
                },
              ],
            }),
          ],
        },
        { text: "Never published." },
      ]);
      let cancelled = false;
      fake.onRequest((_count, payload) => {
        const messages =
          (payload as { messages?: { role: string }[] }).messages ?? [];
        if (!cancelled && messages.some((m) => m.role === "tool")) {
          cancelled = true;
          void requestCancelRun(repo, principalOf(owner), turnRef.run.id);
        }
      });
      const turnRef = await askTurn(owner, document, block.id, question);
      await handleOwn(turnRef.run.id);
      fake.onRequest(() => {});
      const run = await readRun(turnRef.run.id, owner);
      expect(["cancelled", "failed"]).toContain(run.status);
      const obs = await asOwner(
        owner,
        `SELECT count(*)::int AS n FROM app.skill_observations`,
      );
      expect(Number((obs[0] as { n: number }).n)).toBe(0);
      // The staged proposal is never published after cancellation.
      const proposals = await proposalsOf(owner, turnRef.run.id);
      if (proposals.length > 0) {
        expect(proposals.every((p) => p.status !== "published")).toBe(true);
      }
    });

    it("keeps document generation read-only (no mutation tool offered)", async () => {
      const owner = ownerId();
      await createUser(owner);
      await asAdmin(
        `UPDATE app.models SET output_limit = 16384 WHERE id = '${modelId}'`,
      );
      const bodiesBefore = fake.bodies().length;
      try {
        await generateAndPublish(owner);
      } finally {
        await asAdmin(
          `UPDATE app.models SET output_limit = 512 WHERE id = '${modelId}'`,
        );
      }
      const docBodies = fake.bodies().slice(bodiesBefore);
      expect(docBodies).not.toHaveLength(0);
      expect(docBodies).toMatchObject(
        docBodies.map(() => ({ max_tokens: 4_096 })),
      );
      const toolNames = new Set(
        docBodies.flatMap((b) =>
          ((b as { tools?: { function: { name: string } }[] }).tools ?? []).map(
            (t) => t.function.name,
          ),
        ),
      );
      expect(toolNames.has("propose_workspace_update")).toBe(false);
      expect(toolNames.has("search_graph")).toBe(true);
      // The admitted binding of a document run is v3 (read-only).
      const bindings = await asOwner(
        owner,
        `SELECT request->'personalContext'->>'version' AS v FROM app.agent_runs WHERE run_type = 'document_generation' ORDER BY created_at DESC LIMIT 1`,
      );
      expect((bindings[0] as { v: string }).v).toBe("3");
    });

    it("admits contextual ask turns with a v4 mutation binding", async () => {
      const owner = ownerId();
      await createUser(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const question = `Q-binding-${randomUUID().slice(0, 8)}`;
      fake.script(question, [{ text: "plain answer" }]);
      const turn = await askTurn(owner, document, block.id, question);
      const rows = await asOwner(
        owner,
        `SELECT request->'personalContext'->>'version' AS v,
              request->'personalContext'->>'workspaceReadSha256' IS NOT NULL AS has_read,
              request->'personalContext'->>'workspaceMutationSha256' IS NOT NULL AS has_mutation
       FROM app.agent_runs WHERE id = '${turn.run.id}'`,
      );
      expect(rows[0]).toMatchObject({
        v: "4",
        has_read: true,
        has_mutation: true,
      });
      await handleOwn(turn.run.id);
      expect((await readRun(turn.run.id, owner)).status).toBe("succeeded");
      // No proposal was staged: nothing published.
      expect(await proposalsOf(owner, turn.run.id)).toHaveLength(0);
    });

    it(
      "M5: durable native result committed, final inference interrupted — redelivery publishes exactly once",
      { timeout: 90_000 },
      async () => {
        const owner = ownerId();
        await createUser(owner);
        const graph = await seedGraph(owner);
        const document = await generateAndPublish(owner);
        const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
        const conversation = await startConversation(repo, principalOf(owner), {
          documentId: document.id,
          revisionId: document.revisionId,
          blockId: block.id,
        });
        const question = `Q-recovery-${randomUUID().slice(0, 8)}`;
        const plan = {
          observations: [
            {
              kind: "inferred",
              skillId: graph.skillId,
              estimate: "acquired",
              rationale: "Recovered plan.",
              expectedRevision: 0,
            },
          ],
        };
        fake.script(question, [
          { toolCalls: [proposeCall("c-propose", plan)] },
          { text: "Recovered answer." },
        ]);
        const turn = await askTurn(
          owner,
          document,
          block.id,
          question,
          conversation.id,
        );
        // Child process runs the production worker against the real stores; it is
        // killed when the final provider inference (after the staged proposal)
        // is in flight — the proposal is durable, publication has not happened.
        const requestsBefore = fake.bodies().length;
        let resolveCheckpoint: () => void = () => {};
        const checkpoint = new Promise<void>((resolve) => {
          resolveCheckpoint = resolve;
        });
        fake.onRequest((count) => {
          // Second request of the child's run is the post-tool inference.
          if (count === requestsBefore + 2) resolveCheckpoint();
        });
        const childScript = `
      import { createPool, createDb } from "./src/db/pool.ts";
      import { createRuntimeBoss, ensureRunQueues } from "./src/worker/boss.ts";
      import { INTERACTIVE_QUEUE } from "./src/worker/queue.ts";
      import { handleDiagnosticJob } from "./src/worker/diagnostic-worker.ts";
      const pool = createPool(process.env.LEMMA_APP_URL, "d3-child");
      const db = createDb(pool);
      const runtime = await createRuntimeBoss(pool);
      await ensureRunQueues(runtime.boss);
      // Fetch in a loop, cancelling leftover jobs of other runs, until ours appears.
      let job = null;
      for (let i = 0; i < 16 && !job; i++) {
        const jobs = await runtime.boss.fetch(INTERACTIVE_QUEUE, { batchSize: 1, includeMetadata: true });
        const fetched = jobs[0];
        if (!fetched) break;
        if (fetched.data?.runId === process.env.LEMMA_RUN_ID) job = fetched;
        else await runtime.boss.cancel(INTERACTIVE_QUEUE, fetched.id);
      }
      if (!job) throw new Error("child: job not found");
      await handleDiagnosticJob(
        {
          db,
          boss: runtime.boss,
          envelope: null,
          maxRunSeconds: 60,
          maxActiveRunsPerOwner: 5,
          diagnosticMaxOutputTokens: 512,
          log: () => {},
          piDurableDir: process.env.LEMMA_PI_DIR,
        },
        { id: job.id, name: INTERACTIVE_QUEUE, retryCount: job.retryCount, data: job.data, expireInSeconds: 60, heartbeatSeconds: null, signal: new AbortController().signal },
        new AbortController().signal,
      );
    `;
        const child = spawn(
          process.execPath,
          ["--import", "tsx", "--input-type=module", "-e", childScript],
          {
            cwd: process.cwd(),
            env: {
              ...process.env,
              LEMMA_APP_URL: appUrl,
              LEMMA_RUN_ID: turn.run.id,
              LEMMA_PI_DIR: workerCtx.piDurableDir,
            },
            stdio: ["ignore", "ignore", "pipe"],
          },
        );
        let childStderr = "";
        child.stderr.setEncoding("utf8").on("data", (c: string) => {
          childStderr += c;
        });
        const childExit = new Promise<{
          code: number | null;
          signal: string | null;
        }>((resolve) => {
          child.once("exit", (code, signal) => resolve({ code, signal }));
        });
        await Promise.race([
          checkpoint,
          childExit.then(({ code, signal }) => {
            throw new Error(
              `child exited before checkpoint: ${code}/${signal} ${childStderr}`,
            );
          }),
        ]);
        expect(child.kill()).toBe(true);
        const killed = await childExit;
        expect(killed.signal).toBe("SIGTERM");
        fake.onRequest(() => {});

        // Boundary state: the proposal is staged in PostgreSQL, the native
        // tool result IS durable (one ToolResultEntry), the run is not
        // terminal, and no business mutation exists yet.
        const native = await nativeStateOf(conversation.id, turn.run.id);
        expect(native.status).not.toBe("done");
        expect(native.toolResults).toHaveLength(1);
        expect(native.toolResults[0]).toContain('"status":"staged"');
        const stagedBefore = await proposalsOf(owner, turn.run.id);
        expect(stagedBefore).toHaveLength(1);
        expect(stagedBefore[0]!.status).toBe("staged");
        const obsBefore = await asOwner(
          owner,
          `SELECT count(*)::int AS n FROM app.skill_observations`,
        );
        expect(Number((obsBefore[0] as { n: number }).n)).toBe(0);

        // Recovery: redelivery with the next attempt resumes the durable native
        // submission and publishes exactly once.
        await redeliver(turn.run.id, 0);
        const run = await readRun(turn.run.id, owner);
        expect(run.status).toBe("succeeded");
        expect(run.output?.text).toBe("Recovered answer.");
        const proposalsAfter = await proposalsOf(owner, turn.run.id);
        expect(proposalsAfter).toHaveLength(1);
        expect(proposalsAfter[0]!.status).toBe("published");
        const obsAfter = await asOwner(
          owner,
          `SELECT skill_id, provenance, source_run_id FROM app.skill_observations`,
        );
        expect(obsAfter).toEqual([
          {
            skill_id: graph.skillId,
            provenance: "inferred",
            source_run_id: turn.run.id,
          },
        ]);
        const mastery = await asOwner(
          owner,
          `SELECT state, provenance, revision FROM app.skill_mastery WHERE skill_id = '${graph.skillId}'`,
        );
        expect(mastery[0]).toMatchObject({
          state: "acquired",
          provenance: "inferred",
          revision: 1,
        });

        // Terminal redelivery again: still exactly one publication.
        await redeliver(turn.run.id, 0);
        expect((await readRun(turn.run.id, owner)).status).toBe("succeeded");
        const obsFinal = await asOwner(
          owner,
          `SELECT count(*)::int AS n FROM app.skill_observations`,
        );
        expect(Number((obsFinal[0] as { n: number }).n)).toBe(1);
        expect((await proposalsOf(owner, turn.run.id))[0]!.status).toBe(
          "published",
        );
      },
    );

    it(
      "fails closed on divergent lineage: same proposal identity, tampered content hash",
      { timeout: 90_000 },
      async () => {
        const owner = ownerId();
        await createUser(owner);
        const graph = await seedGraph(owner);
        const document = await generateAndPublish(owner);
        const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
        const question = `Q-tamper-${randomUUID().slice(0, 8)}`;
        const plan = {
          observations: [
            {
              kind: "inferred",
              skillId: graph.skillId,
              estimate: "acquired",
              rationale: "Tampered plan.",
              expectedRevision: 0,
            },
          ],
        };
        fake.script(question, [
          { toolCalls: [proposeCall("c-propose", plan)] },
          { text: "Should never publish." },
        ]);
        const turn = await askTurn(owner, document, block.id, question);

        const requestsBefore = fake.bodies().length;
        let resolveCheckpoint: () => void = () => {};
        const checkpoint = new Promise<void>((resolve) => {
          resolveCheckpoint = resolve;
        });
        fake.onRequest((count) => {
          if (count === requestsBefore + 2) resolveCheckpoint();
        });
        const childScript = `
      import { createPool, createDb } from "./src/db/pool.ts";
      import { createRuntimeBoss, ensureRunQueues } from "./src/worker/boss.ts";
      import { INTERACTIVE_QUEUE } from "./src/worker/queue.ts";
      import { handleDiagnosticJob } from "./src/worker/diagnostic-worker.ts";
      const pool = createPool(process.env.LEMMA_APP_URL, "d3-child");
      const db = createDb(pool);
      const runtime = await createRuntimeBoss(pool);
      await ensureRunQueues(runtime.boss);
      // Fetch in a loop, cancelling leftover jobs of other runs, until ours appears.
      let job = null;
      for (let i = 0; i < 16 && !job; i++) {
        const jobs = await runtime.boss.fetch(INTERACTIVE_QUEUE, { batchSize: 1, includeMetadata: true });
        const fetched = jobs[0];
        if (!fetched) break;
        if (fetched.data?.runId === process.env.LEMMA_RUN_ID) job = fetched;
        else await runtime.boss.cancel(INTERACTIVE_QUEUE, fetched.id);
      }
      if (!job) throw new Error("child: job not found");
      await handleDiagnosticJob(
        { db, boss: runtime.boss, envelope: null, maxRunSeconds: 60, maxActiveRunsPerOwner: 5, diagnosticMaxOutputTokens: 512, log: () => {}, piDurableDir: process.env.LEMMA_PI_DIR },
        { id: job.id, name: INTERACTIVE_QUEUE, retryCount: job.retryCount, data: job.data, expireInSeconds: 60, heartbeatSeconds: null, signal: new AbortController().signal },
        new AbortController().signal,
      );
    `;
        const child = spawn(
          process.execPath,
          ["--import", "tsx", "--input-type=module", "-e", childScript],
          {
            cwd: process.cwd(),
            env: {
              ...process.env,
              LEMMA_APP_URL: appUrl,
              LEMMA_RUN_ID: turn.run.id,
              LEMMA_PI_DIR: workerCtx.piDurableDir,
            },
            stdio: ["ignore", "ignore", "pipe"],
          },
        );
        const childExit = new Promise<{
          code: number | null;
          signal: string | null;
        }>((resolve) => {
          child.once("exit", (code, signal) => resolve({ code, signal }));
        });
        await Promise.race([
          checkpoint,
          childExit.then(({ code, signal }) => {
            throw new Error(
              `child exited before checkpoint: ${code}/${signal}`,
            );
          }),
        ]);
        expect(child.kill()).toBe(true);
        await childExit;
        fake.onRequest(() => {});

        expect((await proposalsOf(owner, turn.run.id))[0]!.status).toBe(
          "staged",
        );
        // Tamper at the store level (superuser on the test database; the app
        // role's column-scoped grant can no longer rewrite the hash): same
        // identity, different recorded content hash.
        const tamperClient = new Client({
          connectionString: connString(new URL(superUrl!), dbName),
        });
        await tamperClient.connect();
        try {
          await tamperClient.query(
            `UPDATE app.workspace_mutation_proposals SET content_sha256 = '${"ff".repeat(32)}' WHERE run_id = '${turn.run.id}'`,
          );
        } finally {
          await tamperClient.end();
        }
        await redeliver(turn.run.id, 1);
        const run = await readRun(turn.run.id, owner);
        expect(run.status).toBe("failed");
        expect(run.error_code).toBe("MUTATION_LINEAGE_INVALID");
        // No business mutation happened.
        const obs = await asOwner(
          owner,
          `SELECT count(*)::int AS n FROM app.skill_observations`,
        );
        expect(Number((obs[0] as { n: number }).n)).toBe(0);
        const mastery = await asOwner(
          owner,
          `SELECT count(*)::int AS n FROM app.skill_mastery`,
        );
        expect(Number((mastery[0] as { n: number }).n)).toBe(0);
      },
    );

    it("canonical plan hashing is stable for publication identity", () => {
      const plan = {
        observations: [
          {
            kind: "inferred",
            skillId: "00000000-0000-4000-8000-000000000001",
            estimate: "partial",
            rationale: "x",
            expectedRevision: 0,
          },
        ],
        memoryUpdate: undefined,
      };
      expect(canonicalJson(plan)).toContain('"kind":"inferred"');
    });

    it("accepts a corrected plan after a rejected one (rejections never block)", async () => {
      const owner = ownerId();
      const other = ownerId();
      await createUser(owner);
      await createUser(other);
      const graph = await seedGraph(owner);
      const otherGraph = await seedGraph(other);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const question = `Q-correct-${randomUUID().slice(0, 8)}`;
      fake.script(question, [
        {
          toolCalls: [
            proposeCall("c-bad", {
              observations: [
                {
                  kind: "inferred",
                  skillId: otherGraph.skillId,
                  estimate: "acquired",
                  rationale: "Foreign first.",
                  expectedRevision: 0,
                },
              ],
            }),
          ],
        },
        {
          toolCalls: [
            proposeCall("c-good", {
              observations: [
                {
                  kind: "inferred",
                  skillId: graph.skillId,
                  estimate: "partial",
                  rationale: "Corrected plan.",
                  expectedRevision: 0,
                },
              ],
            }),
          ],
        },
        { text: "Corrected and recorded." },
      ]);
      const turn = await askTurn(owner, document, block.id, question);
      await handleOwn(turn.run.id);
      expect((await readRun(turn.run.id, owner)).status).toBe("succeeded");
      const proposals = await proposalsOf(owner, turn.run.id);
      expect(proposals).toHaveLength(2);
      expect(proposals.filter((p) => p.status === "rejected")).toHaveLength(1);
      expect(proposals.filter((p) => p.status === "published")).toHaveLength(1);
      const obs = await asOwner(
        owner,
        `SELECT count(*)::int AS n FROM app.skill_observations`,
      );
      expect(Number((obs[0] as { n: number }).n)).toBe(1);
    });

    it("counts proposal attempts against the shared 16-call ledger and refuses the 17th", async () => {
      const owner = ownerId();
      await createUser(owner);
      const graph = await seedGraph(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const question = `Q-budget-${randomUUID().slice(0, 8)}`;
      const plan = {
        observations: [
          {
            kind: "inferred",
            skillId: graph.skillId,
            estimate: "partial",
            rationale: "x",
            expectedRevision: 0,
          },
        ],
      };
      fake.script(question, [
        {
          toolCalls: Array.from({ length: 17 }, (_, i) =>
            proposeCall(`c-${i}`, plan),
          ),
        },
        { text: "Budget held." },
      ]);
      const turn = await askTurn(owner, document, block.id, question);
      await handleOwn(turn.run.id);
      expect((await readRun(turn.run.id, owner)).status).toBe("succeeded");
      // Exactly 16 logical calls were reserved; the 17th was refused without a
      // handler execution or reservation.
      const calls = await asOwner(
        owner,
        `SELECT count(*)::int AS n FROM app.workspace_read_tool_calls WHERE run_id = '${turn.run.id}'`,
      );
      expect(Number((calls[0] as { n: number }).n)).toBe(16);
      const proposals = await proposalsOf(owner, turn.run.id);
      expect(proposals).toHaveLength(16);
      expect(proposals.filter((p) => p.status === "published")).toHaveLength(1);
      const budgetRefusals = fake
        .bodies()
        .flatMap(
          (b) =>
            (b as { messages?: { role: string; content?: unknown }[] })
              .messages ?? [],
        )
        .filter((m) => m.role === "tool")
        .map((m) => String(m.content))
        .filter((c) => c.includes("EXECUTION_BUDGET_EXHAUSTED"));
      expect(budgetRefusals).toHaveLength(1);
      // The one staged plan still published.
      const obs = await asOwner(
        owner,
        `SELECT count(*)::int AS n FROM app.skill_observations`,
      );
      expect(Number((obs[0] as { n: number }).n)).toBe(1);
    });

    it("a v3 (read-only) binding is refused by the mutation control but keeps its reads", async () => {
      const owner = ownerId();
      await createUser(owner);
      const graph = await seedGraph(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const turn = await askTurn(
        owner,
        document,
        block.id,
        `Q-v3-${randomUUID().slice(0, 8)}`,
      );
      const jobId = await jobIdForRun(turn.run.id);
      // Test-only SQL: downgrade the admitted binding to v3 (read-only) and put
      // the run into the claimed state the control expects.
      await asOwner(
        owner,
        `UPDATE app.agent_runs
       SET status = 'running', job_id = '${jobId}', attempt = 0,
           request = jsonb_set(
             request, '{personalContext}',
             ((request->'personalContext') - 'workspaceMutationSha256') || '{"version": 3}'::jsonb
           )
       WHERE id = '${turn.run.id}'`,
      );
      const { createWorkspaceMutationControl } =
        await import("./workspace-mutation.js");
      const { createWorkspaceReadControl } =
        await import("./workspace-read-budget.js");
      const identity = {
        db: createDb(appPool),
        principal: principalOf(owner),
        runId: turn.run.id,
        jobId,
        attempt: 0,
      };
      const mutationControl = createWorkspaceMutationControl(identity);
      const admission = await mutationControl.admitProposal("task-v3", {
        observations: [
          {
            kind: "inferred",
            skillId: graph.skillId,
            estimate: "partial",
            rationale: "x",
            expectedRevision: 0,
          },
        ],
      });
      // A v3 run is not authorized for staging at all.
      expect(admission).toBeNull();
      // The read control still accepts the same v3 run: reads are unaffected.
      const readControl = createWorkspaceReadControl(identity);
      expect(await readControl.authorize()).toBe(true);
      // No staging row was written.
      expect(await proposalsOf(owner, turn.run.id)).toHaveLength(0);
    });

    it("never publishes a staged proposal when the run deadline expired", async () => {
      const owner = ownerId();
      await createUser(owner);
      const graph = await seedGraph(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const question = `Q-deadline-${randomUUID().slice(0, 8)}`;
      fake.script(question, [{ text: "too late" }]);
      const turn = await askTurn(owner, document, block.id, question);
      const jobId = await jobIdForRun(turn.run.id);
      // Stage a proposal directly through the production control (run claimed).
      await asOwner(
        owner,
        `UPDATE app.agent_runs SET status = 'running', job_id = '${jobId}', attempt = 0 WHERE id = '${turn.run.id}'`,
      );
      const { createWorkspaceMutationControl } =
        await import("./workspace-mutation.js");
      const control = createWorkspaceMutationControl({
        db: createDb(appPool),
        principal: principalOf(owner),
        runId: turn.run.id,
        jobId,
        attempt: 0,
      });
      const admission = await control.admitProposal("task-deadline", {
        observations: [
          {
            kind: "inferred",
            skillId: graph.skillId,
            estimate: "acquired",
            rationale: "x",
            expectedRevision: 0,
          },
        ],
      });
      expect(admission?.kind).toBe("admitted");
      expect(admission?.receipt?.status).toBe("staged");
      // Expire the deadline, then deliver the job: the claim path terminalizes
      // RUN_TIMEOUT before any execution or publication.
      await asOwner(
        owner,
        `UPDATE app.agent_runs SET deadline_at = now() - interval '1 second' WHERE id = '${turn.run.id}'`,
      );
      await handleOwn(turn.run.id);
      const run = await readRun(turn.run.id, owner);
      expect(run.status).toBe("failed");
      expect(run.error_code).toBe("RUN_TIMEOUT");
      const obs = await asOwner(
        owner,
        `SELECT count(*)::int AS n FROM app.skill_observations`,
      );
      expect(Number((obs[0] as { n: number }).n)).toBe(0);
      const proposals = await proposalsOf(owner, turn.run.id);
      expect(proposals[0]!.status).toBe("rejected"); // never published
      expect(proposals[0]!.outcome).toMatchObject({
        reason: "RUN_ABANDONED",
      });
    });

    it("enforces owner isolation on the proposals table (FORCE RLS)", async () => {
      const owner = ownerId();
      const other = ownerId();
      await createUser(owner);
      await createUser(other);
      const graph = await seedGraph(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const turn = await askTurn(
        owner,
        document,
        block.id,
        `Q-rls-${randomUUID().slice(0, 8)}`,
      );
      const jobId = await jobIdForRun(turn.run.id);
      await asOwner(
        owner,
        `UPDATE app.agent_runs SET status = 'running', job_id = '${jobId}', attempt = 0 WHERE id = '${turn.run.id}'`,
      );
      const { createWorkspaceMutationControl } =
        await import("./workspace-mutation.js");
      const control = createWorkspaceMutationControl({
        db: createDb(appPool),
        principal: principalOf(owner),
        runId: turn.run.id,
        jobId,
        attempt: 0,
      });
      await control.admitProposal("task-rls", {
        observations: [
          {
            kind: "inferred",
            skillId: graph.skillId,
            estimate: "partial",
            rationale: "x",
            expectedRevision: 0,
          },
        ],
      });
      // The other learner cannot see the row.
      const seen = await asOwner(
        other,
        `SELECT count(*)::int AS n FROM app.workspace_mutation_proposals WHERE run_id = '${turn.run.id}'`,
      );
      expect(Number((seen[0] as { n: number }).n)).toBe(0);
      // And cannot write a row referencing the owner's run.
      const inserted = await asOwner(
        other,
        `INSERT INTO app.workspace_mutation_proposals
         (owner_id, run_id, task_id, proposal_id, content_sha256, status, plan, receipt)
       VALUES ('${other}', '${turn.run.id}', 'task-x', 'p', '${"ab".repeat(32)}', 'staged', '{}', '{}')`,
      ).catch((error: unknown) => error);
      expect(inserted).toBeInstanceOf(Error); // RLS/FK violation, never a silent write
    });

    it(
      "fails closed when the stored plan JSON is tampered while its content hash, task and proposal identities are preserved",
      { timeout: 90_000 },
      async () => {
        const owner = ownerId();
        await createUser(owner);
        const graph = await seedGraph(owner);
        const document = await generateAndPublish(owner);
        const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
        const conversation = await startConversation(repo, principalOf(owner), {
          documentId: document.id,
          revisionId: document.revisionId,
          blockId: block.id,
        });
        const question = `Q-plantamper-${randomUUID().slice(0, 8)}`;
        const plan = {
          observations: [
            {
              kind: "inferred",
              skillId: graph.skillId,
              estimate: "acquired",
              rationale: "Original rationale.",
              expectedRevision: 0,
            },
          ],
        };
        fake.script(question, [
          { toolCalls: [proposeCall("c-propose", plan)] },
          { text: "Should never publish." },
        ]);
        const turn = await askTurn(
          owner,
          document,
          block.id,
          question,
          conversation.id,
        );
        // Tamper the plan column (superuser only — the app role's grant is
        // column-scoped) between staging and lineage verification, preserving
        // content_sha256, task_id and proposal_id. The awaited hook makes the
        // tamper land before the worker sees the post-tool response.
        let tampered = false;
        fake.onRequest(async (_count, payload) => {
          const messages =
            (payload as { messages?: { role: string }[] }).messages ?? [];
          if (!tampered && messages.some((m) => m.role === "tool")) {
            tampered = true;
            await asSuper(
              `UPDATE app.workspace_mutation_proposals
               SET plan = jsonb_set(plan, '{observations,0,rationale}', '"TAMPERED BY REVIEW"')
               WHERE run_id = '${turn.run.id}'`,
            );
          }
        });
        await handleOwn(turn.run.id);
        fake.onRequest(() => {});

        const run = await readRun(turn.run.id, owner);
        expect(run.status).toBe("failed");
        expect(run.error_code).toBe("MUTATION_LINEAGE_INVALID");
        // Zero graph, evidence, mastery or memory mutations.
        expect(await mutationCounts(owner)).toEqual({
          skills: 1, // seed only
          relations: 2, // seed only
          observations: 0,
          mastery: 0,
          memory: 0,
          operations: 1, // seed only
        });
        const proposals = await proposalsOf(owner, turn.run.id);
        expect(proposals).toHaveLength(1);
        expect(proposals[0]!.status).toBe("rejected"); // never published
        expect(proposals[0]!.outcome).toMatchObject({
          reason: "RUN_ABANDONED",
        });
        expect(JSON.stringify(proposals[0]!.plan)).toContain(
          "TAMPERED BY REVIEW",
        );
        expect(proposals[0]!.content_sha256).toMatch(/^[0-9a-f]{64}$/);
        expect(proposals[0]!.proposal_id).toBe(
          `${turn.run.id}:${proposals[0]!.task_id}`,
        );
        // Immutable plan/hash privileges: the app role can neither rewrite
        // the plan nor the content hash.
        const planWrite = await asOwner(
          owner,
          `UPDATE app.workspace_mutation_proposals SET plan = '{}'::jsonb WHERE run_id = '${turn.run.id}'`,
        ).catch((error: unknown) => error);
        expect(planWrite).toBeInstanceOf(Error);
        const hashWrite = await asOwner(
          owner,
          `UPDATE app.workspace_mutation_proposals SET content_sha256 = '${"cd".repeat(32)}' WHERE run_id = '${turn.run.id}'`,
        ).catch((error: unknown) => error);
        expect(hashWrite).toBeInstanceOf(Error);
      },
    );

    it("re-verifies the reloaded plan hash inside the fenced publication path and fails closed", async () => {
      const owner = ownerId();
      await createUser(owner);
      const graph = await seedGraph(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const turn = await askTurn(
        owner,
        document,
        block.id,
        `Q-intx-${randomUUID().slice(0, 8)}`,
      );
      const jobId = await jobIdForRun(turn.run.id);
      await asOwner(
        owner,
        `UPDATE app.agent_runs SET status = 'running', job_id = '${jobId}', attempt = 0 WHERE id = '${turn.run.id}'`,
      );
      const { createWorkspaceMutationControl } =
        await import("./workspace-mutation.js");
      const control = createWorkspaceMutationControl({
        db: createDb(appPool),
        principal: principalOf(owner),
        runId: turn.run.id,
        jobId,
        attempt: 0,
      });
      const plan = {
        observations: [
          {
            kind: "inferred" as const,
            skillId: graph.skillId,
            estimate: "acquired" as const,
            rationale: "x",
            expectedRevision: 0,
          },
        ],
      };
      const admission = await control.admitProposal("task-intx", plan);
      expect(admission?.kind).toBe("admitted");
      expect(admission?.receipt?.status).toBe("staged");
      // Store-level tamper: plan JSON changed, hash and identities intact.
      await asSuper(
        `UPDATE app.workspace_mutation_proposals
           SET plan = jsonb_set(plan, '{observations,0,rationale}', '"TAMPERED"')
           WHERE run_id = '${turn.run.id}'`,
      );
      const {
        loadStagedProposalTx,
        planMatchesContentHash,
        publishStagedProposalTx,
      } = await import("./mutation-publication.js");
      const { withPrincipal } = await import("../db/principal.js");
      let publishError = "";
      await withPrincipal(createDb(appPool), principalOf(owner), async (tx) => {
        const row = await loadStagedProposalTx(tx, owner, turn.run.id);
        expect(row).not.toBeNull();
        // The in-transaction re-verification detects the divergence.
        expect(planMatchesContentHash(row!)).toBe(false);
        try {
          await publishStagedProposalTx(
            tx,
            principalOf(owner),
            turn.run.id,
            row!,
          );
        } catch (error) {
          publishError = (error as Error).message;
        }
        throw new Error("test-rollback");
      }).catch((error: unknown) => {
        expect((error as Error).message).toBe("test-rollback");
      });
      expect(publishError).toBe("MUTATION_LINEAGE_INVALID");
      expect(await mutationCounts(owner)).toMatchObject({
        observations: 0,
        mastery: 0,
        memory: 0,
      });
      expect((await proposalsOf(owner, turn.run.id))[0]!.status).toBe("staged");
    });

    it("settles a budget-refused staging as rejected in one transaction and never replays a stale accepted receipt", async () => {
      const owner = ownerId();
      await createUser(owner);
      const graph = await seedGraph(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const turn = await askTurn(
        owner,
        document,
        block.id,
        `Q-settle-${randomUUID().slice(0, 8)}`,
      );
      const jobId = await jobIdForRun(turn.run.id);
      await asOwner(
        owner,
        `UPDATE app.agent_runs SET status = 'running', job_id = '${jobId}', attempt = 0 WHERE id = '${turn.run.id}'`,
      );
      // Exhaust the shared 128 KiB result budget with four max-size calls.
      for (let i = 0; i < 4; i++) {
        await asOwner(
          owner,
          `INSERT INTO app.workspace_read_tool_calls (owner_id, run_id, task_id, operation, result_bytes)
             VALUES ('${owner}', '${turn.run.id}', 'seed-${i}', 'search_graph', 32768)`,
        );
      }
      const { createWorkspaceMutationControl } =
        await import("./workspace-mutation.js");
      const control = createWorkspaceMutationControl({
        db: createDb(appPool),
        principal: principalOf(owner),
        runId: turn.run.id,
        jobId,
        attempt: 0,
      });
      const plan = {
        observations: [
          {
            kind: "inferred" as const,
            skillId: graph.skillId,
            estimate: "partial" as const,
            rationale: "x",
            expectedRevision: 0,
          },
        ],
      };
      const first = await control.admitProposal("task-settle", plan);
      expect(first?.kind).toBe("refused");
      expect(first?.receipt).toEqual({
        status: "rejected",
        reason: "EXECUTION_BUDGET_EXHAUSTED",
      });
      // Deterministic replay of the same identity: the SAME rejected
      // receipt, derived from the durable decision — never a stale staged
      // one.
      const replay = await control.admitProposal("task-settle", plan);
      expect(replay?.kind).toBe("refused");
      expect(replay?.receipt).toEqual({
        status: "rejected",
        reason: "EXECUTION_BUDGET_EXHAUSTED",
      });
      const rows = await proposalsOf(owner, turn.run.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.status).toBe("rejected");
      expect(rows[0]!.outcome).toEqual({
        published: false,
        reason: "EXECUTION_BUDGET_EXHAUSTED",
      });
      // The immutable original receipt column keeps the staging-time
      // receipt; the effective receipt comes from status + outcome.
      expect(JSON.stringify(rows[0]!.plan)).toContain("partial");
      // Same identity with different content fails closed, row untouched.
      const conflict = await control.admitProposal("task-settle", {
        observations: [
          {
            kind: "inferred" as const,
            skillId: graph.skillId,
            estimate: "acquired" as const,
            rationale: "different content",
            expectedRevision: 0,
          },
        ],
      });
      expect(conflict?.receipt).toEqual({
        status: "rejected",
        reason: "MUTATION_IDENTITY_CONFLICT",
      });
      expect(await proposalsOf(owner, turn.run.id)).toHaveLength(1);
      // Budget accounting: the attempt was reserved, its result bytes were
      // NOT admitted (the budget was already exhausted).
      const ledger = await ledgerRowsOf(owner, turn.run.id);
      const proposeRow = ledger.find(
        (r) => r.operation === "propose_workspace_update",
      );
      expect(proposeRow).toBeDefined();
      expect(proposeRow!.result_bytes).toBe(0);
      expect(ledger.reduce((sum, r) => sum + r.result_bytes, 0)).toBe(
        4 * 32768,
      );
    });

    it("does not persist the payload of an oversized rejected plan", async () => {
      const owner = ownerId();
      await createUser(owner);
      const graph = await seedGraph(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const turn = await askTurn(
        owner,
        document,
        block.id,
        `Q-oversized-${randomUUID().slice(0, 8)}`,
      );
      const jobId = await jobIdForRun(turn.run.id);
      await asOwner(
        owner,
        `UPDATE app.agent_runs SET status = 'running', job_id = '${jobId}', attempt = 0 WHERE id = '${turn.run.id}'`,
      );
      const { createWorkspaceMutationControl, mutationPlanSha256 } =
        await import("./workspace-mutation.js");
      const control = createWorkspaceMutationControl({
        db: createDb(appPool),
        principal: principalOf(owner),
        runId: turn.run.id,
        jobId,
        attempt: 0,
      });
      // Schema-valid but over the 16 KiB canonical plan ceiling (and under
      // the 64 KiB raw-argument ceiling): 8 max-length rationales.
      const plan = {
        observations: Array.from({ length: 8 }, () => ({
          kind: "inferred" as const,
          skillId: graph.skillId,
          estimate: "partial" as const,
          rationale: "r".repeat(2_000),
          expectedRevision: 0,
        })),
      };
      const admission = await control.admitProposal("task-big", plan);
      expect(admission?.kind).toBe("admitted");
      expect(admission?.receipt).toEqual({
        status: "rejected",
        reason: "PLAN_TOO_LARGE",
      });
      const rows = await proposalsOf(owner, turn.run.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.status).toBe("rejected");
      // The oversized payload is not persisted; identity and hash are.
      expect(rows[0]!.plan).toEqual({ redacted: true });
      expect(rows[0]!.content_sha256).toBe(mutationPlanSha256(plan));
    });

    it(
      "M1: interruption before staging commits — recovery stages and publishes exactly once",
      { timeout: 120_000 },
      async () => {
        const owner = ownerId();
        await createUser(owner);
        const graph = await seedGraph(owner);
        const document = await generateAndPublish(owner);
        const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
        const conversation = await startConversation(repo, principalOf(owner), {
          documentId: document.id,
          revisionId: document.revisionId,
          blockId: block.id,
        });
        const question = `Q-m1-${randomUUID().slice(0, 8)}`;
        const plan = {
          observations: [
            {
              kind: "inferred",
              skillId: graph.skillId,
              estimate: "acquired",
              rationale: "M1 plan.",
              expectedRevision: 0,
            },
          ],
        };
        fake.script(question, [
          { toolCalls: [proposeCall("c-propose", plan)] },
          { text: "M1 recovered answer." },
        ]);
        const turn = await askTurn(
          owner,
          document,
          block.id,
          question,
          conversation.id,
        );
        // Kill the child the moment the first provider request arrives —
        // before any response bytes, so the tool never executed.
        const requestsBefore = fake.bodies().length;
        let killed = false;
        fake.onRequest((count) => {
          if (!killed && count === requestsBefore + 1) {
            killed = true;
            child.kill();
          }
        });
        const { child, exit, stderr } = spawnWorkerChild(turn.run.id);
        const result = await exit;
        expect(result.signal, `child stderr: ${stderr()}`).toBe("SIGTERM");
        fake.onRequest(() => {});
        // The killed child never received a response, but the script index
        // advanced when the (dead) socket's reply was computed — reset it so
        // the recovery's first request gets the tool call again.
        fake.script(question, [
          { toolCalls: [proposeCall("c-propose", plan)] },
          { text: "M1 recovered answer." },
        ]);
        // Boundary: nothing staged, nothing reserved, run still active.
        expect(await proposalsOf(owner, turn.run.id)).toHaveLength(0);
        expect(await ledgerRowsOf(owner, turn.run.id)).toHaveLength(0);
        expect((await readRun(turn.run.id, owner)).status).toBe("running");
        expect(await mutationCounts(owner)).toMatchObject({
          observations: 0,
          mastery: 0,
          memory: 0,
        });
        // Recovery: the whole native run re-executes, stages and publishes.
        await redeliver(turn.run.id, 0);
        const run = await readRun(turn.run.id, owner);
        expect(run.status).toBe("succeeded");
        expect(run.output?.text).toBe("M1 recovered answer.");
        const proposals = await proposalsOf(owner, turn.run.id);
        expect(proposals).toHaveLength(1);
        expect(proposals[0]!.status).toBe("published");
        expect(proposals[0]!.proposal_id).toBe(
          `${turn.run.id}:${proposals[0]!.task_id}`,
        );
        expect(await ledgerRowsOf(owner, turn.run.id)).toEqual([
          {
            task_id: proposals[0]!.task_id,
            operation: "propose_workspace_update",
            result_bytes: expect.any(Number),
          },
        ]);
        expect(await mutationCounts(owner)).toMatchObject({
          observations: 1,
          mastery: 1,
          operations: 2, // seed + observation
        });
        // Exactly once under redelivery.
        await redeliver(turn.run.id, 0);
        expect(await mutationCounts(owner)).toMatchObject({
          observations: 1,
          mastery: 1,
          operations: 2,
        });
        expect(await proposalsOf(owner, turn.run.id)).toHaveLength(1);
        void stderr;
      },
    );

    it(
      "M2/M3: staging committed but native result not durable — reexecution replays the original receipt and publishes exactly once",
      { timeout: 120_000 },
      async () => {
        const owner = ownerId();
        await createUser(owner);
        const graph = await seedGraph(owner);
        const document = await generateAndPublish(owner);
        const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
        const conversation = await startConversation(repo, principalOf(owner), {
          documentId: document.id,
          revisionId: document.revisionId,
          blockId: block.id,
        });
        const question = `Q-m2-${randomUUID().slice(0, 8)}`;
        const plan = {
          observations: [
            {
              kind: "inferred",
              skillId: graph.skillId,
              estimate: "acquired",
              rationale: "M2 plan.",
              expectedRevision: 0,
            },
          ],
        };
        fake.script(question, [
          { toolCalls: [proposeCall("c-propose", plan)] },
          { text: "M2 recovered answer." },
        ]);
        const bodiesBefore = fake.bodies().length;
        const turn = await askTurn(
          owner,
          document,
          block.id,
          question,
          conversation.id,
        );
        // The child aborts itself (real process termination) right after the
        // staging transaction commits — the native tool result is not durable.
        const { exit, stderr } = spawnWorkerChild(turn.run.id, {
          LEMMA_D3_ABORT_AFTER_SETTLE: "1",
        });
        const result = await exit;
        expectSeamTermination(result, stderr());
        // Boundary: PostgreSQL row staged, ledger reserved AND result bytes
        // admitted atomically; no native ToolResultEntry; run not terminal.
        const proposals = await proposalsOf(owner, turn.run.id);
        expect(proposals).toHaveLength(1);
        expect(proposals[0]!.status).toBe("staged");
        const ledger = await ledgerRowsOf(owner, turn.run.id);
        expect(ledger).toHaveLength(1);
        expect(ledger[0]!.operation).toBe("propose_workspace_update");
        expect(ledger[0]!.result_bytes).toBeGreaterThan(0);
        const native = await nativeStateOf(conversation.id, turn.run.id);
        expect(native.status).not.toBe("done");
        expect(native.toolResults).toHaveLength(0); // M2 boundary
        expect((await readRun(turn.run.id, owner)).status).toBe("running");
        // M3: recovery re-executes the safe tool; it must replay the original
        // effective receipt (already_staged), not re-validate against state.
        await redeliver(turn.run.id, 0);
        const run = await readRun(turn.run.id, owner);
        expect(run.status).toBe("succeeded");
        expect(run.output?.text).toBe("M2 recovered answer.");
        expect(
          wireToolTextsSince(bodiesBefore).some((c) =>
            c.includes('"already_staged"'),
          ),
        ).toBe(true);
        const after = await proposalsOf(owner, turn.run.id);
        expect(after).toHaveLength(1);
        expect(after[0]!.status).toBe("published");
        expect(after[0]!.content_sha256).toBe(proposals[0]!.content_sha256);
        // Consistent, replay-stable budget accounting: still exactly one
        // reserved call with the SAME bytes — the initial admission reserved
        // the maximum of the staged and already_staged receipt sizes, so the
        // replay re-admits idempotently without changing the ledger.
        const ledgerAfter = await ledgerRowsOf(owner, turn.run.id);
        expect(ledgerAfter).toEqual(ledger);
        expect(await mutationCounts(owner)).toMatchObject({
          observations: 1,
          mastery: 1,
          operations: 2,
        });
        // Exactly-once under further redelivery.
        await redeliver(turn.run.id, 0);
        expect(await mutationCounts(owner)).toMatchObject({
          observations: 1,
          mastery: 1,
          operations: 2,
        });
        expect((await proposalsOf(owner, turn.run.id))[0]!.status).toBe(
          "published",
        );
      },
    );

    it(
      "M4: recovery of a staging-rejected proposal replays the same rejected receipt — never a stale accepted one",
      { timeout: 120_000 },
      async () => {
        const owner = ownerId();
        const other = ownerId();
        await createUser(owner);
        await createUser(other);
        const otherGraph = await seedGraph(other);
        const document = await generateAndPublish(owner);
        const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
        const conversation = await startConversation(repo, principalOf(owner), {
          documentId: document.id,
          revisionId: document.revisionId,
          blockId: block.id,
        });
        const question = `Q-m4a-${randomUUID().slice(0, 8)}`;
        // Foreign reference: rejected at staging.
        const plan = {
          observations: [
            {
              kind: "inferred",
              skillId: otherGraph.skillId,
              estimate: "acquired",
              rationale: "Foreign skill.",
              expectedRevision: 0,
            },
          ],
        };
        fake.script(question, [
          { toolCalls: [proposeCall("c-propose", plan)] },
          { text: "M4 answer." },
        ]);
        const bodiesBefore = fake.bodies().length;
        const turn = await askTurn(
          owner,
          document,
          block.id,
          question,
          conversation.id,
        );
        const { exit, stderr } = spawnWorkerChild(turn.run.id, {
          LEMMA_D3_ABORT_AFTER_SETTLE: "1",
        });
        const result = await exit;
        expectSeamTermination(result, stderr());
        const proposals = await proposalsOf(owner, turn.run.id);
        expect(proposals).toHaveLength(1);
        expect(proposals[0]!.status).toBe("rejected");
        expect(proposals[0]!.outcome).toBeNull();
        const native = await nativeStateOf(conversation.id, turn.run.id);
        expect(native.toolResults).toHaveLength(0);
        // Recovery re-executes the rejected proposal: same rejected receipt on
        // the wire, run answer still commits, zero business mutations.
        await redeliver(turn.run.id, 0);
        const run = await readRun(turn.run.id, owner);
        expect(run.status).toBe("succeeded");
        const toolTexts = wireToolTextsSince(bodiesBefore);
        expect(toolTexts.some((c) => c.includes("FOREIGN_REFERENCE"))).toBe(
          true,
        );
        expect(toolTexts.some((c) => c.includes('"status":"staged"'))).toBe(
          false,
        );
        expect(await mutationCounts(owner)).toEqual({
          skills: 0, // only the OTHER owner was seeded
          relations: 0,
          observations: 0,
          mastery: 0,
          memory: 0,
          operations: 0,
        });
        expect((await proposalsOf(owner, turn.run.id))[0]!.status).toBe(
          "rejected",
        );
      },
    );

    it(
      "M4: exhausted result-byte budget settles staging rejected atomically; recovery stays consistent",
      { timeout: 120_000 },
      async () => {
        const owner = ownerId();
        await createUser(owner);
        const graph = await seedGraph(owner);
        const document = await generateAndPublish(owner);
        const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
        const conversation = await startConversation(repo, principalOf(owner), {
          documentId: document.id,
          revisionId: document.revisionId,
          blockId: block.id,
        });
        const question = `Q-m4b-${randomUUID().slice(0, 8)}`;
        const plan = {
          observations: [
            {
              kind: "inferred",
              skillId: graph.skillId,
              estimate: "partial",
              rationale: "M4b plan.",
              expectedRevision: 0,
            },
          ],
        };
        fake.script(question, [
          { toolCalls: [proposeCall("c-propose", plan)] },
          { text: "M4b answer." },
        ]);
        const bodiesBefore = fake.bodies().length;
        const turn = await askTurn(
          owner,
          document,
          block.id,
          question,
          conversation.id,
        );
        // Exhaust the shared 128 KiB result budget for this run.
        for (let i = 0; i < 4; i++) {
          await asOwner(
            owner,
            `INSERT INTO app.workspace_read_tool_calls (owner_id, run_id, task_id, operation, result_bytes)
             VALUES ('${owner}', '${turn.run.id}', 'seed-${i}', 'search_graph', 32768)`,
          );
        }
        const { exit, stderr } = spawnWorkerChild(turn.run.id, {
          LEMMA_D3_ABORT_AFTER_SETTLE: "1",
        });
        const result = await exit;
        expectSeamTermination(result, stderr());
        // The staging decision AND the failed byte admission settled in one
        // committed transaction: row rejected with the budget reason, the
        // immutable receipt column keeps the original staging receipt, and
        // the ledger row carries no result bytes.
        const proposals = await proposalsOf(owner, turn.run.id);
        expect(proposals).toHaveLength(1);
        expect(proposals[0]!.status).toBe("rejected");
        expect(proposals[0]!.outcome).toEqual({
          published: false,
          reason: "EXECUTION_BUDGET_EXHAUSTED",
        });
        const ledger = await ledgerRowsOf(owner, turn.run.id);
        const proposeRow = ledger.find(
          (r) => r.operation === "propose_workspace_update",
        );
        expect(proposeRow).toBeDefined();
        expect(proposeRow!.result_bytes).toBe(0);
        expect(ledger.reduce((s, r) => s + r.result_bytes, 0)).toBe(4 * 32768);
        const native = await nativeStateOf(conversation.id, turn.run.id);
        expect(native.toolResults).toHaveLength(0);
        // Recovery: the re-executed proposal is refused consistently — the
        // wire never shows a staged receipt, and no business mutation happens.
        await redeliver(turn.run.id, 0);
        const run = await readRun(turn.run.id, owner);
        expect(run.status).toBe("succeeded");
        expect(run.output?.text).toBe("M4b answer.");
        const toolTexts = wireToolTextsSince(bodiesBefore);
        expect(
          toolTexts.some((c) => c.includes("EXECUTION_BUDGET_EXHAUSTED")),
        ).toBe(true);
        expect(toolTexts.some((c) => c.includes('"status":"staged"'))).toBe(
          false,
        );
        expect(await mutationCounts(owner)).toMatchObject({
          observations: 0,
          mastery: 0,
          memory: 0,
          operations: 1,
        });
        const after = await proposalsOf(owner, turn.run.id);
        expect(after).toHaveLength(1);
        expect(after[0]!.status).toBe("rejected");
        // Budget accounting unchanged after recovery.
        const ledgerAfter = await ledgerRowsOf(owner, turn.run.id);
        expect(ledgerAfter).toEqual(ledger);
      },
    );

    it(
      "M6: interruption inside the fenced publication transaction before commit — rollback, then exactly-once publication",
      { timeout: 120_000 },
      async () => {
        const owner = ownerId();
        await createUser(owner);
        const graph = await seedGraph(owner);
        const document = await generateAndPublish(owner);
        const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
        const conversation = await startConversation(repo, principalOf(owner), {
          documentId: document.id,
          revisionId: document.revisionId,
          blockId: block.id,
        });
        const question = `Q-m6-${randomUUID().slice(0, 8)}`;
        const plan = {
          observations: [
            {
              kind: "inferred",
              skillId: graph.skillId,
              estimate: "acquired",
              rationale: "M6 plan.",
              expectedRevision: 0,
            },
          ],
        };
        fake.script(question, [
          { toolCalls: [proposeCall("c-propose", plan)] },
          { text: "M6 answer." },
        ]);
        const turn = await askTurn(
          owner,
          document,
          block.id,
          question,
          conversation.id,
        );
        // The child aborts inside the fenced successful-run transaction,
        // after the run-row success update but before commit.
        const { exit, stderr } = spawnWorkerChild(turn.run.id, {
          LEMMA_D3_ABORT_AT_PUBLICATION: "1",
        });
        const result = await exit;
        expectSeamTermination(result, stderr());
        // The whole fenced transaction rolled back: run not terminal, no
        // partial business mutation, proposal still staged.
        const run = await readRun(turn.run.id, owner);
        expect(run.status).toBe("running");
        expect(run.error_code).toBeNull();
        expect(await mutationCounts(owner)).toEqual({
          skills: 1,
          relations: 2,
          observations: 0,
          mastery: 0,
          memory: 0,
          operations: 1,
        });
        const proposals = await proposalsOf(owner, turn.run.id);
        expect(proposals).toHaveLength(1);
        expect(proposals[0]!.status).toBe("staged");
        // The native submission completed (inference finished before the fence).
        const native = await nativeStateOf(conversation.id, turn.run.id);
        expect(native.status).toBe("done");
        expect(native.toolResults).toHaveLength(1);
        // Recovery redelivers: the fenced publication now commits exactly once.
        await redeliver(turn.run.id, 0);
        const recovered = await readRun(turn.run.id, owner);
        expect(recovered.status).toBe("succeeded");
        expect(recovered.output?.text).toBe("M6 answer.");
        expect((await proposalsOf(owner, turn.run.id))[0]!.status).toBe(
          "published",
        );
        expect(await mutationCounts(owner)).toMatchObject({
          observations: 1,
          mastery: 1,
          operations: 2,
        });
        await redeliver(turn.run.id, 0);
        expect(await mutationCounts(owner)).toMatchObject({
          observations: 1,
          mastery: 1,
          operations: 2,
        });
      },
    );

    it(
      "M7: successful PostgreSQL commit followed by worker redelivery creates no duplicates",
      { timeout: 120_000 },
      async () => {
        const owner = ownerId();
        await createUser(owner);
        const graph = await seedGraph(owner);
        const document = await generateAndPublish(owner);
        const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
        const conversation = await startConversation(repo, principalOf(owner), {
          documentId: document.id,
          revisionId: document.revisionId,
          blockId: block.id,
        });
        const question = `Q-m7-${randomUUID().slice(0, 8)}`;
        const plan = {
          observations: [
            {
              kind: "inferred",
              skillId: graph.skillId,
              estimate: "acquired",
              rationale: "M7 plan.",
              expectedRevision: 0,
            },
          ],
        };
        fake.script(question, [
          { toolCalls: [proposeCall("c-propose", plan)] },
          { text: "M7 answer." },
        ]);
        const turn = await askTurn(
          owner,
          document,
          block.id,
          question,
          conversation.id,
        );
        // Uninterrupted child: the fenced publication commits.
        const { exit, stderr } = spawnWorkerChild(turn.run.id);
        const result = await exit;
        expect(result.code, `child stderr: ${stderr()}`).toBe(0);
        const run = await readRun(turn.run.id, owner);
        expect(run.status).toBe("succeeded");
        expect((await proposalsOf(owner, turn.run.id))[0]!.status).toBe(
          "published",
        );
        expect(await mutationCounts(owner)).toMatchObject({
          observations: 1,
          mastery: 1,
          operations: 2,
        });
        const ledger = await ledgerRowsOf(owner, turn.run.id);
        // M7: worker redelivery after the commit — no duplicate publication,
        // no duplicate observations/revisions/relations/idempotency records.
        await redeliver(turn.run.id, 0);
        expect((await readRun(turn.run.id, owner)).status).toBe("succeeded");
        expect(await mutationCounts(owner)).toMatchObject({
          observations: 1,
          mastery: 1,
          memory: 0,
          operations: 2,
        });
        expect(await proposalsOf(owner, turn.run.id)).toHaveLength(1);
        expect(await ledgerRowsOf(owner, turn.run.id)).toEqual(ledger);
      },
    );

    it(
      "R1: an oversized second proposal is redacted even when rejected with PLAN_ALREADY_STAGED, and the first plan still publishes",
      { timeout: 90_000 },
      async () => {
        const owner = ownerId();
        await createUser(owner);
        const graph = await seedGraph(owner);
        const document = await generateAndPublish(owner);
        const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
        const question = `Q-r1-${randomUUID().slice(0, 8)}`;
        const firstPlan = {
          observations: [
            {
              kind: "inferred",
              skillId: graph.skillId,
              estimate: "acquired",
              rationale: "First valid plan.",
              expectedRevision: 0,
            },
          ],
        };
        // Schema-valid but over the 16 KiB canonical ceiling (8 max-length
        // rationales) — and under the 64 KiB raw-argument ceiling.
        const oversizedPlan = {
          observations: Array.from({ length: 8 }, () => ({
            kind: "inferred",
            skillId: graph.skillId,
            estimate: "partial",
            rationale: "r".repeat(2_000),
            expectedRevision: 0,
          })),
        };
        fake.script(question, [
          { toolCalls: [proposeCall("c-first", firstPlan)] },
          { toolCalls: [proposeCall("c-big", oversizedPlan)] },
          { text: "First plan recorded; second refused." },
        ]);
        const turn = await askTurn(owner, document, block.id, question);
        await handleOwn(turn.run.id);
        const run = await readRun(turn.run.id, owner);
        expect(run.status).toBe("succeeded");
        const { mutationPlanSha256 } = await import("./workspace-mutation.js");
        const proposals = await proposalsOf(owner, turn.run.id);
        expect(proposals).toHaveLength(2);
        const byTask = new Map(proposals.map((p) => [p.task_id, p]));
        const first = [...byTask.entries()].find(
          ([, p]) => p.status === "published",
        );
        const big = [...byTask.entries()].find(
          ([, p]) => p.status === "rejected",
        );
        expect(first).toBeDefined();
        expect(big).toBeDefined();
        // The oversized payload is redacted INDEPENDENT of the rejection
        // reason; identity and content hash are preserved.
        expect(big![1].plan).toEqual({ redacted: true });
        expect(big![1].content_sha256).toBe(mutationPlanSha256(oversizedPlan));
        expect(big![1].outcome).toBeNull();
        const wire = wireToolTextsSince(fake.bodies().length - 3);
        expect(wire.some((c) => c.includes("PLAN_ALREADY_STAGED"))).toBe(true);
        // The first (valid) proposal remained publishable and published.
        expect(first![1].status).toBe("published");
        expect(first![1].content_sha256).toBe(mutationPlanSha256(firstPlan));
        expect(first![1].plan).not.toEqual({ redacted: true });
        expect(await mutationCounts(owner)).toMatchObject({
          observations: 1,
          mastery: 1,
          operations: 2,
        });
      },
    );

    it("R3: exact-boundary replay-stable admission — remaining budget fits the replay receipt exactly (admitted) or not (refused, never accepted-then-flipped)", async () => {
      const owner = ownerId();
      await createUser(owner);
      const graph = await seedGraph(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const { createWorkspaceMutationControl, mutationPlanSha256 } =
        await import("./workspace-mutation.js");
      const plan = {
        observations: [
          {
            kind: "inferred" as const,
            skillId: graph.skillId,
            estimate: "partial" as const,
            rationale: "x",
            expectedRevision: 0,
          },
        ],
      };
      const receiptText = (data: unknown) =>
        Buffer.byteLength(JSON.stringify({ ok: true, data }), "utf8");
      const seedBudget = async (runId: string, totalBytes: number) => {
        // 4 calls at the 32768 per-call ceiling cover up to 131072.
        await asOwner(
          owner,
          `INSERT INTO app.workspace_read_tool_calls (owner_id, run_id, task_id, operation, result_bytes)
             VALUES ('${owner}', '${runId}', 'seed-0', 'search_graph', 32768),
                    ('${owner}', '${runId}', 'seed-1', 'search_graph', 32768),
                    ('${owner}', '${runId}', 'seed-2', 'search_graph', 32768),
                    ('${owner}', '${runId}', 'seed-3', 'search_graph', ${totalBytes - 98304})`,
        );
      };
      const controlFor = (runId: string, jobId: string) =>
        createWorkspaceMutationControl({
          db: createDb(appPool),
          principal: principalOf(owner),
          runId,
          jobId,
          attempt: 0,
        });

      // Case A: remaining budget equals the replay receipt size exactly.
      const turnA = await askTurn(
        owner,
        document,
        block.id,
        `Q-r3a-${randomUUID().slice(0, 8)}`,
      );
      const jobA = await jobIdForRun(turnA.run.id);
      await asOwner(
        owner,
        `UPDATE app.agent_runs SET status = 'running', job_id = '${jobA}', attempt = 0 WHERE id = '${turnA.run.id}'`,
      );
      const proposalIdA = `${turnA.run.id}:task-r3`;
      const stagedReceiptA = {
        status: "staged",
        proposalId: proposalIdA,
        contentSha256: mutationPlanSha256(plan),
      };
      const originalBytes = receiptText(stagedReceiptA);
      const replayBytes = receiptText({
        ...stagedReceiptA,
        status: "already_staged",
      });
      expect(replayBytes).toBe(originalBytes + 8);
      await seedBudget(turnA.run.id, 128 * 1024 - replayBytes);
      const controlA = controlFor(turnA.run.id, jobA);
      const admitA = await controlA.admitProposal("task-r3", plan);
      expect(admitA?.kind).toBe("admitted");
      expect(admitA?.receipt?.status).toBe("staged");
      // The ledger reserved the MAXIMUM of both receipt representations.
      const ledgerA = await ledgerRowsOf(owner, turnA.run.id);
      const proposeA = ledgerA.find(
        (r) => r.operation === "propose_workspace_update",
      );
      expect(proposeA!.result_bytes).toBe(replayBytes);
      // Replay re-admits idempotently at the same bytes.
      const replayA = await controlA.admitProposal("task-r3", plan);
      expect(replayA?.kind).toBe("admitted");
      expect(replayA?.receipt).toMatchObject({ status: "already_staged" });
      expect(await ledgerRowsOf(owner, turnA.run.id)).toEqual(ledgerA);

      // Case B: remaining budget fits only the ORIGINAL receipt, not the
      // replay one — the proposal must be refused up front (settled
      // rejected), never accepted-then-flipped after recovery.
      const turnB = await askTurn(
        owner,
        document,
        block.id,
        `Q-r3b-${randomUUID().slice(0, 8)}`,
      );
      const jobB = await jobIdForRun(turnB.run.id);
      await asOwner(
        owner,
        `UPDATE app.agent_runs SET status = 'running', job_id = '${jobB}', attempt = 0 WHERE id = '${turnB.run.id}'`,
      );
      await seedBudget(turnB.run.id, 128 * 1024 - originalBytes);
      const controlB = controlFor(turnB.run.id, jobB);
      const admitB = await controlB.admitProposal("task-r3", plan);
      expect(admitB?.kind).toBe("refused");
      expect(admitB?.receipt).toEqual({
        status: "rejected",
        reason: "EXECUTION_BUDGET_EXHAUSTED",
      });
      const rowsB = await proposalsOf(owner, turnB.run.id);
      expect(rowsB).toHaveLength(1);
      expect(rowsB[0]!.status).toBe("rejected");
      expect(rowsB[0]!.outcome).toEqual({
        published: false,
        reason: "EXECUTION_BUDGET_EXHAUSTED",
      });
      const ledgerB = await ledgerRowsOf(owner, turnB.run.id);
      expect(
        ledgerB.find((r) => r.operation === "propose_workspace_update")!
          .result_bytes,
      ).toBe(0);
      // Replay keeps the same settled rejected receipt — never a staged
      // one (the small rejected receipt may be byte-admitted, but the
      // durable decision is unchanged).
      const replayB = await controlB.admitProposal("task-r3", plan);
      expect(replayB?.receipt).toEqual({
        status: "rejected",
        reason: "EXECUTION_BUDGET_EXHAUSTED",
      });
      expect((await proposalsOf(owner, turnB.run.id))[0]!.status).toBe(
        "rejected",
      );
    });

    it(
      "R3: tight-budget accepted staging survives real process termination and replays within budget",
      { timeout: 120_000 },
      async () => {
        const owner = ownerId();
        await createUser(owner);
        const graph = await seedGraph(owner);
        const document = await generateAndPublish(owner);
        const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
        const conversation = await startConversation(repo, principalOf(owner), {
          documentId: document.id,
          revisionId: document.revisionId,
          blockId: block.id,
        });
        const question = `Q-r3c-${randomUUID().slice(0, 8)}`;
        const plan = {
          observations: [
            {
              kind: "inferred",
              skillId: graph.skillId,
              estimate: "acquired",
              rationale: "Tight budget plan.",
              expectedRevision: 0,
            },
          ],
        };
        fake.script(question, [
          { toolCalls: [proposeCall("c-propose", plan)] },
          { text: "R3 recovered answer." },
        ]);
        const turn = await askTurn(
          owner,
          document,
          block.id,
          question,
          conversation.id,
        );
        // Leave exactly 200 bytes of the shared 128 KiB result budget — more
        // than either receipt representation needs, less than comfortable.
        await asOwner(
          owner,
          `INSERT INTO app.workspace_read_tool_calls (owner_id, run_id, task_id, operation, result_bytes)
           VALUES ('${owner}', '${turn.run.id}', 'seed-0', 'search_graph', 32768),
                  ('${owner}', '${turn.run.id}', 'seed-1', 'search_graph', 32768),
                  ('${owner}', '${turn.run.id}', 'seed-2', 'search_graph', 32768),
                  ('${owner}', '${turn.run.id}', 'seed-3', 'search_graph', 32568)`,
        );
        // Assert exactly 200 remaining bytes before launching the child.
        const seededTotal = await asOwner(
          owner,
          `SELECT COALESCE(sum(result_bytes), 0)::int AS total FROM app.workspace_read_tool_calls WHERE run_id = '${turn.run.id}'`,
        );
        expect(Number((seededTotal[0] as { total: number }).total)).toBe(
          128 * 1024 - 200,
        );
        const { exit, stderr } = spawnWorkerChild(turn.run.id, {
          LEMMA_D3_ABORT_AFTER_SETTLE: "1",
        });
        const result = await exit;
        expectSeamTermination(result, stderr());
        // The staging was ACCEPTED under the tight budget (the max of both
        // receipt sizes was reserved) and the native result is not durable.
        const proposals = await proposalsOf(owner, turn.run.id);
        expect(proposals[0]!.status).toBe("staged");
        const ledger = await ledgerRowsOf(owner, turn.run.id);
        const proposeRow = ledger.find(
          (r) => r.operation === "propose_workspace_update",
        );
        expect(proposeRow).toBeDefined();
        expect(proposeRow!.result_bytes).toBeGreaterThan(0);
        expect(proposeRow!.result_bytes).toBeLessThanOrEqual(200);
        expect(
          ledger.reduce((sum, r) => sum + r.result_bytes, 0),
        ).toBeLessThanOrEqual(128 * 1024);
        const native = await nativeStateOf(conversation.id, turn.run.id);
        expect(native.toolResults).toHaveLength(0);
        // Recovery replays already_staged within the reserved budget and
        // publishes exactly once.
        await redeliver(turn.run.id, 0);
        const run = await readRun(turn.run.id, owner);
        expect(run.status).toBe("succeeded");
        expect(
          wireToolTextsSince(fake.bodies().length - 2).some((c) =>
            c.includes('"already_staged"'),
          ),
        ).toBe(true);
        expect((await proposalsOf(owner, turn.run.id))[0]!.status).toBe(
          "published",
        );
        expect(await ledgerRowsOf(owner, turn.run.id)).toEqual(ledger);
        expect(await mutationCounts(owner)).toMatchObject({
          observations: 1,
          mastery: 1,
          operations: 2,
        });
        await redeliver(turn.run.id, 0);
        expect(await mutationCounts(owner)).toMatchObject({
          observations: 1,
          operations: 2,
        });
      },
    );

    it("R2: classifies only controlled 4xx domain rejections as proposal rejections — 5xx and non-ApiError failures are internal", async () => {
      const { isControlledPublicationRejection } =
        await import("./mutation-publication.js");
      const { ApiError } = await import("../http/errors.js");
      expect(
        isControlledPublicationRejection(
          new ApiError(409, "STALE_REVISION", "stale"),
        ),
      ).toBe(true);
      expect(
        isControlledPublicationRejection(
          new ApiError(409, "GRAPH_CYCLE", "cycle"),
        ),
      ).toBe(true);
      expect(
        isControlledPublicationRejection(
          new ApiError(422, "POLICY_REJECTED", "policy"),
        ),
      ).toBe(true);
      expect(
        isControlledPublicationRejection(
          new ApiError(422, "SOURCE_NOT_TEXTUAL", "attachment-only source"),
        ),
      ).toBe(true);
      expect(
        isControlledPublicationRejection(
          new ApiError(422, "ASSESSMENT_RUN_NOT_SUCCEEDED", "assessment"),
        ),
      ).toBe(true);
      expect(
        isControlledPublicationRejection(new ApiError(404, "NOT_FOUND", "x")),
      ).toBe(true);
      expect(
        isControlledPublicationRejection(
          new ApiError(500, "PROJECTION_DRIFT", "drift"),
        ),
      ).toBe(false);
      expect(
        isControlledPublicationRejection(
          new ApiError(500, "UNSUPPORTED_POLICY_VERSION", "policy"),
        ),
      ).toBe(false);
      expect(isControlledPublicationRejection(new Error("boom"))).toBe(false);
      expect(
        isControlledPublicationRejection(new ApiError(503, "UNAVAILABLE", "x")),
      ).toBe(false);
    });

    it(
      "R2: an internal failure during fenced publication fails the whole transaction closed (no answer, no partial mutation, proposal stays staged)",
      { timeout: 90_000 },
      async () => {
        const owner = ownerId();
        await createUser(owner);
        const graph = await seedGraph(owner);
        const document = await generateAndPublish(owner);
        const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
        const conversation = await startConversation(repo, principalOf(owner), {
          documentId: document.id,
          revisionId: document.revisionId,
          blockId: block.id,
        });
        const question = `Q-r2-${randomUUID().slice(0, 8)}`;
        const plan = {
          observations: [
            {
              kind: "inferred",
              skillId: graph.skillId,
              estimate: "acquired",
              rationale: "Will hit an internal failure.",
              expectedRevision: 0,
            },
          ],
        };
        fake.script(question, [
          { toolCalls: [proposeCall("c-propose", plan)] },
          { text: "Answer that must not commit." },
        ]);
        const turn = await askTurn(
          owner,
          document,
          block.id,
          question,
          conversation.id,
        );
        // Simulate an internal (non-domain) failure inside the publication
        // transaction: the app role loses INSERT on the observation ledger.
        await asSuper(
          `REVOKE INSERT ON app.skill_observations FROM ${roles.app}`,
        );
        try {
          await handleOwn(turn.run.id);
        } finally {
          await asSuper(
            `GRANT INSERT ON app.skill_observations TO ${roles.app}`,
          );
        }
        const run = await readRun(turn.run.id, owner);
        expect(run.status).toBe("failed");
        expect(run.error_code).toBe("PROVIDER_FAILED");
        // No answer publication and no successful run transition survived.
        const answers = await asOwner(
          owner,
          `SELECT count(*)::int AS n FROM app.tutor_messages WHERE conversation_id = '${conversation.id}' AND role = 'answer'`,
        );
        expect(Number((answers[0] as { n: number }).n)).toBe(0);
        // A failed run rejects the abandoned proposal without publishing it.
        const proposals = await proposalsOf(owner, turn.run.id);
        expect(proposals).toHaveLength(1);
        expect(proposals[0]!.status).toBe("rejected");
        expect(proposals[0]!.outcome).toMatchObject({
          reason: "RUN_ABANDONED",
        });
        // No business rows and no graph-operation claims survived.
        expect(await mutationCounts(owner)).toEqual({
          skills: 1,
          relations: 2,
          observations: 0,
          mastery: 0,
          memory: 0,
          operations: 1, // seed only — the rolled-back claim did not survive
        });
      },
    );

    it(
      "R5: attachment-only tutor turn as demonstrated source — controlled SOURCE_NOT_TEXTUAL rejection keeps the run and answer",
      { timeout: 90_000 },
      async () => {
        const owner = ownerId();
        await createUser(owner);
        const graph = await seedGraph(owner);
        const document = await generateAndPublish(owner);
        const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
        // 1. A handwritten-only (attachment-only) tutor turn, run to success
        //    through the production worker.
        const snapshotBase = {
          pageKey: {
            documentId: document.id,
            revisionId: document.revisionId,
            layoutId: "boox-go103-v1",
            pageId: "page-1",
          },
          blocks: [block.id],
          strokes: [
            {
              id: "stroke-1",
              tool: "pen" as const,
              order: 0,
              samples: [[0.1, 0.2, 0, 0.5]] as [
                number,
                number,
                number | null,
                number | null,
              ][],
            },
          ],
        };
        const snapshot = {
          ...snapshotBase,
          signature: createHash("sha256")
            .update(canonicalJson(snapshotBase))
            .digest("hex"),
        };
        fake.script("", [{ text: "Ink-only answer." }]);
        const inkConversation = await startConversation(
          repo,
          principalOf(owner),
          {
            documentId: document.id,
            revisionId: document.revisionId,
            blockId: block.id,
          },
        );
        const inkTurn = await createContextualAsk(
          repo,
          principalOf(owner),
          {
            idempotencyKey: randomUUID(),
            documentId: document.id,
            revisionId: document.revisionId,
            blockId: block.id,
            question: "",
            conversationId: inkConversation.id,
            attachments: [{ kind: "ink", snapshot }],
          },
          MAX_RUN_SECONDS,
          5,
        );
        await handleOwn(inkTurn.run.id);
        const inkRun = await readRun(inkTurn.run.id, owner);
        expect(inkRun.status).toBe("succeeded");
        // The committed learner-authored question for that turn is empty.
        const questionRows = await asOwner(
          owner,
          `SELECT text FROM app.tutor_messages WHERE run_id = '${inkTurn.run.id}' AND role = 'question'`,
        );
        expect((questionRows[0] as { text: string }).text.trim().length).toBe(
          0,
        );
        // 2. A later turn proposes demonstrated evidence sourced from that
        //    attachment-only turn.
        const question = `Q-r5-${randomUUID().slice(0, 8)}`;
        const plan = {
          observations: [
            {
              kind: "demonstrated",
              skillId: graph.skillId,
              source: { kind: "tutor_question", runId: inkTurn.run.id },
              outcome: "correct",
              autonomy: "independent",
              rationale: "Sourced from the ink-only turn.",
            },
          ],
        };
        fake.script(question, [
          { toolCalls: [proposeCall("c-propose", plan)] },
          { text: "Cannot use that as evidence, but here is the answer." },
        ]);
        const conversation = await startConversation(repo, principalOf(owner), {
          documentId: document.id,
          revisionId: document.revisionId,
          blockId: block.id,
        });
        const turn = await askTurn(
          owner,
          document,
          block.id,
          question,
          conversation.id,
        );
        await handleOwn(turn.run.id);
        // The run succeeds and the answer commits.
        const run = await readRun(turn.run.id, owner);
        expect(run.status).toBe("succeeded");
        expect(run.output?.text).toBe(
          "Cannot use that as evidence, but here is the answer.",
        );
        const answers = await asOwner(
          owner,
          `SELECT count(*)::int AS n FROM app.tutor_messages WHERE conversation_id = '${conversation.id}' AND role = 'answer' AND run_id = '${turn.run.id}'`,
        );
        expect(Number((answers[0] as { n: number }).n)).toBe(1);
        // The proposal is rejected with the controlled domain reason.
        const proposals = await proposalsOf(owner, turn.run.id);
        expect(proposals).toHaveLength(1);
        expect(proposals[0]!.status).toBe("rejected");
        expect(proposals[0]!.outcome).toEqual({
          published: false,
          reason: "SOURCE_NOT_TEXTUAL",
        });
        // No business mutation survived.
        expect(await mutationCounts(owner)).toEqual({
          skills: 1,
          relations: 2,
          observations: 0,
          mastery: 0,
          memory: 0,
          operations: 1, // seed only
        });
      },
    );

    it(
      "M6b: interruption AFTER a real business mutation but before commit — full rollback, then exactly-once publication of the whole multi-section plan",
      { timeout: 120_000 },
      async () => {
        const owner = ownerId();
        await createUser(owner);
        const graph = await seedGraph(owner);
        const document = await generateAndPublish(owner);
        const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
        const conversation = await startConversation(repo, principalOf(owner), {
          documentId: document.id,
          revisionId: document.revisionId,
          blockId: block.id,
        });
        const question = `Q-m6b-${randomUUID().slice(0, 8)}`;
        // Multi-section plan: graph addition + evidence/mastery + USER.md.
        const plan = {
          graphAddition: {
            domains: [{ ref: "optics", name: "Optics" }],
            concepts: [
              {
                ref: "psf",
                name: "Point spread function",
                definition: "The diffraction image of a point source.",
              },
            ],
            skills: [
              {
                ref: "explain-psf",
                capability: "Explain what a point spread function is",
                criterion: "Correct qualitative explanation",
                depth: "foundational",
              },
            ],
            relations: [
              {
                kind: "domain_concept",
                domainRef: "optics",
                conceptRef: "psf",
              },
              {
                kind: "concept_skill",
                conceptRef: "psf",
                skillRef: "explain-psf",
              },
            ],
          },
          observations: [
            {
              kind: "inferred",
              skillId: graph.skillId,
              estimate: "acquired",
              rationale: "M6b observation.",
              expectedRevision: 0,
            },
          ],
          memoryUpdate: {
            content: "# USER.md\n\nExploring optics now.",
            expectedRevision: 0,
            rationale: "M6b memory.",
          },
        };
        fake.script(question, [
          { toolCalls: [proposeCall("c-propose", plan)] },
          { text: "M6b answer." },
        ]);
        const turn = await askTurn(
          owner,
          document,
          block.id,
          question,
          conversation.id,
        );
        // Terminate the child after the graph addition executed but before
        // the observations/memory/commit.
        const { exit, stderr } = spawnWorkerChild(turn.run.id, {
          LEMMA_D3_ABORT_AFTER_MUTATION: "graph.addition",
        });
        const result = await exit;
        expectSeamTermination(result, stderr());
        // ALL business writes rolled back, including the executed graph
        // addition and its operation claim.
        expect(await mutationCounts(owner)).toEqual({
          skills: 1,
          relations: 2,
          observations: 0,
          mastery: 0,
          memory: 0,
          operations: 1, // seed only — no partial claim/settlement survived
        });
        // No answer message and no successful run transition survived.
        const answers = await asOwner(
          owner,
          `SELECT count(*)::int AS n FROM app.tutor_messages WHERE conversation_id = '${conversation.id}' AND role = 'answer'`,
        );
        expect(Number((answers[0] as { n: number }).n)).toBe(0);
        const run = await readRun(turn.run.id, owner);
        expect(run.status).toBe("running");
        expect(run.error_code).toBeNull();
        // The proposal remains staged; native lineage remains recoverable.
        const proposals = await proposalsOf(owner, turn.run.id);
        expect(proposals).toHaveLength(1);
        expect(proposals[0]!.status).toBe("staged");
        const native = await nativeStateOf(conversation.id, turn.run.id);
        expect(native.status).toBe("done");
        expect(native.toolResults).toHaveLength(1);
        // Redelivery publishes the ENTIRE plan exactly once.
        await redeliver(turn.run.id, 0);
        const recovered = await readRun(turn.run.id, owner);
        expect(recovered.status).toBe("succeeded");
        expect(recovered.output?.text).toBe("M6b answer.");
        const answersAfter = await asOwner(
          owner,
          `SELECT count(*)::int AS n FROM app.tutor_messages WHERE conversation_id = '${conversation.id}' AND role = 'answer'`,
        );
        expect(Number((answersAfter[0] as { n: number }).n)).toBe(1);
        const published = await proposalsOf(owner, turn.run.id);
        expect(published).toHaveLength(1);
        expect(published[0]!.status).toBe("published");
        expect(published[0]!.outcome?.published).toBe(true);
        expect(await mutationCounts(owner)).toEqual({
          skills: 2, // seed + explain-psf
          relations: 4, // seed 2 + domain_concept + concept_skill
          observations: 1,
          mastery: 1,
          memory: 1,
          operations: 4, // seed + graph.addition + observation + memory.update
        });
        // Further redelivery produces no duplicates.
        await redeliver(turn.run.id, 0);
        expect(await mutationCounts(owner)).toEqual({
          skills: 2,
          relations: 4,
          observations: 1,
          mastery: 1,
          memory: 1,
          operations: 4,
        });
        expect(await proposalsOf(owner, turn.run.id)).toHaveLength(1);
      },
    );
  },
);
