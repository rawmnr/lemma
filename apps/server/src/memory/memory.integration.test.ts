import { createHash, randomBytes, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import type { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import {
  DEFAULT_SOUL_CONTENT,
  MAX_AGENT_READ_RESULT_BYTES,
  agentReadOperationNames,
} from "@lemma/contracts";
import type { Auth } from "../auth/auth.js";
import { createApp, type AppContext } from "../app.js";
import { loadConfig } from "../config.js";
import { ApiError } from "../http/errors.js";
import * as authSchema from "../db/auth-schema.js";
import * as domainSchema from "../db/domain-schema.js";
import { createDb, createPool } from "../db/pool.js";
import type { AppDb } from "../db/pool.js";
import { createEnvelope } from "../crypto/envelope.js";
import {
  BACKGROUND_CONTEXT,
  withAbortSignal,
} from "@earendil-works/chord/context";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { diagnosticModel } from "../llm/pi.js";
import {
  instructionContractSha256,
  readTaskSkill,
} from "../llm/instructions.js";
import {
  runDurableAsk,
  runDurableConversationTurn,
  runDurableDocument,
} from "../llm/pi-durable.js";
import { createAgentReadHandlers } from "../agent-read/agent-read.js";
import { createWorkspaceReadControl } from "../agent-read/workspace-read-budget.js";
import {
  WORKSPACE_READ_EXECUTION_BUDGET,
  createWorkspaceReadExtension,
  workspaceReadCapabilitySha256,
} from "../agent-read/workspace-read.js";
import {
  addConcept,
  addRelation,
  addSkill,
  createDomain,
} from "../graph/graph-service.js";
import {
  recordDemonstratedObservation,
  recordInferredEstimate,
} from "../mastery/mastery-service.js";
import type { Principal } from "../db/principal.js";
import {
  getPersonalMemoryDocument,
  getPersonalMemoryRevision,
  getPersonalMemorySnapshot,
  listPersonalMemoryRevisions,
  updateLearnerProfileFromAgent,
  updatePersonalMemoryDocument,
} from "./memory-service.js";
import type { MemoryRepo } from "./store.js";

const MIGRATIONS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "migrations",
);

const superUrl = process.env["TEST_DATABASE_URL"];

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
  "0022_tutor_conversation_retention.sql",
];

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

interface JsonBody {
  [key: string]: unknown;
}

/**
 * Real-PostgreSQL integration qualification of the personal memory
 * foundation. Rows are inserted through the real schema as the runtime role;
 * mutations run through the production service and HTTP paths. These are
 * structural tests: no real provider, no on-device claim, and the
 * agent-originated path is exercised with legitimate PostgreSQL source-run
 * fixtures only.
 */
describe.skipIf(!superUrl)("personal memory (real PostgreSQL)", () => {
  const dbName = `lemma_memory_${randomBytes(6).toString("hex")}`;
  const roles = {
    migrator: `lemma_migrator_${randomBytes(4).toString("hex")}`,
    app: `lemma_app_${randomBytes(4).toString("hex")}`,
    pgboss: `lemma_pgboss_${randomBytes(4).toString("hex")}`,
  };
  const passwords = {
    migrator: randomBytes(16).toString("hex"),
    app: randomBytes(16).toString("hex"),
    pgboss: randomBytes(16).toString("hex"),
  };

  let superClient: Client;
  let superDb: Client;
  let appClient: Client;
  let appPool: Pool;
  let appUrl: string;
  let parsedUrl: URL;
  let memoryApp: ReturnType<typeof createApp>;
  let memoryRepo: MemoryRepo;

  const ownerId = `learner-${randomUUID().slice(0, 8)}`;
  const otherOwnerId = `learner-${randomUUID().slice(0, 8)}`;
  const adminId = `admin-${randomUUID().slice(0, 8)}`;

  let currentSession: { id: string; role: "learner" | "admin" } | null = {
    id: ownerId,
    role: "learner",
  };

  function stubAuth(): Auth {
    return {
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
  }

  function buildApp(pool: Pool): ReturnType<typeof createApp> {
    const config = loadConfig({
      DATABASE_URL: appUrl,
      BETTER_AUTH_SECRET: "0123456789abcdef0123456789abcdef0123456789abcdef",
    });
    const ctx: AppContext = {
      config,
      db: createDb(pool),
      pool,
      auth: stubAuth(),
      boss: null,
      envelope: createEnvelope(Buffer.alloc(32).fill(7), "memory-test"),
      repo: { db: createDb(pool), boss: null as never },
    };
    return createApp(ctx);
  }

  const asApp = async (
    text: string,
    gucs: Record<string, string>,
    values: unknown[] = [],
  ): Promise<{ rows: Record<string, unknown>[]; error?: string }> => {
    await appClient.query("BEGIN");
    for (const [key, value] of Object.entries(gucs)) {
      await appClient.query(`SELECT set_config('${key}', $1, true)`, [value]);
    }
    try {
      const result = await appClient.query(text, values);
      await appClient.query("COMMIT");
      return { rows: result.rows };
    } catch (err) {
      await appClient.query("ROLLBACK");
      return { rows: [], error: (err as Error).message };
    }
  };
  const asOwner = (owner: string, text: string, values: unknown[] = []) =>
    asApp(
      text,
      { "app.principal_id": owner, "app.principal_role": "learner" },
      values,
    );

  const principalOf = (id: string, role: "learner" | "admin" = "learner") =>
    ({ id, role }) as Principal;

  async function request(
    path: string,
    init?: { method?: string; body?: unknown },
  ) {
    const response = await memoryApp.request(`/api/memory${path}`, {
      method: init?.method ?? "GET",
      headers: {
        ...(init?.body !== undefined
          ? { "content-type": "application/json" }
          : {}),
        origin: "http://localhost:3000",
      },
      ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
    const text = await response.text();
    let parsed: JsonBody;
    try {
      parsed = JSON.parse(text) as JsonBody;
    } catch {
      parsed = { raw: text };
    }
    return { status: response.status, body: parsed };
  }

  const get = (path: string) => request(path);
  const put = (path: string, body: unknown) =>
    request(path, { method: "PUT", body });

  async function revisionCount(owner: string, kind: string): Promise<number> {
    const result = await asOwner(
      owner,
      "SELECT count(*)::int AS n FROM app.personal_memory_revisions WHERE owner_id = $1 AND kind = $2",
      [owner, kind],
    );
    return Number(result.rows[0]!["n"]);
  }

  async function operationCount(owner: string): Promise<number> {
    const result = await asOwner(
      owner,
      "SELECT count(*)::int AS n FROM app.graph_operations WHERE owner_id = $1",
      [owner],
    );
    return Number(result.rows[0]!["n"]);
  }

  /** A structural source-run fixture inserted as the runtime role. */
  async function createRun(
    owner = ownerId,
    status = "succeeded",
  ): Promise<string> {
    const runId = randomUUID();
    await asOwner(
      owner,
      `INSERT INTO app.agent_runs (id, owner_id, run_type, status, idempotency_key, request)
       VALUES ($1, $2, 'contextual_ask', $3, $4, '{}'::jsonb)`,
      [runId, owner, status, randomUUID()],
    );
    return runId;
  }

  const learnerUpdate = (content: string, expectedRevision: number) => ({
    content,
    expectedRevision,
    idempotencyKey: randomUUID(),
  });

  const agentUpdate = (
    runId: string,
    content: string,
    expectedRevision: number,
    extra: Record<string, unknown> = {},
  ) => ({
    kind: "user",
    content,
    expectedRevision,
    idempotencyKey: randomUUID(),
    rationale: "The learner stated an engineering background in the turn.",
    runId,
    ...extra,
  });

  beforeAll(async () => {
    superClient = new Client({ connectionString: superUrl });
    await superClient.connect();
    parsedUrl = new URL(superUrl!);
    await superClient.query(`CREATE DATABASE ${dbName}`);
    for (const [key, value] of Object.entries(roles)) {
      await superClient.query(
        `CREATE ROLE ${value} LOGIN PASSWORD '${passwords[key as keyof typeof passwords]}'`,
      );
    }
    await superClient.query(
      `GRANT CREATE ON DATABASE ${dbName} TO ${roles.migrator}`,
    );
    await superClient.query(
      `GRANT CREATE ON DATABASE ${dbName} TO ${roles.pgboss}`,
    );
    await superClient.query(
      `GRANT CONNECT ON DATABASE ${dbName} TO ${roles.migrator}, ${roles.app}, ${roles.pgboss}`,
    );
    const adminDb = new Client({
      connectionString: connString(parsedUrl, dbName),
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
    const apply = async (database: string, file: string) => {
      const migrator = new Client({
        connectionString: connString(
          parsedUrl,
          database,
          roles.migrator,
          passwords.migrator,
        ),
      });
      await migrator.connect();
      try {
        await migrator.query(
          substitute(readFileSync(join(MIGRATIONS_DIR, file), "utf8")),
        );
      } finally {
        await migrator.end();
      }
    };
    for (const file of ALL_MIGRATIONS) {
      await apply(dbName, file);
    }

    appUrl = connString(parsedUrl, dbName, roles.app, passwords.app);
    superDb = new Client({ connectionString: connString(parsedUrl, dbName) });
    await superDb.connect();
    appClient = new Client({ connectionString: appUrl });
    await appClient.connect();

    appPool = createPool(appUrl, "lemma-test-memory-app");
    memoryApp = buildApp(appPool);
    memoryRepo = { db: createDb(appPool) };

    const superOwner = new Client({
      connectionString: connString(parsedUrl, dbName),
    });
    await superOwner.connect();
    try {
      for (const [id, role] of [
        [ownerId, "user"],
        [otherOwnerId, "user"],
        [adminId, "admin"],
      ] as const) {
        await superOwner.query(
          `INSERT INTO public."user" (id, name, email, email_verified, role, banned, created_at, updated_at)
           VALUES ($1, 'Learner', $2, true, $3, false, now(), now())`,
          [id, `${id}@lemma.test`, role],
        );
      }
    } finally {
      await superOwner.end();
    }
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await appClient?.end();
    await superDb?.end();
    // pg_terminate_backend makes the terminated connections emit 'error'
    // (FATAL 57P01). Attach no-op listeners so the teardown race never
    // surfaces as an unhandled rejection after all tests have passed.
    appPool?.on("error", () => {});
    appClient?.on("error", () => {});
    superDb?.on("error", () => {});
    if (superClient) {
      await superClient
        .query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${dbName}'`,
        )
        .catch(() => undefined);
      await superClient
        .query(`DROP DATABASE IF EXISTS ${dbName}`)
        .catch(() => undefined);
      for (const value of Object.values(roles)) {
        await superClient
          .query(`DROP ROLE IF EXISTS ${value}`)
          .catch(() => undefined);
      }
      await superClient.end();
    }
  }, 60_000);

  // -------------------------------------------------------------------------

  it("serves sparse revision-0 defaults for a new account and reads create no rows", async () => {
    const user = await get("/user");
    expect(user.status).toBe(200);
    expect(user.body).toEqual({
      kind: "user",
      name: "USER.md",
      revision: 0,
      content: "",
      origin: null,
      rationale: null,
      sourceRunId: null,
      createdAt: null,
      isDefault: true,
    });
    const soul = await get("/soul");
    expect(soul.status).toBe(200);
    expect(soul.body["content"]).toBe(DEFAULT_SOUL_CONTENT);
    expect(soul.body["revision"]).toBe(0);
    expect(soul.body["isDefault"]).toBe(true);
    // Sparse: no revision rows exist, and the reads created none.
    expect(await revisionCount(ownerId, "user")).toBe(0);
    expect(await revisionCount(ownerId, "soul")).toBe(0);
    const snapshot = await get("");
    expect(snapshot.status).toBe(200);
    expect(snapshot.body["user"]).toMatchObject({
      revision: 0,
      isDefault: true,
    });
    expect(snapshot.body["soul"]).toMatchObject({
      revision: 0,
      isDefault: true,
    });
  });

  it("rejects unknown document kinds with a controlled 400", async () => {
    for (const path of ["/profile", "/USER.md", "/user.md", "/"]) {
      if (path === "/") continue;
      const res = await get(path);
      expect(res.status).toBe(400);
      expect(res.body["error"]).toBe("INVALID_REQUEST");
    }
    const putRes = await put("/profile", learnerUpdate("x", 0));
    expect(putRes.status).toBe(400);
  });

  it("commits explicit learner edits as revisions and keeps USER.md and SOUL.md independent", async () => {
    const first = await put("/user", learnerUpdate("# Me\n\nEngineer.", 0));
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      kind: "user",
      revision: 1,
      origin: "learner",
      sourceRunId: null,
      unchanged: false,
      replayed: false,
    });
    // No Markdown body in the mutation result.
    expect(first.body).not.toHaveProperty("content");

    const second = await put("/soul", {
      ...learnerUpdate("Prefer Socratic questioning.", 0),
      rationale: "Learner preference.",
    });
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({
      kind: "soul",
      revision: 1,
      origin: "learner",
    });

    const userDoc = await get("/user");
    expect(userDoc.body).toMatchObject({
      revision: 1,
      content: "# Me\n\nEngineer.",
      origin: "learner",
      isDefault: false,
    });
    const soulDoc = await get("/soul");
    expect(soulDoc.body).toMatchObject({
      revision: 1,
      content: "Prefer Socratic questioning.",
      rationale: "Learner preference.",
    });
    // Independence: editing SOUL.md did not touch USER.md.
    expect((await get("/user")).body["revision"]).toBe(1);
    expect(await revisionCount(ownerId, "user")).toBe(1);
    expect(await revisionCount(ownerId, "soul")).toBe(1);
  });

  it("preserves an explicit empty edit as a persisted empty revision", async () => {
    const cleared = await put("/soul", learnerUpdate("", 1));
    expect(cleared.status).toBe(200);
    expect(cleared.body["revision"]).toBe(2);
    const soulDoc = await get("/soul");
    expect(soulDoc.body).toMatchObject({
      revision: 2,
      content: "",
      isDefault: false,
    });
    // The default is not regenerated for a persisted empty document.
    expect(soulDoc.body["content"]).toBe("");
  });

  it("lists metadata-only history and retrieves full content by revision identity", async () => {
    const page = await get("/user/revisions");
    expect(page.status).toBe(200);
    const revisions = page.body["revisions"] as JsonBody[];
    expect(revisions).toHaveLength(1);
    expect(revisions[0]).toMatchObject({
      kind: "user",
      revision: 1,
      origin: "learner",
      sourceRunId: null,
    });
    // History entries carry metadata only, never the Markdown body.
    expect(revisions[0]).not.toHaveProperty("content");

    const full = await get("/user/revisions/1");
    expect(full.status).toBe(200);
    expect(full.body).toMatchObject({
      kind: "user",
      revision: 1,
      content: "# Me\n\nEngineer.",
    });

    const missing = await get("/user/revisions/99");
    expect(missing.status).toBe(404);
    const badRevision = await get("/user/revisions/abc");
    expect(badRevision.status).toBe(400);
    const zeroRevision = await get("/user/revisions/0");
    expect(zeroRevision.status).toBe(400);
  });

  it("walks bounded history pages with keyset cursors and rejects invalid cursors", async () => {
    for (let i = 2; i <= 5; i += 1) {
      const res = await put("/user", learnerUpdate(`Revision ${i}.`, i - 1));
      expect(res.status).toBe(200);
    }
    const first = await get("/user/revisions?limit=2");
    expect(first.status).toBe(200);
    const firstRevisions = first.body["revisions"] as JsonBody[];
    expect(firstRevisions.map((r) => r["revision"])).toEqual([5, 4]);
    const nextAfter = first.body["nextAfter"] as string;
    expect(typeof nextAfter).toBe("string");

    const second = await get(
      `/user/revisions?limit=2&after=${encodeURIComponent(nextAfter)}`,
    );
    expect(
      (second.body["revisions"] as JsonBody[]).map((r) => r["revision"]),
    ).toEqual([3, 2]);
    const third = await get(
      `/user/revisions?limit=2&after=${encodeURIComponent(second.body["nextAfter"] as string)}`,
    );
    expect(
      (third.body["revisions"] as JsonBody[]).map((r) => r["revision"]),
    ).toEqual([1]);
    expect(third.body["nextAfter"]).toBeNull();

    for (const bad of ["!!!not-base64!!!", "e30", "x".repeat(65)]) {
      const res = await get(`/user/revisions?after=${encodeURIComponent(bad)}`);
      expect(res.status).toBe(400);
      expect(res.body["error"]).toBe("INVALID_REQUEST");
    }
    const badLimit = await get("/user/revisions?limit=0");
    expect(badLimit.status).toBe(400);
  });

  it("treats an identical-content update as a no-op without a new revision", async () => {
    const current = await get("/user");
    const revision = Number(current.body["revision"]);
    const content = String(current.body["content"]);
    const before = await revisionCount(ownerId, "user");
    const res = await put("/user", learnerUpdate(content, revision));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      revision,
      unchanged: true,
      replayed: false,
    });
    expect(await revisionCount(ownerId, "user")).toBe(before);
    // Different whitespace is a different document: not a no-op.
    const changed = await put("/user", learnerUpdate(content + " ", revision));
    expect(changed.body).toMatchObject({
      revision: revision + 1,
      unchanged: false,
    });
  });

  it("replays a retried mutation with the same key and content without a duplicate revision", async () => {
    const body = learnerUpdate(
      "Replay me.",
      Number((await get("/user")).body["revision"]),
    );
    const first = await put("/user", body);
    expect(first.status).toBe(200);
    const revision = Number(first.body["revision"]);
    const before = await revisionCount(ownerId, "user");

    const replay = await put("/user", body);
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({
      revision,
      replayed: true,
      unchanged: false,
    });
    expect(await revisionCount(ownerId, "user")).toBe(before);

    // A reused key with different content is a controlled conflict.
    const conflict = await put("/user", { ...body, content: "Different." });
    expect(conflict.status).toBe(409);
    expect(conflict.body["error"]).toBe("OPERATION_CONFLICT");
    expect(await revisionCount(ownerId, "user")).toBe(before);
  });

  it("keeps an old replay valid after newer revisions exist", async () => {
    const body = learnerUpdate(
      "Old proposal.",
      Number((await get("/user")).body["revision"]),
    );
    const first = await put("/user", body);
    expect(first.status).toBe(200);
    const revision = Number(first.body["revision"]);
    // A newer learner edit lands after the operation settled.
    const newer = await put(
      "/user",
      learnerUpdate("Newer learner edit.", revision),
    );
    expect(newer.status).toBe(200);
    expect(Number(newer.body["revision"])).toBe(revision + 1);
    // The old replay still returns its original revision, not a stale error.
    const replay = await put("/user", body);
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ revision, replayed: true });
  });

  it("rejects a stale expected revision with nothing persisted or claimed", async () => {
    const current = Number((await get("/user")).body["revision"]);
    const before = await revisionCount(ownerId, "user");
    const opsBefore = await operationCount(ownerId);
    const stale = await put("/user", learnerUpdate("Stale.", current - 1));
    expect(stale.status).toBe(409);
    expect(stale.body["error"]).toBe("STALE_REVISION");
    expect(await revisionCount(ownerId, "user")).toBe(before);
    expect(await operationCount(ownerId)).toBe(opsBefore);
    // The document is unchanged.
    expect(Number((await get("/user")).body["revision"])).toBe(current);
  });

  it("arbitrates concurrent learner edits against the same revision to exactly one commit", async () => {
    const current = Number((await get("/user")).body["revision"]);
    const before = await revisionCount(ownerId, "user");
    const results = await Promise.allSettled([
      updatePersonalMemoryDocument(
        memoryRepo,
        principalOf(ownerId),
        "user",
        learnerUpdate("Writer A.", current),
      ),
      updatePersonalMemoryDocument(
        memoryRepo,
        principalOf(ownerId),
        "user",
        learnerUpdate("Writer B.", current),
      ),
      updatePersonalMemoryDocument(
        memoryRepo,
        principalOf(ownerId),
        "user",
        learnerUpdate("Writer C.", current),
      ),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(2);
    for (const r of rejected) {
      expect((r as PromiseRejectedResult).reason).toMatchObject({
        status: 409,
        code: "STALE_REVISION",
      });
    }
    expect(await revisionCount(ownerId, "user")).toBe(before + 1);
    const doc = await getPersonalMemoryDocument(
      memoryRepo,
      principalOf(ownerId),
      "user",
    );
    expect(["Writer A.", "Writer B.", "Writer C."]).toContain(doc.content);
  });

  it("requires content, expectedRevision and idempotencyKey on learner updates", async () => {
    const current = Number((await get("/user")).body["revision"]);
    for (const body of [
      { expectedRevision: current, idempotencyKey: randomUUID() },
      { content: "x", idempotencyKey: randomUUID() },
      { content: "x", expectedRevision: current },
      { content: "x", expectedRevision: current, idempotencyKey: "nope" },
    ]) {
      const res = await put("/user", body);
      expect(res.status).toBe(400);
      expect(res.body["error"]).toBe("VALIDATION_ERROR");
    }
  });

  it("normalizes a contract-valid empty learner rationale to no rationale", async () => {
    const current = Number((await get("/user")).body["revision"]);
    const res = await put("/user", {
      ...learnerUpdate("Empty rationale.", current),
      rationale: "",
    });
    expect(res.status).toBe(200);
    expect(res.body["rationale"]).toBeNull();
    const full = await get(`/user/revisions/${res.body["revision"]}`);
    expect(full.body["rationale"]).toBeNull();
    // An out-of-int4 expected revision is a controlled 400, never a database error.
    const overflow = await put("/user", learnerUpdate("x", 2_147_483_648));
    expect(overflow.status).toBe(400);
    expect(overflow.body["error"]).toBe("VALIDATION_ERROR");
  });

  it("enforces content bounds and text well-formedness over HTTP, preserving valid Unicode", async () => {
    const current = Number((await get("/user")).body["revision"]);
    const tooLong = await put(
      "/user",
      learnerUpdate("a".repeat(12_001), current),
    );
    expect(tooLong.status).toBe(400);
    const soulTooLong = await put(
      "/soul",
      learnerUpdate(
        "a".repeat(4_001),
        Number((await get("/soul")).body["revision"]),
      ),
    );
    expect(soulTooLong.status).toBe(400);
    const nul = await put("/user", learnerUpdate("a\0b", current));
    expect(nul.status).toBe(400);
    const surrogate = await put("/user", learnerUpdate("a\uD800b", current));
    expect(surrogate.status).toBe(400);
    const unicode = "# Profil 🌱\r\n\n- 𝔘𝔫𝔦𝔠𝔬𝔡é\n\ttab\t\n";
    const ok = await put("/user", learnerUpdate(unicode, current));
    expect(ok.status).toBe(200);
    const doc = await get("/user");
    expect(doc.body["content"]).toBe(unicode);
  });

  // -------------------------------------------------------------------------
  // Trusted agent boundary
  // -------------------------------------------------------------------------

  it("records an agent-originated USER.md revision with its source run", async () => {
    const runId = await createRun();
    const current = Number((await get("/user")).body["revision"]);
    const result = await updateLearnerProfileFromAgent(
      memoryRepo,
      principalOf(ownerId),
      agentUpdate(
        runId,
        "# USER.md\n\nBackground: mechanical engineering.",
        current,
      ),
    );
    expect(result).toMatchObject({
      kind: "user",
      revision: current + 1,
      origin: "agent",
      sourceRunId: runId,
      unchanged: false,
      replayed: false,
    });
    expect(result).not.toHaveProperty("content");
    expect(result.rationale).toContain("engineering background");

    const doc = await get("/user");
    expect(doc.body).toMatchObject({
      revision: current + 1,
      origin: "agent",
      sourceRunId: runId,
      content: "# USER.md\n\nBackground: mechanical engineering.",
    });
    const history = await listPersonalMemoryRevisions(
      memoryRepo,
      principalOf(ownerId),
      "user",
      {},
    );
    const latest = history.revisions[0]!;
    expect(latest).toMatchObject({
      revision: current + 1,
      origin: "agent",
      sourceRunId: runId,
    });
    expect(latest).not.toHaveProperty("content");
  });

  it("replays an agent update and rejects key reuse with different content", async () => {
    const runId = await createRun();
    const current = Number((await get("/user")).body["revision"]);
    const input = agentUpdate(runId, "Agent proposal.", current);
    const first = await updateLearnerProfileFromAgent(
      memoryRepo,
      principalOf(ownerId),
      input,
    );
    const before = await revisionCount(ownerId, "user");
    const replay = await updateLearnerProfileFromAgent(
      memoryRepo,
      principalOf(ownerId),
      input,
    );
    expect(replay).toMatchObject({ revision: first.revision, replayed: true });
    expect(await revisionCount(ownerId, "user")).toBe(before);
    await expect(
      updateLearnerProfileFromAgent(memoryRepo, principalOf(ownerId), {
        ...input,
        content: "Different proposal.",
      }),
    ).rejects.toMatchObject({ status: 409, code: "OPERATION_CONFLICT" });
  });

  it("rejects failed, cancelled, running, missing and foreign source runs", async () => {
    const current = Number((await get("/user")).body["revision"]);
    for (const status of [
      "queued",
      "running",
      "failed",
      "cancelled",
      "cancellation_requested",
    ]) {
      const runId = await createRun(ownerId, status);
      await expect(
        updateLearnerProfileFromAgent(
          memoryRepo,
          principalOf(ownerId),
          agentUpdate(runId, "Nope.", current),
        ),
      ).rejects.toMatchObject({
        status: 422,
        code: "SOURCE_RUN_NOT_SUCCEEDED",
      });
    }
    // Missing run.
    await expect(
      updateLearnerProfileFromAgent(
        memoryRepo,
        principalOf(ownerId),
        agentUpdate(randomUUID(), "Nope.", current),
      ),
    ).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });
    // Foreign (other owner's) succeeded run resolves as missing for this owner.
    const foreignRun = await createRun(otherOwnerId, "succeeded");
    await expect(
      updateLearnerProfileFromAgent(
        memoryRepo,
        principalOf(ownerId),
        agentUpdate(foreignRun, "Nope.", current),
      ),
    ).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });
    // Nothing was persisted.
    expect(Number((await get("/user")).body["revision"])).toBe(current);
  });

  it("rejects a stale agent proposal and never overwrites a newer learner edit", async () => {
    const runId = await createRun();
    // The agent computes a proposal against revision N…
    const staleAt = Number((await get("/user")).body["revision"]);
    // …while the learner commits a newer edit first.
    const learner = await put(
      "/user",
      learnerUpdate("Learner edit first.", staleAt),
    );
    expect(learner.status).toBe(200);
    const after = await updateLearnerProfileFromAgent(
      memoryRepo,
      principalOf(ownerId),
      agentUpdate(runId, "Stale agent proposal.", staleAt),
    ).catch((err: unknown) => err as { status: number; code: string });
    expect(after).toMatchObject({ status: 409, code: "STALE_REVISION" });
    // The learner's content is untouched.
    expect((await get("/user")).body["content"]).toBe("Learner edit first.");
  });

  it("arbitrates concurrent agent and learner edits without silent overwrite", async () => {
    const runId = await createRun();
    const current = Number((await get("/user")).body["revision"]);
    const results = await Promise.allSettled([
      updateLearnerProfileFromAgent(
        memoryRepo,
        principalOf(ownerId),
        agentUpdate(runId, "Agent says this.", current),
      ),
      updatePersonalMemoryDocument(
        memoryRepo,
        principalOf(ownerId),
        "user",
        learnerUpdate("Learner says this.", current),
      ),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      status: 409,
      code: "STALE_REVISION",
    });
    const doc = await get("/user");
    expect(["Agent says this.", "Learner says this."]).toContain(
      doc.body["content"],
    );
  });

  it("rejects agent input without a key, without a non-blank rationale, and targeting SOUL.md", async () => {
    const runId = await createRun();
    const current = Number((await get("/user")).body["revision"]);
    const base = agentUpdate(runId, "x", current);
    const noKey = { ...base } as Record<string, unknown>;
    delete noKey["idempotencyKey"];
    await expect(
      updateLearnerProfileFromAgent(memoryRepo, principalOf(ownerId), noKey),
    ).rejects.toMatchObject({ status: 400, code: "VALIDATION_ERROR" });
    await expect(
      updateLearnerProfileFromAgent(memoryRepo, principalOf(ownerId), {
        ...base,
        idempotencyKey: randomUUID(),
        rationale: "   ",
      }),
    ).rejects.toMatchObject({ status: 400, code: "VALIDATION_ERROR" });
    await expect(
      updateLearnerProfileFromAgent(memoryRepo, principalOf(ownerId), {
        ...base,
        idempotencyKey: randomUUID(),
        kind: "soul",
      }),
    ).rejects.toMatchObject({ status: 400, code: "VALIDATION_ERROR" });
    await expect(
      updateLearnerProfileFromAgent(memoryRepo, principalOf(ownerId), {
        ...base,
        idempotencyKey: randomUUID(),
        runId: "not-a-uuid",
      }),
    ).rejects.toMatchObject({ status: 400, code: "VALIDATION_ERROR" });
    expect(Number((await get("/soul")).body["revision"])).toBe(2);
    expect(Number((await get("/user")).body["revision"])).toBe(current);
  });

  it("cannot be fabricated through public HTTP", async () => {
    const runId = await createRun();
    const current = Number((await get("/user")).body["revision"]);
    // Strict input: origin, source run and owner fields are rejected keys.
    const smuggled = await put("/user", {
      ...learnerUpdate("Fabricated agent edit.", current),
      origin: "agent",
      sourceRunId: runId,
      runId,
    });
    expect(smuggled.status).toBe(400);
    expect(smuggled.body["error"]).toBe("VALIDATION_ERROR");
    expect((await get("/user")).body["content"]).not.toBe(
      "Fabricated agent edit.",
    );
    // No agent-flavored route exists.
    const noRoute = await request("/user/agent-updates", {
      method: "POST",
      body: agentUpdate(runId, "x", current),
    });
    expect(noRoute.status).toBe(404);
    const noRoute2 = await request("/user/from-agent", {
      method: "PUT",
      body: agentUpdate(runId, "x", current),
    });
    expect(noRoute2.status).toBe(404);
  });

  // -------------------------------------------------------------------------
  // Isolation, RLS, grants
  // -------------------------------------------------------------------------

  it("keeps accounts fully isolated over HTTP and at the service level", async () => {
    const ownerDoc = await get("/user");
    const ownerRevision = Number(ownerDoc.body["revision"]);
    expect(ownerRevision).toBeGreaterThan(0);

    currentSession = { id: otherOwnerId, role: "learner" };
    try {
      // The other account sees its own sparse defaults, not the owner's.
      const foreign = await get("/user");
      expect(foreign.status).toBe(200);
      expect(foreign.body).toMatchObject({
        revision: 0,
        isDefault: true,
        content: "",
      });
      const foreignHistory = await get("/user/revisions");
      expect(foreignHistory.body["revisions"]).toEqual([]);
      const foreignRevision = await get(`/user/revisions/${ownerRevision}`);
      expect(foreignRevision.status).toBe(404);
      // Writes land in the other account's own namespace only.
      const wrote = await put("/user", learnerUpdate("Other account.", 0));
      expect(wrote.status).toBe(200);
      expect(wrote.body["revision"]).toBe(1);
      expect(await revisionCount(ownerId, "user")).toBeGreaterThan(0);
      expect((await get("/user")).body["content"]).toBe("Other account.");
    } finally {
      currentSession = { id: ownerId, role: "learner" };
    }
    expect((await get("/user")).body["content"]).not.toBe("Other account.");

    // Service level: the other owner cannot read the owner's revision.
    await expect(
      getPersonalMemoryRevision(
        memoryRepo,
        principalOf(otherOwnerId),
        "user",
        String(ownerRevision),
      ),
    ).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });
    const foreignDoc = await getPersonalMemoryDocument(
      memoryRepo,
      principalOf(otherOwnerId),
      "user",
    );
    expect(foreignDoc.revision).toBe(1);
    expect(foreignDoc.content).toBe("Other account.");
  });

  it("denies ordinary administrators row access at the database level", async () => {
    const asAdmin = await asApp(
      "SELECT count(*)::int AS n FROM app.personal_memory_revisions WHERE owner_id = $1",
      { "app.principal_id": adminId, "app.principal_role": "admin" },
      [ownerId],
    );
    expect(Number(asAdmin.rows[0]!["n"])).toBe(0);
    // No principal at all: deny by default (FORCE RLS).
    await appClient.query("BEGIN");
    const noPrincipal = await appClient.query(
      "SELECT count(*)::int AS n FROM app.personal_memory_revisions",
    );
    await appClient.query("COMMIT");
    expect(Number(noPrincipal.rows[0]!["n"])).toBe(0);
    // HTTP: an admin session reads only its own (sparse) memory.
    currentSession = { id: adminId, role: "admin" };
    try {
      const adminView = await get("/user");
      expect(adminView.status).toBe(200);
      expect(adminView.body).toMatchObject({ revision: 0, isDefault: true });
      const adminHistory = await get("/user/revisions");
      expect(adminHistory.body["revisions"]).toEqual([]);
    } finally {
      currentSession = { id: ownerId, role: "learner" };
    }
  });

  it("enforces composite foreign keys and the agent-kind CHECK at the database level", async () => {
    const foreignRun = await createRun(otherOwnerId, "succeeded");
    // A cross-owner source run violates the composite FK.
    const fk = await asOwner(
      ownerId,
      `INSERT INTO app.personal_memory_revisions
         (owner_id, kind, revision, content, origin, rationale, source_run_id)
       VALUES ($1, 'user', 900, 'x', 'agent', 'r', $2)`,
      [ownerId, foreignRun],
    );
    expect(fk.error).toBeDefined();
    // An agent-originated SOUL.md revision violates the CHECK.
    const ownRun = await createRun(ownerId, "succeeded");
    const soulAgent = await asOwner(
      ownerId,
      `INSERT INTO app.personal_memory_revisions
         (owner_id, kind, revision, content, origin, rationale, source_run_id)
       VALUES ($1, 'soul', 900, 'x', 'agent', 'r', $2)`,
      [ownerId, ownRun],
    );
    expect(soulAgent.error).toBeDefined();
    // A learner revision carrying a run reference violates the CHECK.
    const learnerRun = await asOwner(
      ownerId,
      `INSERT INTO app.personal_memory_revisions
         (owner_id, kind, revision, content, origin, rationale, source_run_id)
       VALUES ($1, 'user', 901, 'x', 'learner', 'r', $2)`,
      [ownerId, ownRun],
    );
    expect(learnerRun.error).toBeDefined();
  });

  it("denies runtime UPDATE and DELETE on committed revisions", async () => {
    const revision = Number((await get("/user")).body["revision"]);
    const update = await asOwner(
      ownerId,
      "UPDATE app.personal_memory_revisions SET content = 'hacked' WHERE owner_id = $1 AND kind = 'user' AND revision = $2",
      [ownerId, revision],
    );
    expect(update.error).toBeDefined();
    const del = await asOwner(
      ownerId,
      "DELETE FROM app.personal_memory_revisions WHERE owner_id = $1",
      [ownerId],
    );
    expect(del.error).toBeDefined();
    // The rows are intact.
    expect(await revisionCount(ownerId, "user")).toBeGreaterThan(0);
  });

  it("rejects mutations of a disabled owner", async () => {
    await superDb.query(
      `UPDATE public."user" SET banned = true WHERE id = $1`,
      [ownerId],
    );
    try {
      const res = await put("/user", learnerUpdate("While disabled.", 999));
      expect(res.status).toBe(403);
      expect(res.body["error"]).toBe("OWNER_DISABLED");
      await expect(
        updateLearnerProfileFromAgent(
          memoryRepo,
          principalOf(ownerId),
          agentUpdate(await createRun(), "x", 999),
        ),
      ).rejects.toMatchObject({ status: 403, code: "OWNER_DISABLED" });
    } finally {
      await superDb.query(
        `UPDATE public."user" SET banned = false WHERE id = $1`,
        [ownerId],
      );
    }
  });

  it("stores neither the Markdown body nor the rationale in the idempotency operation result", async () => {
    const contentMarker = `CONTENT-MARKER-${randomUUID()}`;
    const rationaleMarker = `RATIONALE-MARKER-${randomUUID()}`;
    const current = Number((await get("/user")).body["revision"]);
    const body = {
      ...learnerUpdate(`# ${contentMarker}`, current),
      rationale: `Because ${rationaleMarker}.`,
    };
    const res = await put("/user", body);
    expect(res.status).toBe(200);
    // The mutation response still carries the rationale, resolved from the
    // immutable revision — on a fresh apply and on replay alike.
    expect(res.body["rationale"]).toBe(`Because ${rationaleMarker}.`);
    const replay = await put("/user", body);
    expect(replay.status).toBe(200);
    expect(replay.body["replayed"]).toBe(true);
    expect(replay.body["rationale"]).toBe(`Because ${rationaleMarker}.`);
    const opRows = await asOwner(
      ownerId,
      `SELECT result::text AS t FROM app.graph_operations
       WHERE owner_id = $1 AND kind = 'memory.update'`,
      [ownerId],
    );
    expect(opRows.rows.length).toBeGreaterThan(0);
    for (const row of opRows.rows) {
      const text = String(row["t"]);
      expect(text).not.toContain(contentMarker);
      expect(text).not.toContain(rationaleMarker);
    }
    // Both personal texts live only in the versioned table.
    const row = await asOwner(
      ownerId,
      `SELECT content, rationale FROM app.personal_memory_revisions
       WHERE owner_id = $1 AND kind = 'user' ORDER BY revision DESC LIMIT 1`,
      [ownerId],
    );
    expect(String(row.rows[0]!["content"])).toContain(contentMarker);
    expect(String(row.rows[0]!["rationale"])).toContain(rationaleMarker);
    // The agent-originated result is equally free of personal text.
    const runId = await createRun();
    const agentContentMarker = `AGENT-CONTENT-${randomUUID()}`;
    const agentRationaleMarker = `AGENT-RATIONALE-${randomUUID()}`;
    const agentResult = await updateLearnerProfileFromAgent(
      memoryRepo,
      principalOf(ownerId),
      agentUpdate(
        runId,
        agentContentMarker,
        Number((await get("/user")).body["revision"]),
        {
          rationale: `Observed ${agentRationaleMarker}.`,
        },
      ),
    );
    expect(agentResult.rationale).toBe(`Observed ${agentRationaleMarker}.`);
    const agentOps = await asOwner(
      ownerId,
      `SELECT result::text AS t FROM app.graph_operations
       WHERE owner_id = $1 AND kind = 'memory.agent-update'`,
      [ownerId],
    );
    for (const row of agentOps.rows) {
      expect(String(row["t"])).not.toContain(agentContentMarker);
      expect(String(row["t"])).not.toContain(agentRationaleMarker);
    }
  });

  it("marks every personal-memory response Cache-Control: no-store", async () => {
    const paths = [
      "",
      "/user",
      "/soul",
      "/user/revisions",
      "/user/revisions/1",
    ];
    for (const path of paths) {
      const response = await memoryApp.request(`/api/memory${path}`, {
        headers: { origin: "http://localhost:3000" },
      });
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    const current = Number((await get("/user")).body["revision"]);
    const putResponse = await memoryApp.request("/api/memory/user", {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        origin: "http://localhost:3000",
      },
      body: JSON.stringify(learnerUpdate("cache header check", current)),
    });
    expect(putResponse.status).toBe(200);
    expect(putResponse.headers.get("cache-control")).toBe("no-store");
    // Error responses carry it too — including auth rejections, which
    // short-circuit in requireUser, and controlled 400/404s.
    const badKind = await memoryApp.request("/api/memory/profile");
    expect(badKind.status).toBe(400);
    expect(badKind.headers.get("cache-control")).toBe("no-store");
    const missing = await memoryApp.request("/api/memory/user/revisions/99999");
    expect(missing.status).toBe(404);
    expect(missing.headers.get("cache-control")).toBe("no-store");
    currentSession = null;
    try {
      const unauthenticated = await memoryApp.request("/api/memory/user");
      expect(unauthenticated.status).toBe(401);
      expect(unauthenticated.headers.get("cache-control")).toBe("no-store");
    } finally {
      currentSession = { id: ownerId, role: "learner" };
    }
  });

  it("pins and reconstructs full Unicode memory revisions across intervening edits", async () => {
    const principal = principalOf(ownerId);
    const db = memoryRepo.db;
    const repo = { db };
    const handlers = createAgentReadHandlers({
      principal,
      db,
      graph: repo,
      mastery: repo,
      memory: repo,
      documents: repo,
      ask: repo,
    });
    const read = async (input: unknown) => {
      const result = await handlers.getPersonalMemory(input);
      if (!result.ok) throw new Error(JSON.stringify(result));
      return result.data;
    };
    for (const [kind, pages] of [
      ["user", ["a".repeat(4_000), "漢".repeat(4_000), "𝛑🧪".repeat(2_000)]],
      ["soul", ["a漢𝛑🧪".repeat(1_000)]],
    ] as const) {
      const content = pages.join("");
      const current = await getPersonalMemoryDocument(repo, principal, kind);
      const { revision } = await updatePersonalMemoryDocument(
        repo,
        principal,
        kind,
        learnerUpdate(content, current.revision),
      );
      const first = await read({ mode: "current", kind });
      expect(first).toMatchObject({
        content: pages[0],
        revision,
        offset: 0,
        contentLength: pages.length * 4_000,
        nextOffset: pages.length === 1 ? null : 4_000,
      });
      const minimum = await read({
        mode: "revision",
        kind,
        revision,
        limit: 1,
      });
      expect(minimum).toMatchObject({
        content: "a",
        offset: 0,
        nextOffset: 1,
        revision,
      });
      await expect(
        handlers.getPersonalMemory({
          mode: "revision",
          kind,
          revision,
          limit: 4_001,
        }),
      ).resolves.toMatchObject({ ok: false, error: { code: "INVALID_INPUT" } });
      await updatePersonalMemoryDocument(
        repo,
        principal,
        kind,
        learnerUpdate("Intervening edit.", revision),
      );
      let page = first;
      let reconstructed = first.content;
      for (let index = 1; index < pages.length; index++) {
        page = await read({
          mode: "revision",
          kind,
          revision,
          offset: page.nextOffset,
          limit: 4_000,
        });
        expect(page).toMatchObject({
          content: pages[index],
          offset: index * 4_000,
          revision,
        });
        reconstructed += page.content;
      }
      expect(page.nextOffset).toBeNull();
      expect(reconstructed).toBe(content);
    }
  });

  it("keeps parallel workspace-read calls and cumulative result bytes bounded across control recreation", async () => {
    const runId = await createRun(ownerId, "running");
    const jobId = randomUUID();
    const binding = {
      version: 3,
      instructionsSha256: "a".repeat(64),
      workspaceReadSha256: workspaceReadCapabilitySha256,
      user: { revision: 0, defaultSha256: "b".repeat(64) },
      soul: { revision: 0, defaultSha256: "c".repeat(64) },
    };
    const updated = await asOwner(
      ownerId,
      `UPDATE app.agent_runs
       SET job_id = $1,
           deadline_at = now() + interval '1 minute',
           request = $2::jsonb
       WHERE id = $3`,
      [jobId, JSON.stringify({ personalContext: binding }), runId],
    );
    expect(updated.rows).toHaveLength(0);
    const identity = {
      db: memoryRepo.db,
      principal: principalOf(ownerId),
      runId,
      jobId,
      attempt: 0,
    };
    const control = createWorkspaceReadControl(identity);
    // Concurrent transactions can acquire the budget lock in any order.
    const accepted = (
      await Promise.all(
        Array.from({ length: 20 }, async (_, index) => {
          const taskId = `parallel-${index}`;
          return (await control.reserveCall(taskId, "list_domains"))
            ? taskId
            : null;
        }),
      )
    ).filter((taskId) => taskId !== null);
    expect(accepted).toHaveLength(16);
    const replayTask = accepted[0]!;
    const restartedControl = createWorkspaceReadControl(identity);
    expect(await restartedControl.reserveCall(replayTask, "list_domains")).toBe(
      true,
    );
    expect(
      await restartedControl.reserveCall("over-budget", "list_domains"),
    ).toBe(false);
    for (const taskId of accepted.slice(0, 4)) {
      expect(
        await restartedControl.recordResult(
          taskId,
          "list_domains",
          MAX_AGENT_READ_RESULT_BYTES,
        ),
      ).toBe(true);
    }
    expect(
      await restartedControl.recordResult(
        accepted[4]!,
        "list_domains",
        MAX_AGENT_READ_RESULT_BYTES,
      ),
    ).toBe(false);
    expect(
      await restartedControl.recordResult(
        replayTask,
        "list_domains",
        MAX_AGENT_READ_RESULT_BYTES,
      ),
    ).toBe(true);
    const staleAttempt = createWorkspaceReadControl({
      ...identity,
      attempt: 1,
    });
    expect(await staleAttempt.authorize()).toBe(false);
    const disabledRunId = await createRun(ownerId, "running");
    const disabledJobId = randomUUID();
    await asOwner(
      ownerId,
      `UPDATE app.agent_runs
       SET job_id = $1,
           deadline_at = now() + interval '1 minute',
           request = $2::jsonb
       WHERE id = $3`,
      [
        disabledJobId,
        JSON.stringify({ personalContext: binding }),
        disabledRunId,
      ],
    );
    const disabledIdentity = {
      ...identity,
      runId: disabledRunId,
      jobId: disabledJobId,
    };
    let disablementEvents = 0;
    const disablementControl = createWorkspaceReadControl({
      ...disabledIdentity,
      onInvalidated: () => {
        disablementEvents += 1;
      },
    });
    await superDb.query(
      `UPDATE public."user" SET banned = true WHERE id = $1`,
      [ownerId],
    );
    expect(await disablementControl.authorize()).toBe(false);
    await superDb.query(
      `UPDATE public."user" SET banned = false WHERE id = $1`,
      [ownerId],
    );
    expect(await disablementControl.authorize()).toBe(false);
    expect(
      await disablementControl.reserveCall("after-restoration", "list_domains"),
    ).toBe(false);
    expect(
      await disablementControl.recordResult("parallel-0", "list_domains", 0),
    ).toBe(false);
    expect(disablementEvents).toBe(1);
    const recoveredDisablementControl =
      createWorkspaceReadControl(disabledIdentity);
    expect(await recoveredDisablementControl.authorize()).toBe(false);
    const disabledRun = await asOwner(
      ownerId,
      `SELECT status, cancel_requested_at
       FROM app.agent_runs WHERE id = $1`,
      [disabledRunId],
    );
    expect(disabledRun.rows[0]).toMatchObject({
      status: "cancellation_requested",
    });
    expect(disabledRun.rows[0]?.["cancel_requested_at"]).not.toBeNull();
    expect(await restartedControl.authorize()).toBe(true);
    await asOwner(
      ownerId,
      `UPDATE app.agent_runs SET deadline_at = now() - interval '1 second' WHERE id = $1`,
      [runId],
    );
    expect(await restartedControl.authorize()).toBe(false);
    await asOwner(
      ownerId,
      `UPDATE app.agent_runs SET deadline_at = now() + interval '1 minute' WHERE id = $1`,
      [runId],
    );
    await asOwner(
      ownerId,
      `UPDATE app.agent_runs SET cancel_requested_at = now() WHERE id = $1`,
      [runId],
    );
    expect(await restartedControl.authorize()).toBe(false);
    let authorizationLossEvents = 0;
    const abortingControl = createWorkspaceReadControl({
      ...identity,
      onInvalidated: () => {
        authorizationLossEvents += 1;
      },
    });
    expect(await abortingControl.authorize()).toBe(false);
    expect(authorizationLossEvents).toBe(1);
    expect(
      await abortingControl.reserveCall("post-cancel", "list_domains"),
    ).toBe(false);
    expect(authorizationLossEvents).toBe(1);
    expect(
      await createWorkspaceReadControl({
        ...identity,
        jobId: randomUUID(),
      }).authorize(),
    ).toBe(false);
    const foreignControl = createWorkspaceReadControl({
      ...identity,
      principal: principalOf(otherOwnerId),
    });
    expect(await foreignControl.authorize()).toBe(false);
    expect(await foreignControl.reserveCall("foreign", "list_domains")).toBe(
      false,
    );
  });

  it("returns bounded input errors before any database query", async () => {
    let statements = 0;
    const db = drizzle(appPool, {
      schema: { ...domainSchema, ...authSchema },
      logger: {
        logQuery: () => {
          statements++;
        },
      },
    }) as AppDb;
    const rejectedDb = {
      transaction: async () => {
        throw new ApiError(
          400,
          "INVALID_INPUT",
          `SELECT private_internal_value ${"secret ".repeat(1_000)}`,
        );
      },
    } as unknown as AppDb;
    const rejectedRepo = { db: rejectedDb };
    const rejectedHandlers = createAgentReadHandlers({
      principal: principalOf(ownerId),
      db: rejectedDb,
      graph: rejectedRepo,
      mastery: rejectedRepo,
      memory: rejectedRepo,
      documents: rejectedRepo,
      ask: rejectedRepo,
    });
    const mapped = await rejectedHandlers.listDomains({});
    expect(mapped).toMatchObject({
      ok: false,
      error: { code: "INVALID_INPUT", message: "Invalid input." },
    });
    if (mapped.ok) throw new Error("expected bounded error");
    expect(Buffer.byteLength(mapped.error.message, "utf8")).toBeLessThanOrEqual(
      240,
    );
    expect(mapped.error.message).not.toMatch(/SELECT|secret|stack trace/i);
    const repo = { db };
    const handlers = createAgentReadHandlers({
      principal: principalOf(ownerId),
      db,
      graph: repo,
      mastery: repo,
      memory: repo,
      documents: repo,
      ask: repo,
    });
    const longKey = `unexpected_${"nested.".repeat(2_000)}`;
    const inputs = [
      { mode: "current", kind: "user", [longKey]: true },
      {
        mode: "current",
        kind: "user",
        ...Object.fromEntries(
          Array.from({ length: 1_000 }, (_, i) => [`unexpected_${i}`, i]),
        ),
      },
      {
        mode: "current",
        kind: "user",
        ["nested_".repeat(2_000)]: { deeper: true },
      },
      { mode: "invalid-variant", kind: "user" },
      null,
      false,
      12,
      "invalid",
      [],
    ];
    const operations = [
      ...inputs.map((input) => () => handlers.getPersonalMemory(input)),
      () =>
        handlers.getGraphNeighbors({
          kind: "domain_children",
          id: "malformed",
        }),
      () => handlers.listDomains({ after: "x".repeat(10_000) }),
    ];
    for (const operation of operations) {
      const result = await operation();
      expect(result).toMatchObject({
        ok: false,
        error: { code: "INVALID_INPUT" },
      });
      if (result.ok) throw new Error("invalid input was accepted");
      expect(
        Buffer.byteLength(result.error.message, "utf8"),
      ).toBeLessThanOrEqual(240);
      expect(result.error.message).not.toMatch(
        /SELECT|private_data|unexpected_|sensitive|stack trace/i,
      );
    }
    expect(statements).toBe(0);
    const malformedCursor = await handlers.listDomains({ after: "x" });
    expect(malformedCursor).toMatchObject({
      ok: false,
      error: { code: "INVALID_CURSOR", message: "Cursor is invalid." },
    });
  });

  it("applies agent graph page bounds before querying the canonical service", async () => {
    const db = memoryRepo.db;
    const repo = { db };
    const principal = principalOf(otherOwnerId);
    const handlers = createAgentReadHandlers({
      principal,
      db,
      graph: repo,
      mastery: repo,
      memory: repo,
      documents: repo,
      ask: repo,
    });
    const parent = (
      await createDomain(repo, principal, {
        name: "Bounds parent",
        idempotencyKey: randomUUID(),
      })
    ).domain;
    for (let index = 0; index < 52; index++) {
      await createDomain(repo, principal, {
        name: `Bounds child ${String(index).padStart(2, "0")}`,
        parentId: parent.id,
        idempotencyKey: randomUUID(),
      });
    }
    const pages = [
      {
        read: (query: { limit?: number; after?: string }) =>
          handlers.listDomains({ parentId: parent.id, ...query }),
        items: "domains" as const,
        size: 20,
        max: 50,
      },
      {
        read: (query: { limit?: number; after?: string }) =>
          handlers.searchGraph({ kind: "domain", q: "Bounds child", ...query }),
        items: "candidates" as const,
        size: 20,
        max: 50,
      },
      {
        read: (query: { limit?: number; after?: string }) =>
          handlers.getGraphNeighbors({
            kind: "domain_children",
            id: parent.id,
            ...query,
          }),
        items: "items" as const,
        size: 8,
        max: 8,
      },
    ];
    for (const { read, items, size, max } of pages) {
      const page = async (query: { limit?: number; after?: string }) => {
        const result = await read(query);
        if (!result.ok) throw new Error(JSON.stringify(result));
        return result.data as typeof result.data &
          Record<typeof items, unknown[]>;
      };
      expect((await page({}))[items]).toHaveLength(size);
      const minimum = await page({ limit: 1 });
      expect(minimum[items]).toHaveLength(1);
      expect((await page({ limit: max }))[items]).toHaveLength(max);
      expect(minimum.nextAfter).not.toBeNull();
      const next = await page({ limit: 1, after: minimum.nextAfter! });
      expect(next[items]).toHaveLength(1);
      expect(next[items]).not.toEqual(minimum[items]);
      await expect(read({ limit: max + 1 })).resolves.toMatchObject({
        ok: false,
        error: { code: "INVALID_INPUT" },
      });
    }
  });

  it("reads current and historical memory in bounded Unicode code-point pages without mutation", async () => {
    const current = await getPersonalMemoryDocument(
      memoryRepo,
      principalOf(ownerId),
      "user",
    );
    const content = "漢🧪".repeat(3_000);
    const mutation = await updatePersonalMemoryDocument(
      memoryRepo,
      principalOf(ownerId),
      "user",
      learnerUpdate(content, current.revision),
    );
    const db = createDb(appPool);
    const handlers = createAgentReadHandlers({
      principal: principalOf(ownerId),
      db,
      graph: { db },
      mastery: { db },
      memory: memoryRepo,
      documents: { db },
      ask: { db },
    });
    const revisionsBefore = await revisionCount(ownerId, "user");
    const operationsBefore = await operationCount(ownerId);
    const first = await handlers.getPersonalMemory({
      mode: "current",
      kind: "user",
      limit: 4_000,
    });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error("unreachable");
    expect(first.data.content).toBe(
      Array.from(content).slice(0, 4_000).join(""),
    );
    expect(first.data.contentLength).toBe(6_000);
    expect(first.data.nextOffset).toBe(4_000);
    expect(
      Buffer.byteLength(JSON.stringify(first.data), "utf8"),
    ).toBeLessThanOrEqual(MAX_AGENT_READ_RESULT_BYTES);

    const second = await handlers.getPersonalMemory({
      mode: "current",
      kind: "user",
      offset: first.data.nextOffset!,
      limit: 4_000,
    });
    expect(second.ok).toBe(true);
    if (!second.ok) throw new Error("unreachable");
    expect(first.data.content + second.data.content).toBe(content);
    expect(second.data.nextOffset).toBeNull();

    const historical = await handlers.getPersonalMemory({
      mode: "revision",
      kind: "user",
      revision: mutation.revision,
      offset: 4_000,
      limit: 4_000,
    });
    expect(historical.ok).toBe(true);
    if (!historical.ok) throw new Error("unreachable");
    expect(historical.data.mode).toBe("revision");
    expect(historical.data.content).toBe(second.data.content);
    expect(historical.data.revision).toBe(mutation.revision);

    expect(await revisionCount(ownerId, "user")).toBe(revisionsBefore);
    expect(await operationCount(ownerId)).toBe(operationsBefore);
  });

  it("executes a realistic Fourier learning discovery through the full read catalogue", async () => {
    const principal = principalOf(ownerId);
    let sqlStatements = 0;
    const db = drizzle(appPool, {
      schema: { ...domainSchema, ...authSchema },
      logger: { logQuery: () => (sqlStatements += 1) },
    }) as AppDb;
    const graph = { db };
    const mastery = { db };
    const mathematics = (
      await createDomain(graph, principal, {
        name: "Mathematics",
        idempotencyKey: randomUUID(),
      })
    ).domain;
    const optics = (
      await createDomain(graph, principal, {
        name: "Optics",
        idempotencyKey: randomUUID(),
      })
    ).domain;
    const concept = (
      await addConcept(graph, principal, {
        name: "Fourier analysis",
        definition:
          "Methods for representing functions as frequency components.",
        aliases: ["Fourier transform"],
        idempotencyKey: randomUUID(),
      })
    ).concept;
    const transform = (
      await addSkill(graph, principal, {
        capability: "Explain the Fourier transform",
        criterion:
          "Connect a function's frequency representation to its structure.",
        depth: "foundational",
        idempotencyKey: randomUUID(),
      })
    ).skill;
    const diffraction = (
      await addSkill(graph, principal, {
        capability: "Predict Fraunhofer diffraction",
        criterion:
          "Relate a far-field diffraction pattern to a Fourier transform.",
        depth: "intermediate",
        idempotencyKey: randomUUID(),
      })
    ).skill;
    await addRelation(graph, principal, {
      kind: "concept_skill",
      conceptId: concept.id,
      skillId: transform.id,
      idempotencyKey: randomUUID(),
    });
    await addRelation(graph, principal, {
      kind: "concept_skill",
      conceptId: concept.id,
      skillId: diffraction.id,
      idempotencyKey: randomUUID(),
    });
    await addRelation(graph, principal, {
      kind: "prerequisite",
      prerequisiteSkillId: transform.id,
      dependentSkillId: diffraction.id,
      idempotencyKey: randomUUID(),
    });
    for (const domain of [mathematics, optics]) {
      await addRelation(graph, principal, {
        kind: "domain_concept",
        domainId: domain.id,
        conceptId: concept.id,
        idempotencyKey: randomUUID(),
      });
    }

    await recordInferredEstimate(mastery, principal, {
      skillId: transform.id,
      estimate: "partial",
      rationale: "Prior learner work suggests partial command.",
      idempotencyKey: randomUUID(),
    });
    await recordInferredEstimate(mastery, principal, {
      skillId: diffraction.id,
      estimate: "partial",
      rationale: "Prior learner work suggests partial command.",
      idempotencyKey: randomUUID(),
    });

    const documentId = randomUUID();
    const revisionId = randomUUID();
    const blockId = randomUUID();
    const conversationId = randomUUID();
    const runId = randomUUID();
    const createdAt = new Date().toISOString();
    const ast = {
      version: 1,
      title: "Fourier optics and diffraction",
      summary: "A scientific introduction to Fourier optics.",
      blocks: [
        {
          type: "paragraph",
          id: blockId,
          text: "Fraunhofer diffraction is described by a Fourier transform.",
        },
      ],
    };
    await superDb.query(
      `INSERT INTO app.agent_runs
         (id, owner_id, run_type, status, idempotency_key, request, output,
          created_at, finished_at)
       VALUES ($1, $2, 'document_generation', 'succeeded', $3, $4::jsonb,
               $5::jsonb, $6::timestamptz, $6::timestamptz)`,
      [
        documentId,
        ownerId,
        randomUUID(),
        { runType: "document_generation", prompt: "Fourier optics" },
        { text: "Fourier optics and diffraction" },
        createdAt,
      ],
    );
    await superDb.query(
      `INSERT INTO app.documents (id, owner_id, draft_ast, created_at)
       VALUES ($1, $2, NULL, $3::timestamptz)`,
      [documentId, ownerId, createdAt],
    );
    await superDb.query(
      `INSERT INTO app.document_revisions (id, document_id, owner_id, ast, published_at)
       VALUES ($1, $2, $3, $4::jsonb, $5::timestamptz)`,
      [revisionId, documentId, ownerId, ast, createdAt],
    );
    await superDb.query(
      `INSERT INTO app.tutor_conversations
         (id, owner_id, document_id, revision_id, block_id, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $6::timestamptz)`,
      [conversationId, ownerId, documentId, revisionId, blockId, createdAt],
    );
    await superDb.query(
      `INSERT INTO app.agent_runs
         (id, owner_id, run_type, status, idempotency_key, request, output,
          created_at, finished_at)
       VALUES ($1, $2, 'contextual_ask', 'succeeded', $3, $4::jsonb,
               $5::jsonb, $6::timestamptz, $6::timestamptz)`,
      [
        runId,
        ownerId,
        randomUUID(),
        {
          runType: "contextual_ask",
          documentId,
          revisionId,
          blockId,
          conversationId,
          question: "Why does the far-field pattern use a Fourier transform?",
        },
        {
          text: "Because the far-field wave amplitude is the Fourier transform of the aperture field.",
        },
        createdAt,
      ],
    );
    await superDb.query(
      `INSERT INTO app.tutor_messages (conversation_id, owner_id, run_id, role, text, created_at)
       VALUES ($1, $2, $3, 'question', $4, $5::timestamptz),
              ($1, $2, $3, 'answer', $6, ($5::timestamptz + interval '1 second'))`,
      [
        conversationId,
        ownerId,
        runId,
        "Why does the far-field pattern use a Fourier transform?",
        createdAt,
        "Because the far-field wave amplitude is the Fourier transform of the aperture field.",
      ],
    );
    await recordDemonstratedObservation(mastery, principal, {
      skillId: transform.id,
      source: { kind: "tutor_question", runId },
      outcome: "correct",
      autonomy: "independent",
      rationale:
        "The learner independently connected the aperture field to its far-field transform.",
      idempotencyKey: randomUUID(),
    });

    const handlers = createAgentReadHandlers({
      principal,
      db,
      graph,
      mastery,
      memory: { db },
      documents: { db },
      ask: { db },
    });
    const state = async () => {
      const result = await superDb.query(
        `SELECT
           (SELECT count(*) FROM app.graph_domains WHERE owner_id = $1) AS domains,
           (SELECT count(*) FROM app.graph_concepts WHERE owner_id = $1) AS concepts,
           (SELECT count(*) FROM app.graph_skills WHERE owner_id = $1) AS skills,
           (SELECT
              (SELECT count(*) FROM app.graph_domain_concepts WHERE owner_id = $1) +
              (SELECT count(*) FROM app.graph_concept_skills WHERE owner_id = $1) +
              (SELECT count(*) FROM app.graph_skill_prerequisites WHERE owner_id = $1) +
              (SELECT count(*) FROM app.graph_concept_associations WHERE owner_id = $1)
            ) AS relations,
           (SELECT count(*) FROM app.graph_operations WHERE owner_id = $1) AS graph_operations,
           (SELECT count(*) FROM app.skill_observations WHERE owner_id = $1) AS observations,
           (SELECT count(*) FROM app.skill_mastery WHERE owner_id = $1) AS mastery,
           (SELECT count(*) FROM app.personal_memory_revisions WHERE owner_id = $1) AS memory,
           (SELECT count(*) FROM app.document_revisions WHERE owner_id = $1) AS documents,
           (SELECT count(*) FROM app.agent_runs WHERE owner_id = $1) AS runs,
           (SELECT count(*) FROM app.tutor_conversations WHERE owner_id = $1) AS conversations,
           (SELECT count(*) FROM app.tutor_messages WHERE owner_id = $1) AS messages`,
        [ownerId],
      );
      return result.rows[0];
    };
    const nativeRunId = randomUUID();
    const nativeJobId = randomUUID();
    await superDb.query(
      `INSERT INTO app.agent_runs
         (id, owner_id, run_type, status, idempotency_key, request, job_id,
          attempt, deadline_at)
       VALUES ($1, $2, 'contextual_ask', 'running', $3, $4::jsonb, $5, 0,
               now() + interval '1 minute')`,
      [
        nativeRunId,
        ownerId,
        randomUUID(),
        {
          runType: "contextual_ask",
          personalContext: {
            version: 3,
            instructionsSha256: "a".repeat(64),
            workspaceReadSha256: workspaceReadCapabilitySha256,
            user: { revision: 0, defaultSha256: "b".repeat(64) },
            soul: { revision: 0, defaultSha256: "c".repeat(64) },
          },
        },
        nativeJobId,
      ],
    );
    const documentRunId = randomUUID();
    const documentJobId = randomUUID();
    const documentSkill = await readTaskSkill("document_generation");
    const documentInstructionsSha256 = instructionContractSha256(documentSkill);
    const memorySnapshot = await getPersonalMemorySnapshot({ db }, principal);
    const memoryRef = (
      document: { revision: number },
      kind: "user" | "soul",
    ) =>
      document.revision > 0
        ? { revision: document.revision }
        : {
            revision: 0 as const,
            defaultSha256: createHash("sha256")
              .update(kind === "user" ? "" : DEFAULT_SOUL_CONTENT, "utf8")
              .digest("hex"),
          };
    await superDb.query(
      `INSERT INTO app.agent_runs
         (id, owner_id, run_type, status, idempotency_key, request, job_id,
          attempt, deadline_at)
       VALUES ($1, $2, 'document_generation', 'running', $3, $4::jsonb, $5, 0,
               now() + interval '1 minute')`,
      [
        documentRunId,
        ownerId,
        randomUUID(),
        {
          runType: "document_generation",
          prompt: "Draft one Fourier optics explanation.",
          personalContext: {
            version: 3,
            instructionsSha256: documentInstructionsSha256,
            workspaceReadSha256: workspaceReadCapabilitySha256,
            user: memoryRef(memorySnapshot.user, "user"),
            soul: memoryRef(memorySnapshot.soul, "soul"),
          },
        },
        documentJobId,
      ],
    );
    const before = await state();
    const measurements: Array<{
      operation: string;
      statements: number;
      bytes: number;
      milliseconds: number;
    }> = [];
    const measureRead = async <T>(
      operation: string,
      action: () => Promise<T>,
      collect: boolean,
    ): Promise<T> => {
      const statementsBefore = sqlStatements;
      const started = performance.now();
      const result = await action();
      if (collect) {
        measurements.push({
          operation,
          statements: sqlStatements - statementsBefore,
          bytes: Buffer.byteLength(JSON.stringify(result), "utf8"),
          milliseconds: Number((performance.now() - started).toFixed(2)),
        });
      }
      return result;
    };

    const discover = async (collect: boolean) => {
      const domains = await measureRead(
        "list_domains",
        () => handlers.listDomains({ limit: 20 }),
        collect,
      );
      expect(domains.ok).toBe(true);
      if (!domains.ok) throw new Error("unreachable");
      expect(domains.data.domains.map((row) => row.name).sort()).toEqual([
        "Mathematics",
        "Optics",
      ]);

      const search = await measureRead(
        "search_graph",
        () =>
          handlers.searchGraph({
            kind: "concept",
            q: "Fourier transform",
          }),
        collect,
      );
      expect(search.ok).toBe(true);
      if (!search.ok) throw new Error("unreachable");
      expect(search.data.candidates[0]).toMatchObject({
        kind: "concept",
        concept: { id: concept.id },
      });
      const conceptRead = await measureRead(
        "get_graph_entity_concept",
        () =>
          handlers.getGraphEntity({
            kind: "concept",
            id: concept.id,
          }),
        collect,
      );
      if (!conceptRead.ok || conceptRead.data.kind !== "concept") {
        throw new Error("concept read failed");
      }
      expect(conceptRead.data.detail.skills.map((row) => row.id)).toContain(
        transform.id,
      );
      const skillRead = await measureRead(
        "get_graph_entity_skill",
        () =>
          handlers.getGraphEntity({
            kind: "skill",
            id: transform.id,
          }),
        collect,
      );
      if (!skillRead.ok || skillRead.data.kind !== "skill") {
        throw new Error("skill read failed");
      }
      expect(
        skillRead.data.detail.dependents.map((row) => row.skillId),
      ).toContain(diffraction.id);
      const neighbors = await measureRead(
        "get_graph_neighbors",
        () =>
          handlers.getGraphNeighbors({
            kind: "concept_domains",
            id: concept.id,
            limit: 8,
          }),
        collect,
      );
      if (!neighbors.ok || neighbors.data.kind !== "concept_domains") {
        throw new Error("concept-domain read failed");
      }
      expect(neighbors.data.items.map((row) => row.name).sort()).toEqual([
        "Mathematics",
        "Optics",
      ]);

      const estimates = await measureRead(
        "get_mastery",
        () =>
          handlers.getMastery({
            skillIds: [transform.id, diffraction.id],
          }),
        collect,
      );
      expect(estimates.ok).toBe(true);
      if (!estimates.ok) throw new Error("unreachable");
      expect(
        Object.fromEntries(
          estimates.data.entries.map(({ mastery: estimate }) => [
            estimate.skillId,
            [estimate.state, estimate.provenance],
          ]),
        ),
      ).toEqual({
        [transform.id]: ["acquired", "demonstrated"],
        [diffraction.id]: ["partial", "inferred"],
      });
      const evidence = await measureRead(
        "list_evidence",
        () =>
          handlers.listEvidence({
            skillId: transform.id,
            limit: 25,
          }),
        collect,
      );
      expect(evidence.ok).toBe(true);
      if (!evidence.ok) throw new Error("unreachable");
      expect(evidence.data.observations).toHaveLength(2);

      const userMemory = await measureRead(
        "get_personal_memory",
        () =>
          handlers.getPersonalMemory({
            mode: "current",
            kind: "user",
          }),
        collect,
      );
      const soulMemory = await measureRead(
        "get_personal_memory",
        () =>
          handlers.getPersonalMemory({
            mode: "current",
            kind: "soul",
          }),
        collect,
      );
      expect(userMemory.ok).toBe(true);
      expect(soulMemory.ok).toBe(true);
      const memoryHistory = await measureRead(
        "list_memory_revisions",
        () => handlers.listMemoryRevisions({ kind: "user" }),
        collect,
      );
      expect(memoryHistory.ok).toBe(true);

      const library = await measureRead(
        "search_library",
        () => handlers.searchLibrary({ q: "Fourier optics" }),
        collect,
      );
      expect(library.ok).toBe(true);
      if (!library.ok) throw new Error("unreachable");
      expect(library.data.items[0]?.id).toBe(documentId);
      const document = await measureRead(
        "read_document",
        () =>
          handlers.readDocument({
            mode: "block",
            documentId,
            revisionId,
            blockId,
          }),
        collect,
      );
      expect(document.ok).toBe(true);
      if (!document.ok) throw new Error("unreachable");
      expect(document.data.kind).toBe("block");

      const conversations = await measureRead(
        "list_conversations",
        () => handlers.listConversations({ limit: 20 }),
        collect,
      );
      expect(conversations.ok).toBe(true);
      if (!conversations.ok) throw new Error("unreachable");
      expect(conversations.data.conversations.map((row) => row.id)).toContain(
        conversationId,
      );
      const conversation = await measureRead(
        "read_conversation",
        () => handlers.readConversation({ conversationId, limit: 20 }),
        collect,
      );
      expect(conversation.ok).toBe(true);
      if (!conversation.ok) throw new Error("unreachable");
      expect(conversation.data.messages.map((row) => row.role)).toEqual([
        "question",
        "answer",
      ]);
    };

    await discover(true);
    await discover(false);

    const nativeDirectory = await mkdtemp(join(tmpdir(), "lemma-d2b-pg-pi-"));
    const nativeDatabase = join(nativeDirectory, "fourier.sqlite");
    const toolArguments: Record<string, unknown> = {
      list_domains: {},
      search_graph: { kind: "concept", q: "Fourier transform" },
      get_graph_entity: { kind: "concept", id: concept.id },
      get_graph_neighbors: {
        kind: "concept_domains",
        id: concept.id,
        limit: 8,
      },
      get_mastery: { skillIds: [transform.id, diffraction.id] },
      list_evidence: { skillId: transform.id, limit: 25 },
      get_personal_memory: { mode: "current", kind: "user" },
      list_memory_revisions: { kind: "user" },
      search_library: { q: "Fourier optics" },
      read_document: {
        mode: "block",
        documentId,
        revisionId,
        blockId,
      },
      list_conversations: { limit: 20 },
      read_conversation: { conversationId, limit: 20 },
    };
    const nativeRequests: {
      tools?: { function: { name: string; parameters: object } }[];
      messages: { role: string; content?: unknown }[];
    }[] = [];
    const nativeProvider = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      nativeRequests.push(JSON.parse(body) as (typeof nativeRequests)[number]);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (delta: object, finish: string | null, usage?: object) => {
        res.write(
          `data: ${JSON.stringify({
            id: "fourier-native",
            object: "chat.completion.chunk",
            model: "fourier-native-model",
            choices: [{ index: 0, delta, finish_reason: finish }],
            ...(usage === undefined ? {} : { usage }),
          })}\n\n`,
        );
      };
      if (nativeRequests.length === 1) {
        chunk(
          {
            tool_calls: agentReadOperationNames.map((name, index) => ({
              id: `fourier-${index}`,
              index,
              type: "function",
              function: {
                name,
                arguments: JSON.stringify(toolArguments[name]) ?? "{}",
              },
            })),
          },
          null,
        );
        chunk({}, "tool_calls", {
          prompt_tokens: 300,
          completion_tokens: 40,
          total_tokens: 340,
        });
      } else if (nativeRequests.length === 2) {
        chunk(
          { content: "Mathematics and Optics share this Fourier concept." },
          null,
        );
        chunk({}, "stop", {
          prompt_tokens: 900,
          completion_tokens: 30,
          total_tokens: 930,
        });
      } else if (nativeRequests.length === 3) {
        chunk(
          {
            tool_calls: [
              {
                id: "document-list-domains",
                index: 0,
                type: "function",
                function: {
                  name: "list_domains",
                  arguments: "{}",
                },
              },
            ],
          },
          null,
        );
        chunk({}, "tool_calls", {
          prompt_tokens: 200,
          completion_tokens: 15,
          total_tokens: 215,
        });
      } else if (nativeRequests.length === 5) {
        chunk({ content: "Existing D1 conversation answer." }, null);
        chunk({}, "stop", {
          prompt_tokens: 400,
          completion_tokens: 20,
          total_tokens: 420,
        });
      } else if (
        nativeRequests.length === 6 ||
        nativeRequests.length === 8 ||
        nativeRequests.length === 10
      ) {
        chunk(
          {
            tool_calls: [
              {
                id: `read-${nativeRequests.length}`,
                index: 0,
                type: "function",
                function: {
                  name: "list_domains",
                  arguments: "{}",
                },
              },
            ],
          },
          null,
        );
        chunk({}, "tool_calls", {
          prompt_tokens: 300,
          completion_tokens: 15,
          total_tokens: 315,
        });
      } else if (
        nativeRequests.length === 7 ||
        nativeRequests.length === 9 ||
        nativeRequests.length === 11
      ) {
        const content =
          nativeRequests.length === 7
            ? "First tool-informed tutor answer."
            : nativeRequests.length === 9
              ? "Multimodal Fourier follow-up answer."
              : "Standalone Ask read the Fourier workspace.";
        chunk({ content }, null);
        chunk({}, "stop", {
          prompt_tokens: 700,
          completion_tokens: 25,
          total_tokens: 725,
        });
      } else {
        chunk(
          {
            content: JSON.stringify({
              version: 1,
              title: "Fourier optics draft",
              summary: "A single draft about Fourier optics.",
              blocks: [
                {
                  type: "paragraph",
                  text: "The far-field diffraction amplitude is a Fourier transform.",
                },
              ],
            }),
          },
          null,
        );
        chunk({}, "stop", {
          prompt_tokens: 600,
          completion_tokens: 45,
          total_tokens: 645,
        });
      }
      res.end("data: [DONE]" + String.fromCharCode(10, 10));
    });
    nativeProvider.listen(0, "127.0.0.1");
    await once(nativeProvider, "listening");
    const address = nativeProvider.address() as AddressInfo;
    const { models, model } = diagnosticModel({
      protocol: "openai_compatible",
      providerName: "fake-fourier",
      modelId: "fourier-native-model",
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      allowPrivateNetwork: true,
      apiKey: null,
      timeoutMs: 5_000,
      maxOutputTokens: 256,
      vision: true,
    });
    const control = createWorkspaceReadControl({
      db,
      principal,
      runId: nativeRunId,
      jobId: nativeJobId,
      attempt: 0,
    });
    const extension = createWorkspaceReadExtension({ handlers, control });
    const registry = createRegistry();
    registry.install(extension);
    const storage = await openNodeSqliteStorage(nativeDatabase);
    const harness = await Harness.open(
      storage,
      {
        models,
        registry,
        settings: {
          afterFailedRun: "withdraw",
          toolExecution: "parallel",
        },
      },
      BACKGROUND_CONTEXT,
    );
    let harnessClosed = false;
    const nativeStarted = performance.now();
    try {
      const root = await harness.root(BACKGROUND_CONTEXT, {
        agent: {
          model: { provider: model.provider, modelId: model.id },
          extensions: [extension],
          maxTurns: 9,
        },
      });
      const settled = await root
        .submit(
          {
            type: "input",
            requestId: nativeRunId,
            content: "Explore my Fourier learning workspace.",
          },
          BACKGROUND_CONTEXT,
        )
        .then((submission) => submission.wait(BACKGROUND_CONTEXT));
      expect(settled).toMatchObject({ status: "done", type: "input" });
      expect(
        nativeRequests[0]?.tools?.map(({ function: tool }) => tool.name),
      ).toEqual(agentReadOperationNames);
      const nativeResults = nativeRequests[1]?.messages.filter(
        ({ role }) => role === "tool",
      );
      expect(nativeResults).toHaveLength(12);
      const decoded = nativeResults?.map(
        ({ content }) =>
          JSON.parse(String(content)) as { ok: boolean; data?: unknown },
      );
      expect(decoded?.every((result) => result.ok)).toBe(true);
      const nativeData = JSON.stringify(decoded);
      expect(nativeData).toContain("Mathematics");
      expect(nativeData).toContain("Optics");
      expect(nativeData).toContain('"state":"acquired"');
      expect(nativeData).toContain('"provenance":"demonstrated"');
      expect(nativeData).toContain("Fourier optics and diffraction");
      expect(nativeData).toContain(
        "Because the far-field wave amplitude is the Fourier transform",
      );
      const usage = await harness.usage(BACKGROUND_CONTEXT);
      const sqliteBytes = await Promise.all(
        [nativeDatabase, `${nativeDatabase}-wal`, `${nativeDatabase}-shm`].map(
          async (path) => (await stat(path).catch(() => null))?.size ?? 0,
        ),
      ).then((sizes) => sizes.reduce((sum, size) => sum + size, 0));
      console.log(
        "[d2-b-native-fourier]",
        JSON.stringify({
          elapsedMs: Number((performance.now() - nativeStarted).toFixed(2)),
          schemaBytes: Buffer.byteLength(
            JSON.stringify(nativeRequests[0]?.tools ?? []),
            "utf8",
          ),
          requestContextBytes: Buffer.byteLength(
            JSON.stringify(nativeRequests[1]?.messages ?? []),
            "utf8",
          ),
          toolResultBytes: nativeResults?.reduce(
            (sum, { content }) =>
              sum + Buffer.byteLength(String(content), "utf8"),
            0,
          ),
          sqliteBytes,
          usage,
        }),
      );
      const statementsBeforeReplay = sqlStatements;
      await harness.close(BACKGROUND_CONTEXT);
      harnessClosed = true;
      const reopenedStorage = await openNodeSqliteStorage(nativeDatabase);
      const reopenedHarness = await Harness.open(
        reopenedStorage,
        {
          models,
          registry,
          settings: {
            afterFailedRun: "withdraw",
            toolExecution: "parallel",
          },
        },
        BACKGROUND_CONTEXT,
      );
      try {
        const reopenedRoot = await reopenedHarness.root(BACKGROUND_CONTEXT, {
          agent: {
            model: { provider: model.provider, modelId: model.id },
            extensions: [extension],
            maxTurns: 9,
          },
        });
        expect(reopenedRoot.id).toBe(root.id);
        const prior = await reopenedStorage.submissionByRequest(
          reopenedRoot.id,
          nativeRunId,
          BACKGROUND_CONTEXT,
        );
        expect(prior).toMatchObject({ status: "done", type: "input" });
        if (prior?.type !== "input" || prior.status !== "done") {
          throw new Error("The native answer was not durable.");
        }
        const replay = await reopenedHarness.submission(
          prior.id,
          BACKGROUND_CONTEXT,
        );
        expect(await replay?.wait(BACKGROUND_CONTEXT)).toEqual(settled);
        expect(nativeRequests).toHaveLength(2);
        expect(sqlStatements).toBe(statementsBeforeReplay);
      } finally {
        await reopenedHarness.close(BACKGROUND_CONTEXT);
      }

      const documentDirectory = await mkdtemp(
        join(tmpdir(), "lemma-d2b-document-pi-"),
      );
      try {
        const documentControl = createWorkspaceReadControl({
          db,
          principal,
          runId: documentRunId,
          jobId: documentJobId,
          attempt: 0,
        });
        const draft = await runDurableDocument(
          {
            protocol: "openai_compatible",
            providerName: "fake-fourier",
            modelId: "fourier-native-model",
            baseUrl: `http://127.0.0.1:${address.port}/v1`,
            allowPrivateNetwork: true,
            apiKey: null,
            timeoutMs: 5_000,
            maxOutputTokens: 256,
            vision: false,
          },
          documentRunId,
          join(documentDirectory, "document.sqlite"),
          "Draft one Fourier optics explanation.",
          new AbortController().signal,
          {
            user: memorySnapshot.user.content,
            soul: memorySnapshot.soul.content,
            instructionsSha256: documentInstructionsSha256,
            workspaceReadSha256: workspaceReadCapabilitySha256,
            workspaceRead: { handlers, control: documentControl },
          },
        );
        expect(draft.document).toMatchObject({
          title: "Fourier optics draft",
          blocks: [
            {
              type: "paragraph",
              text: "The far-field diffraction amplitude is a Fourier transform.",
            },
          ],
        });
        expect(draft.document.blocks).toHaveLength(1);
        expect(
          nativeRequests[2]?.tools?.map(({ function: tool }) => tool.name),
        ).toContain("list_domains");
        expect(
          nativeRequests[3]?.messages.filter(({ role }) => role === "tool"),
        ).toHaveLength(1);
        expect(await state()).toEqual(before);
      } finally {
        await rm(documentDirectory, { recursive: true, force: true });
      }

      const tutorConversationId = randomUUID();
      const firstTutorRunId = randomUUID();
      const firstTutorJobId = randomUUID();
      const secondTutorRunId = randomUUID();
      const secondTutorJobId = randomUUID();
      const thirdTutorRunId = randomUUID();
      const thirdTutorJobId = randomUUID();
      const askSkill = await readTaskSkill("contextual_ask");
      const askInstructionsSha256 = instructionContractSha256(askSkill);
      await superDb.query(
        `INSERT INTO app.tutor_conversations
           (id, owner_id, document_id, revision_id, block_id, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, now(), now())`,
        [tutorConversationId, ownerId, documentId, revisionId, blockId],
      );
      for (const [runId, jobId, question, workspaceRead] of [
        [
          firstTutorRunId,
          firstTutorJobId,
          "Why is the transform useful?",
          false,
        ],
        [
          secondTutorRunId,
          secondTutorJobId,
          "What changes in the far field?",
          true,
        ],
        [
          thirdTutorRunId,
          thirdTutorJobId,
          "What does this diffraction image show?",
          true,
        ],
      ] as const) {
        await superDb.query(
          `INSERT INTO app.agent_runs
             (id, owner_id, run_type, status, idempotency_key, request, job_id,
              attempt, deadline_at)
           VALUES ($1, $2, 'contextual_ask', 'running', $3, $4::jsonb, $5, 0,
                   now() + interval '1 minute')`,
          [
            runId,
            ownerId,
            randomUUID(),
            {
              runType: "contextual_ask",
              conversationId: tutorConversationId,
              documentId,
              revisionId,
              blockId,
              question,
              personalContext: {
                version: workspaceRead ? 3 : 2,
                instructionsSha256: askInstructionsSha256,
                ...(workspaceRead
                  ? { workspaceReadSha256: workspaceReadCapabilitySha256 }
                  : {}),
                user: memoryRef(memorySnapshot.user, "user"),
                soul: memoryRef(memorySnapshot.soul, "soul"),
              },
            },
            jobId,
          ],
        );
      }
      const conversationDatabase = join(
        nativeDirectory,
        `${tutorConversationId}.sqlite`,
      );
      const tutorD1Personal = {
        user: memorySnapshot.user.content,
        soul: memorySnapshot.soul.content,
        instructionsSha256: askInstructionsSha256,
      };
      const tutorPersonal = {
        ...tutorD1Personal,
        workspaceReadSha256: workspaceReadCapabilitySha256,
      };
      const tutorRoute = {
        protocol: "openai_compatible" as const,
        providerName: "fake-fourier",
        modelId: "fourier-native-model",
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        allowPrivateNetwork: true,
        apiKey: null,
        timeoutMs: 5_000,
        maxOutputTokens: 256,
        vision: true,
      };
      const tutorBlock = {
        type: "paragraph" as const,
        id: blockId,
        text: "Fraunhofer diffraction is described by a Fourier transform.",
      };
      const firstTutorOutcome = await runDurableConversationTurn(
        tutorRoute,
        firstTutorRunId,
        conversationDatabase,
        {
          question: "Why is the transform useful?",
          documentTitle: "Fourier optics and diffraction",
          block: tutorBlock,
          committedAnswers: [],
        },
        new AbortController().signal,
        tutorD1Personal,
      );
      expect(firstTutorOutcome.text).toBe("Existing D1 conversation answer.");
      expect(nativeRequests[4]?.tools).toBeUndefined();
      await superDb.query(
        `UPDATE app.agent_runs SET status = 'succeeded' WHERE id = $1`,
        [firstTutorRunId],
      );
      await superDb.query(
        `INSERT INTO app.tutor_messages
           (conversation_id, owner_id, run_id, role, text, created_at)
         VALUES ($1, $2, $3, 'question', $4, now()),
                ($1, $2, $3, 'answer', $5, now() + interval '1 second')`,
        [
          tutorConversationId,
          ownerId,
          firstTutorRunId,
          "Why is the transform useful?",
          firstTutorOutcome.text,
        ],
      );
      const secondTutorControl = createWorkspaceReadControl({
        db,
        principal,
        runId: secondTutorRunId,
        jobId: secondTutorJobId,
        attempt: 0,
      });
      const firstToolTutorOutcome = await runDurableConversationTurn(
        tutorRoute,
        secondTutorRunId,
        conversationDatabase,
        {
          question: "What changes in the far field?",
          documentTitle: "Fourier optics and diffraction",
          block: tutorBlock,
          committedAnswers: [
            { runId: firstTutorRunId, text: firstTutorOutcome.text },
          ],
        },
        new AbortController().signal,
        {
          ...tutorPersonal,
          workspaceRead: { handlers, control: secondTutorControl },
        },
      );
      expect(firstToolTutorOutcome.text).toBe(
        "First tool-informed tutor answer.",
      );
      expect(
        nativeRequests[5]?.tools?.map(({ function: tool }) => tool.name),
      ).toContain("list_domains");
      expect(
        nativeRequests[6]?.messages.filter(({ role }) => role === "tool"),
      ).toHaveLength(1);
      expect(firstToolTutorOutcome.inputTokens).toBe(1_000);
      expect(firstToolTutorOutcome.outputTokens).toBe(40);
      expect(firstToolTutorOutcome.costUsd).toBeNull();
      const replayedTutorOutcome = await runDurableConversationTurn(
        tutorRoute,
        secondTutorRunId,
        conversationDatabase,
        {
          question: "What changes in the far field?",
          documentTitle: "Fourier optics and diffraction",
          block: tutorBlock,
          committedAnswers: [
            { runId: firstTutorRunId, text: firstTutorOutcome.text },
          ],
        },
        new AbortController().signal,
        {
          ...tutorPersonal,
          workspaceRead: { handlers, control: secondTutorControl },
        },
      );
      expect(replayedTutorOutcome).toEqual(firstToolTutorOutcome);
      expect(nativeRequests).toHaveLength(7);
      await superDb.query(
        `UPDATE app.agent_runs SET status = 'succeeded' WHERE id = $1`,
        [secondTutorRunId],
      );
      await superDb.query(
        `INSERT INTO app.tutor_messages
           (conversation_id, owner_id, run_id, role, text, created_at)
         VALUES ($1, $2, $3, 'question', $4, now()),
                ($1, $2, $3, 'answer', $5, now() + interval '1 second')`,
        [
          tutorConversationId,
          ownerId,
          secondTutorRunId,
          "What changes in the far field?",
          firstToolTutorOutcome.text,
        ],
      );
      const lineage = (
        committedAnswers: {
          runId: string;
          text: string;
        }[],
      ) =>
        runDurableConversationTurn(
          tutorRoute,
          randomUUID(),
          conversationDatabase,
          {
            question: "Why is the transform useful?",
            documentTitle: "Fourier optics and diffraction",
            block: tutorBlock,
            committedAnswers,
          },
          new AbortController().signal,
          {
            ...tutorPersonal,
            workspaceRead: { handlers, control: secondTutorControl },
          },
        );
      await expect(
        lineage([
          { runId: firstTutorRunId, text: firstTutorOutcome.text },
          {
            runId: secondTutorRunId,
            text: "Mismatched expected answer.",
          },
        ]),
      ).rejects.toMatchObject({ code: "SESSION_INCONSISTENT" });
      await expect(
        lineage([
          { runId: firstTutorRunId, text: firstTutorOutcome.text },
          {
            runId: randomUUID(),
            text: "No native submission exists.",
          },
        ]),
      ).rejects.toMatchObject({ code: "SESSION_INCONSISTENT" });
      await expect(
        lineage([{ runId: firstTutorRunId, text: firstTutorOutcome.text }]),
      ).rejects.toMatchObject({ code: "SESSION_INCONSISTENT" });
      expect(nativeRequests).toHaveLength(7);
      const publishedMessages = await superDb.query(
        `SELECT count(*)::int AS n
         FROM app.tutor_messages
         WHERE conversation_id = $1`,
        [tutorConversationId],
      );
      expect(Number(publishedMessages.rows[0]?.["n"] ?? 0)).toBe(4);
      const firstToolTurnState = await state();
      const thirdTutorControl = createWorkspaceReadControl({
        db,
        principal,
        runId: thirdTutorRunId,
        jobId: thirdTutorJobId,
        attempt: 0,
      });
      const multimodalTutorOutcome = await runDurableConversationTurn(
        tutorRoute,
        thirdTutorRunId,
        conversationDatabase,
        {
          question: "What does this diffraction image show?",
          documentTitle: "Fourier optics and diffraction",
          block: tutorBlock,
          image: {
            dataBase64:
              "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/GcQAAAAASUVORK5CYII=",
            mimeType: "image/png",
          },
          committedAnswers: [
            { runId: firstTutorRunId, text: firstTutorOutcome.text },
            {
              runId: secondTutorRunId,
              text: firstToolTutorOutcome.text,
            },
          ],
        },
        new AbortController().signal,
        {
          ...tutorPersonal,
          workspaceRead: { handlers, control: thirdTutorControl },
        },
      );
      expect(multimodalTutorOutcome.text).toBe(
        "Multimodal Fourier follow-up answer.",
      );
      expect(nativeRequests).toHaveLength(9);
      expect(
        nativeRequests[8]?.messages.filter(({ role }) => role === "tool"),
      ).toHaveLength(2);
      expect(JSON.stringify(nativeRequests[7]?.messages)).toContain(
        "data:image/png;base64,",
      );
      expect(await state()).toEqual(firstToolTurnState);

      const standaloneAskRunId = randomUUID();
      const standaloneAskJobId = randomUUID();
      await superDb.query(
        `INSERT INTO app.agent_runs
           (id, owner_id, run_type, status, idempotency_key, request, job_id,
            attempt, deadline_at)
         VALUES ($1, $2, 'contextual_ask', 'running', $3, $4::jsonb, $5, 0,
                 now() + interval '1 minute')`,
        [
          standaloneAskRunId,
          ownerId,
          randomUUID(),
          {
            runType: "contextual_ask",
            documentId,
            revisionId,
            blockId,
            question: "What does Fourier optics predict?",
            personalContext: {
              version: 3,
              instructionsSha256: askInstructionsSha256,
              workspaceReadSha256: workspaceReadCapabilitySha256,
              user: memoryRef(memorySnapshot.user, "user"),
              soul: memoryRef(memorySnapshot.soul, "soul"),
            },
          },
          standaloneAskJobId,
        ],
      );
      const standaloneControl = createWorkspaceReadControl({
        db,
        principal,
        runId: standaloneAskRunId,
        jobId: standaloneAskJobId,
        attempt: 0,
      });
      const standaloneOutcome = await runDurableAsk(
        {
          protocol: "openai_compatible",
          providerName: "fake-fourier",
          modelId: "fourier-native-model",
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
          allowPrivateNetwork: true,
          apiKey: null,
          timeoutMs: 5_000,
          maxOutputTokens: 256,
          vision: true,
        },
        standaloneAskRunId,
        join(nativeDirectory, `${standaloneAskRunId}.sqlite`),
        {
          question: "What does Fourier optics predict?",
          documentTitle: "Fourier optics and diffraction",
          block: tutorBlock,
        },
        new AbortController().signal,
        {
          ...tutorPersonal,
          workspaceRead: { handlers, control: standaloneControl },
        },
      );
      expect(standaloneOutcome.text).toBe(
        "Standalone Ask read the Fourier workspace.",
      );
      expect(nativeRequests).toHaveLength(11);
      expect(
        nativeRequests[10]?.messages.filter(({ role }) => role === "tool"),
      ).toHaveLength(1);
      const stateAfterPersonalizedReads = await state();
      expect({
        domains: stateAfterPersonalizedReads?.["domains"],
        concepts: stateAfterPersonalizedReads?.["concepts"],
        skills: stateAfterPersonalizedReads?.["skills"],
        relations: stateAfterPersonalizedReads?.["relations"],
        graph_operations: stateAfterPersonalizedReads?.["graph_operations"],
        observations: stateAfterPersonalizedReads?.["observations"],
        mastery: stateAfterPersonalizedReads?.["mastery"],
        memory: stateAfterPersonalizedReads?.["memory"],
        documents: stateAfterPersonalizedReads?.["documents"],
      }).toEqual({
        domains: before?.["domains"],
        concepts: before?.["concepts"],
        skills: before?.["skills"],
        relations: before?.["relations"],
        graph_operations: before?.["graph_operations"],
        observations: before?.["observations"],
        mastery: before?.["mastery"],
        memory: before?.["memory"],
        documents: before?.["documents"],
      });
    } finally {
      if (!harnessClosed) await harness.close(BACKGROUND_CONTEXT);
      nativeProvider.closeAllConnections();
      await new Promise<void>((resolve) =>
        nativeProvider.close(() => resolve()),
      );
      await rm(nativeDirectory, { recursive: true, force: true });
    }

    expect(measurements).toHaveLength(14);
    for (const measurement of measurements) {
      expect(measurement.statements).toBeLessThanOrEqual(15);
      expect(measurement.bytes).toBeLessThanOrEqual(
        MAX_AGENT_READ_RESULT_BYTES,
      );
    }
    console.log("[agent-read-qualification]", JSON.stringify(measurements));
  });

  it("refuses native reads past eight tool-response rounds without consuming budget", async () => {
    const principal = principalOf(ownerId);
    const db = drizzle(appPool, {
      schema: { ...domainSchema, ...authSchema },
    }) as AppDb;
    const repo = { db };
    const runId = randomUUID();
    const jobId = randomUUID();
    await superDb.query(
      `INSERT INTO app.agent_runs
         (id, owner_id, run_type, status, idempotency_key, request, job_id,
          attempt, deadline_at)
       VALUES ($1, $2, 'contextual_ask', 'running', $3, $4::jsonb, $5, 0,
               now() + interval '1 minute')`,
      [
        runId,
        ownerId,
        randomUUID(),
        {
          runType: "contextual_ask",
          personalContext: {
            version: 3,
            instructionsSha256: "a".repeat(64),
            workspaceReadSha256: workspaceReadCapabilitySha256,
            user: { revision: 0, defaultSha256: "b".repeat(64) },
            soul: { revision: 0, defaultSha256: "c".repeat(64) },
          },
        },
        jobId,
      ],
    );
    const readHandlers = createAgentReadHandlers({
      principal,
      db,
      graph: repo,
      mastery: repo,
      memory: repo,
      documents: repo,
      ask: repo,
    });
    let handlerCalls = 0;
    const handlers = {
      ...readHandlers,
      listDomains: async () => {
        handlerCalls += 1;
        return readHandlers.listDomains({});
      },
    };
    const control = createWorkspaceReadControl({
      db,
      principal,
      runId,
      jobId,
      attempt: 0,
    });
    const extension = createWorkspaceReadExtension({ handlers, control });
    const registry = createRegistry();
    registry.install(extension);
    const directory = await mkdtemp(join(tmpdir(), "lemma-d2b-rounds-"));
    const database = join(directory, "rounds.sqlite");
    const requests: { messages: { role: string; content?: unknown }[] }[] = [];
    const provider = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      requests.push(JSON.parse(body) as (typeof requests)[number]);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (delta: object, finish: string | null) => {
        res.write(
          `data: ${JSON.stringify({
            id: "rounds-native",
            object: "chat.completion.chunk",
            model: "rounds-native-model",
            choices: [{ index: 0, delta, finish_reason: finish }],
          })}\n\n`,
        );
      };
      chunk(
        {
          tool_calls: [
            {
              id: `round-${requests.length}`,
              index: 0,
              type: "function",
              function: { name: "list_domains", arguments: "{}" },
            },
          ],
        },
        null,
      );
      chunk({}, "tool_calls");
      res.end("data: [DONE]\n\n");
    });
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    const address = provider.address() as AddressInfo;
    const { models, model } = diagnosticModel({
      protocol: "openai_compatible",
      providerName: "fake-rounds",
      modelId: "rounds-native-model",
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      allowPrivateNetwork: true,
      apiKey: null,
      timeoutMs: 5_000,
      maxOutputTokens: 256,
      vision: false,
    });
    const storage = await openNodeSqliteStorage(database);
    const harness = await Harness.open(
      storage,
      {
        models,
        registry,
        settings: { afterFailedRun: "withdraw", toolExecution: "parallel" },
      },
      BACKGROUND_CONTEXT,
    );
    try {
      const root = await harness.root(BACKGROUND_CONTEXT, {
        agent: {
          model: { provider: model.provider, modelId: model.id },
          extensions: [extension],
          maxTurns: WORKSPACE_READ_EXECUTION_BUDGET.toolResponseRounds + 1,
        },
      });
      const settled = await root
        .submit(
          {
            type: "input",
            requestId: runId,
            content: "Keep reading the workspaces.",
          },
          BACKGROUND_CONTEXT,
        )
        .then((submission) => submission.wait(BACKGROUND_CONTEXT));
      expect(settled).toMatchObject({ status: "unanswered", type: "input" });
      expect(requests).toHaveLength(
        WORKSPACE_READ_EXECUTION_BUDGET.toolResponseRounds + 1,
      );
      expect(handlerCalls).toBe(
        WORKSPACE_READ_EXECUTION_BUDGET.toolResponseRounds,
      );
      const reservationCount = await superDb.query(
        `SELECT count(*)::int AS n
         FROM app.workspace_read_tool_calls
         WHERE run_id = $1`,
        [runId],
      );
      expect(Number(reservationCount.rows[0]?.["n"] ?? 0)).toBe(
        WORKSPACE_READ_EXECUTION_BUDGET.toolResponseRounds,
      );
      const transcript = await root.context(BACKGROUND_CONTEXT);
      const toolResults = transcript.messages.filter(
        ({ role }) => role === "toolResult",
      );
      expect(toolResults).toHaveLength(
        WORKSPACE_READ_EXECUTION_BUDGET.toolResponseRounds + 1,
      );
      const refusedResult =
        toolResults[WORKSPACE_READ_EXECUTION_BUDGET.toolResponseRounds];
      if (refusedResult === undefined) {
        throw new Error("the refused ninth round left no transcript result");
      }
      const refusedText =
        typeof refusedResult.content === "string"
          ? refusedResult.content
          : (refusedResult.content ?? [])
              .map((part) => (part.type === "text" ? part.text : ""))
              .join("");
      expect(refusedText).toContain("EXECUTION_BUDGET_EXHAUSTED");
    } finally {
      await harness.close(BACKGROUND_CONTEXT);
      provider.closeAllConnections();
      await new Promise<void>((resolve) => provider.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
      await superDb.query(`DELETE FROM app.agent_runs WHERE id = $1`, [runId]);
    }
  });

  it("aborts a native run when cancellation arrives during a tool read", async () => {
    const principal = principalOf(ownerId);
    const db = drizzle(appPool, {
      schema: { ...domainSchema, ...authSchema },
    }) as AppDb;
    const repo = { db };
    const runId = randomUUID();
    const jobId = randomUUID();
    await superDb.query(
      `INSERT INTO app.agent_runs
         (id, owner_id, run_type, status, idempotency_key, request, job_id,
          attempt, deadline_at)
       VALUES ($1, $2, 'contextual_ask', 'running', $3, $4::jsonb, $5, 0,
               now() + interval '1 minute')`,
      [
        runId,
        ownerId,
        randomUUID(),
        {
          runType: "contextual_ask",
          personalContext: {
            version: 3,
            instructionsSha256: "a".repeat(64),
            workspaceReadSha256: workspaceReadCapabilitySha256,
            user: { revision: 0, defaultSha256: "b".repeat(64) },
            soul: { revision: 0, defaultSha256: "c".repeat(64) },
          },
        },
        jobId,
      ],
    );
    const readHandlers = createAgentReadHandlers({
      principal,
      db,
      graph: repo,
      mastery: repo,
      memory: repo,
      documents: repo,
      ask: repo,
    });
    let handlerCalls = 0;
    const readBarrier = new EventEmitter();
    const readStarted = once(readBarrier, "read-started");
    const readGate = once(readBarrier, "release-read");
    const handlers = {
      ...readHandlers,
      listDomains: async () => {
        handlerCalls += 1;
        readBarrier.emit("read-started");
        await readGate;
        return readHandlers.listDomains({});
      },
    };
    const controller = new AbortController();
    let authorizationLossEvents = 0;
    const control = createWorkspaceReadControl({
      db,
      principal,
      runId,
      jobId,
      attempt: 0,
      onInvalidated: () => {
        authorizationLossEvents += 1;
        controller.abort();
      },
    });
    const extension = createWorkspaceReadExtension({ handlers, control });
    const registry = createRegistry();
    registry.install(extension);
    const directory = await mkdtemp(join(tmpdir(), "lemma-d2b-authloss-"));
    const database = join(directory, "authloss.sqlite");
    const requests: {
      messages: { role: string; content?: unknown }[];
    }[] = [];
    const provider = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      requests.push(JSON.parse(body) as (typeof requests)[number]);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (delta: object, finish: string | null) => {
        res.write(
          `data: ${JSON.stringify({
            id: "authloss-native",
            object: "chat.completion.chunk",
            model: "authloss-native-model",
            choices: [{ index: 0, delta, finish_reason: finish }],
          })}\n\n`,
        );
      };
      chunk(
        {
          tool_calls: [
            {
              id: `read-${requests.length}`,
              index: 0,
              type: "function",
              function: { name: "list_domains", arguments: "{}" },
            },
          ],
        },
        null,
      );
      chunk({}, "tool_calls");
      res.end("data: [DONE]\n\n");
    });
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    const address = provider.address() as AddressInfo;
    const { models, model } = diagnosticModel({
      protocol: "openai_compatible",
      providerName: "fake-authloss",
      modelId: "authloss-native-model",
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      allowPrivateNetwork: true,
      apiKey: null,
      timeoutMs: 5_000,
      maxOutputTokens: 256,
      vision: false,
      beforeProviderSend: async () => {
        if (!(await control.authorize())) controller.abort();
        controller.signal.throwIfAborted();
      },
    });
    const storage = await openNodeSqliteStorage(database);
    const context = withAbortSignal(controller.signal, BACKGROUND_CONTEXT);
    const harness = await Harness.open(
      storage,
      {
        models,
        registry,
        settings: { afterFailedRun: "withdraw", toolExecution: "parallel" },
      },
      context,
    );
    try {
      const root = await harness.root(context, {
        agent: {
          model: { provider: model.provider, modelId: model.id },
          extensions: [extension],
          maxTurns: WORKSPACE_READ_EXECUTION_BUDGET.toolResponseRounds + 1,
        },
      });
      const handling = root
        .submit(
          {
            type: "input",
            requestId: runId,
            content: "Read once more.",
          },
          context,
        )
        .then((submission) => submission.wait(context))
        .then((outcome) => ({ status: outcome.status }))
        .catch((error: unknown) => ({ error }));
      await readStarted;
      await superDb.query(
        `UPDATE app.agent_runs
         SET cancel_requested_at = now()
         WHERE id = $1`,
        [runId],
      );
      readBarrier.emit("release-read");
      const outcome = await handling;
      const reservationCount = await superDb.query(
        `SELECT count(*)::int AS n
         FROM app.workspace_read_tool_calls
         WHERE run_id = $1`,
        [runId],
      );
      expect(Number(reservationCount.rows[0]?.["n"] ?? 0)).toBe(1);
      expect(
        Number(
          (
            await superDb.query(
              `SELECT result_bytes FROM app.workspace_read_tool_calls
               WHERE run_id = $1`,
              [runId],
            )
          ).rows[0]?.["result_bytes"] ?? 0,
        ),
      ).toBe(0);
      expect(handlerCalls).toBe(1);
      expect(authorizationLossEvents).toBe(1);
      expect(requests).toHaveLength(1);
      if ("status" in outcome) expect(outcome.status).not.toBe("done");
    } finally {
      await harness.close(BACKGROUND_CONTEXT);
      provider.closeAllConnections();
      await new Promise<void>((resolve) => provider.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
      await superDb.query(`DELETE FROM app.agent_runs WHERE id = $1`, [runId]);
    }
  });

  it("reaches the 16-call aggregate boundary in one parallel native round", async () => {
    const principal = principalOf(ownerId);
    const db = drizzle(appPool, {
      schema: { ...domainSchema, ...authSchema },
    }) as AppDb;
    const repo = { db };
    const runId = randomUUID();
    const jobId = randomUUID();
    await superDb.query(
      `INSERT INTO app.agent_runs
         (id, owner_id, run_type, status, idempotency_key, request, job_id,
          attempt, deadline_at)
       VALUES ($1, $2, 'contextual_ask', 'running', $3, $4::jsonb, $5, 0,
               now() + interval '1 minute')`,
      [
        runId,
        ownerId,
        randomUUID(),
        {
          runType: "contextual_ask",
          personalContext: {
            version: 3,
            instructionsSha256: "a".repeat(64),
            workspaceReadSha256: workspaceReadCapabilitySha256,
            user: { revision: 0, defaultSha256: "b".repeat(64) },
            soul: { revision: 0, defaultSha256: "c".repeat(64) },
          },
        },
        jobId,
      ],
    );
    const readHandlers = createAgentReadHandlers({
      principal,
      db,
      graph: repo,
      mastery: repo,
      memory: repo,
      documents: repo,
      ask: repo,
    });
    let handlerCalls = 0;
    const handlers = {
      ...readHandlers,
      listDomains: async () => {
        handlerCalls += 1;
        return readHandlers.listDomains({});
      },
    };
    const control = createWorkspaceReadControl({
      db,
      principal,
      runId,
      jobId,
      attempt: 0,
    });
    const extension = createWorkspaceReadExtension({ handlers, control });
    const registry = createRegistry();
    registry.install(extension);
    const directory = await mkdtemp(join(tmpdir(), "lemma-d2b-boundary-"));
    const database = join(directory, "boundary.sqlite");
    const parallelCalls = WORKSPACE_READ_EXECUTION_BUDGET.calls + 4;
    const requests: {
      messages: { role: string; content?: unknown }[];
    }[] = [];
    const provider = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      requests.push(JSON.parse(body) as (typeof requests)[number]);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (delta: object, finish: string | null) => {
        res.write(
          `data: ${JSON.stringify({
            id: "boundary-native",
            object: "chat.completion.chunk",
            model: "boundary-native-model",
            choices: [{ index: 0, delta, finish_reason: finish }],
          })}\n\n`,
        );
      };
      if (requests.length === 1) {
        chunk(
          {
            tool_calls: Array.from({ length: parallelCalls }, (_, index) => ({
              id: `parallel-${index}`,
              index,
              type: "function",
              function: { name: "list_domains", arguments: "{}" },
            })),
          },
          null,
        );
        chunk({}, "tool_calls");
      } else {
        chunk({ content: "The workspace read finished within budget." }, null);
        chunk({}, "stop");
      }
      res.end("data: [DONE]\n\n");
    });
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    const address = provider.address() as AddressInfo;
    const { models, model } = diagnosticModel({
      protocol: "openai_compatible",
      providerName: "fake-boundary",
      modelId: "boundary-native-model",
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      allowPrivateNetwork: true,
      apiKey: null,
      timeoutMs: 5_000,
      maxOutputTokens: 256,
      vision: false,
    });
    const storage = await openNodeSqliteStorage(database);
    const harness = await Harness.open(
      storage,
      {
        models,
        registry,
        settings: { afterFailedRun: "withdraw", toolExecution: "parallel" },
      },
      BACKGROUND_CONTEXT,
    );
    try {
      const root = await harness.root(BACKGROUND_CONTEXT, {
        agent: {
          model: { provider: model.provider, modelId: model.id },
          extensions: [extension],
          maxTurns: WORKSPACE_READ_EXECUTION_BUDGET.toolResponseRounds + 1,
        },
      });
      const settled = await root
        .submit(
          {
            type: "input",
            requestId: runId,
            content: "Survey the workspaces.",
          },
          BACKGROUND_CONTEXT,
        )
        .then((submission) => submission.wait(BACKGROUND_CONTEXT));
      expect(settled).toMatchObject({ status: "done", type: "input" });
      expect(requests).toHaveLength(2);
      expect(handlerCalls).toBe(WORKSPACE_READ_EXECUTION_BUDGET.calls);
      const reservationCount = await superDb.query(
        `SELECT count(*)::int AS n
         FROM app.workspace_read_tool_calls
         WHERE run_id = $1`,
        [runId],
      );
      expect(Number(reservationCount.rows[0]?.["n"] ?? 0)).toBe(
        WORKSPACE_READ_EXECUTION_BUDGET.calls,
      );
      const roundResults = requests[1]?.messages.filter(
        ({ role }) => role === "tool",
      );
      expect(roundResults).toHaveLength(parallelCalls);
      const decoded = roundResults?.map(({ content }) =>
        JSON.parse(String(content)),
      );
      expect(decoded?.filter((result) => result.ok === true)).toHaveLength(
        WORKSPACE_READ_EXECUTION_BUDGET.calls,
      );
      expect(decoded?.filter((result) => result.ok === false)).toHaveLength(
        parallelCalls - WORKSPACE_READ_EXECUTION_BUDGET.calls,
      );
    } finally {
      await harness.close(BACKGROUND_CONTEXT);
      provider.closeAllConnections();
      await new Promise<void>((resolve) => provider.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
      await superDb.query(`DELETE FROM app.agent_runs WHERE id = $1`, [runId]);
    }
  });

  it("resolves a coherent bounded snapshot of both documents", async () => {
    const snapshot = await getPersonalMemorySnapshot(
      memoryRepo,
      principalOf(ownerId),
    );
    const userDoc = await getPersonalMemoryDocument(
      memoryRepo,
      principalOf(ownerId),
      "user",
    );
    const soulDoc = await getPersonalMemoryDocument(
      memoryRepo,
      principalOf(ownerId),
      "soul",
    );
    expect(snapshot.user).toEqual(userDoc);
    expect(snapshot.soul).toEqual(soulDoc);
    expect(snapshot.user.isDefault).toBe(false);
    expect(snapshot.soul.isDefault).toBe(false);
    expect(snapshot.user.revision).toBeGreaterThan(0);
    expect(snapshot.soul.revision).toBeGreaterThan(0);
    // The snapshot contains no graph/mastery/transcript material.
    expect(Object.keys(snapshot).sort()).toEqual(["soul", "user"]);
  });

  it("persists memory across a server restart", async () => {
    const before = await get("/user");
    const restartedPool = createPool(appUrl, "lemma-test-memory-restarted");
    const restartedApp = buildApp(restartedPool);
    try {
      const response = await restartedApp.request("/api/memory/user");
      expect(response.status).toBe(200);
      const body = (await response.json()) as JsonBody;
      expect(body["content"]).toBe(before.body["content"]);
      expect(body["revision"]).toBe(before.body["revision"]);
      const history = await restartedApp.request("/api/memory/user/revisions");
      expect(history.status).toBe(200);
      expect(((await history.json()) as JsonBody)["revisions"]).toBeDefined();
    } finally {
      await restartedPool.end();
    }
  });

  it("restores memory from a backup into a fresh database with RLS re-verified", async () => {
    const doc = await get("/user");
    expect(Number(doc.body["revision"])).toBeGreaterThan(0);

    const tableNames = ["agent_runs", "personal_memory_revisions"];
    const dumped: Record<string, Record<string, unknown>[]> = {};
    for (const table of tableNames) {
      const result = await superDb.query(`SELECT * FROM app.${table}`);
      dumped[table] = result.rows;
    }
    expect(dumped["personal_memory_revisions"]!.length).toBeGreaterThan(0);

    const backupName = `${dbName}_restore`;
    await superClient.query(`CREATE DATABASE ${backupName}`);
    await superClient.query(
      `GRANT CREATE ON DATABASE ${backupName} TO ${roles.migrator}`,
    );
    await superClient.query(
      `GRANT CONNECT ON DATABASE ${backupName} TO ${roles.migrator}, ${roles.app}`,
    );
    const backupAdmin = new Client({
      connectionString: connString(parsedUrl, backupName),
    });
    await backupAdmin.connect();
    try {
      await backupAdmin.query(
        `GRANT USAGE, CREATE ON SCHEMA public TO ${roles.migrator}`,
      );
    } finally {
      await backupAdmin.end();
    }
    const schemaClient = new Client({
      connectionString: connString(
        parsedUrl,
        backupName,
        roles.migrator,
        passwords.migrator,
      ),
    });
    await schemaClient.connect();
    try {
      const substitute = (sqlText: string) =>
        sqlText
          .replaceAll("lemma_migrator", roles.migrator)
          .replaceAll("lemma_app", roles.app)
          .replaceAll("lemma_pgboss", roles.pgboss);
      for (const file of ALL_MIGRATIONS) {
        await schemaClient.query(
          substitute(readFileSync(join(MIGRATIONS_DIR, file), "utf8")),
        );
      }
    } finally {
      await schemaClient.end();
    }
    const restoreClient = new Client({
      connectionString: connString(parsedUrl, backupName),
    });
    await restoreClient.connect();
    try {
      await restoreClient.query(
        `INSERT INTO public."user" (id, name, email, email_verified, role, banned, created_at, updated_at)
         VALUES ($1, 'Learner', $2, true, 'user', false, now(), now()),
                ($3, 'Learner', $4, true, 'user', false, now(), now())`,
        [
          ownerId,
          `${ownerId}@lemma.test`,
          otherOwnerId,
          `${otherOwnerId}@lemma.test`,
        ],
      );
      for (const table of tableNames) {
        for (const row of dumped[table]!) {
          const columns = Object.keys(row);
          const values = columns.map((column) => {
            const value = row[column];
            if (
              value !== null &&
              typeof value === "object" &&
              !Array.isArray(value)
            ) {
              return JSON.stringify(value);
            }
            return value;
          });
          await restoreClient.query(
            `INSERT INTO app.${table} (${columns.join(",")})
             VALUES (${columns.map((_, index) => `$${index + 1}`).join(",")})`,
            values,
          );
        }
      }
    } finally {
      await restoreClient.end();
    }

    const backupUrl = connString(
      parsedUrl,
      backupName,
      roles.app,
      passwords.app,
    );
    const backupPool = createPool(backupUrl, "lemma-test-memory-backup");
    try {
      const backupRepo: MemoryRepo = { db: createDb(backupPool) };
      const restored = await getPersonalMemoryDocument(
        backupRepo,
        principalOf(ownerId),
        "user",
      );
      expect(restored.content).toBe(doc.body["content"]);
      expect(restored.revision).toBe(doc.body["revision"]);
      const restoredSoul = await getPersonalMemoryDocument(
        backupRepo,
        principalOf(ownerId),
        "soul",
      );
      expect(restoredSoul.revision).toBeGreaterThan(0);
      // RLS still isolates: the other owner sees none of the restored rows.
      const foreign = await getPersonalMemoryDocument(
        backupRepo,
        principalOf(otherOwnerId),
        "user",
      );
      expect(foreign.isDefault).toBe(foreign.revision === 0);
      // Runtime UPDATE is still denied after restore.
      const backupAppClient = new Client({ connectionString: backupUrl });
      await backupAppClient.connect();
      try {
        await backupAppClient.query("BEGIN");
        await backupAppClient.query(
          `SELECT set_config('app.principal_id', $1, true), set_config('app.principal_role', 'learner', true)`,
          [ownerId],
        );
        await expect(
          backupAppClient.query(
            "UPDATE app.personal_memory_revisions SET content = 'x' WHERE owner_id = $1",
            [ownerId],
          ),
        ).rejects.toThrow();
        await backupAppClient.query("ROLLBACK");
      } finally {
        await backupAppClient.end();
      }
    } finally {
      await backupPool.end();
      // See main afterAll: swallow the FATAL 57P01 emitted on terminated
      // backends so it never becomes an unhandled rejection.
      backupPool.on("error", () => {});
      await superClient
        .query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${backupName}'`,
        )
        .catch(() => undefined);
      await superClient
        .query(`DROP DATABASE IF EXISTS ${backupName}`)
        .catch(() => undefined);
    }
  });
});
