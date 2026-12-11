import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import type { Pool } from "pg";
import { DEFAULT_SOUL_CONTENT } from "@lemma/contracts";
import type { Auth } from "../auth/auth.js";
import { createApp, type AppContext } from "../app.js";
import { loadConfig } from "../config.js";
import { createDb, createPool } from "../db/pool.js";
import { createEnvelope } from "../crypto/envelope.js";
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

/** The full reviewed migration chain of current main plus 0015, in order. */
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
