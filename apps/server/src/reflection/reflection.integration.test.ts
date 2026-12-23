import { randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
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
import { REFLECTION_MIN_SOURCE_CONTEXT_BYTES } from "@lemma/contracts";
import type { Auth } from "../auth/auth.js";
import { createApp, type AppContext } from "../app.js";
import { loadConfig } from "../config.js";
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
  LEGACY_RUN_QUEUE,
  LEGACY_RUN_QUEUE_DLQ,
  RUN_JOB_QUEUE_NAMES,
  RUN_QUEUES,
} from "../worker/queue.js";
import {
  handleDiagnosticJob,
  readAdmittedNativeInput,
  type WorkerContext,
} from "../worker/diagnostic-worker.js";
import { reconcileRuns, type ReconcileContext } from "../worker/reconcile.js";
import { startRunWorkers } from "../worker.js";
import { createContextualAsk, startConversation } from "../ask/ask-service.js";
import {
  createDocumentGenerationRun,
  getRunDetail,
  requestCancelRun,
  type RunRepo,
} from "../runs/runs-service.js";
import { publishDocument } from "../documents/documents.js";
import { applyGraphAddition } from "../graph/graph-service.js";
import { updatePersonalMemoryDocument } from "../memory/memory-service.js";
import {
  loadStagedProposalTx,
  publishStagedProposalTx,
} from "../agent-read/mutation-publication.js";
import { mutationPlanSha256 } from "../agent-read/workspace-mutation.js";
import {
  admitAutomaticReflection,
  buildReflectionSourceContext,
  retryReflectionRun,
  settleReflectionSourcesTx,
  type ReflectionRunBudgets,
} from "./reflection-service.js";
import {
  DEFAULT_REFLECTION_POLICY,
  type ReflectionPolicyConfig,
} from "./reflection-policy.js";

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
 * Deterministic wire-capturing fake provider. Ask turns are keyed by their
 * question text; reflection runs are keyed by `reflect:<first source run id>`
 * (the user message is the server-built `{"sources":[...]}` envelope).
 */
function startScriptedProvider(): Promise<{
  url: string;
  bodies: () => unknown[];
  script: (key: string, replies: Reply[]) => void;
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
                latex:
                  "I(\\\\theta) = I_0 \\\\left(\\\\frac{2J_1(x)}{x}\\\\right)^2",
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
      const content = message.content;
      if (content.startsWith('{"sources":')) {
        try {
          const parsed = JSON.parse(content) as {
            sources?: { runId?: unknown }[];
          };
          if (typeof parsed.sources?.[0]?.runId === "string") {
            key = `reflect:${parsed.sources[0].runId}`;
            continue;
          }
        } catch {
          // fall through
        }
      }
      try {
        const parsed = JSON.parse(content) as { question?: unknown };
        if (typeof parsed.question === "string") key = parsed.question;
      } catch {
        if (content.length < 200) key = content;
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
        script: (key, replies) => scripts.set(key, { replies, index: 0 }),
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
  "P2.0-D4 hybrid reflection (real PostgreSQL + real Pi Durable + production worker)",
  () => {
    const suffix = randomUUID().slice(0, 8);
    const dbName = `lemma_d4_${suffix}`;
    const roles = {
      migrator: `lemma_d4_migrator_${suffix}`,
      app: `lemma_d4_app_${suffix}`,
      pgboss: `lemma_d4_pgboss_${suffix}`,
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

    const POLICY: ReflectionPolicyConfig = { ...DEFAULT_REFLECTION_POLICY };
    const BUDGETS: ReflectionRunBudgets = {
      maxRunSeconds: MAX_RUN_SECONDS,
      maxActiveRunsPerOwner: 20,
      maxGlobalQueuedRuns: 500,
      maxSubmissionsPerMinute: 1000,
    };

    let superClient: Client;
    let appClient: Client;
    let appPool: Pool;
    let appUrl: string;
    let bossRuntime: BossRuntime;
    let envelope: Envelope;
    let repo: RunRepo;
    let workerCtx: WorkerContext;
    let fake: Awaited<ReturnType<typeof startScriptedProvider>>;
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
        `SELECT id, run_type, status, error_code, output, job_id, attempt, request FROM app.agent_runs WHERE id = '${id}'`,
      );
      return rows[0] as {
        id: string;
        run_type: string;
        status: string;
        error_code: string | null;
        output: { text: string } | null;
        job_id: string;
        attempt: number;
        request: {
          reflection?: {
            sourceRunIds: string[];
            kind: string;
            rootRunId: string;
            sourceContext?: { version: number; maxBytes: number };
          };
        };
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
      name: job.name ?? BACKGROUND_QUEUE,
      retryCount: retryCount ?? job.retryCount,
      data: job.data,
      expireInSeconds: MAX_RUN_SECONDS,
      heartbeatSeconds: null,
      signal: new AbortController().signal,
    });
    const fetchOwnJob = async (runId: string): Promise<FetchedJob | null> => {
      const result = await appClient.query<{ name: string }>(
        `SELECT name FROM pgboss.job WHERE name = ANY($1) AND data->>'runId' = $2`,
        [RUN_QUEUES, runId],
      );
      const queue = result.rows[0]?.name;
      if (!queue) return null;
      for (let attempt = 0; attempt < 200; attempt++) {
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
        [BACKGROUND_QUEUE, runId],
      );
      if (!result.rows[0]) throw new Error(`job for run ${runId} not found`);
      return result.rows[0].id;
    };
    const handleOwn = async (runId: string, retryCount?: number) => {
      const job = await fetchOwnJob(runId);
      expect(job).not.toBeNull();
      await handleDiagnosticJob(
        workerCtx,
        pseudoJob(job!, retryCount),
        new AbortController().signal,
      );
    };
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
        20,
        500,
        1000,
      );
      await handleOwn(run.id);
      const published = await publishDocument(repo, principalOf(owner), run.id);
      expect(published.kind).toBe("published");
      if (published.kind !== "published") throw new Error("unpublished");
      return published.document;
    };

    /** One committed standalone contextual ask (a reflection source). */
    const ask = async (
      owner: string,
      document: { id: string; revisionId: string },
      blockId: string,
      question: string,
    ) => {
      const { run } = await createContextualAsk(
        repo,
        principalOf(owner),
        {
          idempotencyKey: randomUUID(),
          documentId: document.id,
          revisionId: document.revisionId,
          blockId,
          question,
        },
        MAX_RUN_SECONDS,
        20,
        500,
        1000,
      );
      fake.script(question, [{ text: `Answer to ${question}` }]);
      await handleOwn(run.id);
      const stored = await readRun(run.id, owner);
      expect(stored.status).toBe("succeeded");
      return run.id;
    };

    const admit = (
      owner: string,
      hooks?: Parameters<typeof admitAutomaticReflection>[4],
    ) =>
      admitAutomaticReflection(
        repo,
        principalOf(owner),
        POLICY,
        BUDGETS,
        hooks,
      );

    const reflectionRowsOf = async (
      owner: string,
      reflectionRunId?: string,
    ) => {
      const filter = reflectionRunId
        ? `AND reflection_run_id = '${reflectionRunId}'`
        : "";
      return (await asOwner(
        owner,
        `SELECT reflection_run_id::text AS rr, source_run_id::text AS src, state FROM app.reflection_sources WHERE 1=1 ${filter} ORDER BY src`,
      )) as { rr: string; src: string; state: string }[];
    };

    const proposalsOf = async (owner: string, runId: string) =>
      (await asOwner(
        owner,
        `SELECT task_id, status, outcome, receipt FROM app.workspace_mutation_proposals WHERE run_id = '${runId}' ORDER BY created_at`,
      )) as {
        task_id: string;
        status: string;
        outcome: { published?: boolean; reason?: string } | null;
        receipt: { status: string; reason?: string };
      }[];

    const counts = async (owner: string) => {
      const one = async (text: string) =>
        Number(((await asOwner(owner, text))[0] as { n: number }).n);
      return {
        skills: await one(`SELECT count(*)::int AS n FROM app.graph_skills`),
        concepts: await one(
          `SELECT count(*)::int AS n FROM app.graph_concepts`,
        ),
        relations: await one(
          `SELECT (SELECT count(*)::int FROM app.graph_domain_concepts)
                 + (SELECT count(*)::int FROM app.graph_concept_skills)
                 + (SELECT count(*)::int FROM app.graph_skill_prerequisites)
                 + (SELECT count(*)::int FROM app.graph_concept_associations) AS n`,
        ),
        observations: await one(
          `SELECT count(*)::int AS n FROM app.skill_observations`,
        ),
        memory: await one(
          `SELECT count(*)::int AS n FROM app.personal_memory_revisions WHERE kind = 'user'`,
        ),
        processed: await one(
          `SELECT count(*)::int AS n FROM app.reflection_sources WHERE state = 'processed'`,
        ),
        admitted: await one(
          `SELECT count(*)::int AS n FROM app.reflection_sources WHERE state = 'admitted'`,
        ),
        usage: await one(`SELECT count(*)::int AS n FROM app.usage_events`),
      };
    };

    const proposeCall = (id: string, plan: unknown) => ({
      id,
      name: "propose_workspace_update",
      args: { plan },
    });

    const nativeStateOf = async (databaseKey: string, runId: string) => {
      const storage = await openNodeSqliteStorage(
        join(workerCtx.piDurableDir, `${databaseKey}.sqlite`),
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
            { conversationId: ROOT_CONVERSATION_ID, order: "ascending" },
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

    /**
     * Spawns a REAL worker child process running the production
     * `handleDiagnosticJob` against the real stores. Env seams (test-only):
     * LEMMA_D4_ABORT_AFTER_SETTLE=1 aborts after the staging tx commits
     * (HR4); LEMMA_D4_ABORT_AT_PUBLICATION=1 aborts inside the fenced
     * publication tx before any business write;
     * LEMMA_D4_ABORT_AFTER_MUTATION=<step> aborts after that business write
     * but before commit (HR6); LEMMA_D4_ABORT_AFTER_NATIVE=1 aborts after
     * the native submission is done and before PostgreSQL publication
     * (HR5-native, R9).
     */
    const spawnWorkerChild = (
      runId: string,
      extraEnv: Record<string, string> = {},
    ) => {
      const childScript = `
      import { createPool, createDb } from "./src/db/pool.ts";
      import { createRuntimeBoss, ensureRunQueues } from "./src/worker/boss.ts";
      import { BACKGROUND_QUEUE } from "./src/worker/queue.ts";
      import { handleDiagnosticJob } from "./src/worker/diagnostic-worker.ts";
      const pool = createPool(process.env.LEMMA_APP_URL, "d4-child");
      const db = createDb(pool);
      const runtime = await createRuntimeBoss(pool);
      await ensureRunQueues(runtime.boss);
      let job = null;
      for (let i = 0; i < 16 && !job; i++) {
        const jobs = await runtime.boss.fetch(BACKGROUND_QUEUE, { batchSize: 1, includeMetadata: true });
        const fetched = jobs[0];
        if (!fetched) break;
        if (fetched.data?.runId === process.env.LEMMA_RUN_ID) job = fetched;
        else await runtime.boss.cancel(BACKGROUND_QUEUE, fetched.id);
      }
      if (!job) throw new Error("child: job not found");
      await handleDiagnosticJob(
        {
          db,
          boss: runtime.boss,
          envelope: null,
          maxRunSeconds: 60,
          maxActiveRunsPerOwner: 20,
          diagnosticMaxOutputTokens: 512,
          log: () => {},
          piDurableDir: process.env.LEMMA_PI_DIR,
          ...(process.env.LEMMA_D4_ABORT_AFTER_SETTLE === "1" ? { onProposalSettled: () => process.abort() } : {}),
          ...(process.env.LEMMA_D4_ABORT_AT_PUBLICATION === "1" ? { onPublicationFence: () => process.abort() } : {}),
          ...(process.env.LEMMA_D4_ABORT_AFTER_MUTATION ? { onPublicationMutation: (step) => { if (step === process.env.LEMMA_D4_ABORT_AFTER_MUTATION) process.abort(); } } : {}),
          ...(process.env.LEMMA_D4_ABORT_AFTER_NATIVE === "1" ? { onNativeSubmissionDone: () => process.abort() } : {}),
        },
        { id: job.id, name: BACKGROUND_QUEUE, retryCount: job.retryCount, data: job.data, expireInSeconds: 60, heartbeatSeconds: null, signal: new AbortController().signal },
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

    /** Spawns a REAL child process running the reflection admission with the HR2 seam. */
    const spawnAdmissionChild = (owner: string) => {
      const childScript = `
      import { createPool, createDb } from "./src/db/pool.ts";
      import { createRuntimeBoss, ensureRunQueues } from "./src/worker/boss.ts";
      import { admitAutomaticReflection } from "./src/reflection/reflection-service.ts";
      import { DEFAULT_REFLECTION_POLICY } from "./src/reflection/reflection-policy.ts";
      const pool = createPool(process.env.LEMMA_APP_URL, "d4-admit-child");
      const db = createDb(pool);
      const runtime = await createRuntimeBoss(pool);
      await ensureRunQueues(runtime.boss);
      const result = await admitAutomaticReflection(
        { db, boss: runtime.boss },
        { id: process.env.LEMMA_OWNER, role: "learner" },
        DEFAULT_REFLECTION_POLICY,
        { maxRunSeconds: 60, maxActiveRunsPerOwner: 20, maxGlobalQueuedRuns: 500, maxSubmissionsPerMinute: 1000 },
        { onAdmissionStaged: () => process.abort() },
      );
      console.log("ADMITTED:" + JSON.stringify(result?.status));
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
            LEMMA_OWNER: owner,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let childStdout = "";
      let childStderr = "";
      child.stdout.setEncoding("utf8").on("data", (c: string) => {
        childStdout += c;
      });
      child.stderr.setEncoding("utf8").on("data", (c: string) => {
        childStderr += c;
      });
      const exit = new Promise<{ code: number | null; signal: string | null }>(
        (resolve) => {
          child.once("exit", (code, signal) => resolve({ code, signal }));
        },
      );
      return {
        child,
        exit,
        stdout: () => childStdout,
        stderr: () => childStderr,
      };
    };

    const expectSeamTermination = (
      result: { code: number | null; signal: string | null },
      stderrText: string,
    ) =>
      expect(
        result.signal === "SIGABRT" || result.code === 134,
        `expected seam termination, got ${JSON.stringify(result)}; child stderr: ${stderrText}`,
      ).toBe(true);

    /** Creates n committed standalone asks for the owner; returns their run ids. */
    const commitAsks = async (
      owner: string,
      document: { id: string; revisionId: string },
      blockId: string,
      n: number,
      prefix = "Q",
    ): Promise<string[]> => {
      const ids: string[] = [];
      for (let i = 0; i < n; i++) {
        ids.push(
          await ask(
            owner,
            document,
            blockId,
            `${prefix}-${randomUUID().slice(0, 8)}`,
          ),
        );
      }
      return ids;
    };

    /**
     * Seeds n succeeded contextual-ask run rows (plus ownership rows) directly
     * via SQL — used for discovery/selection scale tests where the full worker
     * round-trip per ask is unnecessary. created_at increases with i, so
     * ids[0] is the oldest (FIFO-first).
     */
    const seedSucceededAsks = async (
      owner: string,
      n: number,
    ): Promise<string[]> => {
      const ids: string[] = [];
      for (let i = 0; i < n; i++) {
        const id = randomUUID();
        ids.push(id);
        await asSuper(
          `INSERT INTO app.agent_runs (id, owner_id, run_type, status, idempotency_key, request, created_at, updated_at, finished_at)
           VALUES ('${id}', '${owner}', 'contextual_ask', 'succeeded', '${randomUUID()}',
                   '{"idempotencyKey":"${randomUUID()}"}'::jsonb,
                   now() - interval '${n - i} minutes', now() - interval '${n - i} minutes', now() - interval '${n - i} minutes')`,
        );
        await asSuper(
          `INSERT INTO app.run_ownership (run_id, owner_id, created_at, reconciliation_pending)
           VALUES ('${id}', '${owner}', now() - interval '${n - i} minutes', false)`,
        );
      }
      return ids;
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
      appPool = createPool(appUrl, "lemma-d4-app");
      const db = createDb(appPool);
      repo = { db, boss: null as never };

      const ownerPool = createPool(
        connString(parsed, dbName, roles.pgboss, passwords.pgboss),
        "lemma-d4-pgboss-owner",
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

      envelope = createEnvelope(Buffer.alloc(32).fill(7), "d4-test");
      fake = await startScriptedProvider();

      const providerId = randomUUID();
      await asAdmin(
        `INSERT INTO app.provider_connections
       (id, name, protocol, provider_id, base_url, allow_private_network, timeout_ms, enabled, keyless)
       VALUES ('${providerId}', 'd4-fake', 'openai_compatible', NULL, '${fake.url}/v1', true, 10000, true, true)`,
      );
      const modelId = randomUUID();
      await asAdmin(
        `INSERT INTO app.models
       (id, provider_connection_id, model_id, display_name, capabilities, output_limit, enabled)
       VALUES ('${modelId}', '${providerId}', 'probe-model', 'Probe',
               '{"text":true,"image":false,"tools":true,"structured":false}'::jsonb, 512, true)`,
      );
      for (const role of [
        "margin_tutoring",
        "document_generation",
        "general_reasoning",
      ]) {
        await asAdmin(
          `INSERT INTO app.role_routes (role, model_id) VALUES ('${role}', '${modelId}')`,
        );
      }

      workerCtx = {
        db,
        boss: bossRuntime.boss,
        envelope,
        maxRunSeconds: MAX_RUN_SECONDS,
        maxActiveRunsPerOwner: 20,
        diagnosticMaxOutputTokens: 512,
        log: () => {},
        piDurableDir: await mkdtemp(join(tmpdir(), `lemma-d4-pi-${suffix}-`)),
      };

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

    // -------------------------------------------------------------------------
    // Trigger policy and limits
    // -------------------------------------------------------------------------

    it("triggers after 3 new committed interactions and binds the batch atomically", async () => {
      const owner = ownerId();
      await createUser(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const sources = await commitAsks(owner, document, block.id, 3);

      const result = await admit(owner);
      expect(result.status).toBe("admitted");
      if (result.status !== "admitted") throw new Error("unadmitted");
      const run = await readRun(result.run.id, owner);
      expect(run.run_type).toBe("reflection");
      expect(run.status).toBe("queued");
      expect(run.request.reflection?.kind).toBe("automatic");
      expect(run.request.reflection?.rootRunId).toBe(result.run.id);
      // R10: the source-context policy is pinned at admission.
      expect(run.request.reflection?.sourceContext).toEqual({
        version: 1,
        maxBytes: POLICY.maxSourceContextBytes,
      });
      expect([...(run.request.reflection?.sourceRunIds ?? [])].sort()).toEqual(
        [...sources].sort(),
      );
      // Source reservation committed atomically with admission.
      const rows = await reflectionRowsOf(owner, result.run.id);
      expect(rows).toHaveLength(3);
      expect(rows.every((r) => r.state === "admitted")).toBe(true);
      // A pg-boss job exists for the run.
      expect(await jobIdForRun(result.run.id)).toBeTruthy();
      // A second trigger while one is active is refused.
      const again = await admit(owner);
      expect(again.status).toBe("skipped");
      if (again.status === "skipped") {
        expect(["reflection_active", "cooldown"]).toContain(again.reason);
      }
    });

    it("does not trigger with fewer than 3 recent interactions, triggers at 2 after inactivity", async () => {
      const owner = ownerId();
      await createUser(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      await commitAsks(owner, document, block.id, 2);

      expect((await admit(owner)).status).toBe("skipped");
      // Backdate the last committed interaction beyond the 10-minute window.
      await asSuper(
        `UPDATE app.agent_runs SET finished_at = now() - interval '11 minutes' WHERE owner_id = '${owner}' AND run_type = 'contextual_ask'`,
      );
      const result = await admit(owner);
      expect(result.status).toBe("admitted");
      if (result.status !== "admitted") throw new Error("unadmitted");
      const run = await readRun(result.run.id, owner);
      expect(run.request.reflection?.sourceRunIds).toHaveLength(2);
    });

    it("caps the batch at 8 sources (oldest first)", async () => {
      const owner = ownerId();
      await createUser(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const sources = await commitAsks(owner, document, block.id, 10);
      const result = await admit(owner);
      expect(result.status).toBe("admitted");
      if (result.status !== "admitted") throw new Error("unadmitted");
      const run = await readRun(result.run.id, owner);
      expect(run.request.reflection?.sourceRunIds).toHaveLength(8);
      expect(run.request.reflection?.sourceRunIds).toEqual(sources.slice(0, 8));
    });

    it("enforces the cooldown and the rolling daily cap without losing sources", async () => {
      const owner = ownerId();
      await createUser(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      await commitAsks(owner, document, block.id, 3);
      const first = await admit(owner);
      expect(first.status).toBe("admitted");
      if (first.status !== "admitted") throw new Error("unadmitted");
      // Cancel the first reflection so its sources stay pending.
      await requestCancelRun(repo, principalOf(owner), first.run.id);
      const run = await readRun(first.run.id, owner);
      expect(["cancelled", "cancellation_requested"]).toContain(run.status);

      // Cooldown: a recent reflection run exists → skip.
      const during = await admit(owner);
      expect(during.status).toBe("skipped");
      if (during.status === "skipped") expect(during.reason).toBe("cooldown");

      // After the cooldown, the same pending sources are admitted again.
      await asSuper(
        `UPDATE app.agent_runs SET created_at = now() - interval '20 minutes' WHERE id = '${first.run.id}'`,
      );
      const second = await admit(owner);
      expect(second.status).toBe("admitted");
      if (second.status !== "admitted") throw new Error("unadmitted");
      await requestCancelRun(repo, principalOf(owner), second.run.id);

      // Build up 4 automatic reflections inside the rolling 24h window.
      await asSuper(
        `UPDATE app.agent_runs SET created_at = now() - interval '23 hours' WHERE owner_id = '${owner}' AND run_type = 'reflection'`,
      );
      for (let i = 0; i < 2; i++) {
        const extra = await admit(owner);
        expect(extra.status).toBe("admitted");
        if (extra.status !== "admitted") throw new Error("unadmitted");
        await requestCancelRun(repo, principalOf(owner), extra.run.id);
        await asSuper(
          `UPDATE app.agent_runs SET created_at = now() - interval '23 hours' WHERE id = '${extra.run.id}'`,
        );
      }
      // Now 4 automatic reflections exist in 24h: the next one hits the cap.
      const capped = await admit(owner);
      expect(capped.status).toBe("skipped");
      if (capped.status === "skipped") expect(capped.reason).toBe("daily_cap");
    });

    it("deduplicates concurrent triggers (exactly one active reflection per learner)", async () => {
      const owner = ownerId();
      await createUser(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      await commitAsks(owner, document, block.id, 3);
      const results = await Promise.all([
        admit(owner),
        admit(owner),
        admit(owner),
      ]);
      const admitted = results.filter((r) => r.status === "admitted");
      expect(admitted).toHaveLength(1);
      const rows = await asOwner(
        owner,
        `SELECT count(*)::int AS n FROM app.agent_runs WHERE owner_id = '${owner}' AND run_type = 'reflection'`,
      );
      expect(Number((rows[0] as { n: number }).n)).toBe(1);
      const reservations = await reflectionRowsOf(owner);
      expect(reservations).toHaveLength(3);
      expect(new Set(reservations.map((r) => r.rr))).toHaveLength(1);
    });

    it("cleans up despite global queue pressure and admits deferred reflection on the next pass (HR1)", async () => {
      const owner = ownerId();
      await createUser(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const [oldRun] = await commitAsks(owner, document, block.id, 3);
      const reconcileCtx: ReconcileContext = {
        db: createDb(appPool),
        boss: bossRuntime.boss,
        maxRunSeconds: MAX_RUN_SECONDS,
        log: () => {},
        reflection: { policy: POLICY, budgets: BUDGETS },
      };
      const directory = await mkdtemp(join(tmpdir(), "lemma-hr1-retention-"));
      try {
        await asOwner(
          owner,
          "UPDATE app.agent_runs SET finished_at = now() - interval '2 hours' WHERE id = $1",
          [oldRun],
        );
        await writeFile(join(directory, `${oldRun}.sqlite`), "");
        await expect(
          reconcileRuns({
            ...reconcileCtx,
            reflection: {
              policy: POLICY,
              budgets: { ...BUDGETS, maxGlobalQueuedRuns: 0 },
            },
            sqliteRetention: { directory, hours: 1 },
          }),
        ).rejects.toMatchObject({ code: "GLOBAL_QUEUE_FULL" });
        expect(await readdir(directory)).toEqual([]);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
      const result = await reconcileRuns(reconcileCtx);
      expect(result.reflection).toBe(1);
      const rows = await asOwner(
        owner,
        `SELECT id, status FROM app.agent_runs WHERE owner_id = '${owner}' AND run_type = 'reflection'`,
      );
      expect(rows).toHaveLength(1);
      // A second pass while the reflection is active admits nothing.
      const again = await reconcileRuns(reconcileCtx);
      expect(again.reflection).toBe(0);
    });

    // -------------------------------------------------------------------------
    // Execution, publication and visibility
    // -------------------------------------------------------------------------

    it("runs a no-op reflection to success: outcome no_change, checkpoints committed atomically", async () => {
      const owner = ownerId();
      await createUser(owner);
      await seedGraph(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const sources = await commitAsks(owner, document, block.id, 3);
      const admitted = await admit(owner);
      expect(admitted.status).toBe("admitted");
      if (admitted.status !== "admitted") throw new Error("unadmitted");
      const reflectionRunId = admitted.run.id;

      // HR3: admission committed before native execution; the worker picks the
      // job up in a fresh fetch (as after a restart).
      fake.script(`reflect:${sources[0]}`, [
        { text: "Nothing durable to change." },
      ]);
      await asAdmin(
        `UPDATE app.models SET output_limit = 16384
         WHERE model_id = 'probe-model'
           AND provider_connection_id = (
             SELECT id FROM app.provider_connections WHERE name = 'd4-fake'
           )`,
      );
      const providerBodiesBefore = fake.bodies().length;
      try {
        await handleOwn(reflectionRunId);
      } finally {
        await asAdmin(
          `UPDATE app.models SET output_limit = 512
           WHERE model_id = 'probe-model'
             AND provider_connection_id = (
               SELECT id FROM app.provider_connections WHERE name = 'd4-fake'
             )`,
        );
      }
      const reflectionBodies = fake.bodies().slice(providerBodiesBefore);
      expect(reflectionBodies).not.toHaveLength(0);
      expect(reflectionBodies).toMatchObject(
        reflectionBodies.map(() => ({ max_tokens: 4_096 })),
      );

      const run = await readRun(reflectionRunId, owner);
      expect(run.status).toBe("succeeded");
      expect(run.error_code).toBeNull();
      const rows = await reflectionRowsOf(owner, reflectionRunId);
      expect(rows).toHaveLength(3);
      expect(rows.every((r) => r.state === "processed")).toBe(true);
      expect(await proposalsOf(owner, reflectionRunId)).toHaveLength(0);

      // Owner-scoped run-detail visibility.
      const detail = await getRunDetail(
        repo,
        principalOf(owner),
        reflectionRunId,
      );
      expect(detail?.reflection).not.toBeNull();
      expect(detail?.reflection?.mutationOutcome).toBe("no_change");
      expect([...(detail?.reflection?.sourceRunIds ?? [])].sort()).toEqual(
        [...sources].sort(),
      );
      expect(detail?.reflection?.kind).toBe("automatic");

      // The injected source context was the user message and is bounded.
      const body = fake
        .bodies()
        .find((b) =>
          (
            b as { messages?: { role: string; content?: unknown }[] }
          ).messages?.some(
            (m) =>
              m.role === "user" &&
              typeof m.content === "string" &&
              m.content.startsWith('{"sources":'),
          ),
        ) as { messages: { role: string; content?: unknown }[] };
      const content = body.messages.find(
        (m) => m.role === "user" && typeof m.content === "string",
      )!.content as string;
      expect(Buffer.byteLength(content, "utf8")).toBeLessThanOrEqual(24 * 1024);
      const parsed = JSON.parse(content) as {
        sources: {
          runId: string;
          question: string;
          answer: string;
          mutation: unknown;
        }[];
      };
      expect(parsed.sources).toHaveLength(3);
      expect(parsed.sources[0]!.question).toContain("Q-");
      expect(parsed.sources[0]!.answer).toContain("Answer to");

      // No recursive reflection: the reflection run itself is never a source.
      const after = await admit(owner);
      expect(after.status).toBe("skipped");
    });

    it("publishes a multi-section plan from reflection (graph + deferred evidence + USER.md)", async () => {
      const owner = ownerId();
      await createUser(owner);
      const graph = await seedGraph(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const sources = await commitAsks(owner, document, block.id, 3);
      const admitted = await admit(owner);
      expect(admitted.status).toBe("admitted");
      if (admitted.status !== "admitted") throw new Error("unadmitted");
      const reflectionRunId = admitted.run.id;

      const plan = {
        graphAddition: {
          concepts: [
            {
              ref: "airy",
              name: "Airy disk",
              definition:
                "The diffraction pattern of a point source through a circular aperture.",
            },
          ],
          skills: [
            {
              ref: "airy-size",
              capability:
                "Estimate the Airy disk radius from aperture and wavelength",
              criterion: "Correct formula application",
              depth: "foundational",
            },
          ],
          relations: [
            {
              kind: "domain_concept",
              domainId: graph.domainId,
              conceptRef: "airy",
            },
            {
              kind: "concept_skill",
              conceptRef: "airy",
              skillRef: "airy-size",
            },
            {
              kind: "association",
              conceptAId: graph.conceptId,
              conceptBRef: "airy",
            },
          ],
        },
        observations: [
          {
            kind: "demonstrated",
            skillId: graph.skillId,
            source: { kind: "tutor_question", runId: sources[0] },
            outcome: "correct",
            autonomy: "independent",
            rationale:
              "The learner derived the transform unaided in the batch.",
          },
        ],
        memoryUpdate: {
          content:
            "# Learner\nStudying wave optics; asked about diffraction.\n",
          expectedRevision: 0,
          rationale: "The batch shows sustained interest in diffraction.",
        },
      };
      fake.script(`reflect:${sources[0]}`, [
        { toolCalls: [proposeCall("c-reflect-1", plan)] },
        {
          text: "Reflected: added Airy disk skill, recorded evidence, updated profile.",
        },
      ]);
      await handleOwn(reflectionRunId);

      const run = await readRun(reflectionRunId, owner);
      expect(run.status).toBe("succeeded");
      const proposals = await proposalsOf(owner, reflectionRunId);
      expect(proposals).toHaveLength(1);
      expect(proposals[0]!.status).toBe("published");
      expect(proposals[0]!.outcome?.published).toBe(true);

      const c = await counts(owner);
      expect(c.skills).toBe(2);
      expect(c.concepts).toBe(2);
      expect(c.relations).toBe(5);
      expect(c.observations).toBe(1);
      expect(c.memory).toBe(1);
      expect(c.processed).toBe(3);

      // The demonstrated observation is anchored to the committed batch source.
      const obs = (await asOwner(
        owner,
        `SELECT source_kind, source_run_id FROM app.skill_observations`,
      )) as { source_kind: string; source_run_id: string }[];
      expect(obs[0]!.source_kind).toBe("tutor_question");
      expect(obs[0]!.source_run_id).toBe(sources[0]);

      const detail = await getRunDetail(
        repo,
        principalOf(owner),
        reflectionRunId,
      );
      expect(detail?.reflection?.mutationOutcome).toBe("published");

      // HR7: terminal redelivery changes nothing.
      await redeliver(reflectionRunId, 0);
      expect(await counts(owner)).toEqual(c);
      expect((await readRun(reflectionRunId, owner)).status).toBe("succeeded");
    });

    it("deduplicates immediate (D3) and deferred (D4) evidence for the same source", async () => {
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
      // Turn 1 stages an immediate demonstrated observation (source "current").
      const turnQuestion = `Q-dedup-${randomUUID().slice(0, 8)}`;
      const immediatePlan = {
        observations: [
          {
            kind: "demonstrated",
            skillId: graph.skillId,
            source: { kind: "tutor_question", runId: "current" },
            outcome: "correct",
            autonomy: "independent",
            rationale: "Immediate evidence from this turn.",
          },
        ],
      };
      fake.script(turnQuestion, [
        { toolCalls: [proposeCall("c-turn", immediatePlan)] },
        { text: "Good derivation." },
      ]);
      const turn = await createContextualAsk(
        repo,
        principalOf(owner),
        {
          idempotencyKey: randomUUID(),
          documentId: document.id,
          revisionId: document.revisionId,
          blockId: block.id,
          question: turnQuestion,
          conversationId: conversation.id,
        },
        MAX_RUN_SECONDS,
        20,
        500,
        1000,
      );
      await handleOwn(turn.run.id);
      expect((await readRun(turn.run.id, owner)).status).toBe("succeeded");
      expect((await proposalsOf(owner, turn.run.id))[0]?.status).toBe(
        "published",
      );
      expect((await counts(owner)).observations).toBe(1);

      // Two more asks make 3 pending sources (the turn is one of them).
      await commitAsks(owner, document, block.id, 2);
      const admitted = await admit(owner);
      expect(admitted.status).toBe("admitted");
      if (admitted.status !== "admitted") throw new Error("unadmitted");
      const reflectionRunId = admitted.run.id;
      const run = await readRun(reflectionRunId, owner);
      const batch = run.request.reflection!.sourceRunIds;
      expect(batch).toContain(turn.run.id);
      expect(batch).toHaveLength(3);

      // The reflection re-proposes the SAME source for the SAME skill: the
      // semantic dedup must reject it as a controlled publication rejection.
      const dupPlan = {
        observations: [
          {
            kind: "demonstrated",
            skillId: graph.skillId,
            source: { kind: "tutor_question", runId: turn.run.id },
            outcome: "correct",
            autonomy: "independent",
            rationale: "Deferred re-statement of the same source.",
          },
        ],
      };
      fake.script(`reflect:${batch[0]}`, [
        { toolCalls: [proposeCall("c-dup", dupPlan)] },
        { text: "Nothing new." },
      ]);
      await handleOwn(reflectionRunId);

      const rrun = await readRun(reflectionRunId, owner);
      expect(rrun.status).toBe("succeeded");
      const proposals = await proposalsOf(owner, reflectionRunId);
      expect(proposals).toHaveLength(1);
      expect(proposals[0]!.status).toBe("rejected");
      expect(proposals[0]!.outcome?.reason).toBe("DUPLICATE_OBSERVATION");
      // Still exactly one observation; the batch was consumed.
      expect((await counts(owner)).observations).toBe(1);
      const rows = await reflectionRowsOf(owner, reflectionRunId);
      expect(rows.every((r) => r.state === "processed")).toBe(true);
      const detail = await getRunDetail(
        repo,
        principalOf(owner),
        reflectionRunId,
      );
      expect(detail?.reflection?.mutationOutcome).toBe("rejected");
    });

    it("enforces reflection source provenance: outside-batch, current and contrary are rejected", async () => {
      const owner = ownerId();
      await createUser(owner);
      const graph = await seedGraph(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const sources = await commitAsks(owner, document, block.id, 3);
      const admitted = await admit(owner);
      expect(admitted.status).toBe("admitted");
      if (admitted.status !== "admitted") throw new Error("unadmitted");
      const reflectionRunId = admitted.run.id;

      const foreignRun = randomUUID();
      const plan = {
        observations: [
          {
            kind: "demonstrated",
            skillId: graph.skillId,
            source: { kind: "tutor_question", runId: foreignRun },
            outcome: "correct",
            autonomy: "independent",
            rationale: "Fabricated provenance.",
          },
          {
            kind: "demonstrated",
            skillId: graph.skillId,
            source: { kind: "tutor_question", runId: "current" },
            outcome: "correct",
            autonomy: "independent",
            rationale: "Reflection is not learner evidence.",
          },
          {
            kind: "demonstrated",
            skillId: graph.skillId,
            source: { kind: "tutor_question", runId: sources[1] },
            outcome: "incorrect",
            autonomy: "independent",
            contrary: { targetState: "not_acquired" },
            rationale: "Deferred downgrade attempt.",
            expectedRevision: 0,
          },
        ],
      };
      fake.script(`reflect:${sources[0]}`, [
        { toolCalls: [proposeCall("c-prov", plan)] },
        { text: "Rejected all three." },
      ]);
      await handleOwn(reflectionRunId);

      const run = await readRun(reflectionRunId, owner);
      expect(run.status).toBe("succeeded");
      const proposals = await proposalsOf(owner, reflectionRunId);
      expect(proposals).toHaveLength(1);
      expect(proposals[0]!.status).toBe("rejected");
      // Staging-time rejections carry the reason in the immutable receipt.
      expect(["SOURCE_NOT_IN_BATCH", "SOURCE_NOT_COMMITTED"]).toContain(
        proposals[0]!.receipt.reason ?? "",
      );
      expect((await counts(owner)).observations).toBe(0);
      const rows = await reflectionRowsOf(owner, reflectionRunId);
      expect(rows.every((r) => r.state === "processed")).toBe(true);
      const detail = await getRunDetail(
        repo,
        principalOf(owner),
        reflectionRunId,
      );
      expect(detail?.reflection?.mutationOutcome).toBe("rejected");
    });

    it("rejects a contrary-only reflection plan at staging with CONTRARY_NOT_ALLOWED", async () => {
      const owner = ownerId();
      await createUser(owner);
      const graph = await seedGraph(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const sources = await commitAsks(owner, document, block.id, 3);
      const admitted = await admit(owner);
      expect(admitted.status).toBe("admitted");
      if (admitted.status !== "admitted") throw new Error("unadmitted");
      const reflectionRunId = admitted.run.id;
      const plan = {
        observations: [
          {
            kind: "demonstrated",
            skillId: graph.skillId,
            source: { kind: "tutor_question", runId: sources[0] },
            outcome: "incorrect",
            autonomy: "independent",
            contrary: { targetState: "partial" },
            rationale: "Deferred downgrade.",
            expectedRevision: 0,
          },
        ],
      };
      fake.script(`reflect:${sources[0]}`, [
        { toolCalls: [proposeCall("c-contrary", plan)] },
        { text: "No downgrade staged." },
      ]);
      await handleOwn(reflectionRunId);
      const proposals = await proposalsOf(owner, reflectionRunId);
      expect(proposals[0]!.status).toBe("rejected");
      expect(proposals[0]!.receipt.reason).toBe("CONTRARY_NOT_ALLOWED");
      const wire = fake
        .bodies()
        .flatMap(
          (b) =>
            (b as { messages?: { role: string; content?: unknown }[] })
              .messages ?? [],
        )
        .filter((m) => m.role === "tool")
        .map((m) => String(m.content));
      expect(wire.some((t) => t.includes("CONTRARY_NOT_ALLOWED"))).toBe(true);
      expect((await counts(owner)).observations).toBe(0);
    });

    it("protects concurrent learner USER.md edits (STALE_REVISION consumes the batch, never overwrites)", async () => {
      const owner = ownerId();
      await createUser(owner);
      await seedGraph(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const sources = await commitAsks(owner, document, block.id, 3);
      const admitted = await admit(owner);
      expect(admitted.status).toBe("admitted");
      if (admitted.status !== "admitted") throw new Error("unadmitted");
      const reflectionRunId = admitted.run.id;

      const plan = {
        memoryUpdate: {
          content: "# Learner\nAgent-proposed profile.\n",
          expectedRevision: 0,
          rationale: "Batch-derived profile update.",
        },
      };
      fake.script(`reflect:${sources[0]}`, [
        { toolCalls: [proposeCall("c-mem", plan)] },
        { text: "Staged." },
      ]);
      // The learner edits USER.md after staging committed but before publication.
      fake.onRequest(async (_count, payload) => {
        const messages =
          (payload as { messages?: { role: string; content?: unknown }[] })
            .messages ?? [];
        if (messages.some((m) => m.role === "tool")) {
          await updatePersonalMemoryDocument(repo, principalOf(owner), "user", {
            idempotencyKey: randomUUID(),
            content: "# Learner\nLearner's own newer edit.\n",
            expectedRevision: 0,
          });
        }
      });
      await handleOwn(reflectionRunId);
      fake.onRequest(() => {});

      const run = await readRun(reflectionRunId, owner);
      expect(run.status).toBe("succeeded");
      const proposals = await proposalsOf(owner, reflectionRunId);
      expect(proposals[0]!.status).toBe("rejected");
      expect(proposals[0]!.outcome?.reason).toBe("STALE_REVISION");
      // The learner's edit is intact; the agent update never overwrote it.
      const memory = (await asOwner(
        owner,
        `SELECT content FROM app.personal_memory_revisions WHERE kind = 'user' ORDER BY revision DESC LIMIT 1`,
      )) as { content: string }[];
      expect(memory[0]!.content).toContain("Learner's own newer edit");
      const rows = await reflectionRowsOf(owner, reflectionRunId);
      expect(rows.every((r) => r.state === "processed")).toBe(true);
      const detail = await getRunDetail(
        repo,
        principalOf(owner),
        reflectionRunId,
      );
      expect(detail?.reflection?.mutationOutcome).toBe("rejected");
    });

    it("cancels a reflection mid-run without publishing or consuming the batch", async () => {
      const owner = ownerId();
      await createUser(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const sources = await commitAsks(owner, document, block.id, 3);
      const admitted = await admit(owner);
      expect(admitted.status).toBe("admitted");
      if (admitted.status !== "admitted") throw new Error("unadmitted");
      const reflectionRunId = admitted.run.id;

      fake.script(`reflect:${sources[0]}`, [{ text: "Too late." }]);
      fake.onRequest(() => {
        void requestCancelRun(repo, principalOf(owner), reflectionRunId);
      });
      await handleOwn(reflectionRunId);
      fake.onRequest(() => {});

      const run = await readRun(reflectionRunId, owner);
      expect(["cancelled", "cancellation_requested"]).toContain(run.status);
      const rows = await reflectionRowsOf(owner, reflectionRunId);
      expect(rows.every((r) => r.state === "admitted")).toBe(true);
      expect((await counts(owner)).processed).toBe(0);
      // The sources remain eligible (bounded by cooldown/cap) — no loss.
      await asSuper(
        `UPDATE app.agent_runs SET created_at = now() - interval '20 minutes' WHERE id = '${reflectionRunId}'`,
      );
      expect((await admit(owner)).status).toBe("admitted");
    });

    it("terminalizes an expired reflection run as RUN_TIMEOUT and reserves the batch for explicit retry (R8)", async () => {
      const owner = ownerId();
      await createUser(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      await commitAsks(owner, document, block.id, 3);
      const admitted = await admit(owner);
      expect(admitted.status).toBe("admitted");
      if (admitted.status !== "admitted") throw new Error("unadmitted");
      const reflectionRunId = admitted.run.id;
      await asSuper(
        `UPDATE app.agent_runs SET deadline_at = now() - interval '1 second' WHERE id = '${reflectionRunId}'`,
      );
      await handleOwn(reflectionRunId);
      const run = await readRun(reflectionRunId, owner);
      expect(run.status).toBe("failed");
      expect(run.error_code).toBe("RUN_TIMEOUT");
      // R8: the terminally failed batch is RESERVED (state 'failed') — not
      // automatically re-admitted with a fresh root identity.
      const rows = await reflectionRowsOf(owner, reflectionRunId);
      expect(rows.every((r) => r.state === "failed")).toBe(true);
      expect((await counts(owner)).processed).toBe(0);
      await asSuper(
        `UPDATE app.agent_runs SET created_at = now() - interval '20 minutes' WHERE id = '${reflectionRunId}'`,
      );
      const again = await admit(owner);
      expect(again.status).toBe("skipped");
      if (again.status === "skipped") {
        expect(["not_triggered", "cooldown", "daily_cap"]).toContain(
          again.reason,
        );
      }
      // … but the failed batch stays explicitly retryable (bounded per batch).
      const retry = await retryReflectionRun(
        repo,
        principalOf(owner),
        reflectionRunId,
        randomUUID(),
        POLICY,
        BUDGETS,
      );
      expect(retry.created).toBe(true);
    });

    it("enforces owner isolation on reflection sources, detail and retry", async () => {
      const owner = ownerId();
      const other = ownerId();
      await createUser(owner);
      await createUser(other);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      await commitAsks(owner, document, block.id, 3);
      const admitted = await admit(owner);
      expect(admitted.status).toBe("admitted");
      if (admitted.status !== "admitted") throw new Error("unadmitted");

      // FORCE RLS: the other learner sees none of the owner's rows.
      const foreign = await asOwner(
        other,
        `SELECT count(*)::int AS n FROM app.reflection_sources`,
      );
      expect(Number((foreign[0] as { n: number }).n)).toBe(0);
      await expect(
        retryReflectionRun(
          repo,
          principalOf(other),
          admitted.run.id,
          randomUUID(),
          POLICY,
          BUDGETS,
        ),
      ).rejects.toMatchObject({ code: "RUN_NOT_FOUND" });
      expect(
        await getRunDetail(repo, principalOf(other), admitted.run.id),
      ).toBeNull();
    });

    it("bounds the injected source context to 24 KiB even with large answers", async () => {
      const owner = ownerId();
      await createUser(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const big = "A".repeat(11_000);
      const sources: string[] = [];
      for (let i = 0; i < 3; i++) {
        const question = `Q-big-${randomUUID().slice(0, 8)}`;
        const { run } = await createContextualAsk(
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
          20,
          500,
          1000,
        );
        fake.script(question, [{ text: big }]);
        await handleOwn(run.id);
        sources.push(run.id);
      }
      const admitted = await admit(owner);
      expect(admitted.status).toBe("admitted");
      if (admitted.status !== "admitted") throw new Error("unadmitted");
      const built = await buildReflectionSourceContext(
        createDb(appPool),
        principalOf(owner),
        admitted.run.id,
        sources,
        24 * 1024,
      );
      expect(Buffer.byteLength(built.text, "utf8")).toBeLessThanOrEqual(
        24 * 1024,
      );
      expect(
        built.context.sources.some(
          (s) => s.questionTruncated || s.answerTruncated,
        ),
      ).toBe(true);
    });

    // -------------------------------------------------------------------------
    // Recovery boundaries HR2, HR4, HR5, HR6, HR7, HR8 (real child processes)
    // -------------------------------------------------------------------------

    it(
      "HR2: interrupted reflection admission rolls back completely (real child process)",
      { timeout: 90_000 },
      async () => {
        const owner = ownerId();
        await createUser(owner);
        const document = await generateAndPublish(owner);
        const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
        await commitAsks(owner, document, block.id, 3);

        const child = spawnAdmissionChild(owner);
        const exit = await child.exit;
        expectSeamTermination(exit, child.stderr());

        // Nothing committed: no reflection run, no reservations, no job.
        const runs = await asOwner(
          owner,
          `SELECT count(*)::int AS n FROM app.agent_runs WHERE run_type = 'reflection'`,
        );
        expect(Number((runs[0] as { n: number }).n)).toBe(0);
        expect((await reflectionRowsOf(owner)).length).toBe(0);
        const jobs = await appClient.query(
          `SELECT count(*)::int AS n FROM pgboss.job j WHERE j.name = ANY($1::text[]) AND j.state IN ('created','retry','active') AND NOT EXISTS (SELECT 1 FROM app.agent_runs r WHERE r.id::text = j.data->>'runId' AND r.run_type <> 'reflection')`,
          [RUN_JOB_QUEUE_NAMES],
        );
        expect(Number((jobs.rows[0] as { n: number }).n)).toBe(0);

        // A fresh admission after the "restart" succeeds (restart-safe).
        expect((await admit(owner)).status).toBe("admitted");
      },
    );

    it(
      "HR4: staging committed before the native tool result — redelivery replays already_staged and publishes exactly once",
      { timeout: 90_000 },
      async () => {
        const owner = ownerId();
        await createUser(owner);
        const graph = await seedGraph(owner);
        const document = await generateAndPublish(owner);
        const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
        const sources = await commitAsks(owner, document, block.id, 3);
        const admitted = await admit(owner);
        expect(admitted.status).toBe("admitted");
        if (admitted.status !== "admitted") throw new Error("unadmitted");
        const reflectionRunId = admitted.run.id;

        const plan = {
          observations: [
            {
              kind: "inferred",
              skillId: graph.skillId,
              estimate: "partial",
              rationale: "Batch shows partial command.",
              expectedRevision: 0,
            },
          ],
        };
        fake.script(`reflect:${sources[0]}`, [
          { toolCalls: [proposeCall("c-hr4", plan)] },
          { text: "Reflected." },
        ]);

        const child = spawnWorkerChild(reflectionRunId, {
          LEMMA_D4_ABORT_AFTER_SETTLE: "1",
        });
        const exit = await child.exit;
        expectSeamTermination(exit, child.stderr());

        // Boundary: PostgreSQL staging committed, native tool result NOT durable.
        const proposals = await proposalsOf(owner, reflectionRunId);
        expect(proposals).toHaveLength(1);
        expect(proposals[0]!.status).toBe("staged");
        const native = await nativeStateOf(reflectionRunId, reflectionRunId);
        expect(native.toolResults).toHaveLength(0);
        expect(["queued", "running"]).toContain(
          (await readRun(reflectionRunId, owner)).status,
        );

        // Redelivery (worker restart; the aborted child's job is still active,
        // so deliver by job id): the safe tool re-executes, replays
        // already_staged on the wire, and publishes exactly once.
        await redeliver(reflectionRunId, 0);
        const run2 = await readRun(reflectionRunId, owner);
        expect(run2.status).toBe("succeeded");
        const proposals2 = await proposalsOf(owner, reflectionRunId);
        expect(proposals2).toHaveLength(1);
        expect(proposals2[0]!.status).toBe("published");
        const wire = fake
          .bodies()
          .flatMap(
            (b) =>
              (b as { messages?: { role: string; content?: unknown }[] })
                .messages ?? [],
          )
          .filter((m) => m.role === "tool")
          .map((m) => String(m.content));
        expect(
          wire.filter((t) => t.includes('"already_staged"')).length,
        ).toBeGreaterThanOrEqual(1);
        const c = await counts(owner);
        expect(c.observations).toBe(1);
        expect(c.processed).toBe(3);
        // HR7: further redelivery changes nothing.
        await redeliver(reflectionRunId, 0);
        expect(await counts(owner)).toEqual(c);
      },
    );

    it(
      "HR5: native completion before PostgreSQL publication — SIGTERM mid-run, redelivery publishes exactly once",
      { timeout: 90_000 },
      async () => {
        const owner = ownerId();
        await createUser(owner);
        const graph = await seedGraph(owner);
        const document = await generateAndPublish(owner);
        const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
        const sources = await commitAsks(owner, document, block.id, 3);
        const admitted = await admit(owner);
        expect(admitted.status).toBe("admitted");
        if (admitted.status !== "admitted") throw new Error("unadmitted");
        const reflectionRunId = admitted.run.id;

        const plan = {
          observations: [
            {
              kind: "inferred",
              skillId: graph.skillId,
              estimate: "acquired",
              rationale: "HR5 plan.",
              expectedRevision: 0,
            },
          ],
        };
        fake.script(`reflect:${sources[0]}`, [
          { toolCalls: [proposeCall("c-hr5", plan)] },
          { text: "HR5 answer." },
        ]);

        const requestsBefore = fake.bodies().length;
        let resolveCheckpoint: () => void = () => {};
        const checkpoint = new Promise<void>((resolve) => {
          resolveCheckpoint = resolve;
        });
        fake.onRequest((count) => {
          // The post-tool inference request of the child's run.
          if (count === requestsBefore + 2) resolveCheckpoint();
        });
        const child = spawnWorkerChild(reflectionRunId);
        const childExit = child.exit;
        await Promise.race([
          checkpoint,
          childExit.then(({ code, signal }) => {
            throw new Error(
              `child exited before checkpoint: ${code}/${signal} ${child.stderr()}`,
            );
          }),
        ]);
        expect(child.child.kill()).toBe(true);
        const killed = await childExit;
        expect(killed.signal).toBe("SIGTERM");
        fake.onRequest(() => {});

        // Boundary: native tool result durable, no PostgreSQL publication.
        const native = await nativeStateOf(reflectionRunId, reflectionRunId);
        expect(native.toolResults).toHaveLength(1);
        expect(native.toolResults[0]).toContain('"status":"staged"');
        expect((await proposalsOf(owner, reflectionRunId))[0]?.status).toBe(
          "staged",
        );
        expect((await readRun(reflectionRunId, owner)).status).not.toBe(
          "succeeded",
        );
        expect((await counts(owner)).processed).toBe(0);

        // Redelivery publishes exactly once with the checkpoints. The killed
        // child's pg-boss job is still 'active' (heartbeat not expired), so
        // deliver by job id without re-fetching — exactly a redelivery.
        await redeliver(reflectionRunId, 0);
        const run = await readRun(reflectionRunId, owner);
        expect(run.status).toBe("succeeded");
        expect((await proposalsOf(owner, reflectionRunId))[0]?.status).toBe(
          "published",
        );
        const c = await counts(owner);
        expect(c.observations).toBe(1);
        expect(c.processed).toBe(3);
        await redeliver(reflectionRunId, 0);
        expect(await counts(owner)).toEqual(c);
      },
    );

    it(
      "HR6: interruption after real business writes before commit — full rollback, then exactly-once publication",
      { timeout: 90_000 },
      async () => {
        const owner = ownerId();
        await createUser(owner);
        const graph = await seedGraph(owner);
        const document = await generateAndPublish(owner);
        const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
        const sources = await commitAsks(owner, document, block.id, 3);
        const admitted = await admit(owner);
        expect(admitted.status).toBe("admitted");
        if (admitted.status !== "admitted") throw new Error("unadmitted");
        const reflectionRunId = admitted.run.id;

        const plan = {
          graphAddition: {
            concepts: [
              {
                ref: "airy",
                name: "Airy disk",
                definition: "Diffraction pattern of a point source.",
              },
            ],
            skills: [
              {
                ref: "airy-skill",
                capability: "Explain the Airy disk pattern",
                criterion: "Correct explanation of the diffraction origin",
                depth: "foundational",
              },
            ],
            relations: [
              {
                kind: "domain_concept",
                domainId: graph.domainId,
                conceptRef: "airy",
              },
              {
                kind: "concept_skill",
                conceptRef: "airy",
                skillRef: "airy-skill",
              },
            ],
          },
          observations: [
            {
              kind: "inferred",
              skillId: graph.skillId,
              estimate: "partial",
              rationale: "HR6 plan.",
              expectedRevision: 0,
            },
          ],
        };
        fake.script(`reflect:${sources[0]}`, [
          { toolCalls: [proposeCall("c-hr6", plan)] },
          { text: "HR6 answer." },
        ]);

        // Abort AFTER the graph addition executed but before the tx commits.
        const child = spawnWorkerChild(reflectionRunId, {
          LEMMA_D4_ABORT_AFTER_MUTATION: "graph.addition",
        });
        const exit = await child.exit;
        expectSeamTermination(exit, child.stderr());

        // Full rollback: run not terminal, proposal still staged, zero business
        // mutations, checkpoints still admitted.
        expect(["queued", "running"]).toContain(
          (await readRun(reflectionRunId, owner)).status,
        );
        expect((await proposalsOf(owner, reflectionRunId))[0]?.status).toBe(
          "staged",
        );
        const c = await counts(owner);
        expect(c.concepts).toBe(1);
        expect(c.observations).toBe(0);
        expect(c.processed).toBe(0);
        expect(
          (await reflectionRowsOf(owner, reflectionRunId)).every(
            (r) => r.state === "admitted",
          ),
        ).toBe(true);

        // Redelivery (delivered by job id; the aborted child's job is active)
        // publishes the whole plan exactly once.
        await redeliver(reflectionRunId, 0);
        const run2 = await readRun(reflectionRunId, owner);
        expect(run2.status).toBe("succeeded");
        const c2 = await counts(owner);
        expect(c2.concepts).toBe(2);
        expect(c2.relations).toBe(4);
        expect(c2.skills).toBe(2);
        expect(c2.observations).toBe(1);
        expect(c2.processed).toBe(3);
        expect((await proposalsOf(owner, reflectionRunId))[0]?.status).toBe(
          "published",
        );
        await redeliver(reflectionRunId, 0);
        expect(await counts(owner)).toEqual(c2);
      },
    );

    it("HR8: terminal failure followed by explicit bounded idempotent retry with the same sources", async () => {
      const owner = ownerId();
      await createUser(owner);
      const graph = await seedGraph(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const sources = await commitAsks(owner, document, block.id, 3);
      const admitted = await admit(owner);
      expect(admitted.status).toBe("admitted");
      if (admitted.status !== "admitted") throw new Error("unadmitted");
      const failedRunId = admitted.run.id;

      // Terminal failure: the provider returns an empty answer (INVALID_OUTPUT).
      fake.script(`reflect:${sources[0]}`, [{ text: "" }]);
      await handleOwn(failedRunId);
      const failed = await readRun(failedRunId, owner);
      expect(failed.status).toBe("failed");
      expect(failed.error_code).toBe("INVALID_OUTPUT");
      expect((await counts(owner)).processed).toBe(0);

      // Explicit retry with the same sources and fresh admission; the same
      // idempotency key replays the original retry run (idempotent).
      const retryKey = randomUUID();
      const retry1 = await retryReflectionRun(
        repo,
        principalOf(owner),
        failedRunId,
        retryKey,
        POLICY,
        BUDGETS,
      );
      expect(retry1.created).toBe(true);
      const retry1Again = await retryReflectionRun(
        repo,
        principalOf(owner),
        failedRunId,
        retryKey,
        POLICY,
        BUDGETS,
      );
      expect(retry1Again.created).toBe(false);
      expect(retry1Again.run.id).toBe(retry1.run.id);

      const retryRun = await readRun(retry1.run.id, owner);
      expect(retryRun.run_type).toBe("reflection");
      expect(retryRun.request.reflection?.kind).toBe("retry");
      expect(retryRun.request.reflection?.rootRunId).toBe(failedRunId);
      expect([...retryRun.request.reflection!.sourceRunIds].sort()).toEqual(
        [...sources].sort(),
      );
      expect(await reflectionRowsOf(owner, retry1.run.id)).toHaveLength(3);

      // The retry succeeds and consumes the batch exactly once.
      fake.script(`reflect:${sources[0]}`, [
        {
          toolCalls: [
            proposeCall("c-hr8", {
              observations: [
                {
                  kind: "inferred",
                  skillId: graph.skillId,
                  estimate: "partial",
                  rationale: "Retry reflection.",
                  expectedRevision: 0,
                },
              ],
            }),
          ],
        },
        { text: "Recovered reflection." },
      ]);
      await handleOwn(retry1.run.id);
      const done = await readRun(retry1.run.id, owner);
      expect(done.status).toBe("succeeded");
      const c = await counts(owner);
      expect(c.observations).toBe(1);
      expect(c.processed).toBe(3);
      const detail = await getRunDetail(
        repo,
        principalOf(owner),
        retry1.run.id,
      );
      expect(detail?.reflection?.kind).toBe("retry");
      expect(detail?.reflection?.mutationOutcome).toBe("published");

      // Successfully processed sources are never reconsidered, and the
      // consumed batch cannot be retried again.
      await expect(
        retryReflectionRun(
          repo,
          principalOf(owner),
          retry1.run.id,
          randomUUID(),
          POLICY,
          BUDGETS,
        ),
      ).rejects.toMatchObject({ code: "RUN_NOT_RETRYABLE" });
      await asSuper(
        `UPDATE app.agent_runs SET created_at = now() - interval '1 hour' WHERE owner_id = '${owner}' AND run_type = 'reflection'`,
      );
      expect((await admit(owner)).status).toBe("skipped");
    });

    it("HR8b: bounds explicit retries per batch (maxRetriesPerBatch)", async () => {
      const owner = ownerId();
      await createUser(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      await commitAsks(owner, document, block.id, 3);
      const admitted = await admit(owner);
      expect(admitted.status).toBe("admitted");
      if (admitted.status !== "admitted") throw new Error("unadmitted");
      const firstBatch = (await readRun(admitted.run.id, owner)).request
        .reflection!.sourceRunIds[0]!;
      fake.script(`reflect:${firstBatch}`, [{ text: "" }]);
      await handleOwn(admitted.run.id);
      expect((await readRun(admitted.run.id, owner)).status).toBe("failed");

      // Two retries allowed (default cap), each failing terminally.
      const r1 = await retryReflectionRun(
        repo,
        principalOf(owner),
        admitted.run.id,
        randomUUID(),
        POLICY,
        BUDGETS,
      );
      const r1Key = (await readRun(r1.run.id, owner)).request.reflection!
        .sourceRunIds[0]!;
      fake.script(`reflect:${r1Key}`, [{ text: "" }]);
      await handleOwn(r1.run.id);
      expect((await readRun(r1.run.id, owner)).status).toBe("failed");
      const r2 = await retryReflectionRun(
        repo,
        principalOf(owner),
        r1.run.id,
        randomUUID(),
        POLICY,
        BUDGETS,
      );
      const r2Key = (await readRun(r2.run.id, owner)).request.reflection!
        .sourceRunIds[0]!;
      fake.script(`reflect:${r2Key}`, [{ text: "" }]);
      await handleOwn(r2.run.id);
      expect((await readRun(r2.run.id, owner)).status).toBe("failed");
      // Third retry refused: the batch retry limit is reached.
      await expect(
        retryReflectionRun(
          repo,
          principalOf(owner),
          r2.run.id,
          randomUUID(),
          POLICY,
          BUDGETS,
        ),
      ).rejects.toMatchObject({ code: "REFLECTION_RETRY_LIMIT" });
    });

    // -------------------------------------------------------------------------
    // Maintainer-review remediation R1–R9
    // -------------------------------------------------------------------------

    it("R1: admission and finalization share the admission advisory lock", async () => {
      const owner = ownerId();
      await createUser(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const sources = await commitAsks(owner, document, block.id, 3);

      // Direction A: while the lock is held, admission blocks on it.
      await appClient.query("BEGIN");
      await appClient.query(
        `SELECT pg_advisory_xact_lock(hashtextextended('lemma:run-admission:' || $1, 0))`,
        [owner],
      );
      let resolved = false;
      let admitted: Awaited<ReturnType<typeof admit>> | null = null;
      const pending = admit(owner).then((r) => {
        resolved = true;
        admitted = r;
      });
      await new Promise((r) => setTimeout(r, 700));
      expect(resolved).toBe(false);
      await appClient.query("COMMIT");
      await pending;
      const result = admitted as unknown as {
        status: string;
        run: { id: string };
      };
      expect(result.status).toBe("admitted");
      const runId = result.run.id;

      // Direction B: while the lock is held, the worker's fenced finalization
      // blocks on the same lock (the native inference runs first, then the
      // publication tx waits).
      fake.script(`reflect:${sources[0]}`, [{ text: "Nothing to change." }]);
      await appClient.query("BEGIN");
      await appClient.query(
        `SELECT pg_advisory_xact_lock(hashtextextended('lemma:run-admission:' || $1, 0))`,
        [owner],
      );
      let done = false;
      const handling = handleOwn(runId).then(() => {
        done = true;
      });
      await new Promise((r) => setTimeout(r, 700));
      expect(done).toBe(false);
      await appClient.query("COMMIT");
      await handling;
      expect((await readRun(runId, owner)).status).toBe("succeeded");
    });

    it("R1: concurrent admission during finalization never selects stale sources", async () => {
      const owner = ownerId();
      await createUser(owner);
      const graph = await seedGraph(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const sources = await commitAsks(owner, document, block.id, 3);
      const admitted = await admit(owner);
      expect(admitted.status).toBe("admitted");
      if (admitted.status !== "admitted") throw new Error("unadmitted");
      const runId = admitted.run.id;

      fake.script(`reflect:${sources[0]}`, [
        {
          toolCalls: [
            proposeCall("c-r1conc", {
              observations: [
                {
                  kind: "inferred",
                  skillId: graph.skillId,
                  estimate: "partial",
                  rationale: "x",
                  expectedRevision: 0,
                },
              ],
            }),
          ],
        },
        { text: "Nothing durable." },
      ]);
      // Start a concurrent admission exactly inside the fenced publication
      // transaction (it holds the admission lock, so the concurrent admission
      // serializes AFTER the finalization commits).
      let concurrent: Promise<Awaited<ReturnType<typeof admit>>> | null = null;
      workerCtx.onPublicationFence = () => {
        concurrent = admit(owner);
      };
      await handleOwn(runId);
      delete workerCtx.onPublicationFence;
      const result = await concurrent!;
      // The concurrent admission observes the committed processed
      // checkpoints — it cannot admit a second, stale reflection.
      expect(result.status).toBe("skipped");
      const runs = await asOwner(
        owner,
        `SELECT count(*)::int AS n FROM app.agent_runs WHERE run_type = 'reflection'`,
      );
      expect(Number((runs[0] as { n: number }).n)).toBe(1);
      const rows = await reflectionRowsOf(owner);
      expect(rows).toHaveLength(3);
      expect(rows.every((r) => r.state === "processed")).toBe(true);
      expect((await readRun(runId, owner)).status).toBe("succeeded");
    });

    it("R1: processed source identities are unique at the database level", async () => {
      const owner = ownerId();
      await createUser(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const sources = await commitAsks(owner, document, block.id, 3);
      const admitted = await admit(owner);
      expect(admitted.status).toBe("admitted");
      if (admitted.status !== "admitted") throw new Error("unadmitted");
      const runId = admitted.run.id;
      fake.script(`reflect:${sources[0]}`, [{ text: "Nothing." }]);
      await handleOwn(runId);
      expect((await readRun(runId, owner)).status).toBe("succeeded");
      // Moving one processed row onto another already-processed source must
      // violate the partial unique index (migration 0019).
      await expect(
        asSuper(
          `UPDATE app.reflection_sources SET source_run_id = '${sources[1]}'
           WHERE owner_id = '${owner}' AND reflection_run_id = '${runId}' AND source_run_id = '${sources[0]}'`,
        ),
      ).rejects.toMatchObject({ code: "23505" });
      const rows = await reflectionRowsOf(owner, runId);
      expect(rows).toHaveLength(3);
      expect(rows.every((r) => r.state === "processed")).toBe(true);
    });

    it("R2: a USER.md update must match the ADMITTED revision — a model proposing the newer revision is rejected STALE_REVISION", async () => {
      const owner = ownerId();
      await createUser(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      // USER.md at revision 1 BEFORE admission (the admitted revision is 1).
      await updatePersonalMemoryDocument(repo, principalOf(owner), "user", {
        idempotencyKey: randomUUID(),
        content: "# Learner\nv1\n",
        expectedRevision: 0,
      });
      const sources = await commitAsks(owner, document, block.id, 3);
      const admitted = await admit(owner);
      expect(admitted.status).toBe("admitted");
      if (admitted.status !== "admitted") throw new Error("unadmitted");
      const runId = admitted.run.id;
      const run = await readRun(runId, owner);
      expect(
        (run.request as { personalContext?: { user?: { revision?: number } } })
          .personalContext?.user?.revision,
      ).toBe(1);
      // The learner edits USER.md AFTER admission → current revision 2.
      await updatePersonalMemoryDocument(repo, principalOf(owner), "user", {
        idempotencyKey: randomUUID(),
        content: "# Learner\nlearner's own newer edit v2\n",
        expectedRevision: 1,
      });
      // The model proposes the NEWER revision (2) it observed via read tools.
      const plan = {
        memoryUpdate: {
          content: "# Learner\nagent-proposed\n",
          expectedRevision: 2,
          rationale: "Batch-derived update on the newest revision.",
        },
      };
      fake.script(`reflect:${sources[0]}`, [
        { toolCalls: [proposeCall("c-r2", plan)] },
        { text: "Staged?" },
      ]);
      await handleOwn(runId);
      const rrun = await readRun(runId, owner);
      expect(rrun.status).toBe("succeeded");
      const proposals = await proposalsOf(owner, runId);
      expect(proposals).toHaveLength(1);
      expect(proposals[0]!.status).toBe("rejected");
      expect(proposals[0]!.receipt.reason).toBe("STALE_REVISION");
      // The learner's edit is intact; no agent revision was written.
      const memory = (await asOwner(
        owner,
        `SELECT content FROM app.personal_memory_revisions WHERE kind = 'user' ORDER BY revision DESC`,
      )) as { content: string }[];
      expect(memory).toHaveLength(2);
      expect(memory[0]!.content).toContain("learner's own newer edit v2");
      // The batch was still consumed (controlled rejection).
      expect(
        (await reflectionRowsOf(owner, runId)).every(
          (r) => r.state === "processed",
        ),
      ).toBe(true);
      const detail = await getRunDetail(repo, principalOf(owner), runId);
      expect(detail?.reflection?.mutationOutcome).toBe("rejected");
    });

    it("R3: the source-context builder fails closed on missing, duplicated, mismatched or invalid sources", async () => {
      const owner = ownerId();
      await createUser(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const sources = await commitAsks(owner, document, block.id, 3);
      const admitted = await admit(owner);
      expect(admitted.status).toBe("admitted");
      if (admitted.status !== "admitted") throw new Error("unadmitted");
      const runId = admitted.run.id;
      const db = createDb(appPool);
      // Missing source id.
      await expect(
        buildReflectionSourceContext(
          db,
          principalOf(owner),
          runId,
          [...sources, randomUUID()],
          24 * 1024,
        ),
      ).rejects.toMatchObject({ code: "REFLECTION_SOURCE_INVALID" });
      // Duplicated source identity.
      await expect(
        buildReflectionSourceContext(
          db,
          principalOf(owner),
          runId,
          [sources[0]!, sources[0]!],
          24 * 1024,
        ),
      ).rejects.toMatchObject({ code: "REFLECTION_SOURCE_INVALID" });
      // Mismatched reservations (subset of the admitted batch).
      await expect(
        buildReflectionSourceContext(
          db,
          principalOf(owner),
          runId,
          sources.slice(0, 2),
          24 * 1024,
        ),
      ).rejects.toMatchObject({ code: "REFLECTION_SOURCE_INVALID" });
      // A source that is no longer a succeeded interaction fails closed.
      await asSuper(
        `UPDATE app.agent_runs SET status = 'failed' WHERE id = '${sources[0]}'`,
      );
      await expect(
        buildReflectionSourceContext(
          db,
          principalOf(owner),
          runId,
          sources,
          24 * 1024,
        ),
      ).rejects.toMatchObject({ code: "REFLECTION_SOURCE_INVALID" });
      // The publication-time checkpoint settlement verifies the exact
      // identities too: a mismatched expectation fails the transaction closed.
      await withPrincipal(db, principalOf(owner), async (tx) => {
        await expect(
          settleReflectionSourcesTx(
            tx,
            owner,
            runId,
            [randomUUID()],
            "processed",
          ),
        ).rejects.toThrow("REFLECTION_SOURCE_BINDING_INVALID");
      });
    });

    it("R3: a broken source binding fails the run closed end-to-end (no partial checkpoint)", async () => {
      const owner = ownerId();
      await createUser(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const sources = await commitAsks(owner, document, block.id, 3);
      const admitted = await admit(owner);
      expect(admitted.status).toBe("admitted");
      if (admitted.status !== "admitted") throw new Error("unadmitted");
      const runId = admitted.run.id;
      // Break the binding: remove one reservation before execution.
      await asSuper(
        `DELETE FROM app.reflection_sources WHERE owner_id = '${owner}' AND reflection_run_id = '${runId}' AND source_run_id = '${sources[0]}'`,
      );
      fake.script(`reflect:${sources[1]}`, [{ text: "Nothing." }]);
      await handleOwn(runId);
      const run = await readRun(runId, owner);
      expect(["failed", "running", "queued"]).toContain(run.status);
      expect(run.status).not.toBe("succeeded");
      expect(run.error_code).toBe("REFLECTION_SOURCE_INVALID");
      expect((await counts(owner)).processed).toBe(0);
    });

    it(
      "R4: fair restart-safe discovery admits every owner across bounded sweeps (27 owners)",
      { timeout: 300_000 },
      async () => {
        const owners = Array.from({ length: 27 }, () => ownerId());
        for (const owner of owners) {
          await createUser(owner);
          await seedSucceededAsks(owner, 3);
        }
        const reconcileCtx: ReconcileContext = {
          db: createDb(appPool),
          boss: bossRuntime.boss,
          maxRunSeconds: MAX_RUN_SECONDS,
          log: () => {},
          reflection: { policy: POLICY, budgets: BUDGETS },
        };
        // Bounded sweeps rotate through the least-recently-scanned owners, so
        // repeated passes eventually admit EVERY owner with pending sources —
        // the same most-recently-active 25 are never re-selected forever.
        for (let pass = 0; pass < 12; pass++) {
          await reconcileRuns(reconcileCtx);
          const grouped = (await asSuper(
            `SELECT owner_id, count(*)::int AS n FROM app.agent_runs WHERE run_type = 'reflection' GROUP BY owner_id`,
          )) as { owner_id: string; n: number }[];
          const mine = grouped.filter((g) => owners.includes(g.owner_id));
          if (mine.length === 27 && mine.every((g) => g.n === 1)) break;
        }
        const grouped = (await asSuper(
          `SELECT owner_id, count(*)::int AS n FROM app.agent_runs WHERE run_type = 'reflection' GROUP BY owner_id`,
        )) as { owner_id: string; n: number }[];
        const mine = grouped.filter((g) => owners.includes(g.owner_id));
        expect(mine).toHaveLength(27);
        expect(mine.every((g) => g.n === 1)).toBe(true);
        // All 27 owners are marked as scanned (persisted, restart-safe cursor).
        const scanned = (await asSuper(
          `SELECT count(DISTINCT owner_id)::int AS n FROM app.run_ownership WHERE last_reflection_scan IS NOT NULL AND owner_id = ANY(SELECT unnest(ARRAY[${owners.map((o) => `'${o}'`).join(",")}]::text[]))`,
        )) as { n: number }[];
        expect(Number(scanned[0]!.n)).toBe(27);
      },
    );

    it("R4: eligible-source selection is bounded in SQL and the trigger counts the full pending set", async () => {
      const owner = ownerId();
      await createUser(owner);
      const ids = await seedSucceededAsks(owner, 40);
      // The trigger threshold above the pending count must see ALL 40 pending
      // rows (window count) even though only the batch is ever selected.
      const strictPolicy: ReflectionPolicyConfig = {
        ...POLICY,
        triggerInteractions: 45,
      };
      const strict = await admitAutomaticReflection(
        repo,
        principalOf(owner),
        strictPolicy,
        BUDGETS,
      );
      expect(strict.status).toBe("skipped");
      if (strict.status === "skipped") {
        expect(strict.reason).toBe("not_triggered");
      }
      // Default policy: batch is exactly the 8 oldest (FIFO), not all 40.
      const admitted = await admit(owner);
      expect(admitted.status).toBe("admitted");
      if (admitted.status !== "admitted") throw new Error("unadmitted");
      const run = await readRun(admitted.run.id, owner);
      expect(run.request.reflection?.sourceRunIds).toHaveLength(8);
      expect(run.request.reflection?.sourceRunIds).toEqual(ids.slice(0, 8));
    });

    it(
      "R5: eight-source batch at the minimum supported budget — exact byte ceiling and no evidence from truncated learner text",
      { timeout: 180_000 },
      async () => {
        const owner = ownerId();
        await createUser(owner);
        const graph = await seedGraph(owner);
        const document = await generateAndPublish(owner);
        const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
        const sources: string[] = [];
        for (let i = 0; i < 8; i++) {
          const question = `Q-min-${i}-${randomUUID().slice(0, 8)}-${"q".repeat(3_000)}`;
          const { run } = await createContextualAsk(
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
            20,
            500,
            1000,
          );
          fake.script(question, [{ text: `Answer ${i} ${"a".repeat(3_000)}` }]);
          await handleOwn(run.id);
          sources.push(run.id);
        }
        // R10: the min-budget is PINNED at admission into the run request.
        const minPolicy: ReflectionPolicyConfig = {
          ...POLICY,
          maxSourceContextBytes: REFLECTION_MIN_SOURCE_CONTEXT_BYTES,
        };
        const admitted = await admitAutomaticReflection(
          repo,
          principalOf(owner),
          minPolicy,
          BUDGETS,
        );
        expect(admitted.status).toBe("admitted");
        if (admitted.status !== "admitted") throw new Error("unadmitted");
        const runId = admitted.run.id;
        const run0 = await readRun(runId, owner);
        expect(run0.request.reflection?.sourceRunIds).toHaveLength(8);
        expect(run0.request.reflection?.sourceContext).toEqual({
          version: 1,
          maxBytes: REFLECTION_MIN_SOURCE_CONTEXT_BYTES,
        });

        const plan = {
          observations: [
            {
              kind: "demonstrated",
              skillId: graph.skillId,
              source: { kind: "tutor_question", runId: sources[0] },
              outcome: "correct",
              autonomy: "independent",
              rationale: "Evidence from a truncated question.",
            },
          ],
        };
        fake.script(`reflect:${sources[0]}`, [
          { toolCalls: [proposeCall("c-r5", plan)] },
          { text: "Reflected." },
        ]);
        // The worker uses the PINNED budget from the run request (R10), not
        // any live configuration.
        await handleOwn(runId);

        // The injected envelope respected the exact UTF-8 byte ceiling with
        // all eight sources present. (bodies() accumulates across tests, so
        // take the LAST envelope body — the one of this reflection run.)
        const envelopeBodies = fake
          .bodies()
          .filter((b) =>
            (
              b as { messages?: { role: string; content?: unknown }[] }
            ).messages?.some(
              (m) =>
                m.role === "user" &&
                typeof m.content === "string" &&
                m.content.startsWith('{"sources":') &&
                m.content.includes(sources[0]!),
            ),
          ) as { messages: { role: string; content?: unknown }[] }[];
        expect(envelopeBodies.length).toBeGreaterThanOrEqual(1);
        const body = envelopeBodies[envelopeBodies.length - 1]!;
        const content = body.messages.find(
          (m) => m.role === "user" && typeof m.content === "string",
        )!.content as string;
        expect(Buffer.byteLength(content, "utf8")).toBeLessThanOrEqual(
          REFLECTION_MIN_SOURCE_CONTEXT_BYTES,
        );
        const parsed = JSON.parse(content) as {
          sources: {
            runId: string;
            questionTruncated: boolean;
            answerTruncated: boolean;
          }[];
        };
        expect(parsed.sources).toHaveLength(8);
        expect(parsed.sources[0]!.questionTruncated).toBe(true);

        // Demonstrated evidence citing the truncated-question source was
        // rejected at staging with SOURCE_TEXT_TRUNCATED (controlled).
        const run = await readRun(runId, owner);
        expect(run.status).toBe("succeeded");
        const proposals = await proposalsOf(owner, runId);
        expect(proposals).toHaveLength(1);
        expect(proposals[0]!.status).toBe("rejected");
        expect(proposals[0]!.receipt.reason).toBe("SOURCE_TEXT_TRUNCATED");
        const wire = fake
          .bodies()
          .flatMap(
            (b) =>
              (b as { messages?: { role: string; content?: unknown }[] })
                .messages ?? [],
          )
          .filter((m) => m.role === "tool")
          .map((m) => String(m.content));
        expect(wire.some((t) => t.includes("SOURCE_TEXT_TRUNCATED"))).toBe(
          true,
        );
        expect((await counts(owner)).observations).toBe(0);
        expect(
          (await reflectionRowsOf(owner, runId)).every(
            (r) => r.state === "processed",
          ),
        ).toBe(true);
      },
    );

    it("R6: reflection-plan violations are controlled rejections inside the publication fence (independent of staging)", async () => {
      const owner = ownerId();
      await createUser(owner);
      const batchSource = randomUUID();
      // A reflection run row plus a staged proposal whose plan violates the
      // admitted-batch restriction (cites a source outside the batch).
      const runId = randomUUID();
      await asSuper(
        `INSERT INTO app.agent_runs (id, owner_id, run_type, status, idempotency_key, request, created_at, updated_at)
         VALUES ('${runId}', '${owner}', 'reflection', 'running', '${randomUUID()}',
                 '{"idempotencyKey":"${randomUUID()}","reflection":{"sourceRunIds":["${batchSource}"],"kind":"automatic","rootRunId":"${runId}","sourceContext":{"version":1,"maxBytes":24576}}}'::jsonb,
                 now(), now())`,
      );
      await asSuper(
        `INSERT INTO app.run_ownership (run_id, owner_id, created_at, reconciliation_pending)
         VALUES ('${runId}', '${owner}', now(), false)`,
      );
      const plan = {
        observations: [
          {
            kind: "demonstrated",
            skillId: randomUUID(),
            source: { kind: "tutor_question", runId: randomUUID() },
            outcome: "correct",
            autonomy: "independent",
            rationale: "Out-of-batch evidence.",
          },
        ],
      };
      const contentSha256 = mutationPlanSha256(plan);
      await asSuper(
        `INSERT INTO app.workspace_mutation_proposals
           (owner_id, run_id, task_id, proposal_id, content_sha256, status, plan, receipt)
         VALUES ('${owner}', '${runId}', 'c-r6', '${runId}:c-r6', '${contentSha256}', 'staged',
                 '${JSON.stringify(plan)}'::jsonb,
                 '{"status":"staged","proposalId":"${runId}:c-r6","contentSha256":"${contentSha256}"}'::jsonb)`,
      );
      // Publication with the admitted batch: the violation must be classified
      // as a CONTROLLED rejection (no throw), recording a rejected receipt.
      const outcome = await withPrincipal(
        createDb(appPool),
        principalOf(owner),
        async (tx) => {
          const row = await loadStagedProposalTx(tx, owner, runId);
          expect(row).not.toBeNull();
          return publishStagedProposalTx(tx, principalOf(owner), runId, row!, {
            reflectionBatch: [batchSource],
          });
        },
      );
      expect(outcome).toEqual({
        published: false,
        reason: "SOURCE_NOT_IN_BATCH",
      });
      const rows = await proposalsOf(owner, runId);
      expect(rows[0]!.status).toBe("rejected");
      expect(rows[0]!.outcome?.reason).toBe("SOURCE_NOT_IN_BATCH");
      expect((await counts(owner)).observations).toBe(0);
    });

    it("R7: rejected → corrected → published yields the authoritative outcome in source context and run detail", async () => {
      const owner = ownerId();
      await createUser(owner);
      const graph = await seedGraph(owner);
      // A second skill (own mastery revision 0) so the source ask's published
      // observation does not advance the revision the reflection plan cites.
      const alt = await applyGraphAddition(
        { db: createDb(appPool) },
        principalOf(owner),
        {
          idempotencyKey: randomUUID(),
          domains: [],
          concepts: [],
          skills: [
            {
              ref: "r7-alt",
              capability: "Alternative skill",
              criterion: "Criterion",
              depth: "foundational",
            },
          ],
          relations: [
            {
              kind: "concept_skill",
              conceptId: graph.conceptId,
              skillRef: "r7-alt",
            },
          ],
        },
      );
      const altSkillId = alt.skills[0]!.id;
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      // A source ask whose model first proposes an invalid plan (rejected)
      // and then a corrected one (published).
      const q = `Q-r7-${randomUUID().slice(0, 8)}`;
      const badPlan = {
        observations: [
          {
            kind: "demonstrated",
            skillId: graph.skillId,
            source: { kind: "tutor_question", runId: randomUUID() },
            outcome: "correct",
            autonomy: "independent",
            rationale: "Foreign source.",
          },
        ],
      };
      const goodPlan = {
        observations: [
          {
            kind: "inferred",
            skillId: altSkillId,
            estimate: "partial",
            rationale: "Corrected plan.",
            expectedRevision: 0,
          },
        ],
      };
      fake.script(q, [
        { toolCalls: [proposeCall("c-bad", badPlan)] },
        { toolCalls: [proposeCall("c-good", goodPlan)] },
        { text: "Answer." },
      ]);
      const { run: sourceRun } = await createContextualAsk(
        repo,
        principalOf(owner),
        {
          idempotencyKey: randomUUID(),
          documentId: document.id,
          revisionId: document.revisionId,
          blockId: block.id,
          question: q,
        },
        MAX_RUN_SECONDS,
        20,
        500,
        1000,
      );
      await handleOwn(sourceRun.id);
      const sourceRunId = sourceRun.id;
      expect((await readRun(sourceRunId, owner)).status).toBe("succeeded");
      const sourceProposals = await proposalsOf(owner, sourceRunId);
      expect(sourceProposals.map((p) => p.status)).toEqual([
        "rejected",
        "published",
      ]);

      // The source-context entry reports the AUTHORITATIVE (published)
      // outcome, not the earliest rejected one.
      const others = await commitAsks(owner, document, block.id, 2);
      const admitted = await admit(owner);
      expect(admitted.status).toBe("admitted");
      if (admitted.status !== "admitted") throw new Error("unadmitted");
      const runId = admitted.run.id;
      const batch = (await readRun(runId, owner)).request.reflection!
        .sourceRunIds;
      const built = await buildReflectionSourceContext(
        createDb(appPool),
        principalOf(owner),
        runId,
        batch,
        24 * 1024,
      );
      const entry = built.context.sources.find((s) => s.runId === sourceRunId);
      expect(entry?.mutation?.status).toBe("published");

      // The reflection run itself also goes rejected → corrected → published;
      // run detail must report "published".
      const reflectionBad = {
        observations: [
          {
            kind: "demonstrated",
            skillId: graph.skillId,
            source: { kind: "tutor_question", runId: randomUUID() },
            outcome: "correct",
            autonomy: "independent",
            rationale: "Out of batch.",
          },
        ],
      };
      const reflectionGood = {
        observations: [
          {
            kind: "inferred",
            skillId: graph.skillId,
            estimate: "acquired",
            rationale: "Corrected reflection plan.",
            expectedRevision: 0,
          },
        ],
      };
      fake.script(`reflect:${batch[0]}`, [
        { toolCalls: [proposeCall("c-r7-bad", reflectionBad)] },
        { toolCalls: [proposeCall("c-r7-good", reflectionGood)] },
        { text: "Reflected." },
      ]);
      await handleOwn(runId);
      expect((await readRun(runId, owner)).status).toBe("succeeded");
      const proposals = await proposalsOf(owner, runId);
      expect(proposals.map((p) => p.status)).toEqual(["rejected", "published"]);
      const detail = await getRunDetail(repo, principalOf(owner), runId);
      expect(detail?.reflection?.mutationOutcome).toBe("published");
      expect((await counts(owner)).observations).toBe(2);
      expect(others.length).toBe(2);
    });

    it("R8: a failed batch is reserved for explicit retry while newer unrelated sources stay processable", async () => {
      const owner = ownerId();
      await createUser(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const sources = await commitAsks(owner, document, block.id, 3);
      const admitted = await admit(owner);
      expect(admitted.status).toBe("admitted");
      if (admitted.status !== "admitted") throw new Error("unadmitted");
      const failedRunId = admitted.run.id;
      // Terminal failure (empty answer → INVALID_OUTPUT).
      fake.script(`reflect:${sources[0]}`, [{ text: "" }]);
      await handleOwn(failedRunId);
      expect((await readRun(failedRunId, owner)).status).toBe("failed");
      // The failed batch is reserved (state 'failed'), never auto re-admitted.
      expect(
        (await reflectionRowsOf(owner, failedRunId)).every(
          (r) => r.state === "failed",
        ),
      ).toBe(true);
      await asSuper(
        `UPDATE app.agent_runs SET created_at = now() - interval '20 minutes' WHERE owner_id = '${owner}' AND run_type = 'reflection'`,
      );
      expect((await admit(owner)).status).toBe("skipped");

      // Newer unrelated sources remain processable: the next automatic
      // reflection admits ONLY the new sources.
      const newer = await commitAsks(owner, document, block.id, 3, "N");
      const second = await admit(owner);
      expect(second.status).toBe("admitted");
      if (second.status !== "admitted") throw new Error("unadmitted");
      const secondRun = await readRun(second.run.id, owner);
      expect([...secondRun.request.reflection!.sourceRunIds].sort()).toEqual(
        [...newer].sort(),
      );
      fake.script(`reflect:${newer[0]}`, [{ text: "New batch only." }]);
      await handleOwn(second.run.id);
      expect((await readRun(second.run.id, owner)).status).toBe("succeeded");
      expect((await counts(owner)).processed).toBe(3);
      // The failed batch is still reserved, not processed.
      expect(
        (await reflectionRowsOf(owner, failedRunId)).every(
          (r) => r.state === "failed",
        ),
      ).toBe(true);

      // … and it can still be retried explicitly (bounded per batch root).
      const retry = await retryReflectionRun(
        repo,
        principalOf(owner),
        failedRunId,
        randomUUID(),
        POLICY,
        BUDGETS,
      );
      expect(retry.created).toBe(true);
      const retryBatch = (await readRun(retry.run.id, owner)).request
        .reflection!.sourceRunIds;
      expect([...retryBatch].sort()).toEqual([...sources].sort());
      fake.script(`reflect:${sources[0]}`, [{ text: "Retry succeeds." }]);
      await handleOwn(retry.run.id);
      expect((await readRun(retry.run.id, owner)).status).toBe("succeeded");
      expect((await counts(owner)).processed).toBe(6);
    });

    it(
      "R9/HR5-native: termination after native submission done, before PostgreSQL publication — recovery without repeated inference, exactly-once publication",
      { timeout: 90_000 },
      async () => {
        const owner = ownerId();
        await createUser(owner);
        const graph = await seedGraph(owner);
        const document = await generateAndPublish(owner);
        const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
        const sources = await commitAsks(owner, document, block.id, 3);
        const admitted = await admit(owner);
        expect(admitted.status).toBe("admitted");
        if (admitted.status !== "admitted") throw new Error("unadmitted");
        const reflectionRunId = admitted.run.id;

        const plan = {
          observations: [
            {
              kind: "inferred",
              skillId: graph.skillId,
              estimate: "acquired",
              rationale: "HR5-native plan.",
              expectedRevision: 0,
            },
          ],
        };
        fake.script(`reflect:${sources[0]}`, [
          { toolCalls: [proposeCall("c-hr5n", plan)] },
          { text: "HR5-native answer." },
        ]);

        // Real child process terminated AFTER the native submission reached
        // status "done" and BEFORE any PostgreSQL publication write.
        const child = spawnWorkerChild(reflectionRunId, {
          LEMMA_D4_ABORT_AFTER_NATIVE: "1",
        });
        const exit = await child.exit;
        expectSeamTermination(exit, child.stderr());

        // Boundary: native submission done (durable tool result), no PG
        // publication yet.
        const native = await nativeStateOf(reflectionRunId, reflectionRunId);
        expect(native.status).toBe("done");
        expect(native.toolResults).toHaveLength(1);
        expect(native.toolResults[0]).toContain('"status":"staged"');
        expect((await proposalsOf(owner, reflectionRunId))[0]?.status).toBe(
          "staged",
        );
        expect((await readRun(reflectionRunId, owner)).status).not.toBe(
          "succeeded",
        );
        expect((await counts(owner)).processed).toBe(0);
        const usageForRun = async () =>
          Number(
            (
              (
                await asOwner(
                  owner,
                  `SELECT count(*)::int AS n FROM app.usage_events WHERE run_id = '${reflectionRunId}'`,
                )
              )[0] as { n: number }
            ).n,
          );
        expect(await usageForRun()).toBe(0);

        // Redelivery: recovery WITHOUT repeated inference (the durable
        // submission is recovered by request id — the provider is not called
        // again), publishing exactly once with usage and checkpoints.
        const requestsBefore = fake.bodies().length;
        await redeliver(reflectionRunId, 0);
        expect(fake.bodies().length).toBe(requestsBefore);
        const run = await readRun(reflectionRunId, owner);
        expect(run.status).toBe("succeeded");
        expect((await proposalsOf(owner, reflectionRunId))[0]?.status).toBe(
          "published",
        );
        const c = await counts(owner);
        expect(c.observations).toBe(1);
        expect(c.processed).toBe(3);
        expect(await usageForRun()).toBe(1);
        // HR7: further redelivery changes nothing.
        await redeliver(reflectionRunId, 0);
        expect(await counts(owner)).toEqual(c);
        expect(fake.bodies().length).toBe(requestsBefore);
        expect(await usageForRun()).toBe(1);
      },
    );

    // -------------------------------------------------------------------------
    // Maintainer review round 2: R10, R11, R12
    // -------------------------------------------------------------------------

    it(
      "R10: pinned source-context policy — interruption, changed budget, redelivery without provenance drift",
      { timeout: 90_000 },
      async () => {
        const owner = ownerId();
        await createUser(owner);
        const graph = await seedGraph(owner);
        const document = await generateAndPublish(owner);
        const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
        // Big questions: no truncation at the pinned 24 KiB budget, but heavy
        // truncation at the 2 KiB minimum — so a budget change would visibly
        // alter the admitted input.
        const sources: string[] = [];
        for (let i = 0; i < 3; i++) {
          const question = `Q-r10-${i}-${randomUUID().slice(0, 8)}-${"q".repeat(3_900)}`;
          const { run } = await createContextualAsk(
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
            20,
            500,
            1000,
          );
          fake.script(question, [{ text: `Answer ${i} ${"a".repeat(2_000)}` }]);
          await handleOwn(run.id);
          sources.push(run.id);
        }
        const admitted = await admit(owner);
        expect(admitted.status).toBe("admitted");
        if (admitted.status !== "admitted") throw new Error("unadmitted");
        const runId = admitted.run.id;
        // R10: the source-context policy is pinned at admission.
        const run0 = await readRun(runId, owner);
        expect(run0.request.reflection?.sourceContext).toEqual({
          version: 1,
          maxBytes: 24 * 1024,
        });

        // Demonstrated evidence citing sources[0]: admissible at the pinned
        // 24 KiB budget (question not truncated).
        const plan = {
          observations: [
            {
              kind: "demonstrated",
              skillId: graph.skillId,
              source: { kind: "tutor_question", runId: sources[0] },
              outcome: "correct",
              autonomy: "independent",
              rationale: "Batch evidence.",
            },
          ],
        };
        fake.script(`reflect:${sources[0]}`, [
          { toolCalls: [proposeCall("c-r10", plan)] },
          { text: "Reflected." },
        ]);

        // Process interruption after native completion (HR5-native boundary).
        const child = spawnWorkerChild(runId, {
          LEMMA_D4_ABORT_AFTER_NATIVE: "1",
        });
        const exit = await child.exit;
        expectSeamTermination(exit, child.stderr());
        const native = await nativeStateOf(runId, runId);
        expect(native.status).toBe("done");

        // Redelivery (the worker configuration is irrelevant now — the
        // budget is pinned in the run request): recovery without repeated
        // inference, byte-identical rebuild, unchanged staging/publication
        // decision.
        const requestsBefore = fake.bodies().length;
        await redeliver(runId, 0);
        expect(fake.bodies().length).toBe(requestsBefore);
        const run = await readRun(runId, owner);
        expect(run.status).toBe("succeeded");
        const proposals = await proposalsOf(owner, runId);
        expect(proposals[0]?.status).toBe("published");
        expect((await counts(owner)).observations).toBe(1);
        expect((await counts(owner)).processed).toBe(3);

        // The admitted native input was built under the pinned budget: no
        // truncation flags on the wire envelope.
        const envelopeBodies = fake
          .bodies()
          .filter((b) =>
            (
              b as { messages?: { role: string; content?: unknown }[] }
            ).messages?.some(
              (m) =>
                m.role === "user" &&
                typeof m.content === "string" &&
                m.content.startsWith('{"sources":') &&
                m.content.includes(sources[0]!),
            ),
          ) as { messages: { role: string; content?: unknown }[] }[];
        const envelope = envelopeBodies[envelopeBodies.length - 1]!;
        const content = envelope.messages.find(
          (m) => m.role === "user" && typeof m.content === "string",
        )!.content as string;
        const parsed = JSON.parse(content) as {
          sources: { runId: string; questionTruncated: boolean }[];
        };
        expect(
          parsed.sources.find((s) => s.runId === sources[0])!.questionTruncated,
        ).toBe(false);
      },
    );

    it(
      "R10b: redelivery whose rebuilt context diverges from the admitted native input fails closed",
      { timeout: 90_000 },
      async () => {
        const owner = ownerId();
        await createUser(owner);
        const document = await generateAndPublish(owner);
        const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
        const sources = await commitAsks(owner, document, block.id, 3);
        const admitted = await admit(owner);
        expect(admitted.status).toBe("admitted");
        if (admitted.status !== "admitted") throw new Error("unadmitted");
        const runId = admitted.run.id;
        fake.script(`reflect:${sources[0]}`, [{ text: "Nothing." }]);
        const child = spawnWorkerChild(runId, {
          LEMMA_D4_ABORT_AFTER_NATIVE: "1",
        });
        const exit = await child.exit;
        expectSeamTermination(exit, child.stderr());
        expect((await nativeStateOf(runId, runId)).status).toBe("done");

        // Simulate source drift after the native input was admitted.
        await asSuper(
          `UPDATE app.ask_interactions SET question = 'tampered after admission' WHERE run_id = '${sources[0]}'`,
        );
        const requestsBefore = fake.bodies().length;
        await redeliver(runId, 0);
        expect(fake.bodies().length).toBe(requestsBefore);
        const run = await readRun(runId, owner);
        expect(run.status).toBe("failed");
        expect(run.error_code).toBe("REFLECTION_SOURCE_INVALID");
        expect((await counts(owner)).processed).toBe(0);
        // The batch is reserved for explicit retry (R8/R12), not consumed.
        expect(
          (await reflectionRowsOf(owner, runId)).every(
            (r) => r.state === "failed",
          ),
        ).toBe(true);
      },
    );

    it.each([
      { name: "missing", personalContext: null },
      { name: "invalid", personalContext: { version: 99 } },
      {
        name: "older v3",
        personalContext: {
          version: 3,
          instructionsSha256: "a".repeat(64),
          user: { revision: 0, defaultSha256: "a".repeat(64) },
          soul: { revision: 0, defaultSha256: "a".repeat(64) },
          workspaceReadSha256: "a".repeat(64),
        },
      },
    ])(
      "R11: reflection requires a valid v4 binding before inference ($name rejected)",
      async ({ personalContext }) => {
        const owner = ownerId();
        await createUser(owner);
        const document = await generateAndPublish(owner);
        const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
        const sources = await commitAsks(owner, document, block.id, 3);
        const admitted = await admit(owner);
        expect(admitted.status).toBe("admitted");
        if (admitted.status !== "admitted") throw new Error("unadmitted");
        const runId = admitted.run.id;
        if (personalContext === null) {
          await asSuper(
            `UPDATE app.agent_runs SET request = request - 'personalContext' WHERE id = '${runId}'`,
          );
        } else {
          await asSuper(
            `UPDATE app.agent_runs SET request = jsonb_set(request, '{personalContext}', '${JSON.stringify(personalContext)}'::jsonb) WHERE id = '${runId}'`,
          );
        }
        const before = fake.bodies().length;
        await handleOwn(runId);
        // No inference happened at all.
        expect(fake.bodies().length).toBe(before);
        const run = await readRun(runId, owner);
        expect(run.status).toBe("failed");
        expect(run.error_code).toBe("CONTEXT_UNRESOLVABLE");
        expect((await counts(owner)).processed).toBe(0);
        // R12: the failed batch is reserved for explicit retry.
        expect(
          (await reflectionRowsOf(owner, runId)).every(
            (r) => r.state === "failed",
          ),
        ).toBe(true);
        expect(sources.length).toBe(3);
      },
    );

    it("R11: missing committed question/answer records fail closed; a legitimately empty question is kept", async () => {
      const owner = ownerId();
      await createUser(owner);
      const document = await generateAndPublish(owner);
      // A succeeded contextual ask with NO ask_interactions record and no
      // output: missing authoritative records.
      const bare = await seedSucceededAsks(owner, 1);
      const admitted = await admitAutomaticReflection(
        repo,
        principalOf(owner),
        { ...POLICY, triggerInteractions: 1 },
        BUDGETS,
      );
      expect(admitted.status).toBe("admitted");
      if (admitted.status !== "admitted") throw new Error("unadmitted");
      await expect(
        buildReflectionSourceContext(
          createDb(appPool),
          principalOf(owner),
          admitted.run.id,
          bare,
          24 * 1024,
        ),
      ).rejects.toMatchObject({ code: "REFLECTION_SOURCE_INVALID" });

      // A legitimately empty attachment-only question (record exists, text
      // empty) plus a committed answer: kept as "", not an error.
      await asSuper(
        `INSERT INTO app.ask_interactions (run_id, owner_id, document_id, revision_id, block_id, question)
         VALUES ('${bare[0]}', '${owner}', '${document.id}', '${document.revisionId}', '${randomUUID()}', '')`,
      );
      await asSuper(
        `UPDATE app.agent_runs SET output = '{"text":"committed answer"}'::jsonb WHERE id = '${bare[0]}'`,
      );
      const built = await buildReflectionSourceContext(
        createDb(appPool),
        principalOf(owner),
        admitted.run.id,
        bare,
        24 * 1024,
      );
      expect(built.context.sources).toHaveLength(1);
      expect(built.context.sources[0]!.question).toBe("");
      expect(built.context.sources[0]!.answer).toBe("committed answer");
      expect(built.context.sources[0]!.questionTruncated).toBe(false);

      // A succeeded run whose answer record is missing fails closed.
      await asSuper(
        `UPDATE app.agent_runs SET output = NULL WHERE id = '${bare[0]}'`,
      );
      await expect(
        buildReflectionSourceContext(
          createDb(appPool),
          principalOf(owner),
          admitted.run.id,
          bare,
          24 * 1024,
        ),
      ).rejects.toMatchObject({ code: "REFLECTION_SOURCE_INVALID" });
    });

    it("R12: RUN_BUDGET_EXCEEDED finalizes through the shared path and reserves the reflection batch", async () => {
      const owner = ownerId();
      await createUser(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      await commitAsks(owner, document, block.id, 3);
      const admitted = await admit(owner);
      expect(admitted.status).toBe("admitted");
      if (admitted.status !== "admitted") throw new Error("unadmitted");
      const runId = admitted.run.id;
      // One other active run + a max-active budget of 1 → claim-time budget
      // failure (RUN_BUDGET_EXCEEDED).
      await seedSucceededAsks(owner, 0);
      await asSuper(
        `INSERT INTO app.agent_runs (id, owner_id, run_type, status, idempotency_key, request, created_at, updated_at)
         VALUES ('${randomUUID()}', '${owner}', 'diagnostic', 'running', '${randomUUID()}', '{"idempotencyKey":"${randomUUID()}"}'::jsonb, now(), now())`,
      );
      const saved = workerCtx.maxActiveRunsPerOwner;
      workerCtx.maxActiveRunsPerOwner = 1;
      try {
        await handleOwn(runId);
      } finally {
        workerCtx.maxActiveRunsPerOwner = saved;
      }
      const run = await readRun(runId, owner);
      expect(run.status).toBe("failed");
      expect(run.error_code).toBe("RUN_BUDGET_EXCEEDED");
      expect((await counts(owner)).processed).toBe(0);
      // The batch is reserved for explicit retry, atomically with the failed
      // transition — exactly like every other terminal failure.
      expect(
        (await reflectionRowsOf(owner, runId)).every(
          (r) => r.state === "failed",
        ),
      ).toBe(true);
      // And it stays explicitly retryable.
      const retry = await retryReflectionRun(
        repo,
        principalOf(owner),
        runId,
        randomUUID(),
        POLICY,
        BUDGETS,
      );
      expect(retry.created).toBe(true);
    });

    // -------------------------------------------------------------------------
    // Maintainer review round 3 (final hardening): R13, R14
    // -------------------------------------------------------------------------

    it("R13: an unreadable EXISTING native database fails closed (NATIVE_INPUT_INVALID) and reserves the batch", async () => {
      const owner = ownerId();
      await createUser(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      await commitAsks(owner, document, block.id, 3);
      const admitted = await admit(owner);
      expect(admitted.status).toBe("admitted");
      if (admitted.status !== "admitted") throw new Error("unadmitted");
      const runId = admitted.run.id;
      // The native database EXISTS but is unreadable — not legitimate absence.
      await writeFile(
        join(workerCtx.piDurableDir, `${runId}.sqlite`),
        Buffer.from("this is not a sqlite database"),
      );
      const requestsBefore = fake.bodies().length;
      await handleOwn(runId);
      // Fail closed before any inference.
      expect(fake.bodies().length).toBe(requestsBefore);
      const run = await readRun(runId, owner);
      expect(run.status).toBe("failed");
      expect(run.error_code).toBe("NATIVE_INPUT_INVALID");
      expect((await counts(owner)).processed).toBe(0);
      // The batch is reserved for explicit retry (R12/R14), not consumed.
      expect(
        (await reflectionRowsOf(owner, runId)).every(
          (r) => r.state === "failed",
        ),
      ).toBe(true);
      // No automatic readmission of the reserved batch (backdated past the
      // cooldown, so the skip is attributable to the reserved sources).
      await asSuper(
        `UPDATE app.agent_runs SET created_at = now() - interval '20 minutes' WHERE owner_id = '${owner}' AND run_type = 'reflection'`,
      );
      expect((await admit(owner)).status).toBe("skipped");
    });

    it(
      "R13: redelivery with an existing placed submission whose admitted input is invalid fails closed",
      { timeout: 90_000 },
      async () => {
        const owner = ownerId();
        await createUser(owner);
        const document = await generateAndPublish(owner);
        const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
        const sources = await commitAsks(owner, document, block.id, 3);
        const admitted = await admit(owner);
        expect(admitted.status).toBe("admitted");
        if (admitted.status !== "admitted") throw new Error("unadmitted");
        const runId = admitted.run.id;
        fake.script(`reflect:${sources[0]}`, [{ text: "Nothing." }]);
        // Real child terminated after the native submission reached "done".
        const child = spawnWorkerChild(runId, {
          LEMMA_D4_ABORT_AFTER_NATIVE: "1",
        });
        const exit = await child.exit;
        expectSeamTermination(exit, child.stderr());
        expect((await nativeStateOf(runId, runId)).status).toBe("done");

        // Tamper: the placed submission's user entry is no longer a valid
        // user input — invalid EXISTING native input, not absence.
        const dbPath = join(workerCtx.piDurableDir, `${runId}.sqlite`);
        const sqlite = new DatabaseSync(dbPath);
        const submissionRow = sqlite
          .prepare("SELECT record FROM submissions WHERE request_id = ?")
          .get(runId) as { record: string };
        const entryId = (JSON.parse(submissionRow.record) as { entry: number })
          .entry;
        sqlite
          .prepare(
            "UPDATE entries SET record = json_set(record, '$.kind', 'pi.assistant') WHERE id = ?",
          )
          .run(entryId);
        sqlite.close();

        const requestsBefore = fake.bodies().length;
        await redeliver(runId, 0);
        // The existing submission is never recovered without validation.
        expect(fake.bodies().length).toBe(requestsBefore);
        const run = await readRun(runId, owner);
        expect(run.status).toBe("failed");
        expect(run.error_code).toBe("NATIVE_INPUT_INVALID");
        expect((await counts(owner)).processed).toBe(0);
        expect(
          (await reflectionRowsOf(owner, runId)).every(
            (r) => r.state === "failed",
          ),
        ).toBe(true);
        await asSuper(
          `UPDATE app.agent_runs SET created_at = now() - interval '20 minutes' WHERE owner_id = '${owner}' AND run_type = 'reflection'`,
        );
        expect((await admit(owner)).status).toBe("skipped");
      },
    );

    it("R13: legitimate pre-input absence still recovers (no native database, or a database without a placed submission)", async () => {
      // Case 1: no native database file at all — first delivery proceeds.
      const ownerA = ownerId();
      await createUser(ownerA);
      const docA = await generateAndPublish(ownerA);
      const blockA = docA.ast.blocks.find((b) => b.type === "paragraph")!;
      const sourcesA = await commitAsks(ownerA, docA, blockA.id, 3);
      const admittedA = await admit(ownerA);
      expect(admittedA.status).toBe("admitted");
      if (admittedA.status !== "admitted") throw new Error("unadmitted");
      fake.script(`reflect:${sourcesA[0]}`, [{ text: "Nothing." }]);
      const requestsBeforeA = fake.bodies().length;
      await handleOwn(admittedA.run.id);
      expect(fake.bodies().length).toBeGreaterThan(requestsBeforeA);
      expect((await readRun(admittedA.run.id, ownerA)).status).toBe(
        "succeeded",
      );

      // Case 2: a valid native database EXISTS but holds no submission yet
      // (pre-input) — still legitimate absence, the run proceeds.
      const ownerB = ownerId();
      await createUser(ownerB);
      const docB = await generateAndPublish(ownerB);
      const blockB = docB.ast.blocks.find((b) => b.type === "paragraph")!;
      const sourcesB = await commitAsks(ownerB, docB, blockB.id, 3);
      const admittedB = await admit(ownerB);
      expect(admittedB.status).toBe("admitted");
      if (admittedB.status !== "admitted") throw new Error("unadmitted");
      const emptyDbPath = join(
        workerCtx.piDurableDir,
        `${admittedB.run.id}.sqlite`,
      );
      const emptyStorage = await openNodeSqliteStorage(emptyDbPath);
      await emptyStorage.close(BACKGROUND_CONTEXT);
      fake.script(`reflect:${sourcesB[0]}`, [{ text: "Nothing." }]);
      const requestsBeforeB = fake.bodies().length;
      await handleOwn(admittedB.run.id);
      expect(fake.bodies().length).toBeGreaterThan(requestsBeforeB);
      expect((await readRun(admittedB.run.id, ownerB)).status).toBe(
        "succeeded",
      );
    });

    it("R14: an invalid reflection request still reserves the admitted batch on terminal failure — no automatic readmission", async () => {
      const owner = ownerId();
      await createUser(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const sources = await commitAsks(owner, document, block.id, 3);
      const admitted = await admit(owner);
      expect(admitted.status).toBe("admitted");
      if (admitted.status !== "admitted") throw new Error("unadmitted");
      const runId = admitted.run.id;
      // Corrupt the persisted request payload; the trusted run_type stays
      // 'reflection'. The worker's request parse fails → INVALID_REQUEST.
      await asSuper(
        `UPDATE app.agent_runs SET request = '{"reflection": {"sourceRunIds": "not-an-array"}}'::jsonb WHERE id = '${runId}'`,
      );
      const requestsBefore = fake.bodies().length;
      await handleOwn(runId);
      // No inference happens.
      expect(fake.bodies().length).toBe(requestsBefore);
      const run = await readRun(runId, owner);
      expect(run.status).toBe("failed");
      expect(run.error_code).toBe("INVALID_REQUEST");
      expect((await counts(owner)).processed).toBe(0);
      // Reservation used the trusted owner/run identity, NOT the malformed
      // request: all admitted rows are reserved atomically with the failure.
      const rows = await reflectionRowsOf(owner, runId);
      expect(rows).toHaveLength(3);
      expect(rows.every((r) => r.state === "failed")).toBe(true);
      // No automatic readmission with a fresh root identity (backdated past
      // the cooldown, so the skip is attributable to the reserved sources).
      await asSuper(
        `UPDATE app.agent_runs SET created_at = now() - interval '20 minutes' WHERE owner_id = '${owner}' AND run_type = 'reflection'`,
      );
      expect((await admit(owner)).status).toBe("skipped");
      // Newer unrelated sources remain processable.
      const newer = await commitAsks(owner, document, block.id, 3, "Q-r14");
      const second = await admit(owner);
      expect(second.status).toBe("admitted");
      if (second.status !== "admitted") throw new Error("unadmitted");
      expect(second.run.id).not.toBe(runId);
      const secondRows = await reflectionRowsOf(owner, second.run.id);
      expect(secondRows.map((r) => r.src).sort()).toEqual([...newer].sort());
      expect(secondRows.every((r) => r.state === "admitted")).toBe(true);
      expect(sources.every((s) => !newer.includes(s))).toBe(true);
    });

    // -------------------------------------------------------------------------
    // Maintainer re-review — final R13 micro-fix: ENOENT-only absence and
    // lifecycle-state-gated pre-input absence
    // -------------------------------------------------------------------------

    it("R13-final: native-input reader — only ENOENT is absent; queued entry-less is absent; unanswered entry-less throws; a placed input returns its admitted text", async () => {
      const dir = await mkdtemp(join(tmpdir(), "lemma-d4-r13f-"));
      try {
        const runId = randomUUID();
        // 1. No file at all (ENOENT) → legitimate absence.
        const missingPath = join(dir, `${runId}.sqlite`);
        await expect(
          readAdmittedNativeInput(missingPath, runId),
        ).resolves.toEqual({ kind: "absent" });

        // 2. Valid but empty database, no submission → absence.
        const dbPath = join(dir, `${runId}.sqlite`);
        const storage = await openNodeSqliteStorage(dbPath);
        await storage.close(BACKGROUND_CONTEXT);
        await expect(readAdmittedNativeInput(dbPath, runId)).resolves.toEqual({
          kind: "absent",
        });

        const sqlite = new DatabaseSync(dbPath);
        // 3. Queued input without entry — the lifecycle state genuinely
        // permits pre-input absence.
        sqlite
          .prepare(
            "INSERT INTO submissions (conversation_id, request_id, status, record) VALUES (1, ?, 'queued', ?)",
          )
          .run(
            runId,
            JSON.stringify({
              id: 1,
              conversationId: 1,
              requestId: runId,
              type: "input",
              status: "queued",
            }),
          );
        await expect(readAdmittedNativeInput(dbPath, runId)).resolves.toEqual({
          kind: "absent",
        });

        // 4. Unanswered input without entry — NOT pre-input absence → throws.
        sqlite
          .prepare(
            "UPDATE submissions SET status = 'unanswered', record = ? WHERE request_id = ?",
          )
          .run(
            JSON.stringify({
              id: 1,
              conversationId: 1,
              requestId: runId,
              type: "input",
              status: "unanswered",
              reason: "terminal",
            }),
            runId,
          );
        await expect(readAdmittedNativeInput(dbPath, runId)).rejects.toThrow(
          "NATIVE_INPUT_INVALID",
        );

        // 5. Done input with a placed user entry → returns the admitted text.
        sqlite
          .prepare("INSERT INTO conversations (id, record) VALUES (1, ?)")
          .run(JSON.stringify({ id: 1 }));
        sqlite
          .prepare(
            "INSERT INTO entries (id, conversation_id, commit_seq, record) VALUES (1, 1, 1, ?)",
          )
          .run(
            JSON.stringify({
              id: 1,
              conversationId: 1,
              kind: "pi.user",
              model: [{ role: "user", content: "admitted envelope text" }],
            }),
          );
        sqlite
          .prepare(
            "INSERT INTO entries (id, conversation_id, commit_seq, record) VALUES (2, 1, 2, ?)",
          )
          .run(
            JSON.stringify({
              id: 2,
              conversationId: 1,
              kind: "pi.assistant",
              model: [
                {
                  role: "assistant",
                  content: [{ type: "text", text: "answer" }],
                },
              ],
            }),
          );
        sqlite
          .prepare(
            "UPDATE submissions SET status = 'done', record = ? WHERE request_id = ?",
          )
          .run(
            JSON.stringify({
              id: 1,
              conversationId: 1,
              requestId: runId,
              type: "input",
              status: "done",
              entry: 1,
              answer: 2,
            }),
            runId,
          );
        await expect(readAdmittedNativeInput(dbPath, runId)).resolves.toEqual({
          kind: "input",
          text: "admitted envelope text",
        });
        sqlite.close();

        // 6. An existing but unreadable (garbage) file → throws, never absent.
        const garbagePath = join(dir, "garbage.sqlite");
        await writeFile(garbagePath, Buffer.from("not a sqlite database"));
        await expect(
          readAdmittedNativeInput(garbagePath, runId),
        ).rejects.toThrow();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("R13-final: an entry-less UNANSWERED submission fails closed end-to-end (NATIVE_INPUT_INVALID), batch reserved", async () => {
      const owner = ownerId();
      await createUser(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      await commitAsks(owner, document, block.id, 3);
      const admitted = await admit(owner);
      expect(admitted.status).toBe("admitted");
      if (admitted.status !== "admitted") throw new Error("unadmitted");
      const runId = admitted.run.id;
      // Existing valid native database with a terminal entry-less input
      // submission under the run's request id.
      const dbPath = join(workerCtx.piDurableDir, `${runId}.sqlite`);
      const storage = await openNodeSqliteStorage(dbPath);
      await storage.close(BACKGROUND_CONTEXT);
      const sqlite = new DatabaseSync(dbPath);
      sqlite
        .prepare(
          "INSERT INTO submissions (conversation_id, request_id, status, record) VALUES (1, ?, 'unanswered', ?)",
        )
        .run(
          runId,
          JSON.stringify({
            id: 1,
            conversationId: 1,
            requestId: runId,
            type: "input",
            status: "unanswered",
            reason: "terminal without entry",
          }),
        );
      sqlite.close();
      const requestsBefore = fake.bodies().length;
      await handleOwn(runId);
      expect(fake.bodies().length).toBe(requestsBefore);
      const run = await readRun(runId, owner);
      expect(run.status).toBe("failed");
      expect(run.error_code).toBe("NATIVE_INPUT_INVALID");
      expect((await counts(owner)).processed).toBe(0);
      expect(
        (await reflectionRowsOf(owner, runId)).every(
          (r) => r.state === "failed",
        ),
      ).toBe(true);
      await asSuper(
        `UPDATE app.agent_runs SET created_at = now() - interval '20 minutes' WHERE owner_id = '${owner}' AND run_type = 'reflection'`,
      );
      expect((await admit(owner)).status).toBe("skipped");
    });

    it.skipIf(process.platform === "win32")(
      "R13-final: a non-ENOENT filesystem error on the native database path (EACCES) fails closed end-to-end",
      async () => {
        const owner = ownerId();
        await createUser(owner);
        const document = await generateAndPublish(owner);
        const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
        await commitAsks(owner, document, block.id, 3);
        const admitted = await admit(owner);
        expect(admitted.status).toBe("admitted");
        if (admitted.status !== "admitted") throw new Error("unadmitted");
        const runId = admitted.run.id;
        // The native path exists inside a directory without search permission:
        // access() fails with EACCES, not ENOENT (POSIX semantics; the worker
        // runs on Linux in production and CI).
        const lockedDir = join(
          workerCtx.piDurableDir,
          `locked-${randomUUID().slice(0, 8)}`,
        );
        await mkdir(lockedDir);
        await chmod(lockedDir, 0);
        const savedDir = workerCtx.piDurableDir;
        workerCtx.piDurableDir = lockedDir;
        try {
          const requestsBefore = fake.bodies().length;
          await handleOwn(runId);
          // EACCES is NOT legitimate absence — fail closed before inference.
          expect(fake.bodies().length).toBe(requestsBefore);
          const run = await readRun(runId, owner);
          expect(run.status).toBe("failed");
          expect(run.error_code).toBe("NATIVE_INPUT_INVALID");
          expect((await counts(owner)).processed).toBe(0);
          expect(
            (await reflectionRowsOf(owner, runId)).every(
              (r) => r.state === "failed",
            ),
          ).toBe(true);
        } finally {
          workerCtx.piDurableDir = savedDir;
          await chmod(lockedDir, 0o755);
          await rm(lockedDir, { recursive: true, force: true });
        }
      },
    );

    it("F3 exposes a reflection via filtered discovery and publishes graph state through the worker", async () => {
      const owner = ownerId();
      await createUser(owner);
      asLearnerHttp(owner);
      await seedGraph(owner);
      const document = await generateAndPublish(owner);
      const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
      const sources = await commitAsks(owner, document, block.id, 3);
      const admitted = await admit(owner);
      expect(admitted.status).toBe("admitted");
      if (admitted.status !== "admitted") throw new Error("unadmitted");
      const reflectionRunId = admitted.run.id;

      const byType = await http(
        "GET",
        "/api/runs?type=reflection&status=queued",
      );
      expect(
        (byType.body as unknown as { id: string }[]).map((r) => r.id),
      ).toContain(reflectionRunId);
      const preSucceeded = await http(
        "GET",
        "/api/runs?type=reflection&status=succeeded",
      );
      expect(
        (preSucceeded.body as unknown as { id: string }[]).map((r) => r.id),
      ).not.toContain(reflectionRunId);
      const detailBefore = await http("GET", `/api/runs/${reflectionRunId}`);
      expect(detailBefore.status).toBe(200);
      const dbBefore = detailBefore.body as {
        status: string;
        reflection?: {
          sourceRunIds: string[];
          kind: string;
          mutationOutcome: string | null;
        };
      };
      expect(dbBefore.status).toBe("queued");
      expect([...(dbBefore.reflection?.sourceRunIds ?? [])].sort()).toEqual(
        [...sources].sort(),
      );
      expect(dbBefore.reflection?.mutationOutcome).toBeNull();

      const graphBefore = await http("GET", "/api/graph/domains?limit=100");
      expect(graphBefore.status).toBe(200);
      expect(
        (graphBefore.body["domains"] as { name: string }[]).map((d) => d.name),
      ).not.toContain("Mozart");

      const plan = {
        graphAddition: {
          domains: [{ ref: "mozart", name: "Mozart" }],
          concepts: [
            {
              ref: "sonata",
              name: "Sonata form",
              definition: "Exposition, development, recapitulation.",
            },
          ],
          skills: [
            {
              ref: "hear-sonata",
              capability: "Identify sonata form in a movement",
              criterion: "Names the three sections.",
              depth: "foundational",
            },
          ],
          relations: [
            {
              kind: "domain_concept",
              domainRef: "mozart",
              conceptRef: "sonata",
            },
            {
              kind: "concept_skill",
              conceptRef: "sonata",
              skillRef: "hear-sonata",
            },
          ],
        },
      };
      fake.script(`reflect:${sources[0]}`, [
        { toolCalls: [proposeCall("f3-reflect", plan)] },
        { text: "Reflected: mapped sonata form under Mozart." },
      ]);
      await handleOwn(reflectionRunId);
      expect((await readRun(reflectionRunId, owner)).status).toBe("succeeded");

      const succeededAfter = await http(
        "GET",
        "/api/runs?type=reflection&status=succeeded",
      );
      expect(
        (succeededAfter.body as unknown as { id: string }[]).map((r) => r.id),
      ).toContain(reflectionRunId);
      const queuedAfter = await http(
        "GET",
        "/api/runs?type=reflection&status=queued",
      );
      expect(
        (queuedAfter.body as unknown as { id: string }[]).map((r) => r.id),
      ).not.toContain(reflectionRunId);

      const detailAfter = await http("GET", `/api/runs/${reflectionRunId}`);
      const dbAfter = detailAfter.body as {
        status: string;
        reflection?: { mutationOutcome: string | null };
      };
      expect(dbAfter.status).toBe("succeeded");
      expect(dbAfter.reflection?.mutationOutcome).toBe("published");

      const graphAfter = await http("GET", "/api/graph/domains?limit=100");
      expect(graphAfter.status).toBe(200);
      expect(
        (graphAfter.body["domains"] as { name: string }[]).map((d) => d.name),
      ).toContain("Mozart");

      const other = ownerId();
      await createUser(other);
      asLearnerHttp(other);
      const foreign = await http("GET", "/api/runs?type=reflection");
      expect(
        (foreign.body as unknown as { id: string }[]).map((r) => r.id),
      ).not.toContain(reflectionRunId);
      const foreignDetail = await http("GET", `/api/runs/${reflectionRunId}`);
      expect(foreignDetail.status).toBe(404);
    }, 60_000);

    it(
      "drains a persisted pg-boss retry on the historical queue after worker startup",
      { timeout: 90_000 },
      async () => {
        const owner = ownerId();
        await createUser(owner);
        const graph = await seedGraph(owner);
        const document = await generateAndPublish(owner);
        const block = document.ast.blocks.find((b) => b.type === "paragraph")!;
        const sources = await commitAsks(owner, document, block.id, 3);
        const admitted = await admit(owner);
        expect(admitted.status).toBe("admitted");
        if (admitted.status !== "admitted") throw new Error("unadmitted");

        fake.script(`reflect:${sources[0]}`, [{ text: "" }]);
        await handleOwn(admitted.run.id);
        expect((await readRun(admitted.run.id, owner)).status).toBe("failed");

        const retry = await retryReflectionRun(
          repo,
          principalOf(owner),
          admitted.run.id,
          randomUUID(),
          POLICY,
          BUDGETS,
        );
        expect(retry.created).toBe(true);
        // Recreate the existing queue and put this delivery in the state left
        // by an older worker that lost its first attempt.
        await bossRuntime.boss.createQueue(LEGACY_RUN_QUEUE_DLQ);
        await bossRuntime.boss.createQueue(LEGACY_RUN_QUEUE, {
          deadLetter: LEGACY_RUN_QUEUE_DLQ,
        });
        const jobId = await jobIdForRun(retry.run.id);
        await appClient.query(
          `UPDATE pgboss.job SET name = $1, dead_letter = $2
           WHERE name = $3 AND id = $4`,
          [LEGACY_RUN_QUEUE, LEGACY_RUN_QUEUE_DLQ, BACKGROUND_QUEUE, jobId],
        );
        const [legacy] = await bossRuntime.boss.fetch(LEGACY_RUN_QUEUE, {
          batchSize: 1,
          includeMetadata: true,
        });
        expect(legacy?.id).toBe(jobId);
        await bossRuntime.boss.fail(LEGACY_RUN_QUEUE, {
          id: legacy!.id,
          retryCount: legacy!.retryCount,
        });
        const before = await appClient.query<{
          expire_seconds: number;
          retry_count: number;
        }>(
          `UPDATE pgboss.job SET start_after = now()
           WHERE name = $1 AND id = $2 AND state = 'retry'
           RETURNING expire_seconds, retry_count`,
          [LEGACY_RUN_QUEUE, jobId],
        );
        expect(before.rows[0]).toMatchObject({ retry_count: 0 });

        fake.script(`reflect:${sources[0]}`, [
          {
            toolCalls: [
              proposeCall("historical-retry", {
                observations: [
                  {
                    kind: "inferred",
                    skillId: graph.skillId,
                    estimate: "partial",
                    rationale: "Recovered through the persisted retry queue.",
                    expectedRevision: 0,
                  },
                ],
              }),
            ],
          },
          { text: "Recovered historical reflection." },
        ]);

        const drainRuntime = await createRuntimeBoss(appPool);
        try {
          await startRunWorkers(
            { ...workerCtx, boss: drainRuntime.boss },
            { interactive: 1, background: 1 },
            new AbortController().signal,
          );
          let drained = false;
          // The worker polls PostgreSQL on its own clock; fake timers cannot advance that scheduler.
          for (let attempt = 0; attempt < 150; attempt++) {
            if ((await readRun(retry.run.id, owner)).status === "succeeded") {
              drained = true;
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 200));
          }
          expect(drained).toBe(true);
          const after = await appClient.query(
            `SELECT name, state, expire_seconds, retry_count
             FROM pgboss.job WHERE id = $1`,
            [jobId],
          );
          expect(after.rows).toEqual([
            {
              name: LEGACY_RUN_QUEUE,
              state: "completed",
              expire_seconds: before.rows[0]!.expire_seconds,
              retry_count: 1,
            },
          ]);
          expect(
            (await reflectionRowsOf(owner, retry.run.id)).every(
              (row) => row.state === "processed",
            ),
          ).toBe(true);
        } finally {
          await drainRuntime.stop();
        }
      },
    );
  },
);
