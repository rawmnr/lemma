import { randomBytes, randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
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
  atlasDomainPageSchema,
  globalConversationTurnSchema,
  runSummarySchema,
  tutorConversationDetailSchema,
  tutorConversationSchema,
} from "@lemma/contracts";
import type { Auth } from "../auth/auth.js";
import { createApp, type AppContext } from "../app.js";
import { loadConfig } from "../config.js";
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
  createContextualAsk,
  generateConversationTitleIfFirstAnswer,
  getConversationDetail,
  listGlobalConversations,
  listSubjectConversations,
  type AskRepo,
} from "../ask/ask-service.js";
import {
  getRunDetail,
  requestCancelRun,
  type RunRepo,
} from "../runs/runs-service.js";
import { admitAutomaticReflection } from "../reflection/reflection-service.js";
import { DEFAULT_REFLECTION_POLICY } from "../reflection/reflection-policy.js";
import {
  completeOnboarding,
  getOnboardingState,
  skipOnboarding,
  startLearningConversation,
  startOnboarding,
  type OnboardingRepo,
} from "./onboarding-service.js";
import {
  getPersonalMemoryDocument,
  updatePersonalMemoryDocument,
} from "../memory/memory-service.js";
import {
  correctSkillMastery,
  getSkillMastery,
  listSkillObservations,
  recordInferredEstimate,
} from "../mastery/mastery-service.js";
import { applyGraphAddition } from "../graph/graph-service.js";
import { createAgentReadHandlers } from "../agent-read/agent-read.js";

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
  | { toolCalls: { id: string; name: string; args: unknown }[] }
  | { error: true }
  | { reasoning: { tokens: number; text: string } };

/**
 * Deterministic wire-capturing fake provider. Replies are scripted per
 * learner question (the JSON first-turn envelope carries `question`; later
 * turns are the bare question string). `onRequest` fires on every request so
 * tests can interleave state changes at exact wire boundaries.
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
      max_tokens?: number;
      messages?: { role: string; content?: unknown }[];
    };
    bodies.push(payload);
    await hook?.(bodies.length, payload);
    const systemText = (payload.messages ?? [])
      .filter((m) => m.role === "system")
      .map((m) => String(m.content ?? ""))
      .join("\n");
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
      : {
          text: `ok (${systemText.includes("onboarding") ? "onboarding" : "other"})`,
        };
    // The status decision must precede any write; a scripted failure is a
    // plain 500 so the turn itself stays green while the title call fails.
    if ("error" in reply) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "scripted provider failure" }));
      return;
    }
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
    } else if ("reasoning" in reply) {
      // Issue #82 provider contract: the model spends reasoning tokens
      // before emitting any text. A max_tokens budget that cannot cover
      // reasoning + title truncates with finish_reason "length" and no
      // content — the exact OpenRouter evidence behind TITLE_EMPTY.
      const budget =
        typeof payload.max_tokens === "number" ? payload.max_tokens : 0;
      chunk({ reasoning: "I need respond title only <=80 chars..." }, null);
      if (budget <= reply.reasoning.tokens) {
        chunk({}, "length", {
          prompt_tokens: 10,
          completion_tokens: budget,
          total_tokens: 10 + budget,
        });
      } else {
        chunk({ content: reply.reasoning.text }, null);
        chunk({}, "stop", {
          prompt_tokens: 10,
          completion_tokens: reply.reasoning.tokens + 5,
          total_tokens: 15 + reply.reasoning.tokens,
        });
      }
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
  "P2.0-E conversational onboarding & global conversations (real PostgreSQL + Pi Durable + production worker)",
  () => {
    const suffix = randomUUID().slice(0, 8);
    const dbName = `lemma_p2e_${suffix}`;
    const roles = {
      migrator: `lemma_p2e_migrator_${suffix}`,
      app: `lemma_p2e_app_${suffix}`,
      pgboss: `lemma_p2e_pgboss_${suffix}`,
    };
    const passwords = {
      migrator: randomBytes(16).toString("hex"),
      app: `lemma_p2e_app_pw_${suffix}`,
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
    let migratorUrl: string;
    let bossRuntime: BossRuntime;
    let envelope: Envelope;
    let repo: RunRepo;
    let askRepo: AskRepo;
    let onboardingRepo: OnboardingRepo;
    let workerCtx: WorkerContext;
    let fake: Awaited<ReturnType<typeof startScriptedProvider>>;
    let fastModelId: string;
    let deadModelId: string;
    let app: ReturnType<typeof createApp>;
    let currentSession: { id: string; role: "learner" | "admin" } | null = null;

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
    const handleOwn = async (runId: string, queue?: string): Promise<void> => {
      const job = await fetchOwnJob(runId, queue);
      expect(job).not.toBeNull();
      await handleDiagnosticJob(
        workerCtx,
        pseudoJob(job!),
        new AbortController().signal,
      );
    };
    /**
     * P2.0-F (#58): commits the fenced-success writes of a real admitted turn
     * (run status flip + answer message) WITHOUT the title finalization, so a
     * test can deterministically arrange the race state (answers committed,
     * claim not yet run) and then drive generateConversationTitleIfFirstAnswer
     * directly — which is exactly the delayed-first-finalization window the
     * worker's success transaction opens. The queued job is cancelled instead
     * of handled.
     */
    const commitTurnAnswer = async (
      owner: string,
      conversationId: string,
      runId: string,
      text: string,
    ): Promise<void> => {
      await asOwner(
        owner,
        `UPDATE app.agent_runs
           SET status = 'succeeded', finished_at = now(), updated_at = now()
           WHERE id = '${runId}'`,
      );
      await asOwner(
        owner,
        `INSERT INTO app.tutor_messages
           (owner_id, conversation_id, run_id, role, text)
         VALUES ($1, $2, $3, 'answer', $4)`,
        [owner, conversationId, runId, text],
      );
      const job = await fetchOwnJob(runId);
      if (job) await bossRuntime.boss.cancel(INTERACTIVE_QUEUE, job.id);
    };
    const readRun = async (id: string, owner: string) => {
      const rows = await asOwner(
        owner,
        `SELECT id, status, error_code, output FROM app.agent_runs WHERE id = '${id}'`,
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

    const http = async (
      method: string,
      path: string,
      body?: unknown,
    ): Promise<{ status: number; body: Record<string, unknown> }> => {
      const response = await app.request(path, {
        method,
        headers: {
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          origin: "http://localhost:3000",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return {
        status: response.status,
        body: (await response.json()) as Record<string, unknown>,
      };
    };
    const asLearnerHttp = (id: string) => {
      currentSession = { id, role: "learner" };
    };
    /**
     * P2.0-F (#58): true when a captured provider request is the bounded
     * title-generation call (identified by its system prompt), so turn-wire
     * assertions can filter it out. Title generation never changes the turn
     * requests themselves.
     */
    const isTitleGenerationBody = (body: unknown): boolean => {
      if (typeof body !== "object" || body === null || !("messages" in body))
        return false;
      const messages = body.messages;
      if (!Array.isArray(messages)) return false;
      return messages.some(
        (message) =>
          typeof message === "object" &&
          message !== null &&
          "role" in message &&
          message.role === "system" &&
          "content" in message &&
          typeof message.content === "string" &&
          message.content.includes("conversation-title"),
      );
    };
    const turnBodies = (bodies: unknown[]) =>
      bodies.filter((body) => !isTitleGenerationBody(body));

    beforeAll(async () => {
      superClient = new Client({ connectionString: superUrl });
      await superClient.connect();
      const parsed = new URL(superUrl!);
      await superClient.query(`CREATE DATABASE ${dbName}`);
      migratorUrl = connString(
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
      for (const file of ALL_MIGRATIONS) await apply(file);

      appClient = new Client({ connectionString: appUrl });
      await appClient.connect();
      await appClient.query(`SELECT set_config('app.principal_id', '', true)`);
      appPool = createPool(appUrl, "lemma-test-p2e-app");
      const db = createDb(appPool);
      repo = { db, boss: null as never };
      askRepo = { db };
      onboardingRepo = { db };

      const ownerPool = createPool(
        connString(parsed, dbName, roles.pgboss, passwords.pgboss),
        "lemma-test-p2e-pgboss-owner",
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
      fake = await startScriptedProvider();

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
      fastModelId = await seed("p2e-fake", `${fake.url}/v1`);
      deadModelId = await seed("p2e-dead", "http://127.0.0.1:1/v1");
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
        log: () => undefined,
        piDurableDir: join(tmpdir(), `lemma-pi-p2e-${suffix}`),
      };

      // HTTP app with a mutable stub session (like the graph suite).
      const stubAuth = {
        handler: async () =>
          new Response(JSON.stringify({ error: "not-found" }), { status: 404 }),
        api: {
          getSession: async () => {
            const session = currentSession;
            if (session === null) return null;
            return {
              user: {
                id: session.id,
                name: "Learner",
                email: `${session.id}@lemma.test`,
                role: session.role,
                banned: false,
                createdAt: new Date(),
              },
            };
          },
        },
      } as unknown as Auth;
      const config = loadConfig({
        DATABASE_URL: appUrl,
        BETTER_AUTH_SECRET: "0123456789abcdef0123456789abcdef0123456789abcdef",
      });
      const ctx: AppContext = {
        config,
        db,
        pool: appPool,
        auth: stubAuth,
        boss: bossRuntime.boss,
        envelope,
        repo,
      };
      app = createApp(ctx);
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

    it("resumes archived onboarding in a fresh conversation and keeps the old transcript", async () => {
      const owner = ownerId();
      await createUser(owner);
      asLearnerHttp(owner);
      const start = await http("POST", "/api/onboarding/start");
      const archived = (start.body["conversation"] as { id: string }).id;
      const send = (conversationId: string, question: string) =>
        http("POST", "/api/ask", {
          conversationId,
          intent: "onboarding",
          idempotencyKey: randomUUID(),
          question,
        });
      const first = await send(archived, "What should I learn first?");
      await handleOwn(first.body["id"] as string);
      await asOwner(
        owner,
        "UPDATE app.tutor_conversations SET archived_at = now() WHERE id = $1",
        [archived],
      );
      expect(await send(archived, "Can I still send?")).toMatchObject({
        status: 409,
      });

      const resumed = await http("POST", "/api/onboarding/start");
      expect(resumed.status).toBe(200);
      const fresh = (resumed.body["conversation"] as { id: string }).id;
      expect(fresh).not.toBe(archived);
      expect(resumed.body["state"]).toMatchObject({
        status: "active",
        conversationId: fresh,
      });
      const next = await send(fresh, "A fresh start");
      await handleOwn(next.body["id"] as string);
      expect(await readRun(next.body["id"] as string, owner)).toMatchObject({
        status: "succeeded",
      });

      const history = await http("GET", `/api/ask/conversations/${archived}`);
      expect(history).toMatchObject({
        status: 200,
        body: {
          turns: [
            { question: "What should I learn first?", status: "succeeded" },
          ],
        },
      });
    });

    it("tracks the explicit onboarding lifecycle and resumes without duplicates", async () => {
      const owner = ownerId();
      await createUser(owner);
      asLearnerHttp(owner);

      // Sparse default: not started, no row needed.
      const initial = await http("GET", "/api/onboarding");
      expect(initial.status).toBe(200);
      expect(initial.body["status"]).toBe("not_started");
      expect(initial.body["conversationId"]).toBeNull();

      // Start: active + one global onboarding conversation.
      const start = await http("POST", "/api/onboarding/start");
      expect(start.status).toBe(200);
      expect(start.body["state"]).toMatchObject({ status: "active" });
      const conversation = start.body["conversation"] as Record<
        string,
        unknown
      >;
      expect(conversation["kind"]).toBe("global");
      expect(conversation["intent"]).toBe("onboarding");
      expect(conversation["documentId"]).toBeNull();
      expect(start.body["state"]).toMatchObject({
        conversationId: conversation["id"],
      });

      // Start again (e.g. after a restart): resumes the SAME conversation, no duplicate.
      const restart = await http("POST", "/api/onboarding/start");
      expect(restart.status).toBe(200);
      expect(
        (restart.body["conversation"] as Record<string, unknown>)["id"],
      ).toBe(conversation["id"]);
      const rows = await asOwner(
        owner,
        `SELECT count(*)::int AS n FROM app.tutor_conversations WHERE owner_id = '${owner}' AND kind = 'global' AND intent = 'onboarding'`,
      );
      expect((rows[0] as { n: number }).n).toBe(1);

      // Complete is explicit and idempotent; USER.md emptiness plays no role.
      const completed = await http("POST", "/api/onboarding/complete");
      expect(completed.status).toBe(200);
      expect(completed.body["status"]).toBe("completed");
      const again = await http("POST", "/api/onboarding/complete");
      expect(again.body["status"]).toBe("completed");
      // Completed is sticky against skip.
      const skipAfter = await http("POST", "/api/onboarding/skip");
      expect(skipAfter.status).toBe(409);

      // Service-level state agrees.
      const state = await getOnboardingState(
        onboardingRepo,
        principalOf(owner),
      );
      expect(state.status).toBe("completed");
      expect(state.conversationId).toBe(conversation["id"]);

      // A second learner is isolated: its own sparse default, cannot see ours.
      const other = ownerId();
      await createUser(other);
      const otherState = await getOnboardingState(
        onboardingRepo,
        principalOf(other),
      );
      expect(otherState.status).toBe("not_started");
      asLearnerHttp(other);
      const foreign = await http("GET", "/api/onboarding");
      expect(foreign.body["status"]).toBe("not_started");
      // Cross-owner completion of a not-started onboarding is a conflict.
      const otherComplete = await http("POST", "/api/onboarding/complete");
      expect(otherComplete.status).toBe(409);
      // Skip from not_started is allowed: immediate learning without onboarding.
      const skipped = await http("POST", "/api/onboarding/skip");
      expect(skipped.body["status"]).toBe("skipped");
      const reskip = await http("POST", "/api/onboarding/skip");
      expect(reskip.body["status"]).toBe("skipped");
    });

    it("admits global turns with intent validation and idempotent replay", async () => {
      const owner = ownerId();
      await createUser(owner);
      asLearnerHttp(owner);

      // Global learning conversation over HTTP.
      const conv = await http("POST", "/api/ask/conversations", {
        intent: "learning",
      });
      expect(conv.status).toBe(201);
      const conversation = conv.body as Record<string, unknown>;
      expect(conversation["kind"]).toBe("global");
      expect(conversation["intent"]).toBe("learning");

      const key = randomUUID();
      const turn = await http("POST", "/api/ask", {
        idempotencyKey: key,
        conversationId: conversation["id"],
        intent: "learning",
        question: "I want to learn about fluid mechanics.",
      });
      expect(turn.status).toBe(201);
      expect(turn.body["id"]).toBeDefined();
      expect(turn.body["conversationId"]).toBe(conversation["id"]);
      expect(turn.body["intent"]).toBe("learning");
      expect(turn.body["status"]).toBe("queued");
      expect(turn.body["answer"]).toBeNull();
      const runId = turn.body["id"] as string;

      // Replay: same key + same request replays the original run.
      const replay = await http("POST", "/api/ask", {
        idempotencyKey: key,
        conversationId: conversation["id"],
        intent: "learning",
        question: "I want to learn about fluid mechanics.",
      });
      expect(replay.status).toBe(200);
      expect(replay.body["id"]).toBe(runId);

      // Same key, different question: rejected, never silently replayed.
      const conflict = await http("POST", "/api/ask", {
        idempotencyKey: key,
        conversationId: conversation["id"],
        intent: "learning",
        question: "Something else entirely.",
      });
      expect(conflict.status).toBe(409);

      // Intent mismatch with the conversation: 409.
      const mismatch = await http("POST", "/api/ask", {
        idempotencyKey: randomUUID(),
        conversationId: conversation["id"],
        intent: "onboarding",
        question: "Wrong intent.",
      });
      expect(mismatch.status).toBe(409);
      expect((mismatch.body["error"] as string) ?? "").toContain(
        "CONVERSATION_INTENT_MISMATCH",
      );

      // Anchors on a global conversation: 409.
      const anchored = await http("POST", "/api/ask", {
        idempotencyKey: randomUUID(),
        conversationId: conversation["id"],
        intent: "learning",
        documentId: randomUUID(),
        revisionId: randomUUID(),
        blockId: randomUUID(),
        question: "Anchored?",
      });
      expect(anchored.status).toBe(409);

      // Standalone ask without anchors: contract 400.
      const standalone = await http("POST", "/api/ask", {
        idempotencyKey: randomUUID(),
        question: "No anchor at all.",
      });
      expect(standalone.status).toBe(400);

      // Unknown conversation: 404.
      const unknown = await http("POST", "/api/ask", {
        idempotencyKey: randomUUID(),
        conversationId: randomUUID(),
        intent: "learning",
        question: "Hello?",
      });
      expect(unknown.status).toBe(404);

      // Global conversations list.
      const list = await http("GET", "/api/ask/conversations?kind=global");
      expect(list.status).toBe(200);
      const items = list.body as unknown as {
        id: string;
        kind: string;
        intent: string;
      }[];
      expect(items.some((c) => c.id === conversation["id"])).toBe(true);

      // Service-level listing agrees.
      const serviceList = await listGlobalConversations(
        askRepo,
        principalOf(owner),
      );
      expect(serviceList[0]?.id).toBe(conversation["id"]);
      expect(serviceList[0]?.kind).toBe("global");

      // Cancel the queued turn so later tests are not blocked by budgets.
      await http("POST", `/api/runs/${runId}/cancel`);
    });

    it("P2.0-F: starts conversations with a typed subject and rejects foreign or unknown entity ids", async () => {
      const owner = ownerId();
      await createUser(owner);
      asLearnerHttp(owner);
      const addition = await applyGraphAddition(
        { db: repo.db },
        principalOf(owner),
        {
          idempotencyKey: randomUUID(),
          domains: [{ ref: "d", name: "Astronomy" }],
          concepts: [
            {
              ref: "c",
              name: "Solar wind",
              definition: "Plasma flow from the Sun.",
            },
          ],
          skills: [
            {
              ref: "s",
              capability: "Explain the solar wind",
              criterion: "Correct statement.",
              depth: "foundational",
            },
          ],
          relations: [
            { kind: "domain_concept", domainRef: "d", conceptRef: "c" },
            { kind: "concept_skill", conceptRef: "c", skillRef: "s" },
          ],
        },
      );
      const conceptId = addition.concepts[0]!.id;
      const domainId = addition.domains[0]!.id;
      const skillId = addition.skills[0]!.id;

      const created = await http("POST", "/api/ask/conversations", {
        intent: "learning",
        subject: { kind: "concept", id: conceptId },
      });
      expect(created.status).toBe(201);
      expect(created.body["kind"]).toBe("global");
      expect(created.body["subject"]).toEqual({
        kind: "concept",
        id: conceptId,
      });
      expect(created.body["title"]).toBeNull();

      // Every kind round-trips through the onboarding learning-conversation
      // route (the Atlas CTA entry point).
      for (const [kind, id] of [
        ["domain", domainId],
        ["concept", conceptId],
        ["skill", skillId],
      ] as const) {
        const viaOnboarding = await http(
          "POST",
          "/api/onboarding/learning-conversation",
          { subject: { kind, id } },
        );
        expect(viaOnboarding.status).toBe(201);
        expect(viaOnboarding.body["subject"]).toEqual({ kind, id });
      }
      const noContentType = await app.request(
        new Request("http://localhost/api/onboarding/learning-conversation", {
          method: "POST",
          headers: { origin: "http://localhost:3000" },
          body: new TextEncoder().encode(
            JSON.stringify({ subject: { kind: "domain", id: domainId } }),
          ),
        }),
      );
      expect(noContentType.status).toBe(201);
      expect((await noContentType.json()).subject).toEqual({
        kind: "domain",
        id: domainId,
      });
      const malformedNoContentType = await app.request(
        new Request("http://localhost/api/onboarding/learning-conversation", {
          method: "POST",
          headers: { origin: "http://localhost:3000" },
          body: new Uint8Array([0x7b]),
        }),
      );
      expect(malformedNoContentType.status).toBe(400);
      expect((await malformedNoContentType.json()).error).toBe("INVALID_JSON");

      const extraField = await http(
        "POST",
        "/api/onboarding/learning-conversation",
        { subject: { kind: "domain", id: domainId }, extra: true },
      );
      expect(extraField.status).toBe(400);
      expect(extraField.body["error"]).toBe("VALIDATION_ERROR");
      const whitespaceBody = await app.request(
        "/api/onboarding/learning-conversation",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "http://localhost:3000",
          },
          body: " ",
        },
      );
      expect(whitespaceBody.status).toBe(400);
      expect((await whitespaceBody.json())["error"]).toBe("INVALID_JSON");

      // Unknown entity: 404 ENTITY_NOT_FOUND — existence is database-checked
      // by the composite owner FK, never a client label decision.
      const unknown = await http("POST", "/api/ask/conversations", {
        intent: "learning",
        subject: { kind: "concept", id: randomUUID() },
      });
      expect(unknown.status).toBe(404);
      expect((unknown.body["error"] as string) ?? "").toContain(
        "ENTITY_NOT_FOUND",
      );

      // A foreign owner's entity id never authorizes a subject: 404.
      const other = ownerId();
      await createUser(other);
      const foreign = await applyGraphAddition(
        { db: repo.db },
        principalOf(other),
        {
          idempotencyKey: randomUUID(),
          concepts: [
            { ref: "x", name: "Foreign concept", definition: "Not yours." },
          ],
        },
      );
      const stolen = await http("POST", "/api/ask/conversations", {
        intent: "learning",
        subject: { kind: "concept", id: foreign.concepts[0]!.id },
      });
      expect(stolen.status).toBe(404);
    });

    it("P2.0-F: lists the conversations of one entity, owner-scoped and keyset-paginated", async () => {
      const owner = ownerId();
      await createUser(owner);
      asLearnerHttp(owner);
      const addition = await applyGraphAddition(
        { db: repo.db },
        principalOf(owner),
        {
          idempotencyKey: randomUUID(),
          concepts: [
            {
              ref: "c",
              name: "Solar wind",
              definition: "Plasma from the Sun.",
            },
            {
              ref: "u",
              name: "Unrelated",
              definition: "A different topic.",
            },
          ],
          skills: [
            {
              ref: "s1",
              capability: "Explain the solar wind",
              criterion: "Correct statement.",
              depth: "foundational",
            },
            {
              ref: "s2",
              capability: "Explain an unrelated topic",
              criterion: "Correct statement.",
              depth: "foundational",
            },
          ],
          relations: [
            { kind: "concept_skill", conceptRef: "c", skillRef: "s1" },
            { kind: "concept_skill", conceptRef: "u", skillRef: "s2" },
          ],
        },
      );
      const conceptId = addition.concepts[0]!.id;
      const otherConceptId = addition.concepts[1]!.id;

      const created: string[] = [];
      for (let i = 0; i < 5; i++) {
        const res = await http("POST", "/api/ask/conversations", {
          intent: "learning",
          subject: { kind: "concept", id: conceptId },
        });
        expect(res.status).toBe(201);
        created.push(res.body["id"] as string);
      }
      // Conversations on another entity or without a subject never match.
      await http("POST", "/api/ask/conversations", {
        intent: "learning",
        subject: { kind: "concept", id: otherConceptId },
      });
      await http("POST", "/api/ask/conversations", { intent: "learning" });

      const getPage = async (extra: string) => {
        const response = await http(
          "GET",
          `/api/ask/conversations?kind=subject&subjectKind=concept&subjectId=${conceptId}${extra}`,
        );
        expect(response.status).toBe(200);
        return response.body as {
          conversations: { id: string }[];
          nextBefore: string | null;
        };
      };
      const first = await getPage("&limit=2");
      expect(first.conversations).toHaveLength(2);
      expect(first.nextBefore).not.toBeNull();
      const seen = new Set(first.conversations.map((c) => c.id));
      let before = first.nextBefore;
      while (before !== null) {
        const next = await getPage(
          `&limit=2&before=${encodeURIComponent(before)}`,
        );
        for (const conversation of next.conversations) {
          expect(seen.has(conversation.id)).toBe(false);
          seen.add(conversation.id);
        }
        before = next.nextBefore;
      }
      expect(seen.size).toBe(5);

      // Service-level read agrees and stays owner-scoped.
      const servicePage = await listSubjectConversations(
        askRepo,
        principalOf(owner),
        { kind: "concept", id: conceptId },
        { limit: 50 },
      );
      expect(servicePage.conversations).toHaveLength(5);

      // Another learner sees an empty page for the same entity, never an
      // error and never another owner's conversations.
      const other = ownerId();
      await createUser(other);
      asLearnerHttp(other);
      const foreign = await http(
        "GET",
        `/api/ask/conversations?kind=subject&subjectKind=concept&subjectId=${conceptId}`,
      );
      expect(foreign.status).toBe(200);
      expect(
        (foreign.body as { conversations: unknown[] }).conversations,
      ).toHaveLength(0);
      asLearnerHttp(owner);

      // Invalid parameters are rejected at the boundary.
      const bad = await http(
        "GET",
        `/api/ask/conversations?kind=subject&subjectKind=concept&subjectId=nope`,
      );
      expect(bad.status).toBe(400);
    });

    it("P2.0-F: generates a short title after the first committed answer and never overwrites it", async () => {
      const owner = ownerId();
      await createUser(owner);
      asLearnerHttp(owner);
      const addition = await applyGraphAddition(
        { db: repo.db },
        principalOf(owner),
        {
          idempotencyKey: randomUUID(),
          concepts: [
            {
              ref: "sw",
              name: "Solar wind",
              definition: "Plasma from the Sun.",
            },
          ],
          skills: [
            {
              ref: "s1",
              capability: "Explain the solar wind",
              criterion: "Correct statement.",
              depth: "foundational",
            },
          ],
          relations: [
            { kind: "concept_skill", conceptRef: "sw", skillRef: "s1" },
          ],
        },
      );
      const conceptId = addition.concepts[0]!.id;

      const created = await http("POST", "/api/ask/conversations", {
        intent: "learning",
        subject: { kind: "concept", id: conceptId },
      });
      expect(created.status).toBe(201);
      const conversationId = created.body["id"] as string;
      expect(created.body["title"]).toBeNull();

      const question = "What is the solar wind?";
      fake.script(question, [
        { text: "The solar wind is a stream of charged particles." },
      ]);
      fake.script(
        `The learner's first question in the conversation:\n${question}`,
        [{ text: "Vent solaire" }],
      );

      const turn = await http("POST", "/api/ask", {
        idempotencyKey: randomUUID(),
        conversationId,
        intent: "learning",
        question,
      });
      expect(turn.status).toBe(201);
      const runId = turn.body["id"] as string;
      await handleOwn(runId);

      const run = await readRun(runId, owner);
      expect(run.status).toBe("succeeded");
      const detail = await getConversationDetail(
        askRepo,
        principalOf(owner),
        conversationId,
      );
      expect(detail?.conversation.title).toBe("Vent solaire");
      expect(detail?.turns[0]?.answer?.text).toBe(
        "The solar wind is a stream of charged particles.",
      );

      // A second committed answer never overwrites the title.
      const secondQuestion = "Where does the solar wind come from?";
      fake.script(secondQuestion, [{ text: "From the Sun's corona." }]);
      const turn2 = await http("POST", "/api/ask", {
        idempotencyKey: randomUUID(),
        conversationId,
        intent: "learning",
        question: secondQuestion,
      });
      await handleOwn(turn2.body["id"] as string);
      const detail2 = await getConversationDetail(
        askRepo,
        principalOf(owner),
        conversationId,
      );
      expect(detail2?.conversation.title).toBe("Vent solaire");

      // The entity conversation list carries the title (and the fallback
      // contract keeps the shape for untitled conversations).
      const list = await http(
        "GET",
        `/api/ask/conversations?kind=subject&subjectKind=concept&subjectId=${conceptId}`,
      );
      const items = list.body as {
        conversations: { id: string; title: string | null }[];
      };
      expect(
        items.conversations.find((c) => c.id === conversationId)?.title,
      ).toBe("Vent solaire");
    });

    it("P2.0-Q6 (#82): a reasoning-model title call succeeds within the raised output budget and persists", async () => {
      const owner = ownerId();
      await createUser(owner);
      asLearnerHttp(owner);

      // The routed model's output_limit is 128 in this suite, so the title
      // cap is min(128, MAX_CONVERSATION_TITLE_OUTPUT_TOKENS). The scripted
      // reasoning model spends 100 tokens before emitting text: at the old
      // 64-token title cap the provider truncated with finish_reason
      // "length" and no content (TITLE_EMPTY, title NULL, fail-soft); with
      // the raised cap the title is emitted and persisted.
      const question = "What is the solar wind?";
      fake.script(question, [
        { text: "The solar wind is a stream of charged particles." },
      ]);
      fake.script(
        `The learner's first question in the conversation:\n${question}`,
        [{ reasoning: { tokens: 100, text: "Vent solaire" } }],
      );

      const created = await http("POST", "/api/ask/conversations", {
        intent: "learning",
      });
      expect(created.status).toBe(201);
      const conversationId = created.body["id"] as string;
      const bodiesBefore = fake.bodies().length;
      const turn = await http("POST", "/api/ask", {
        idempotencyKey: randomUUID(),
        conversationId,
        intent: "learning",
        question,
      });
      expect(turn.status).toBe(201);
      await handleOwn(turn.body["id"] as string);

      const run = await readRun(turn.body["id"] as string, owner);
      expect(run.status).toBe("succeeded");
      const detail = await getConversationDetail(
        askRepo,
        principalOf(owner),
        conversationId,
      );
      // The committed turn is unaffected either way (fail-soft contract).
      expect(detail?.turns[0]?.answer?.text).toBe(
        "The solar wind is a stream of charged particles.",
      );
      expect(detail?.conversation.title).toBe("Vent solaire");

      // Exactly one title provider call for this turn: no retry loop was
      // added, and the wire carried the route-bounded cap
      // (min(128, title cap)), never an unbounded value.
      const titleCalls = fake
        .bodies()
        .slice(bodiesBefore)
        .filter(isTitleGenerationBody);
      expect(titleCalls).toHaveLength(1);
      expect((titleCalls[0] as { max_tokens?: number }).max_tokens).toBe(128);
    }, 60_000);

    it("P2.0-F: fail-soft title generation leaves title NULL and the turn succeeded", async () => {
      const owner = ownerId();
      await createUser(owner);
      asLearnerHttp(owner);

      // Provider failure for the title call: the turn still succeeds with
      // its committed answer and the title stays NULL.
      const question = "Why is the sky blue?";
      fake.script(question, [{ text: "Rayleigh scattering." }]);
      fake.script(
        `The learner's first question in the conversation:\n${question}`,
        [{ error: true }],
      );
      const created = await http("POST", "/api/ask/conversations", {
        intent: "learning",
      });
      const conversationId = created.body["id"] as string;
      const turn = await http("POST", "/api/ask", {
        idempotencyKey: randomUUID(),
        conversationId,
        intent: "learning",
        question,
      });
      await handleOwn(turn.body["id"] as string);
      const run = await readRun(turn.body["id"] as string, owner);
      expect(run.status).toBe("succeeded");
      const detail = await getConversationDetail(
        askRepo,
        principalOf(owner),
        conversationId,
      );
      expect(detail?.conversation.title).toBeNull();
      expect(detail?.turns[0]?.answer?.text).toBe("Rayleigh scattering.");

      // Oversized generated title is rejected at the bound; the second turn
      // never retries the generation (once per conversation).
      const q2 = "Why is the sea salty?";
      fake.script(q2, [{ text: "Dissolved minerals." }]);
      fake.script(`The learner's first question in the conversation:\n${q2}`, [
        { text: "x".repeat(90) },
      ]);
      const created2 = await http("POST", "/api/ask/conversations", {
        intent: "learning",
      });
      const conversation2 = created2.body["id"] as string;
      const turn2 = await http("POST", "/api/ask", {
        idempotencyKey: randomUUID(),
        conversationId: conversation2,
        intent: "learning",
        question: q2,
      });
      await handleOwn(turn2.body["id"] as string);
      let detail2 = await getConversationDetail(
        askRepo,
        principalOf(owner),
        conversation2,
      );
      expect(detail2?.conversation.title).toBeNull();

      const q3 = "What makes a star shine?";
      fake.script(q3, [{ text: "Fusion." }]);
      const turn3 = await http("POST", "/api/ask", {
        idempotencyKey: randomUUID(),
        conversationId: conversation2,
        intent: "learning",
        question: q3,
      });
      await handleOwn(turn3.body["id"] as string);
      detail2 = await getConversationDetail(
        askRepo,
        principalOf(owner),
        conversation2,
      );
      expect(detail2?.conversation.title).toBeNull();
      expect(detail2?.turns).toHaveLength(2);
    }, 60_000);
    it("P2.0-F (#58): replaying the first-answer finalization after a title-provider failure never calls the provider twice", async () => {
      const owner = ownerId();
      await createUser(owner);
      asLearnerHttp(owner);

      const question = "What causes the aurora borealis?";
      fake.script(question, [{ text: "Charged particles from the Sun." }]);
      fake.script(
        `The learner's first question in the conversation:\n${question}`,
        [{ error: true }],
      );
      const created = await http("POST", "/api/ask/conversations", {
        intent: "learning",
      });
      const conversationId = created.body["id"] as string;
      const turn = await http("POST", "/api/ask", {
        idempotencyKey: randomUUID(),
        conversationId,
        intent: "learning",
        question,
      });
      const runId = turn.body["id"] as string;
      // The provider server is shared across the suite, so count only the
      // bodies added from here on.
      const bodiesBeforeTurn = fake.bodies().length;
      await handleOwn(runId);

      // First finalization: the title provider failed, but the turn was
      // already committed as succeeded and the attempt was claimed.
      const titleCallsAfterTurn = fake
        .bodies()
        .slice(bodiesBeforeTurn)
        .filter(isTitleGenerationBody).length;
      expect(titleCallsAfterTurn).toBe(1);
      expect((await readRun(runId, owner)).status).toBe("succeeded");
      let detail = await getConversationDetail(
        askRepo,
        principalOf(owner),
        conversationId,
      );
      expect(detail?.conversation.title).toBeNull();
      expect(detail?.turns[0]?.answer?.text).toBe(
        "Charged particles from the Sun.",
      );
      const claim = await asOwner(
        owner,
        `SELECT title_attempted_at FROM app.tutor_conversations WHERE id = '${conversationId}'`,
      );
      expect(claim[0]).toMatchObject({
        title_attempted_at: expect.anything(),
      });

      // Replay of the same first-answer finalization (job redelivery): the
      // exactly-once claim must short-circuit before any provider call.
      let replayProviderCalls = 0;
      await generateConversationTitleIfFirstAnswer(
        { db: repo.db },
        principalOf(owner),
        runId,
        conversationId,
        () => {
          replayProviderCalls += 1;
          throw new Error("provider failed");
        },
        { signal: new AbortController().signal },
      );
      expect(replayProviderCalls).toBe(0);
      expect(
        fake.bodies().slice(bodiesBeforeTurn).filter(isTitleGenerationBody),
      ).toHaveLength(titleCallsAfterTurn);

      // Nothing changed: still no title, committed answer and run intact.
      detail = await getConversationDetail(
        askRepo,
        principalOf(owner),
        conversationId,
      );
      expect(detail?.conversation.title).toBeNull();
      expect(detail?.turns[0]?.answer?.text).toBe(
        "Charged particles from the Sun.",
      );
      expect((await readRun(runId, owner)).status).toBe("succeeded");
    }, 60_000);

    it("publishes a follow-up while the first turn's title provider is blocked", async () => {
      const owner = ownerId();
      await createUser(owner);
      asLearnerHttp(owner);
      const created = await http("POST", "/api/ask/conversations", {
        intent: "learning",
      });
      const conversationId = created.body["id"] as string;
      const send = (question: string) =>
        http("POST", "/api/ask", {
          conversationId,
          intent: "learning",
          idempotencyKey: randomUUID(),
          question,
        });
      const first = await send("A first question about light");
      let reachedTitle = () => {};
      let releaseTitle = () => {};
      const titleBlocked = new Promise<void>((resolve) => {
        reachedTitle = resolve;
      });
      const titleReleased = new Promise<void>((resolve) => {
        releaseTitle = resolve;
      });
      fake.onRequest(async (_count, body) => {
        if (!isTitleGenerationBody(body)) return;
        reachedTitle();
        await titleReleased;
      });
      const processing = handleOwn(first.body["id"] as string);
      let followUp: Promise<void> | undefined;
      try {
        await Promise.race([
          titleBlocked,
          processing.then(() => {
            throw new Error("First turn did not reach the title provider");
          }),
        ]);
        const second = await send("A follow-up about light");
        expect(second.status).toBe(201);
        followUp = handleOwn(second.body["id"] as string);
        await expect
          .poll(
            async () =>
              (await readRun(second.body["id"] as string, owner)).status,
            { timeout: 2_000 },
          )
          .toBe("succeeded");
        const detail = await getConversationDetail(
          askRepo,
          principalOf(owner),
          conversationId,
        );
        expect(detail?.turns.map((turn) => turn.status)).toEqual([
          "succeeded",
          "succeeded",
        ]);
        expect(detail?.conversation.title).toBeNull();
      } finally {
        fake.onRequest(() => undefined);
        releaseTitle();
        await Promise.all([processing, followUp]);
      }
    });

    it("P2.0-F (#58): a delayed first-answer finalization claims after a later answer committed; later turns cannot claim", async () => {
      const owner = ownerId();
      await createUser(owner);
      asLearnerHttp(owner);

      // #58 race state: the first turn's answer is committed, its
      // finalization is delayed past the commit (title generation runs after
      // the success transaction), and BEFORE its claim runs the second turn
      // is admitted and commits its answer too. The claim must key on the
      // earliest committed question that has an answer, not on a total answer
      // count of one.
      const question = "What causes the aurora borealis?";
      const created = await http("POST", "/api/ask/conversations", {
        intent: "learning",
      });
      expect(created.status).toBe(201);
      const conversationId = created.body["id"] as string;
      expect(created.body["title"]).toBeNull();

      const turn1 = await http("POST", "/api/ask", {
        idempotencyKey: randomUUID(),
        conversationId,
        intent: "learning",
        question,
      });
      const runId1 = turn1.body["id"] as string;
      await commitTurnAnswer(
        owner,
        conversationId,
        runId1,
        "Charged particles from the Sun.",
      );
      const turn2 = await http("POST", "/api/ask", {
        idempotencyKey: randomUUID(),
        conversationId,
        intent: "learning",
        question: "Where does the aurora come from?",
      });
      const runId2 = turn2.body["id"] as string;
      await commitTurnAnswer(owner, conversationId, runId2, "From the Sun.");

      // Both answers committed, no attempt recorded yet: exactly what the
      // delayed first finalization observes.
      const messages = await asOwner(
        owner,
        `SELECT role FROM app.tutor_messages WHERE conversation_id = '${conversationId}' ORDER BY created_at, id`,
      );
      expect((messages as { role: string }[]).map((m) => m.role)).toEqual([
        "question",
        "answer",
        "question",
        "answer",
      ]);
      const conv = await asOwner(
        owner,
        `SELECT title, title_attempted_at FROM app.tutor_conversations WHERE id = '${conversationId}'`,
      );
      expect(conv[0]).toEqual({ title: null, title_attempted_at: null });

      // The first finalization claims despite the second committed answer and
      // sets the title exactly once.
      let providerCalls = 0;
      await generateConversationTitleIfFirstAnswer(
        { db: repo.db },
        principalOf(owner),
        runId1,
        conversationId,
        () => {
          providerCalls += 1;
          return Promise.resolve("Vent solaire");
        },
        { signal: new AbortController().signal },
      );
      expect(providerCalls).toBe(1);
      let detail = await getConversationDetail(
        askRepo,
        principalOf(owner),
        conversationId,
      );
      expect(detail?.conversation.title).toBe("Vent solaire");
      expect(detail?.turns).toMatchObject([
        {
          runId: runId1,
          answer: { text: "Charged particles from the Sun." },
          status: "succeeded",
        },
        {
          runId: runId2,
          answer: { text: "From the Sun." },
          status: "succeeded",
        },
      ]);

      // Neither a replay of the first finalization nor the later turn's own
      // finalization may claim or call the provider again.
      let replayCalls = 0;
      await generateConversationTitleIfFirstAnswer(
        { db: repo.db },
        principalOf(owner),
        runId1,
        conversationId,
        () => {
          replayCalls += 1;
          throw new Error("provider failed");
        },
        { signal: new AbortController().signal },
      );
      expect(replayCalls).toBe(0);
      await generateConversationTitleIfFirstAnswer(
        { db: repo.db },
        principalOf(owner),
        runId2,
        conversationId,
        () => {
          replayCalls += 1;
          throw new Error("provider failed");
        },
        { signal: new AbortController().signal },
      );
      expect(replayCalls).toBe(0);
      detail = await getConversationDetail(
        askRepo,
        principalOf(owner),
        conversationId,
      );
      expect(detail?.conversation.title).toBe("Vent solaire");
      expect(detail?.turns).toHaveLength(2);
      const claim = await asOwner(
        owner,
        `SELECT title_attempted_at FROM app.tutor_conversations WHERE id = '${conversationId}'`,
      );
      expect(claim[0]).toMatchObject({
        title_attempted_at: expect.anything(),
      });
    }, 60_000);

    it("P2.0-F (#58): a failed earlier turn has no answer and cannot suppress the first successful Q/A pair", async () => {
      const owner = ownerId();
      await createUser(owner);
      asLearnerHttp(owner);

      // Turn 1 fails (question committed, no answer); turns 2 and 3 commit
      // answers. The first later successful pair (turn 2) must still qualify
      // as the earliest answered question — a total answer count of two would
      // have suppressed the title forever.
      const question = "What causes the aurora borealis?";
      const created = await http("POST", "/api/ask/conversations", {
        intent: "learning",
      });
      expect(created.status).toBe(201);
      const conversationId = created.body["id"] as string;
      const turn1 = await http("POST", "/api/ask", {
        idempotencyKey: randomUUID(),
        conversationId,
        intent: "learning",
        question,
      });
      const runId1 = turn1.body["id"] as string;
      await asOwner(
        owner,
        `UPDATE app.agent_runs
           SET status = 'failed', error_code = 'PROVIDER_FAILED',
               finished_at = now(), updated_at = now()
           WHERE id = '${runId1}'`,
      );
      const job1 = await fetchOwnJob(runId1);
      if (job1) await bossRuntime.boss.cancel(INTERACTIVE_QUEUE, job1.id);

      const turn2 = await http("POST", "/api/ask", {
        idempotencyKey: randomUUID(),
        conversationId,
        intent: "learning",
        question,
      });
      const runId2 = turn2.body["id"] as string;
      await commitTurnAnswer(
        owner,
        conversationId,
        runId2,
        "Charged particles from the Sun.",
      );
      const turn3 = await http("POST", "/api/ask", {
        idempotencyKey: randomUUID(),
        conversationId,
        intent: "learning",
        question: "Where does the aurora come from?",
      });
      const runId3 = turn3.body["id"] as string;
      await commitTurnAnswer(owner, conversationId, runId3, "From the Sun.");

      // Two committed answers, no attempt recorded, no title yet.
      const conv = await asOwner(
        owner,
        `SELECT title, title_attempted_at FROM app.tutor_conversations WHERE id = '${conversationId}'`,
      );
      expect(conv[0]).toEqual({ title: null, title_attempted_at: null });

      // The first successful pair (turn 2) claims and titles exactly once.
      let providerCalls = 0;
      await generateConversationTitleIfFirstAnswer(
        { db: repo.db },
        principalOf(owner),
        runId2,
        conversationId,
        () => {
          providerCalls += 1;
          return Promise.resolve("Vent solaire");
        },
        { signal: new AbortController().signal },
      );
      expect(providerCalls).toBe(1);
      let detail = await getConversationDetail(
        askRepo,
        principalOf(owner),
        conversationId,
      );
      expect(detail?.conversation.title).toBe("Vent solaire");
      expect(detail?.turns).toMatchObject([
        { runId: runId1, answer: null, status: "failed" },
        {
          runId: runId2,
          answer: { text: "Charged particles from the Sun." },
          status: "succeeded",
        },
        {
          runId: runId3,
          answer: { text: "From the Sun." },
          status: "succeeded",
        },
      ]);

      // The failed turn's own finalization and the later turn's finalization
      // can neither claim nor call the provider again.
      let replayCalls = 0;
      await generateConversationTitleIfFirstAnswer(
        { db: repo.db },
        principalOf(owner),
        runId1,
        conversationId,
        () => {
          replayCalls += 1;
          throw new Error("provider failed");
        },
        { signal: new AbortController().signal },
      );
      expect(replayCalls).toBe(0);
      await generateConversationTitleIfFirstAnswer(
        { db: repo.db },
        principalOf(owner),
        runId3,
        conversationId,
        () => {
          replayCalls += 1;
          throw new Error("provider failed");
        },
        { signal: new AbortController().signal },
      );
      expect(replayCalls).toBe(0);
      detail = await getConversationDetail(
        askRepo,
        principalOf(owner),
        conversationId,
      );
      expect(detail?.conversation.title).toBe("Vent solaire");
      expect(detail?.turns).toHaveLength(3);
      const claim = await asOwner(
        owner,
        `SELECT title_attempted_at FROM app.tutor_conversations WHERE id = '${conversationId}'`,
      );
      expect(claim[0]).toMatchObject({
        title_attempted_at: expect.anything(),
      });
    }, 60_000);

    it("0021_conversation_metadata.sql reruns idempotently against live data", async () => {
      // The migration must be re-runnable (columns IF NOT EXISTS, FKs and
      // CHECKs guarded by name, the subject CHECK converging on re-creation)
      // even after conversations with titles, attempt markers and subjects
      // exist. It converges on the exact same end state, so nothing changes.
      await expect(
        apply("0021_conversation_metadata.sql"),
      ).resolves.toBeUndefined();
    });

    it("executes an onboarding turn, progressively initializes USER.md and seeds a shallow map atomically", async () => {
      const owner = ownerId();
      await createUser(owner);
      asLearnerHttp(owner);

      const start = await startOnboarding(onboardingRepo, principalOf(owner));
      const conversationId = start.conversation.id;
      expect(start.conversation.intent).toBe("onboarding");

      const question =
        "I'm an engineer and I'd like to learn about fluid mechanics.";
      fake.script(question, [
        {
          toolCalls: [
            { id: "c1", name: "get_personal_memory", args: {} },
            {
              id: "c2",
              name: "search_graph",
              args: { kind: "domain", q: "fluid" },
            },
            {
              id: "c3",
              name: "propose_workspace_update",
              args: {
                plan: {
                  graphAddition: {
                    domains: [{ ref: "fluid", name: "Fluid mechanics" }],
                    concepts: [
                      {
                        ref: "bernoulli",
                        name: "Bernoulli's principle",
                        definition:
                          "Along a streamline, an increase in flow speed occurs together with a decrease in pressure.",
                        aliases: ["Bernoulli equation"],
                      },
                      {
                        ref: "viscosity",
                        name: "Viscosity",
                        definition:
                          "A fluid's internal resistance to flow and deformation.",
                      },
                    ],
                    skills: [
                      {
                        ref: "explain-bernoulli",
                        capability:
                          "Explain Bernoulli's principle in own words with one example",
                        criterion:
                          "States the speed/pressure trade-off and gives a correct example.",
                        depth: "foundational",
                      },
                      {
                        ref: "apply-bernoulli",
                        capability:
                          "Apply Bernoulli's equation to compute a pressure difference",
                        criterion:
                          "Sets up the equation correctly and computes the result.",
                        depth: "intermediate",
                      },
                      {
                        ref: "explain-viscosity",
                        capability: "Explain what viscosity means physically",
                        criterion:
                          "States that viscosity is internal friction resisting flow.",
                        depth: "foundational",
                      },
                    ],
                    relations: [
                      {
                        kind: "domain_concept",
                        domainRef: "fluid",
                        conceptRef: "bernoulli",
                      },
                      {
                        kind: "domain_concept",
                        domainRef: "fluid",
                        conceptRef: "viscosity",
                      },
                      {
                        kind: "concept_skill",
                        conceptRef: "bernoulli",
                        skillRef: "explain-bernoulli",
                      },
                      {
                        kind: "concept_skill",
                        conceptRef: "bernoulli",
                        skillRef: "apply-bernoulli",
                      },
                      {
                        kind: "concept_skill",
                        conceptRef: "viscosity",
                        skillRef: "explain-viscosity",
                      },
                      {
                        kind: "prerequisite",
                        prerequisiteSkillRef: "explain-bernoulli",
                        dependentSkillRef: "apply-bernoulli",
                      },
                    ],
                  },
                  observations: [
                    {
                      kind: "inferred",
                      skillRef: "explain-bernoulli",
                      estimate: "partial",
                      rationale:
                        "Engineering background suggests some prior exposure to fluid mechanics.",
                      expectedRevision: 0,
                    },
                  ],
                  memoryUpdate: {
                    content:
                      "# USER.md\n\n- Background: engineering.\n- Wants to learn fluid mechanics.\n- Prefers concrete examples first.",
                    expectedRevision: 0,
                    rationale:
                      "The learner stated an engineering background and a fluid-mechanics interest in onboarding.",
                  },
                },
              },
            },
          ],
        },
        {
          text: "Great — let's start with Bernoulli's principle. Where do you meet fluids day to day?",
        },
      ]);

      const turn = await createContextualAsk(
        repo,
        principalOf(owner),
        {
          idempotencyKey: randomUUID(),
          conversationId,
          intent: "onboarding",
          question,
        },
        MAX_RUN_SECONDS,
        5,
      );
      await handleOwn(turn.run.id);
      const run = await readRun(turn.run.id, owner);
      expect(run.status).toBe("succeeded");
      expect(run.output?.text).toContain("Bernoulli");

      // The wire carried the onboarding task skill and a global first message.
      // P2.0-F (#58): the first committed answer adds one bounded title call
      // after the turn's own requests; it carries none of the turn wire.
      const lastTurnBody = turnBodies(fake.bodies()).pop() as
        { messages: { role: string; content?: unknown }[] } | undefined;
      const lastBody = lastTurnBody!;
      const systemText = lastBody.messages
        .filter((m) => m.role === "system")
        .map((m) => String(m.content ?? ""))
        .join("\n");
      expect(systemText).toContain("Conversational onboarding");
      const userText = lastBody.messages
        .filter((m) => m.role === "user")
        .map((m) => String(m.content ?? ""))
        .join("\n");
      expect(userText).toContain('"kind":"global"');
      expect(userText).toContain('"intent":"onboarding"');

      // The staged plan published atomically: USER.md revision 1 (agent origin).
      const userDoc = await getPersonalMemoryDocument(
        { db: repo.db },
        principalOf(owner),
        "user",
      );
      expect(userDoc.revision).toBe(1);
      expect(userDoc.origin).toBe("agent");
      expect(userDoc.sourceRunId).toBe(turn.run.id);
      expect(userDoc.content).toContain("engineering");

      // Graph: one domain, two concepts, two skills, relations.
      const domains = await asOwner(
        owner,
        `SELECT id, name FROM app.graph_domains WHERE name = 'Fluid mechanics'`,
      );
      expect(domains).toHaveLength(1);
      const domainId = (domains[0] as { id: string }).id;
      const concepts = await asOwner(
        owner,
        `SELECT id, name FROM app.graph_concepts WHERE name IN ('Bernoulli''s principle', 'Viscosity') ORDER BY name`,
      );
      expect(concepts).toHaveLength(2);
      const skills = await asOwner(
        owner,
        `SELECT id, capability, depth FROM app.graph_skills ORDER BY capability`,
      );
      expect(skills).toHaveLength(3);
      const bernoulliSkill = (
        skills as { id: string; capability: string }[]
      ).find((s) => s.capability.startsWith("Explain Bernoulli"))!;
      const relations = await asOwner(
        owner,
        `SELECT count(*)::int AS n FROM app.graph_domain_concepts WHERE domain_id = '${domainId}'`,
      );
      expect((relations[0] as { n: number }).n).toBe(2);
      const conceptSkills = await asOwner(
        owner,
        `SELECT count(*)::int AS n FROM app.graph_concept_skills`,
      );
      expect((conceptSkills[0] as { n: number }).n).toBe(3);

      // Inferred estimate (never demonstrated) on the explain skill.
      const mastery = await getSkillMastery(
        { db: repo.db },
        principalOf(owner),
        bernoulliSkill.id,
      );
      expect(mastery.state).toBe("partial");
      expect(mastery.provenance).toBe("inferred");

      // The proposal receipt is published.
      const proposals = await asOwner(
        owner,
        `SELECT status, outcome FROM app.workspace_mutation_proposals WHERE run_id = '${turn.run.id}'`,
      );
      expect((proposals[0] as { status: string }).status).toBe("published");

      // Conversation detail exposes the committed turn.
      const detail = await getConversationDetail(
        askRepo,
        principalOf(owner),
        conversationId,
      );
      expect(detail?.conversation.intent).toBe("onboarding");
      expect(detail?.turns).toHaveLength(1);
      expect(detail?.turns[0]?.answer?.text).toContain("Bernoulli");

      // Idempotent re-submission of the same logical turn replays the original
      // run (created=false) and never duplicates the publication.
      const replay = await createContextualAsk(
        repo,
        principalOf(owner),
        {
          idempotencyKey: (turn.run.request as { idempotencyKey: string })
            .idempotencyKey,
          conversationId,
          intent: "onboarding",
          question,
        },
        MAX_RUN_SECONDS,
        5,
      );
      expect(replay.created).toBe(false);
      expect(replay.run.id).toBe(turn.run.id);
      const proposalsAfter = await asOwner(
        owner,
        `SELECT count(*)::int AS n FROM app.workspace_mutation_proposals WHERE run_id = '${turn.run.id}'`,
      );
      expect((proposalsAfter[0] as { n: number }).n).toBe(1);
      const userDocAfter = await getPersonalMemoryDocument(
        { db: repo.db },
        principalOf(owner),
        "user",
      );
      expect(userDocAfter.revision).toBe(1);

      return { owner, conversationId, bernoulliSkillId: bernoulliSkill.id };
    });

    it('persists a declared correction ("I forgot Bernoulli") and reflects it in subsequent teaching', async () => {
      const owner = ownerId();
      await createUser(owner);
      asLearnerHttp(owner);

      // Seed a domain + skill + an inferred acquired estimate via the public
      // graph addition route and the internal inference service (agent path).
      const addition = await applyGraphAddition(
        { db: repo.db },
        principalOf(owner),
        {
          idempotencyKey: randomUUID(),
          domains: [{ ref: "fluid", name: "Fluid mechanics" }],
          concepts: [
            {
              ref: "bernoulli",
              name: "Bernoulli's principle",
              definition: "Speed up, pressure down.",
            },
          ],
          skills: [
            {
              ref: "explain-bernoulli",
              capability: "Explain Bernoulli's principle",
              criterion: "Correct statement.",
              depth: "foundational",
            },
          ],
          relations: [
            {
              kind: "domain_concept",
              domainRef: "fluid",
              conceptRef: "bernoulli",
            },
            {
              kind: "concept_skill",
              conceptRef: "bernoulli",
              skillRef: "explain-bernoulli",
            },
          ],
        },
      );
      const skillId = addition.skills[0]!.id;
      await recordInferredEstimate({ db: repo.db }, principalOf(owner), {
        skillId,
        estimate: "acquired",
        rationale: "Engineering background implies Bernoulli exposure.",
        idempotencyKey: randomUUID(),
        expectedRevision: 0,
      });
      let mastery = await getSkillMastery(
        { db: repo.db },
        principalOf(owner),
        skillId,
      );
      expect(mastery).toMatchObject({
        state: "acquired",
        provenance: "inferred",
      });

      // The learner says "I forgot Bernoulli" in a learning conversation and
      // then records the explicit correction on the skill (declared) — the
      // existing learner-only correction route.
      const conv = await startLearningConversation(
        onboardingRepo,
        principalOf(owner),
      );
      const sayForgot = "I forgot Bernoulli, to be honest.";
      fake.script(sayForgot, [
        { text: "No problem — we'll re-derive it together." },
      ]);
      const turn = await createContextualAsk(
        repo,
        principalOf(owner),
        {
          idempotencyKey: randomUUID(),
          conversationId: conv.id,
          intent: "learning",
          question: sayForgot,
        },
        MAX_RUN_SECONDS,
        5,
      );
      await handleOwn(turn.run.id);
      expect((await readRun(turn.run.id, owner)).status).toBe("succeeded");

      // The correction is recorded through the HTTP surface (declared).
      const correction = await http(
        "POST",
        `/api/mastery/skills/${skillId}/corrections`,
        {
          estimate: "not_acquired",
          note: "I forgot Bernoulli",
          idempotencyKey: randomUUID(),
          expectedRevision: mastery.revision,
        },
      );
      expect(correction.status).toBe(200);
      mastery = await getSkillMastery(
        { db: repo.db },
        principalOf(owner),
        skillId,
      );
      expect(mastery.state).toBe("not_acquired");
      expect(mastery.provenance).toBe("declared");

      // Historical evidence is preserved: inferred + declared rows in the ledger.
      const page = await listSkillObservations(
        { db: repo.db },
        principalOf(owner),
        skillId,
        {},
      );
      expect(page.observations.length).toBe(2);
      expect(page.observations.map((o) => o.provenance).sort()).toEqual([
        "declared",
        "inferred",
      ]);

      // A stale correction cannot overwrite: wrong expectedRevision → 409.
      const stale = await http(
        "POST",
        `/api/mastery/skills/${skillId}/corrections`,
        {
          estimate: "acquired",
          idempotencyKey: randomUUID(),
          expectedRevision: mastery.revision - 1,
        },
      );
      expect(stale.status).toBe(409);

      // A later inference never silently overwrites the declared correction.
      await recordInferredEstimate({ db: repo.db }, principalOf(owner), {
        skillId,
        estimate: "acquired",
        rationale: "Re-inferred from background.",
        idempotencyKey: randomUUID(),
        expectedRevision: mastery.revision,
      });
      mastery = await getSkillMastery(
        { db: repo.db },
        principalOf(owner),
        skillId,
      );
      expect(mastery.state).toBe("not_acquired");
      expect(mastery.provenance).toBe("declared");

      // Subsequent teaching sees the correction: the next turn's script
      // reads mastery first and adapts.
      const next = "Can you explain Bernoulli's principle to me?";
      fake.script(next, [
        { toolCalls: [{ id: "m1", name: "get_mastery", args: { skillId } }] },
        {
          text: "Since you said you forgot Bernoulli, let's re-derive it from scratch.",
        },
      ]);
      const turn2 = await createContextualAsk(
        repo,
        principalOf(owner),
        {
          idempotencyKey: randomUUID(),
          conversationId: conv.id,
          intent: "learning",
          question: next,
        },
        MAX_RUN_SECONDS,
        5,
      );
      await handleOwn(turn2.run.id);
      const run2 = await readRun(turn2.run.id, owner);
      expect(run2.status).toBe("succeeded");
      expect(run2.output?.text).toContain("forgot Bernoulli");
      // The wire shows the get_mastery read happened before answering.
      // P2.0-F (#58): the title call after the first committed answer carries
      // no tool results, so the last TURN request is the authority here.
      const bodies = turnBodies(fake.bodies());
      const last = bodies[bodies.length - 1] as {
        messages: { role: string; content?: unknown }[];
      };
      expect(JSON.stringify(last.messages)).toContain("get_mastery");
    });

    it("reuses one stable skill identity across two domains", async () => {
      const owner = ownerId();
      await createUser(owner);

      // Domain A with a Fourier skill.
      const a = await applyGraphAddition({ db: repo.db }, principalOf(owner), {
        idempotencyKey: randomUUID(),
        domains: [{ ref: "optics", name: "Optics" }],
        concepts: [
          {
            ref: "fourier",
            name: "Fourier transform",
            definition: "Decompose a signal into frequencies.",
          },
        ],
        skills: [
          {
            ref: "skill-fourier",
            capability: "Apply the Fourier transform to a simple signal",
            criterion: "Correct transform pair.",
            depth: "intermediate",
          },
          {
            ref: "recognize-fourier",
            capability: "Recognize when a Fourier transform applies",
            criterion: "Names a correct use case.",
            depth: "foundational",
          },
        ],
        relations: [
          {
            kind: "domain_concept",
            domainRef: "optics",
            conceptRef: "fourier",
          },
          {
            kind: "concept_skill",
            conceptRef: "fourier",
            skillRef: "skill-fourier",
          },
          {
            kind: "concept_skill",
            conceptRef: "fourier",
            skillRef: "recognize-fourier",
          },
        ],
      });
      const skillId = a.skills[0]!.id;

      // A scripted learning turn creates domain B and reuses the SAME skill id.
      const conv = await startLearningConversation(
        onboardingRepo,
        principalOf(owner),
      );
      const question = "Now let's look at signal processing.";
      fake.script(question, [
        {
          toolCalls: [
            {
              id: "s1",
              name: "search_graph",
              args: { kind: "skill", q: "Fourier" },
            },
            {
              id: "p1",
              name: "propose_workspace_update",
              args: {
                plan: {
                  graphAddition: {
                    domains: [{ ref: "sigproc", name: "Signal processing" }],
                    concepts: [
                      {
                        ref: "spectrum",
                        name: "Frequency spectrum",
                        definition: "A signal's content per frequency.",
                      },
                    ],
                    skills: [
                      {
                        ref: "read-spectrum",
                        capability:
                          "Read a frequency spectrum and name its peaks",
                        criterion:
                          "Identifies the dominant frequency correctly.",
                        depth: "foundational",
                      },
                    ],
                    relations: [
                      {
                        kind: "domain_concept",
                        domainRef: "sigproc",
                        conceptRef: "spectrum",
                      },
                      {
                        kind: "concept_skill",
                        conceptRef: "spectrum",
                        skillRef: "read-spectrum",
                      },
                      // Reuse of the equivalent cross-domain skill: same id.
                      {
                        kind: "concept_skill",
                        conceptRef: "spectrum",
                        skillId,
                      },
                    ],
                  },
                },
              },
            },
          ],
        },
        { text: "Signal processing builds directly on the Fourier transform." },
      ]);
      const turn = await createContextualAsk(
        repo,
        principalOf(owner),
        {
          idempotencyKey: randomUUID(),
          conversationId: conv.id,
          intent: "learning",
          question,
        },
        MAX_RUN_SECONDS,
        5,
      );
      await handleOwn(turn.run.id);
      expect((await readRun(turn.run.id, owner)).status).toBe("succeeded");

      // Exactly one Fourier skill row; both domains' concepts link to it.
      const skills = await asOwner(
        owner,
        `SELECT id, capability FROM app.graph_skills WHERE capability LIKE 'Apply the Fourier transform%'`,
      );
      expect(skills).toHaveLength(1);
      expect((skills[0] as { id: string }).id).toBe(skillId);
      const linked = await asOwner(
        owner,
        `SELECT count(*)::int AS n FROM app.graph_concept_skills WHERE skill_id = '${skillId}'`,
      );
      expect((linked[0] as { n: number }).n).toBe(2);

      // Mastery is shared: correct the skill once, it shows from both domains.
      await correctSkillMastery({ db: repo.db }, principalOf(owner), skillId, {
        estimate: "partial",
        note: "Half forgotten.",
        idempotencyKey: randomUUID(),
        expectedRevision: 0,
      });
      const mastery = await getSkillMastery(
        { db: repo.db },
        principalOf(owner),
        skillId,
      );
      expect(mastery).toMatchObject({
        state: "partial",
        provenance: "declared",
      });
    });

    it("keeps intellectual capital accessible and fails explicitly when the provider is missing", async () => {
      const owner = ownerId();
      await createUser(owner);
      asLearnerHttp(owner);

      // Seed durable capital: USER.md + a domain.
      await updatePersonalMemoryDocument(
        { db: repo.db },
        principalOf(owner),
        "user",
        {
          content: "# USER.md\n\nReturning learner.",
          expectedRevision: 0,
          idempotencyKey: randomUUID(),
        },
      );
      await applyGraphAddition({ db: repo.db }, principalOf(owner), {
        idempotencyKey: randomUUID(),
        domains: [{ ref: "math", name: "Mathematics" }],
        concepts: [],
        skills: [],
        relations: [],
      });

      // Point the tutoring route at a dead provider: explicit degraded state.
      await setRoute("margin_tutoring", deadModelId);
      try {
        const conv = await startLearningConversation(
          onboardingRepo,
          principalOf(owner),
        );
        const turn = await createContextualAsk(
          repo,
          principalOf(owner),
          {
            idempotencyKey: randomUUID(),
            conversationId: conv.id,
            intent: "learning",
            question: "Explain derivatives.",
          },
          MAX_RUN_SECONDS,
          5,
        );
        await handleOwn(turn.run.id);
        const run = await readRun(turn.run.id, owner);
        expect(run.status).toBe("failed");
        expect(typeof run.error_code).toBe("string");
        expect(run.error_code).not.toBeNull();
        // No answer is committed for a failed turn.
        const detail = await getConversationDetail(
          askRepo,
          principalOf(owner),
          conv.id,
        );
        expect(detail?.turns[0]?.answer).toBeNull();

        // Existing intellectual capital remains accessible over HTTP.
        const memory = await http("GET", "/api/memory/user");
        expect(memory.status).toBe(200);
        expect(memory.body["content"] as string).toContain("Returning learner");
        const domains = await http("GET", "/api/graph/domains");
        expect(domains.status).toBe(200);
        const names = (domains.body["domains"] as { name: string }[]).map(
          (d) => d.name,
        );
        expect(names).toContain("Mathematics");
        const state = await http("GET", "/api/onboarding");
        expect(state.status).toBe(200);
      } finally {
        await setRoute("margin_tutoring", fastModelId);
      }
    });

    it("preserves the complete learning state across reopen (browser reload / server restart)", async () => {
      const owner = ownerId();
      await createUser(owner);
      asLearnerHttp(owner);

      const start = await startOnboarding(onboardingRepo, principalOf(owner));
      const conversationId = start.conversation.id;
      const q1 = "What is viscosity?";
      fake.script(q1, [{ text: "Viscosity is a fluid's resistance to flow." }]);
      const t1 = await createContextualAsk(
        repo,
        principalOf(owner),
        {
          idempotencyKey: randomUUID(),
          conversationId,
          intent: "onboarding",
          question: q1,
        },
        MAX_RUN_SECONDS,
        5,
      );
      await handleOwn(t1.run.id);
      expect((await readRun(t1.run.id, owner)).status).toBe("succeeded");

      // "Restart": a fresh read of the persisted state (no in-memory reuse).
      const detail = await getConversationDetail(
        askRepo,
        principalOf(owner),
        conversationId,
      );
      expect(detail?.turns).toHaveLength(1);
      expect(detail?.turns[0]?.answer?.text).toContain("resistance to flow");
      const state = await getOnboardingState(
        onboardingRepo,
        principalOf(owner),
      );
      expect(state.status).toBe("active");
      expect(state.conversationId).toBe(conversationId);

      // Resume with a second turn in the same conversation (continuity).
      const q2 = "And how does it relate to Reynolds number?";
      fake.script(q2, [
        { text: "Reynolds number compares inertial to viscous forces." },
      ]);
      const t2 = await createContextualAsk(
        repo,
        principalOf(owner),
        {
          idempotencyKey: randomUUID(),
          conversationId,
          intent: "onboarding",
          question: q2,
        },
        MAX_RUN_SECONDS,
        5,
      );
      await handleOwn(t2.run.id);
      expect((await readRun(t2.run.id, owner)).status).toBe("succeeded");
      const detail2 = await getConversationDetail(
        askRepo,
        principalOf(owner),
        conversationId,
      );
      expect(detail2?.turns).toHaveLength(2);

      // HTTP view after reload shows both turns.
      const httpDetail = await http(
        "GET",
        `/api/ask/conversations/${conversationId}`,
      );
      expect(httpDetail.status).toBe(200);
      const turns = httpDetail.body["turns"] as {
        question: string;
        answer: { text: string } | null;
      }[];
      expect(turns).toHaveLength(2);
      expect(turns[1]?.answer?.text).toContain("Reynolds");

      // Complete onboarding; a returning visit must not be forced again.
      await completeOnboarding(onboardingRepo, principalOf(owner));
      const after = await getOnboardingState(
        onboardingRepo,
        principalOf(owner),
      );
      expect(after.status).toBe("completed");
      // A new domain can be opened without restarting onboarding.
      const conv2 = await startLearningConversation(
        onboardingRepo,
        principalOf(owner),
      );
      expect(conv2.intent).toBe("learning");
      const stateAfter = await getOnboardingState(
        onboardingRepo,
        principalOf(owner),
      );
      expect(stateAfter.status).toBe("completed");
    });

    it("never lets a concurrent learner edit be overwritten by a staged USER.md update", async () => {
      const owner = ownerId();
      await createUser(owner);
      asLearnerHttp(owner);
      const start = await startOnboarding(onboardingRepo, principalOf(owner));
      const conversationId = start.conversation.id;

      const question = "I studied mechanical engineering.";
      // The learner edits USER.md at the exact wire boundary between the read
      // and the proposal: the staged plan carries expectedRevision 0 but the
      // document is now at revision 1.
      fake.script(question, [
        {
          toolCalls: [
            {
              id: "p1",
              name: "propose_workspace_update",
              args: {
                plan: {
                  memoryUpdate: {
                    content: "# USER.md\n\nAgent-proposed profile.",
                    expectedRevision: 0,
                    rationale: "Onboarding statement.",
                  },
                },
              },
            },
          ],
        },
        { text: "Thanks — noted your engineering background." },
      ]);
      fake.onRequest(async () => {
        // Learner edit lands before the proposal is staged (first request only).
        fake.onRequest(() => undefined);
        await updatePersonalMemoryDocument(
          { db: repo.db },
          principalOf(owner),
          "user",
          {
            content: "# USER.md\n\nLearner's own edit.",
            expectedRevision: 0,
            idempotencyKey: randomUUID(),
          },
        );
      });

      const turn = await createContextualAsk(
        repo,
        principalOf(owner),
        {
          idempotencyKey: randomUUID(),
          conversationId,
          intent: "onboarding",
          question,
        },
        MAX_RUN_SECONDS,
        5,
      );
      await handleOwn(turn.run.id);
      fake.onRequest(() => undefined);

      const run = await readRun(turn.run.id, owner);
      // The run answer still commits; the plan is a controlled rejection.
      expect(run.status).toBe("succeeded");
      expect(run.output?.text).toContain("engineering background");
      const proposals = await asOwner(
        owner,
        `SELECT status, outcome FROM app.workspace_mutation_proposals WHERE run_id = '${turn.run.id}'`,
      );
      expect((proposals[0] as { status: string }).status).toBe("rejected");
      // The controlled STALE_REVISION rejection reached the wire as the tool
      // receipt (staging or publication fence — never an overwrite).
      const wire = JSON.stringify(fake.bodies());
      expect(wire).toContain("STALE_REVISION");
      // The learner's edit is intact, not overwritten.
      const userDoc = await getPersonalMemoryDocument(
        { db: repo.db },
        principalOf(owner),
        "user",
      );
      expect(userDoc.revision).toBe(1);
      expect(userDoc.content).toBe("# USER.md\n\nLearner's own edit.");
      expect(userDoc.origin).toBe("learner");
    });

    it("blocks a second active turn in one conversation (CONVERSATION_BUSY)", async () => {
      const owner = ownerId();
      await createUser(owner);
      const conv = await startLearningConversation(
        onboardingRepo,
        principalOf(owner),
      );
      const first = await createContextualAsk(
        repo,
        principalOf(owner),
        {
          idempotencyKey: randomUUID(),
          conversationId: conv.id,
          intent: "learning",
          question: "First turn (stays queued).",
        },
        MAX_RUN_SECONDS,
        5,
      );
      await expect(
        createContextualAsk(
          repo,
          principalOf(owner),
          {
            idempotencyKey: randomUUID(),
            conversationId: conv.id,
            intent: "learning",
            question: "Second turn while busy.",
          },
          MAX_RUN_SECONDS,
          5,
        ),
      ).rejects.toMatchObject({ code: "CONVERSATION_BUSY" });
      await http("POST", `/api/runs/${first.run.id}/cancel`);
    });

    it("isolates two accounts across conversations, memory, graph and onboarding state", async () => {
      const a = ownerId();
      const b = ownerId();
      await createUser(a);
      await createUser(b);

      await startOnboarding(onboardingRepo, principalOf(a));
      await updatePersonalMemoryDocument(
        { db: repo.db },
        principalOf(a),
        "user",
        {
          content: "# USER.md\n\nA's private profile.",
          expectedRevision: 0,
          idempotencyKey: randomUUID(),
        },
      );
      await applyGraphAddition({ db: repo.db }, principalOf(a), {
        idempotencyKey: randomUUID(),
        domains: [{ ref: "d", name: "A-only domain" }],
        concepts: [],
        skills: [],
        relations: [],
      });

      // B sees none of it.
      const bState = await getOnboardingState(onboardingRepo, principalOf(b));
      expect(bState.status).toBe("not_started");
      const bMemory = await getPersonalMemoryDocument(
        { db: repo.db },
        principalOf(b),
        "user",
      );
      expect(bMemory.revision).toBe(0);
      expect(bMemory.content).toBe("");
      const bConvs = await listGlobalConversations(askRepo, principalOf(b));
      expect(bConvs).toHaveLength(0);
      const aConvs = await listGlobalConversations(askRepo, principalOf(a));
      expect(aConvs).toHaveLength(1);
      // RLS: B cannot read A's graph rows directly.
      const bDomains = await asOwner(
        b,
        `SELECT count(*)::int AS n FROM app.graph_domains`,
      );
      expect((bDomains[0] as { n: number }).n).toBe(0);
      const aDomains = await asOwner(
        a,
        `SELECT count(*)::int AS n FROM app.graph_domains`,
      );
      expect((aDomains[0] as { n: number }).n).toBe(1);

      // Cross-owner conversation detail is invisible (404 over HTTP).
      asLearnerHttp(b);
      const foreign = await http(
        "GET",
        `/api/ask/conversations/${aConvs[0]!.id}`,
      );
      expect(foreign.status).toBe(404);
      // Cross-owner turn admission fails closed.
      await expect(
        createContextualAsk(
          repo,
          principalOf(b),
          {
            idempotencyKey: randomUUID(),
            conversationId: aConvs[0]!.id,
            intent: "onboarding",
            question: "Foreign turn.",
          },
          MAX_RUN_SECONDS,
          5,
        ),
      ).rejects.toMatchObject({ code: "CONVERSATION_NOT_FOUND" });
    });

    it("R1: a native conversation discovers and reads an earlier global conversation; cross-owner is denied", async () => {
      const owner = ownerId();
      await createUser(owner);
      asLearnerHttp(owner);

      // One committed onboarding turn in a global conversation.
      const start = await startOnboarding(onboardingRepo, principalOf(owner));
      const onboardingConvId = start.conversation.id;
      const q1 = "I want to learn about signals.";
      fake.script(q1, [{ text: "Great — let's map signal processing." }]);
      const t1 = await createContextualAsk(
        repo,
        principalOf(owner),
        {
          idempotencyKey: randomUUID(),
          conversationId: onboardingConvId,
          intent: "onboarding",
          question: q1,
        },
        MAX_RUN_SECONDS,
        5,
      );
      await handleOwn(t1.run.id);
      expect((await readRun(t1.run.id, owner)).status).toBe("succeeded");

      // The native read handlers bound to the owner (exactly as the worker
      // builds them) discover and read the earlier global conversation.
      const handlersOf = (principal: { id: string; role: "learner" }) =>
        createAgentReadHandlers({
          principal,
          db: repo.db,
          graph: { db: repo.db },
          mastery: { db: repo.db },
          memory: { db: repo.db },
          documents: { db: repo.db },
          ask: askRepo,
        });
      const handlers = handlersOf(principalOf(owner));
      const list = await handlers.listConversations({
        kind: "global",
        limit: 10,
      });
      expect(list.ok).toBe(true);
      if (!list.ok) throw new Error("list failed");
      expect(list.data.conversations.map((c) => c.id)).toContain(
        onboardingConvId,
      );
      const read = await handlers.readConversation({
        conversationId: onboardingConvId,
        limit: 10,
      });
      expect(read.ok).toBe(true);
      if (!read.ok) throw new Error("read failed");
      expect(read.data.conversation.kind).toBe("global");
      expect(read.data.conversation.intent).toBe("onboarding");
      expect(
        read.data.messages.some((m) => m.role === "question" && m.text === q1),
      ).toBe(true);
      expect(read.data.messages.some((m) => m.role === "answer")).toBe(true);

      // From another native Pi conversation (a learning turn) the model calls
      // the same tools and the wire carries the earlier global conversation.
      const learning = await startLearningConversation(
        onboardingRepo,
        principalOf(owner),
      );
      const q2 = "What did we already cover?";
      fake.script(q2, [
        {
          toolCalls: [
            { id: "l1", name: "list_conversations", args: { kind: "global" } },
            {
              id: "r1",
              name: "read_conversation",
              args: { conversationId: onboardingConvId },
            },
          ],
        },
        { text: "We mapped signal processing." },
      ]);
      const t2 = await createContextualAsk(
        repo,
        principalOf(owner),
        {
          idempotencyKey: randomUUID(),
          conversationId: learning.id,
          intent: "learning",
          question: q2,
        },
        MAX_RUN_SECONDS,
        5,
      );
      await handleOwn(t2.run.id);
      expect((await readRun(t2.run.id, owner)).status).toBe("succeeded");
      const bodies = turnBodies(fake.bodies());
      const last = bodies[bodies.length - 1] as {
        messages: { role: string; content?: unknown }[];
      };
      const wire = JSON.stringify(last.messages);
      expect(wire).toContain("list_conversations");
      expect(wire).toContain("read_conversation");
      // The tool results on the wire carry the earlier global conversation's
      // identity and its committed question text.
      expect(wire).toContain(onboardingConvId);
      expect(wire).toContain(q1);

      // Cross-owner native denial: discovery omits it, retrieval is NOT_FOUND.
      const other = ownerId();
      await createUser(other);
      const foreign = handlersOf(principalOf(other));
      const foreignList = await foreign.listConversations({ limit: 50 });
      expect(foreignList.ok).toBe(true);
      if (!foreignList.ok) throw new Error("list failed");
      expect(foreignList.data.conversations.map((c) => c.id)).not.toContain(
        onboardingConvId,
      );
      const foreignRead = await foreign.readConversation({
        conversationId: onboardingConvId,
        limit: 10,
      });
      expect(foreignRead.ok).toBe(false);
      if (foreignRead.ok) throw new Error("cross-owner read must fail");
      expect(foreignRead.error.code).toBe("NOT_FOUND");
    });

    it("R5: skip → learn → voluntary onboarding return, then resume without duplicates", async () => {
      const owner = ownerId();
      await createUser(owner);
      asLearnerHttp(owner);

      // Skip from not_started, then start learning immediately.
      const skipped = await skipOnboarding(onboardingRepo, principalOf(owner));
      expect(skipped.status).toBe("skipped");
      const learning = await startLearningConversation(
        onboardingRepo,
        principalOf(owner),
      );
      expect(learning.intent).toBe("learning");

      // Voluntary return to onboarding: start from 'skipped' begins a fresh
      // onboarding conversation and never touches the learning one.
      const returned = await startOnboarding(
        onboardingRepo,
        principalOf(owner),
      );
      expect(returned.state.status).toBe("active");
      expect(returned.conversation.intent).toBe("onboarding");
      expect(returned.conversation.id).not.toBe(learning.id);
      const convs = await listGlobalConversations(askRepo, principalOf(owner));
      expect(convs.map((c) => c.id).sort()).toEqual(
        [learning.id, returned.conversation.id].sort(),
      );

      // Resume: repeated start returns the SAME conversation (no duplicate).
      const again = await startOnboarding(onboardingRepo, principalOf(owner));
      expect(again.conversation.id).toBe(returned.conversation.id);
      const rows = await asOwner(
        owner,
        `SELECT count(*)::int AS n FROM app.tutor_conversations WHERE kind = 'global' AND intent = 'onboarding'`,
      );
      expect((rows[0] as { n: number }).n).toBe(1);

      // Concurrent starts serialize on the admission lock: one conversation.
      const [c1, c2] = await Promise.all([
        startOnboarding(onboardingRepo, principalOf(owner)),
        startOnboarding(onboardingRepo, principalOf(owner)),
      ]);
      expect(c1.conversation.id).toBe(returned.conversation.id);
      expect(c2.conversation.id).toBe(returned.conversation.id);
      const rowsAfter = await asOwner(
        owner,
        `SELECT count(*)::int AS n FROM app.tutor_conversations WHERE kind = 'global' AND intent = 'onboarding'`,
      );
      expect((rowsAfter[0] as { n: number }).n).toBe(1);
    });

    it("R5: an interrupted active onboarding resumes the same conversation", async () => {
      const owner = ownerId();
      await createUser(owner);
      const first = await startOnboarding(onboardingRepo, principalOf(owner));
      expect(first.state.status).toBe("active");
      // "Interruption": the state is simply read again later (fresh read).
      const state = await getOnboardingState(
        onboardingRepo,
        principalOf(owner),
      );
      expect(state.status).toBe("active");
      expect(state.conversationId).toBe(first.conversation.id);
      const resumed = await startOnboarding(onboardingRepo, principalOf(owner));
      expect(resumed.conversation.id).toBe(first.conversation.id);
      expect(resumed.state.conversationId).toBe(first.conversation.id);
    });

    it("R5: an inconsistent native session is reported truthfully and recovered by a deliberate restart", async () => {
      const owner = ownerId();
      await createUser(owner);
      asLearnerHttp(owner);
      const start = await startOnboarding(onboardingRepo, principalOf(owner));
      const convId = start.conversation.id;

      // One committed turn, then its durable session is marked unverifiable.
      const q = "Tell me about waves.";
      fake.script(q, [{ text: "Waves carry energy." }]);
      const t = await createContextualAsk(
        repo,
        principalOf(owner),
        {
          idempotencyKey: randomUUID(),
          conversationId: convId,
          intent: "onboarding",
          question: q,
        },
        MAX_RUN_SECONDS,
        5,
      );
      await handleOwn(t.run.id);
      expect((await readRun(t.run.id, owner)).status).toBe("succeeded");
      await asOwner(
        owner,
        `UPDATE app.agent_runs SET status = 'failed', error_code = 'SESSION_INCONSISTENT', finished_at = now() WHERE id = '${t.run.id}'`,
      );

      // Start (resume) reports the REAL inconsistent state — never a fabricated
      // active conversation — while the state row stays truthfully 'active'.
      const resumed = await startOnboarding(onboardingRepo, principalOf(owner));
      expect(resumed.state.status).toBe("active");
      expect(resumed.conversation.id).toBe(convId);
      expect(resumed.conversation.state).toBe("inconsistent");
      const state = await getOnboardingState(
        onboardingRepo,
        principalOf(owner),
      );
      expect(state.status).toBe("active");

      // The inconsistent conversation keeps its history but admits no new turn.
      const detail = await getConversationDetail(
        askRepo,
        principalOf(owner),
        convId,
      );
      expect(detail?.conversation.state).toBe("inconsistent");
      expect(detail?.turns).toHaveLength(1);
      await expect(
        createContextualAsk(
          repo,
          principalOf(owner),
          {
            idempotencyKey: randomUUID(),
            conversationId: convId,
            intent: "onboarding",
            question: "Continue please?",
          },
          MAX_RUN_SECONDS,
          5,
        ),
      ).rejects.toMatchObject({ code: "CONVERSATION_INCONSISTENT" });

      // Deliberate recovery over HTTP: restart repoints to a fresh conversation;
      // the old one and its history are preserved.
      const restart = await http("POST", "/api/onboarding/restart");
      expect(restart.status).toBe(200);
      const newId = (restart.body["conversation"] as { id: string }).id;
      expect(newId).not.toBe(convId);
      const oldStillThere = await getConversationDetail(
        askRepo,
        principalOf(owner),
        convId,
      );
      expect(oldStillThere?.turns).toHaveLength(1);
      expect(oldStillThere?.conversation.state).toBe("inconsistent");
      const stateAfter = await getOnboardingState(
        onboardingRepo,
        principalOf(owner),
      );
      expect(stateAfter.conversationId).toBe(newId);

      // The fresh conversation admits a new turn and completes normally.
      const q2 = "Fresh start question.";
      fake.script(q2, [{ text: "Welcome back." }]);
      const t2 = await createContextualAsk(
        repo,
        principalOf(owner),
        {
          idempotencyKey: randomUUID(),
          conversationId: newId,
          intent: "onboarding",
          question: q2,
        },
        MAX_RUN_SECONDS,
        5,
      );
      await handleOwn(t2.run.id);
      expect((await readRun(t2.run.id, owner)).status).toBe("succeeded");
      const completed = await completeOnboarding(
        onboardingRepo,
        principalOf(owner),
      );
      expect(completed.status).toBe("completed");

      // Restart is refused when onboarding is not active.
      const refused = await http("POST", "/api/onboarding/restart");
      expect(refused.status).toBe(409);
    });

    const graphPlan = (
      extra: Record<string, unknown>,
      memoryUpdate?: Record<string, unknown>,
    ) => ({
      plan: {
        graphAddition: extra,
        ...(memoryUpdate ? { memoryUpdate } : {}),
      },
    });

    it("R7: a shallow seeded map deepens one branch progressively, preserving identities and evidence", async () => {
      const owner = ownerId();
      await createUser(owner);
      asLearnerHttp(owner);
      const start = await startOnboarding(onboardingRepo, principalOf(owner));
      const conversationId = start.conversation.id;

      // Turn 1: shallow seed — one domain, two concepts, foundational skills.
      const q1 = "I'm an engineer and want to learn fluid mechanics.";
      fake.script(q1, [
        {
          toolCalls: [
            {
              id: "s1",
              name: "search_graph",
              args: { kind: "domain", q: "fluid" },
            },
            {
              id: "p1",
              name: "propose_workspace_update",
              args: graphPlan(
                {
                  domains: [{ ref: "fluid", name: "Fluid mechanics" }],
                  concepts: [
                    {
                      ref: "bernoulli",
                      name: "Bernoulli's principle",
                      definition: "Speed up, pressure down along a streamline.",
                    },
                  ],
                  skills: [
                    {
                      ref: "explain-bernoulli",
                      capability: "Explain Bernoulli's principle in own words",
                      criterion: "States the trade-off correctly.",
                      depth: "foundational",
                    },
                  ],
                  relations: [
                    {
                      kind: "domain_concept",
                      domainRef: "fluid",
                      conceptRef: "bernoulli",
                    },
                    {
                      kind: "concept_skill",
                      conceptRef: "bernoulli",
                      skillRef: "explain-bernoulli",
                    },
                  ],
                },
                {
                  content: "# USER.md\n\n- Background: engineering.",
                  expectedRevision: 0,
                  rationale: "Stated in onboarding.",
                },
              ),
            },
          ],
        },
        { text: "Let's start with Bernoulli." },
      ]);
      const t1 = await createContextualAsk(
        repo,
        principalOf(owner),
        {
          idempotencyKey: randomUUID(),
          conversationId,
          intent: "onboarding",
          question: q1,
        },
        MAX_RUN_SECONDS,
        5,
      );
      await handleOwn(t1.run.id);
      expect((await readRun(t1.run.id, owner)).status).toBe("succeeded");

      const domains1 = await asOwner(
        owner,
        `SELECT id, name FROM app.graph_domains`,
      );
      expect(domains1).toHaveLength(1);
      const fluidId = (domains1[0] as { id: string }).id;
      const concepts1 = await asOwner(
        owner,
        `SELECT id, name FROM app.graph_concepts`,
      );
      expect(concepts1).toHaveLength(1);
      const bernoulliId = (concepts1[0] as { id: string }).id;
      const skills1 = await asOwner(
        owner,
        `SELECT id, capability, depth FROM app.graph_skills`,
      );
      expect(skills1).toHaveLength(1);
      const explainId = (skills1[0] as { id: string }).id;
      // Inferred evidence exists from turn 1? (no observation in this plan) — add
      // one via a second shallow observation below instead. USER.md is at rev 1.
      const mem1 = await getPersonalMemoryDocument(
        { db: repo.db },
        principalOf(owner),
        "user",
      );
      expect(mem1.revision).toBe(1);

      // Turn 2: deepen the Bernoulli branch — a subdomain under the EXISTING
      // domain id, a new concept, an advanced skill, relations reusing the
      // existing concept id, plus an inferred observation on the existing skill.
      const q2 = "Let's go deeper into Bernoulli applications.";
      fake.script(q2, [
        {
          toolCalls: [
            {
              id: "g1",
              name: "get_graph_entity",
              args: { kind: "domain", id: fluidId },
            },
            {
              id: "p2",
              name: "propose_workspace_update",
              args: {
                plan: {
                  graphAddition: {
                    domains: [
                      {
                        ref: "apps",
                        name: "Bernoulli applications",
                        parentId: fluidId,
                      },
                    ],
                    concepts: [
                      {
                        ref: "venturi",
                        name: "Venturi effect",
                        definition:
                          "A constriction accelerates flow and drops pressure.",
                      },
                    ],
                    skills: [
                      {
                        ref: "explain-venturi",
                        capability: "Explain the Venturi effect in own words",
                        criterion: "States the constriction/pressure relation.",
                        depth: "foundational",
                      },
                      {
                        ref: "apply-venturi",
                        capability:
                          "Compute the Venturi pressure drop for given geometry",
                        criterion: "Correct setup and computation.",
                        depth: "advanced",
                      },
                    ],
                    relations: [
                      {
                        kind: "domain_concept",
                        domainRef: "apps",
                        conceptRef: "venturi",
                      },
                      {
                        kind: "concept_skill",
                        conceptRef: "venturi",
                        skillRef: "explain-venturi",
                      },
                      {
                        kind: "concept_skill",
                        conceptRef: "venturi",
                        skillRef: "apply-venturi",
                      },
                      // Reuse the EXISTING concept id: association, not a duplicate node.
                      {
                        kind: "association",
                        conceptAId: bernoulliId,
                        conceptBRef: "venturi",
                      },
                      {
                        kind: "prerequisite",
                        prerequisiteSkillId: explainId,
                        dependentSkillRef: "apply-venturi",
                      },
                    ],
                  },
                  observations: [
                    {
                      kind: "inferred",
                      skillId: explainId,
                      estimate: "acquired",
                      rationale:
                        "Engineering background plus demonstrated interest.",
                      // Mastery revision fence: the skill has no observation yet.
                      expectedRevision: 0,
                    },
                  ],
                  memoryUpdate: {
                    content:
                      "# USER.md\n\n- Background: engineering.\n- Exploring Bernoulli applications.",
                    expectedRevision: 1,
                    rationale: "Deeper interest stated.",
                  },
                },
              },
            },
          ],
        },
        { text: "Venturi meters are a classic application." },
      ]);
      const t2 = await createContextualAsk(
        repo,
        principalOf(owner),
        {
          idempotencyKey: randomUUID(),
          conversationId,
          intent: "onboarding",
          question: q2,
        },
        MAX_RUN_SECONDS,
        5,
      );
      await handleOwn(t2.run.id);
      expect((await readRun(t2.run.id, owner)).status).toBe("succeeded");
      const proposal2 = await asOwner(
        owner,
        `SELECT status, outcome FROM app.workspace_mutation_proposals WHERE run_id = '${t2.run.id}'`,
      );
      expect((proposal2[0] as { status: string }).status).toBe("published");

      // Identities preserved: the original domain/concept/skill rows are the
      // same ids, now with a child domain, second concept, second skill.
      const domains2 = await asOwner(
        owner,
        `SELECT id, name, parent_id FROM app.graph_domains ORDER BY name`,
      );
      expect(domains2).toHaveLength(2);
      expect(domains2.map((d) => (d as { id: string }).id)).toContain(fluidId);
      const child = domains2.find(
        (d) => (d as { name: string }).name === "Bernoulli applications",
      ) as {
        id: string;
        parent_id: string;
      };
      expect(child.parent_id).toBe(fluidId);
      const concepts2 = await asOwner(
        owner,
        `SELECT id FROM app.graph_concepts ORDER BY name`,
      );
      expect(concepts2).toHaveLength(2);
      expect(concepts2.map((c) => (c as { id: string }).id)).toContain(
        bernoulliId,
      );
      const skills2 = await asOwner(
        owner,
        `SELECT id, depth FROM app.graph_skills ORDER BY capability`,
      );
      expect(skills2).toHaveLength(3);
      expect(skills2.map((s) => (s as { id: string }).id)).toContain(explainId);
      // Evidence on the existing skill was added, not replaced.
      const mastery = await getSkillMastery(
        { db: repo.db },
        principalOf(owner),
        explainId,
      );
      expect(mastery.state).toBe("acquired");
      expect(mastery.provenance).toBe("inferred"); // never demonstrated
      const obs = await listSkillObservations(
        { db: repo.db },
        principalOf(owner),
        explainId,
        {},
      );
      expect(obs.observations).toHaveLength(1);
      // USER.md advanced to revision 2 by the agent.
      const mem2 = await getPersonalMemoryDocument(
        { db: repo.db },
        principalOf(owner),
        "user",
      );
      expect(mem2.revision).toBe(2);
      expect(mem2.content).toContain("Bernoulli applications");
      // Both proposals published exactly once.
      const proposals = await asOwner(
        owner,
        `SELECT count(*)::int AS n FROM app.workspace_mutation_proposals WHERE status = 'published'`,
      );
      expect((proposals[0] as { n: number }).n).toBe(2);
    }, 60_000);

    it("R7: D4 reflection over committed global conversation sources with exactly-once checkpoint/publication", async () => {
      const owner = ownerId();
      await createUser(owner);
      asLearnerHttp(owner);
      const conv = await startLearningConversation(
        onboardingRepo,
        principalOf(owner),
      );

      // Three committed global turns (contextual_ask runs with committed
      // question+answer message pairs).
      const runIds: string[] = [];
      for (let i = 0; i < 3; i++) {
        const q = `Global question ${i} about learning?`;
        fake.script(q, [{ text: `Global answer ${i}.` }]);
        const t = await createContextualAsk(
          repo,
          principalOf(owner),
          {
            idempotencyKey: randomUUID(),
            conversationId: conv.id,
            intent: "learning",
            question: q,
          },
          MAX_RUN_SECONDS,
          5,
        );
        await handleOwn(t.run.id);
        expect((await readRun(t.run.id, owner)).status).toBe("succeeded");
        runIds.push(t.run.id);
      }

      // The reflection batch admits exactly those committed global sources.
      const admitted = await admitAutomaticReflection(
        repo,
        principalOf(owner),
        DEFAULT_REFLECTION_POLICY,
        {
          maxRunSeconds: MAX_RUN_SECONDS,
          maxActiveRunsPerOwner: 20,
          maxGlobalQueuedRuns: 500,
          maxSubmissionsPerMinute: 1000,
        },
      );
      expect(admitted.status).toBe("admitted");
      if (admitted.status !== "admitted") throw new Error("unadmitted");
      const reflectionRunId = admitted.run.id;
      const detail = await getRunDetail(
        repo,
        principalOf(owner),
        reflectionRunId,
      );
      expect([...(detail?.reflection?.sourceRunIds ?? [])].sort()).toEqual(
        [...runIds].sort(),
      );

      // No-op reflection over the global sources.
      fake.script(`reflect:${runIds[0]}`, [
        { text: "Nothing durable to change." },
      ]);
      await handleOwn(reflectionRunId, BACKGROUND_QUEUE);
      const run = await readRun(reflectionRunId, owner);
      expect(run.status).toBe("succeeded");
      const sources = await asOwner(
        owner,
        `SELECT source_run_id::text AS src, state FROM app.reflection_sources WHERE reflection_run_id = '${reflectionRunId}' ORDER BY src`,
      );
      expect(sources).toHaveLength(3);
      expect(
        sources.every((s) => (s as { state: string }).state === "processed"),
      ).toBe(true);
      const detailAfter = await getRunDetail(
        repo,
        principalOf(owner),
        reflectionRunId,
      );
      expect(detailAfter?.reflection?.mutationOutcome).toBe("no_change");

      // Exactly-once: redelivering the SAME job (stale retryCount) changes nothing.
      const jobIdRow = await appClient.query<{ id: string }>(
        `SELECT id::text AS id FROM pgboss.job WHERE name = $1 AND data->>'runId' = $2`,
        [BACKGROUND_QUEUE, reflectionRunId],
      );
      const jobId = jobIdRow.rows[0]!.id;
      await handleDiagnosticJob(
        workerCtx,
        pseudoJob({
          id: jobId,
          name: BACKGROUND_QUEUE,
          retryCount: 0,
          data: { runId: reflectionRunId },
        }),
        new AbortController().signal,
      );
      const sourcesAfter = await asOwner(
        owner,
        `SELECT count(*)::int AS n FROM app.reflection_sources WHERE reflection_run_id = '${reflectionRunId}'`,
      );
      expect((sourcesAfter[0] as { n: number }).n).toBe(3);
      const runAfter = await readRun(reflectionRunId, owner);
      expect(runAfter.status).toBe("succeeded");
      const proposals = await asOwner(
        owner,
        `SELECT count(*)::int AS n FROM app.workspace_mutation_proposals WHERE run_id = '${reflectionRunId}'`,
      );
      expect((proposals[0] as { n: number }).n).toBe(0);
      // Cooldown: an immediate second sweep does not admit another reflection.
      const again = await admitAutomaticReflection(
        repo,
        principalOf(owner),
        DEFAULT_REFLECTION_POLICY,
        {
          maxRunSeconds: MAX_RUN_SECONDS,
          maxActiveRunsPerOwner: 20,
          maxGlobalQueuedRuns: 500,
          maxSubmissionsPerMinute: 1000,
        },
      );
      expect(again.status).toBe("skipped");
    }, 60_000);

    const spawnWorkerChild = (
      runId: string,
      extraEnv: Record<string, string> = {},
    ) => {
      const childScript = `
      import { createPool, createDb } from "./src/db/pool.ts";
      import { createRuntimeBoss, ensureRunQueues } from "./src/worker/boss.ts";
      import { INTERACTIVE_QUEUE } from "./src/worker/queue.ts";
      import { handleDiagnosticJob } from "./src/worker/diagnostic-worker.ts";
      import { createEnvelope } from "./src/crypto/envelope.ts";
      const pool = createPool(process.env.LEMMA_APP_URL, "p2e-child");
      const db = createDb(pool);
      const runtime = await createRuntimeBoss(pool);
      await ensureRunQueues(runtime.boss);
      let job = null;
      for (let i = 0; i < 32 && !job; i++) {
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
          envelope: createEnvelope(Buffer.alloc(32).fill(7), "test-key"),
          maxRunSeconds: 60,
          maxActiveRunsPerOwner: 20,
          diagnosticMaxOutputTokens: 512,
          log: () => {},
          piDurableDir: process.env.LEMMA_PI_DIR,
          ...(process.env.LEMMA_P2E_ABORT_AFTER_SETTLE === "1" ? { onProposalSettled: () => process.abort() } : {}),
        },
        { id: job.id, name: INTERACTIVE_QUEUE, retryCount: job.retryCount, data: job.data, expireInSeconds: 60, heartbeatSeconds: null, signal: new AbortController().signal },
        new AbortController().signal,
      );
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

    const jobIdForRun = async (runId: string): Promise<string> => {
      const result = await appClient.query<{ id: string }>(
        `SELECT id::text AS id FROM pgboss.job WHERE name = $1 AND data->>'runId' = $2`,
        [INTERACTIVE_QUEUE, runId],
      );
      if (!result.rows[0]) throw new Error(`job for run ${runId} not found`);
      return result.rows[0].id;
    };

    const requeueJob = async (runId: string) => {
      const jobId = await jobIdForRun(runId);
      await bossRuntime.boss.fail(INTERACTIVE_QUEUE, {
        id: jobId,
        retryCount: 0,
      });
      await bossRuntime.boss.retry(INTERACTIVE_QUEUE, jobId);
    };

    // Like handleOwn, but polls until the requeued job becomes fetchable.
    const handleOwnPolling = async (runId: string): Promise<void> => {
      for (let attempt = 0; attempt < 100; attempt++) {
        const jobs = await bossRuntime.boss.fetch(INTERACTIVE_QUEUE, {
          batchSize: 1,
          includeMetadata: true,
        });
        const job = jobs[0] as FetchedJob | undefined;
        if (job) {
          if (String(job.data?.runId) === runId) {
            await handleDiagnosticJob(
              workerCtx,
              pseudoJob(job),
              new AbortController().signal,
            );
            return;
          }
          await bossRuntime.boss.cancel(INTERACTIVE_QUEUE, job.id);
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error(`job for run ${runId} never became fetchable`);
    };

    const stagingPlan = {
      plan: {
        graphAddition: {
          domains: [{ ref: "signals", name: "Signals" }],
          concepts: [
            {
              ref: "fourier",
              name: "Fourier analysis",
              definition: "Decomposing signals into sinusoids.",
            },
          ],
          skills: [
            {
              ref: "fft",
              capability: "Compute a Fourier transform",
              criterion: "Correct transform.",
              depth: "foundational",
            },
          ],
          relations: [
            {
              kind: "domain_concept",
              domainRef: "signals",
              conceptRef: "fourier",
            },
            { kind: "concept_skill", conceptRef: "fourier", skillRef: "fft" },
          ],
        },
      },
    };

    it("R7: cancellation and stale-attempt fencing after a global turn stages a mutation", async () => {
      const owner = ownerId();
      await createUser(owner);
      asLearnerHttp(owner);
      const conv = await startLearningConversation(
        onboardingRepo,
        principalOf(owner),
      );

      // A global turn whose provider stages a mutation; a REAL child worker
      // aborts right after the staging transaction commits.
      const q = "Map signals for me.";
      fake.script(q, [
        {
          toolCalls: [
            { id: "p1", name: "propose_workspace_update", args: stagingPlan },
          ],
        },
        { text: "Mapped." },
      ]);
      const t = await createContextualAsk(
        repo,
        principalOf(owner),
        {
          idempotencyKey: randomUUID(),
          conversationId: conv.id,
          intent: "learning",
          question: q,
        },
        MAX_RUN_SECONDS,
        5,
      );
      const runId = t.run.id;
      const child = spawnWorkerChild(runId, {
        LEMMA_P2E_ABORT_AFTER_SETTLE: "1",
      });
      const exited = await child.exit;
      // Aborted after staging (SIGABRT) — never a clean exit.
      expect(exited.signal === "SIGABRT" || exited.code !== 0).toBe(true);

      // The proposal is staged but NOT published; the run is not finalized.
      const staged = await asOwner(
        owner,
        `SELECT status, outcome FROM app.workspace_mutation_proposals WHERE run_id = '${runId}'`,
      );
      expect(staged).toHaveLength(1);
      expect((staged[0] as { status: string }).status).not.toBe("published");
      expect((await readRun(runId, owner)).status).not.toBe("succeeded");
      const graphBefore = await asOwner(
        owner,
        `SELECT count(*)::int AS n FROM app.graph_domains`,
      );
      expect((graphBefore[0] as { n: number }).n).toBe(0);

      // Cancellation is requested while the staged mutation is pending; the
      // pg-boss job is cancelled with it.
      const cancel = await requestCancelRun(repo, principalOf(owner), runId);
      expect(["cancellation_requested", "cancelled"]).toContain(cancel.status);

      // A stale redelivery of the dead child's job attempt finalizes the run as
      // cancelled and never publishes the staged proposal.
      const jobId = await jobIdForRun(runId);
      await handleDiagnosticJob(
        workerCtx,
        pseudoJob({ id: jobId, retryCount: 0, data: { runId } }),
        new AbortController().signal,
      );
      const run = await readRun(runId, owner);
      expect(["cancelled", "cancellation_requested"]).toContain(run.status);
      const proposalsAfter = await asOwner(
        owner,
        `SELECT status FROM app.workspace_mutation_proposals WHERE run_id = '${runId}'`,
      );
      expect(proposalsAfter).toHaveLength(1);
      expect((proposalsAfter[0] as { status: string }).status).not.toBe(
        "published",
      );
      const graphAfter = await asOwner(
        owner,
        `SELECT count(*)::int AS n FROM app.graph_domains`,
      );
      expect((graphAfter[0] as { n: number }).n).toBe(0);

      // A second stale redelivery of the same job changes nothing (fencing).
      await handleDiagnosticJob(
        workerCtx,
        pseudoJob({ id: jobId, retryCount: 0, data: { runId } }),
        new AbortController().signal,
      );
      const proposalsFinal = await asOwner(
        owner,
        `SELECT count(*)::int AS n, count(*) FILTER (WHERE status = 'published')::int AS pub FROM app.workspace_mutation_proposals WHERE run_id = '${runId}'`,
      );
      expect((proposalsFinal[0] as { n: number }).n).toBe(1);
      expect((proposalsFinal[0] as { pub: number }).pub).toBe(0);
      const graphFinal = await asOwner(
        owner,
        `SELECT count(*)::int AS n FROM app.graph_domains`,
      );
      expect((graphFinal[0] as { n: number }).n).toBe(0);
    }, 60_000);

    it("R7: actual process interruption and recovery of a global conversation turn at native durability boundaries", async () => {
      const owner = ownerId();
      await createUser(owner);
      asLearnerHttp(owner);
      const conv = await startLearningConversation(
        onboardingRepo,
        principalOf(owner),
      );

      const q = "Teach me Fourier and map it.";
      fake.script(q, [
        {
          toolCalls: [
            { id: "p1", name: "propose_workspace_update", args: stagingPlan },
          ],
        },
        { text: "Fourier maps signals." },
      ]);
      const t = await createContextualAsk(
        repo,
        principalOf(owner),
        {
          idempotencyKey: randomUUID(),
          conversationId: conv.id,
          intent: "learning",
          question: q,
        },
        MAX_RUN_SECONDS,
        5,
      );
      const runId = t.run.id;

      // REAL child worker process; SIGKILL it at the SECOND native wire
      // request — the proposal is staged and its tool result committed, but
      // the answer is not yet committed.
      const baseline = fake.bodies().length;
      let killNow: () => void = () => {};
      const wireHit = new Promise<void>((resolve) => {
        killNow = resolve;
      });
      fake.onRequest(() => {
        if (fake.bodies().length >= baseline + 2) killNow();
      });
      const child = spawnWorkerChild(runId);
      await Promise.race([
        wireHit,
        child.exit.then(({ code, signal }) => {
          throw new Error(
            `child exited before the wire: ${code}/${signal} ${child.stderr()}`,
          );
        }),
      ]);
      expect(child.child.kill("SIGKILL")).toBe(true);
      const killed = await child.exit;
      expect(killed.signal).toBe("SIGKILL");
      fake.onRequest(() => {});

      // The native session durably recorded exactly one submission for the run.
      const sessionPath = join(workerCtx.piDurableDir, `${conv.id}.sqlite`);
      const durable = new DatabaseSync(sessionPath, { readOnly: true });
      try {
        const all = durable
          .prepare(`SELECT request_id, status FROM submissions`)
          .all() as { request_id: string; status: string }[];
        // The submission is durably placed under the run's request id.
        expect(
          all.some((s) => s.request_id === runId && s.status !== "queued"),
        ).toBe(true);
      } finally {
        durable.close();
      }

      // Requeue the orphaned job and recover in a fresh handler: the run
      // recovers by request id (no duplicate submission), publishes the
      // staged plan exactly once, and commits exactly one answer.
      await requeueJob(runId);
      await handleOwnPolling(runId);
      const run = await readRun(runId, owner);
      expect(run.status).toBe("succeeded");
      expect(run.output?.text).toContain("Fourier");

      const durable2 = new DatabaseSync(sessionPath, { readOnly: true });
      try {
        const allSubs = durable2
          .prepare(`SELECT request_id, status FROM submissions`)
          .all() as { request_id: string; status: string }[];
        // Recovered by request id: a submission for the run's request id is done.
        expect(
          allSubs.some((s) => s.request_id === runId && s.status === "done"),
        ).toBe(true);
        const answerEntries = durable2
          .prepare(`SELECT record FROM entries`)
          .all() as { record: string }[];
        // Exactly one textual assistant answer (the tool-call message is also a
        // pi.assistant entry and is excluded).
        const answers = answerEntries.filter(
          (e) =>
            JSON.parse(e.record)["kind"] === "pi.assistant" &&
            !e.record.includes("tool_calls"),
        );
        expect(answers).toHaveLength(1);
      } finally {
        durable2.close();
      }

      const messages = await asOwner(
        owner,
        `SELECT role, count(*)::int AS n FROM app.tutor_messages WHERE conversation_id = '${conv.id}' GROUP BY role ORDER BY role`,
      );
      expect(messages).toEqual([
        { role: "answer", n: 1 },
        { role: "question", n: 1 },
      ]);
      const proposals = await asOwner(
        owner,
        `SELECT count(*)::int AS n, count(*) FILTER (WHERE status = 'published')::int AS pub FROM app.workspace_mutation_proposals WHERE run_id = '${runId}'`,
      );
      expect((proposals[0] as { n: number }).n).toBe(1);
      expect((proposals[0] as { pub: number }).pub).toBe(1);
      const domains = await asOwner(
        owner,
        `SELECT count(*)::int AS n FROM app.graph_domains WHERE name = 'Signals'`,
      );
      expect((domains[0] as { n: number }).n).toBe(1);
    }, 60_000);

    it("R7: a real process restart reopens persisted memory, graph, mastery and conversation state", async () => {
      const owner = ownerId();
      await createUser(owner);
      asLearnerHttp(owner);
      const start = await startOnboarding(onboardingRepo, principalOf(owner));
      const conversationId = start.conversation.id;

      const q = "I studied engineering; teach me fluid mechanics.";
      fake.script(q, [
        {
          toolCalls: [
            {
              id: "p1",
              name: "propose_workspace_update",
              args: {
                plan: {
                  graphAddition: {
                    domains: [{ ref: "fluid", name: "Fluid mechanics" }],
                    concepts: [
                      {
                        ref: "bernoulli",
                        name: "Bernoulli's principle",
                        definition: "Speed up, pressure down.",
                      },
                    ],
                    skills: [
                      {
                        ref: "explain-bernoulli",
                        capability: "Explain Bernoulli's principle",
                        criterion: "States the trade-off.",
                        depth: "foundational",
                      },
                    ],
                    relations: [
                      {
                        kind: "domain_concept",
                        domainRef: "fluid",
                        conceptRef: "bernoulli",
                      },
                      {
                        kind: "concept_skill",
                        conceptRef: "bernoulli",
                        skillRef: "explain-bernoulli",
                      },
                    ],
                  },
                  observations: [
                    {
                      kind: "inferred",
                      skillRef: "explain-bernoulli",
                      estimate: "partial",
                      rationale: "Engineering background.",
                      expectedRevision: 0,
                    },
                  ],
                  memoryUpdate: {
                    content: "# USER.md\n\n- Background: engineering.",
                    expectedRevision: 0,
                    rationale: "Stated in onboarding.",
                  },
                },
              },
            },
          ],
        },
        { text: "Welcome! Let's begin with Bernoulli." },
      ]);
      const t = await createContextualAsk(
        repo,
        principalOf(owner),
        {
          idempotencyKey: randomUUID(),
          conversationId,
          intent: "onboarding",
          question: q,
        },
        MAX_RUN_SECONDS,
        5,
      );
      await handleOwn(t.run.id);
      expect((await readRun(t.run.id, owner)).status).toBe("succeeded");
      const skills = await asOwner(owner, `SELECT id FROM app.graph_skills`);
      const skillId = (skills[0] as { id: string }).id;

      // REAL restart: a brand-new OS process with fresh pools reopens all state
      // over HTTP against the same PostgreSQL.
      const childScript = `
      import { createPool, createDb } from "./src/db/pool.ts";
      import { createApp } from "./src/app.ts";
      import { loadConfig } from "./src/config.ts";
      import { createRuntimeBoss } from "./src/worker/boss.ts";
      import { createEnvelope } from "./src/crypto/envelope.ts";
      const pool = createPool(process.env.LEMMA_APP_URL, "p2e-restart");
      const db = createDb(pool);
      const runtime = await createRuntimeBoss(pool);
      const envelope = createEnvelope(Buffer.alloc(32).fill(7), "test-key");
      const stubAuth = {
        handler: async () => new Response(JSON.stringify({ error: "nf" }), { status: 404 }),
        api: { getSession: async () => ({ user: { id: process.env.LEMMA_OWNER, name: "L", email: "l@l.test", role: "learner", banned: false, createdAt: new Date() } }) },
      };
      const config = loadConfig({ DATABASE_URL: process.env.LEMMA_APP_URL, BETTER_AUTH_SECRET: process.env.LEMMA_SECRET });
      const app = createApp({ config, db, pool, auth: stubAuth, boss: runtime.boss, envelope, repo: { db, boss: runtime.boss } });
      const get = async (p) => { const r = await app.request(p, { headers: { origin: "http://localhost:3000" } }); return { status: r.status, body: await r.json() }; };
      const out = {
        onboarding: await get("/api/onboarding"),
        conversations: await get("/api/ask/conversations?kind=global"),
        detail: await get(\`/api/ask/conversations/\${process.env.LEMMA_CONV_ID}\`),
        memory: await get("/api/memory/user"),
        domains: await get("/api/graph/domains?limit=100"),
        mastery: await get(\`/api/mastery/skills/\${process.env.LEMMA_SKILL_ID}\`),
      };
      console.log("STATE:" + JSON.stringify(out));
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
            LEMMA_SECRET: "0123456789abcdef0123456789abcdef0123456789abcdef",
            LEMMA_OWNER: owner,
            LEMMA_CONV_ID: conversationId,
            LEMMA_SKILL_ID: skillId,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (c: string) => {
        stdout += c;
      });
      child.stderr.setEncoding("utf8").on("data", (c: string) => {
        stderr += c;
      });
      const exit = new Promise<{ code: number | null; signal: string | null }>(
        (resolve) =>
          child.once("exit", (code, signal) => resolve({ code, signal })),
      );
      const { code } = await exit;
      expect(code).toBe(0);
      const line = stdout.split("\n").find((l) => l.startsWith("STATE:"));
      expect(line).toBeDefined();
      if (!line) throw new Error(stderr);
      const state = JSON.parse(line.slice("STATE:".length)) as {
        onboarding: {
          status: number;
          body: { status: string; conversationId: string };
        };
        conversations: {
          status: number;
          body: { id: string; intent: string }[];
        };
        detail: {
          status: number;
          body: {
            turns: { question: string; answer: { text: string } | null }[];
          };
        };
        memory: {
          status: number;
          body: { revision: number; content: string; origin: string };
        };
        domains: { status: number; body: { domains: { name: string }[] } };
        mastery: {
          status: number;
          body: { state: string; provenance: string };
        };
      };
      expect(state.onboarding.body.status).toBe("active");
      expect(state.onboarding.body.conversationId).toBe(conversationId);
      expect(state.conversations.body.map((c) => c.id)).toContain(
        conversationId,
      );
      expect(state.detail.body.turns).toHaveLength(1);
      expect(state.detail.body.turns[0]!.answer?.text).toContain("Bernoulli");
      expect(state.memory.body.revision).toBe(1);
      expect(state.memory.body.content).toContain("engineering");
      expect(state.memory.body.origin).toBe("agent");
      expect(state.domains.body.domains.map((d) => d.name)).toContain(
        "Fluid mechanics",
      );
      expect(state.mastery.body.state).toBe("partial");
      expect(state.mastery.body.provenance).toBe("inferred");
    }, 60_000);

    it("F3 creates without inference, then publishes only the edited topic from an independent global turn", async () => {
      const owner = ownerId();
      await createUser(owner);
      asLearnerHttp(owner);

      const seed = await http("POST", "/api/graph/domains", {
        idempotencyKey: randomUUID(),
        name: "Ancient Rome",
      });
      expect(seed.status).toBe(200);

      const createLearning = async () => {
        const response = await http(
          "POST",
          "/api/onboarding/learning-conversation",
        );
        expect(response.status).toBe(201);
        return tutorConversationSchema.parse(response.body);
      };
      const readConversation = async (id: string) => {
        const response = await http("GET", `/api/ask/conversations/${id}`);
        expect(response.status).toBe(200);
        return tutorConversationDetailSchema.parse(response.body);
      };
      const ask = async (conversationId: string, question: string) => {
        const response = await http("POST", "/api/ask", {
          idempotencyKey: randomUUID(),
          conversationId,
          intent: "learning",
          question,
        });
        expect(response.status).toBe(201);
        return globalConversationTurnSchema.parse(response.body).id;
      };
      const readDomains = async () => {
        const response = await http("GET", "/api/graph/domains");
        expect(response.status).toBe(200);
        return atlasDomainPageSchema
          .parse(response.body)
          .domains.map(({ name }) => name);
      };

      const japanese = await createLearning();
      const jpQuestion = "京都の歴史について教えてください。";
      fake.script(jpQuestion, [{ text: "京都は日本の古都です。" }]);
      await handleOwn(await ask(japanese.id, jpQuestion));
      const original = await readConversation(japanese.id);
      expect(original.turns[0]?.answer?.text).toBe("京都は日本の古都です。");

      const callsBefore = fake.bodies().length;
      const runsBefore = runSummarySchema
        .array()
        .parse((await http("GET", "/api/runs")).body);
      const fromAtlas = await createLearning();
      expect(fromAtlas.id).not.toBe(japanese.id);
      expect(fromAtlas).toMatchObject({
        kind: "global",
        intent: "learning",
        documentId: null,
        revisionId: null,
        blockId: null,
      });
      expect((await readConversation(fromAtlas.id)).turns).toEqual([]);
      expect(
        runSummarySchema.array().parse((await http("GET", "/api/runs")).body),
      ).toEqual(runsBefore);
      expect(fake.bodies()).toHaveLength(callsBefore);
      expect(await readDomains()).toEqual(["Ancient Rome"]);

      const question =
        "Teach me about Wolfgang Amadeus Mozart and his piano concertos.";
      const answer = "Mozart's piano concertos balance soloist and orchestra.";
      fake.script(question, [
        {
          toolCalls: [
            {
              id: "f3-mozart",
              name: "propose_workspace_update",
              args: {
                plan: {
                  graphAddition: {
                    domains: [{ ref: "mozart", name: "Mozart" }],
                  },
                },
              },
            },
          ],
        },
        { text: answer },
      ]);
      const admitted = await ask(fromAtlas.id, question);
      expect(await readDomains()).toEqual(["Ancient Rome"]);
      await handleOwn(admitted);

      const calls = fake.bodies().slice(callsBefore) as {
        messages: { role: string; content?: unknown }[];
      }[];
      // P2.0-F (#58): the first committed answer adds exactly one bounded
      // title-generation request after the turn's own two requests.
      const turnCalls = calls.filter(
        ({ messages }) => !isTitleGenerationBody({ messages }),
      );
      const titleCalls = calls.filter(({ messages }) =>
        isTitleGenerationBody({ messages }),
      );
      expect(turnCalls).toHaveLength(2);
      expect(titleCalls).toHaveLength(1);
      for (const { messages } of turnCalls) {
        expect(
          messages
            .filter(({ role }) => role === "user")
            .map(({ content }) => JSON.parse(String(content))),
        ).toEqual([
          { question, conversation: { kind: "global", intent: "learning" } },
        ]);
        expect(JSON.stringify(messages)).not.toContain("Ancient Rome");
      }
      expect(await readDomains()).toEqual(["Ancient Rome", "Mozart"]);
      expect((await readConversation(fromAtlas.id)).turns).toMatchObject([
        {
          runId: admitted,
          question,
          answer: { text: answer },
          status: "succeeded",
        },
      ]);
      expect(await readConversation(japanese.id)).toEqual(original);
    }, 60_000);
  },
);
