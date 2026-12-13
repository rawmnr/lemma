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
import type { Auth } from "../auth/auth.js";
import { createApp, type AppContext } from "../app.js";
import { loadConfig } from "../config.js";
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
import {
  createContextualAsk,
  getConversationDetail,
  listGlobalConversations,
  type AskRepo,
} from "../ask/ask-service.js";
import type { RunRepo } from "../runs/runs-service.js";
import {
  completeOnboarding,
  getOnboardingState,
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
      messages?: { role: string; content?: unknown }[];
    };
    bodies.push(payload);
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
    ];

    let superClient: Client;
    let appClient: Client;
    let appPool: Pool;
    let appUrl: string;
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
          "content-type": "application/json",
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
      await ensureDiagnosticQueue(bossRuntime.boss, DIAGNOSTIC_QUEUE_POLICY);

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
      const lastBody = fake.bodies()[fake.bodies().length - 1] as {
        messages: { role: string; content?: unknown }[];
      };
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
      const bodies = fake.bodies();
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
  },
);
