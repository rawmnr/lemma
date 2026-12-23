import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import type { Pool } from "pg";
import { canonicalJson } from "@lemma/contracts";
import type { Auth } from "../auth/auth.js";
import { createApp, type AppContext } from "../app.js";
import { loadConfig } from "../config.js";
import { createDb, createPool, type AppDb } from "../db/pool.js";
import { createEnvelope } from "../crypto/envelope.js";
import type { DbExecutor, Principal } from "../db/principal.js";
import {
  getSkillMastery,
  recordDemonstratedObservation,
  recordInferredEstimate,
  recordLearnerDeclaration,
  verifySkillMasteryProjection,
} from "./mastery-service.js";
import type { MasteryRepo } from "./store.js";

const MIGRATIONS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "migrations",
);

const superUrl = process.env["TEST_DATABASE_URL"];

/** The full reviewed migration chain of current main plus 0014, in order. */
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
  "0020_onboarding.sql",
  "0021_conversation_metadata.sql",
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

/** A created graph node: at minimum its canonical id. */
interface NodeBody extends JsonBody {
  id: string;
}

/**
 * Real-PostgreSQL integration qualification of the evidence and mastery
 * engine. Fixture rows for committed tutor sources are inserted directly as
 * the runtime role (the full run/document/conversation/message chain of the
 * real schema) and mastery mutations run through the production service and
 * HTTP paths. These are structural tests: no real provider, no semantic
 * assessment, no on-device claim.
 */
describe.skipIf(!superUrl)("evidence and mastery (real PostgreSQL)", () => {
  const dbName = `lemma_mastery_${randomBytes(6).toString("hex")}`;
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
  let masteryApp: ReturnType<typeof createApp>;
  let masteryRepo: MasteryRepo;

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
      envelope: createEnvelope(Buffer.alloc(32).fill(7), "mastery-test"),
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

  async function post(path: string, body: unknown) {
    const response = await masteryApp.request(`/api/mastery${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://localhost:3000",
      },
      body: JSON.stringify(body),
    });
    return {
      status: response.status,
      body: (await response.json()) as JsonBody,
    };
  }

  async function get(path: string) {
    const response = await masteryApp.request(`/api/mastery${path}`);
    return {
      status: response.status,
      body: (await response.json()) as JsonBody,
    };
  }

  async function graphPost(path: string, body: unknown) {
    const response = await masteryApp.request(`/api/graph${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://localhost:3000",
      },
      body: JSON.stringify(body),
    });
    return {
      status: response.status,
      body: (await response.json()) as JsonBody,
    };
  }

  async function createSkill(capability: string) {
    const result = await graphPost("/skills", {
      capability,
      criterion: `Observable success criterion for: ${capability}`,
      depth: "foundational",
    });
    expect(result.status).toBe(200);
    return result.body["skill"] as NodeBody;
  }

  async function createDomain(name: string) {
    const result = await graphPost("/domains", { name });
    expect(result.status).toBe(200);
    return result.body["domain"] as NodeBody;
  }

  async function createConcept(name: string) {
    const result = await graphPost("/concepts", {
      name,
      definition: `Definition of ${name}.`,
    });
    expect(result.status).toBe(200);
    return result.body["concept"] as NodeBody;
  }

  async function relate(body: unknown) {
    return graphPost("/relations", body);
  }

  async function observationCountFor(skillId: string): Promise<number> {
    const result = await asOwner(
      ownerId,
      "SELECT count(*)::int AS n FROM app.skill_observations WHERE skill_id = $1",
      [skillId],
    );
    return Number(result.rows[0]!["n"]);
  }

  async function masteryRowCount(): Promise<number> {
    const result = await asOwner(
      ownerId,
      "SELECT count(*)::int AS n FROM app.skill_mastery WHERE owner_id = $1",
      [ownerId],
    );
    return Number(result.rows[0]!["n"]);
  }

  async function graphOperationCount(): Promise<number> {
    const result = await asOwner(
      ownerId,
      "SELECT count(*)::int AS n FROM app.graph_operations WHERE owner_id = $1",
      [ownerId],
    );
    return Number(result.rows[0]!["n"]);
  }

  async function masteryRowCountFor(skillId: string): Promise<number> {
    const result = await asOwner(
      ownerId,
      "SELECT count(*)::int AS n FROM app.skill_mastery WHERE owner_id = $1 AND skill_id = $2",
      [ownerId, skillId],
    );
    return Number(result.rows[0]!["n"]);
  }

  /**
   * One legitimate ink attachment, exactly as `prepareAskAttachments`
   * fingerprints and persists it: the snapshot content signature is the
   * canonical JSON sha256, the summary carries the canonical bytes' digest
   * and size, and the payload is the full signed snapshot.
   */
  function inkAttachment(
    documentId: string,
    revisionId: string,
    blockId: string,
  ): { summary: Record<string, unknown>; payload: Record<string, unknown> } {
    const content = {
      pageKey: {
        documentId,
        revisionId,
        layoutId: "layout-1",
        pageId: "page-1",
      },
      blocks: [blockId],
      strokes: [
        {
          id: "stroke-1",
          tool: "pen",
          order: 0,
          samples: [
            [0.2, 0.3, 0, 0.5],
            [0.4, 0.31, 16, 0.5],
          ],
        },
      ],
    };
    const signature = createHash("sha256")
      .update(canonicalJson(content), "utf8")
      .digest("hex");
    const payload = { ...content, signature };
    const canonical = canonicalJson(payload);
    return {
      summary: {
        kind: "ink",
        mime: "application/json",
        sha256: createHash("sha256").update(canonical, "utf8").digest("hex"),
        sizeBytes: Buffer.byteLength(canonical, "utf8"),
      },
      payload,
    };
  }

  /**
   * Structural fixture: one committed tutor turn — the real persisted chain
   * (document generation run → document → revision → conversation →
   * contextual ask run → learner-authored question message), inserted as
   * the runtime role under the owner's principal. `status` controls the
   * turn's terminal state. With `withInkAttachment` the fixture also
   * persists the real multimodal shape of a P1.2-D2 turn: the run request
   * carries the accepted ink attachment summary and `app.ask_attachments`
   * holds the payload row, exactly as `createContextualAsk` commits them.
   */
  async function createTutorSource(
    owner = ownerId,
    status = "succeeded",
    question = "Why does a wing generate lift at a small angle of attack?",
    withInkAttachment = false,
  ): Promise<{ runId: string; questionMessageId: string }> {
    const docRun = randomUUID();
    const turnRun = randomUUID();
    const revisionId = randomUUID();
    const conversationId = randomUUID();
    const blockId = randomUUID();
    const attachments = withInkAttachment
      ? [inkAttachment(docRun, revisionId, blockId)]
      : [];
    await asOwner(
      owner,
      `INSERT INTO app.agent_runs (id, owner_id, run_type, status, idempotency_key, request)
       VALUES ($1, $2, 'document_generation', 'succeeded', $3, '{}'::jsonb)`,
      [docRun, owner, randomUUID()],
    );
    await asOwner(
      owner,
      "INSERT INTO app.documents (id, owner_id) VALUES ($1, $2)",
      [docRun, owner],
    );
    await asOwner(
      owner,
      "INSERT INTO app.document_revisions (id, document_id, owner_id, ast) VALUES ($1, $2, $3, '{}'::jsonb)",
      [revisionId, docRun, owner],
    );
    await asOwner(
      owner,
      `INSERT INTO app.tutor_conversations (id, owner_id, document_id, revision_id, block_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [conversationId, owner, docRun, revisionId, blockId],
    );
    const request =
      attachments.length === 0
        ? "{}"
        : JSON.stringify({
            documentId: docRun,
            revisionId,
            blockId,
            question,
            conversationId,
            attachments: attachments.map((attachment) => attachment.summary),
          });
    await asOwner(
      owner,
      `INSERT INTO app.agent_runs (id, owner_id, run_type, status, idempotency_key, request)
       VALUES ($1, $2, 'contextual_ask', $3, $4, $5::jsonb)`,
      [turnRun, owner, status, randomUUID(), request],
    );
    const message = await asOwner(
      owner,
      `INSERT INTO app.tutor_messages (conversation_id, owner_id, run_id, role, text)
       VALUES ($1, $2, $3, 'question', $4) RETURNING id`,
      [conversationId, owner, turnRun, question],
    );
    for (const attachment of attachments) {
      await asOwner(
        owner,
        `INSERT INTO app.ask_attachments
           (run_id, owner_id, kind, mime, sha256, size_bytes, payload)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
        [
          turnRun,
          owner,
          String(attachment.summary["kind"]),
          String(attachment.summary["mime"]),
          String(attachment.summary["sha256"]),
          Number(attachment.summary["sizeBytes"]),
          JSON.stringify(attachment.payload),
        ],
      );
    }
    return {
      runId: turnRun,
      questionMessageId: String(message.rows[0]!["id"]),
    };
  }

  const demonstratedInput = (
    skillId: string,
    runId: string,
    extra: Record<string, unknown> = {},
  ) => ({
    skillId,
    source: { kind: "tutor_question", runId },
    outcome: "correct",
    autonomy: "independent",
    rationale: "The learner derived the criterion unprompted.",
    idempotencyKey: randomUUID(),
    ...extra,
  });

  /**
   * A test-only AppDb wrapper for one deterministic interleaving: it parks
   * the wrapped transaction right after the audit's ledger read (the one
   * statement whose rows carry the observation columns), so a real mastery
   * mutation can commit exactly between the audit's ledger read and its
   * projection read. The database is the real production pool; only
   * statement scheduling is controlled from the test. The gate detects the
   * ledger read by its returned rows, so it silently never parks an audit
   * of a skill with zero observations — every caller must seed at least
   * one observation first, or the interleaving cannot happen.
   */
  function dbParkedAfterLedgerRead(
    db: AppDb,
    park: () => Promise<void>,
  ): AppDb {
    const isLedgerRead = (rows: unknown): boolean =>
      Array.isArray(rows) &&
      rows.length > 0 &&
      typeof rows[0] === "object" &&
      rows[0] !== null &&
      "policy_version" in rows[0] &&
      "seq" in rows[0];
    const parkedTx = (tx: DbExecutor): DbExecutor =>
      new Proxy(tx, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target);
          if (prop !== "execute" || typeof value !== "function") {
            return typeof value === "function"
              ? (value as (...args: unknown[]) => unknown).bind(target)
              : value;
          }
          const execute = (
            value as (...args: unknown[]) => Promise<{
              rows: unknown[];
            }>
          ).bind(target);
          return async (...args: unknown[]) => {
            const result = await execute(...args);
            if (isLedgerRead(result.rows)) await park();
            return result;
          };
        },
      }) as DbExecutor;
    return new Proxy(db, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop !== "transaction" || typeof value !== "function") {
          return typeof value === "function"
            ? (value as (...args: unknown[]) => unknown).bind(target)
            : value;
        }
        const transaction = (
          value as (
            callback: (tx: DbExecutor) => Promise<unknown>,
            ...config: unknown[]
          ) => Promise<unknown>
        ).bind(target);
        return (
          callback: (tx: DbExecutor) => Promise<unknown>,
          ...config: unknown[]
        ) => transaction(async (tx) => callback(parkedTx(tx)), ...config);
      },
    }) as AppDb;
  }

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
    appPool = createPool(appUrl, "lemma-test-mastery-app");
    masteryApp = buildApp(appPool);
    masteryRepo = { db: createDb(appPool) };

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

  it("reports the sparse unknown default for a new skill", async () => {
    const skill = await createSkill("Explain Bernoulli's principle");
    const projection = await get(`/skills/${skill["id"]}`);
    expect(projection.status).toBe(200);
    expect(projection.body).toEqual({
      skillId: skill["id"],
      state: "unknown",
      provenance: null,
      supportingObservationId: null,
      revision: 0,
      lastDemonstratedAt: null,
      updatedAt: null,
    });
    // Sparse: no projection row was eagerly created by graph creation.
    expect(await masteryRowCount()).toBe(0);
    const rows = await asOwner(
      ownerId,
      "SELECT count(*)::int AS n FROM app.skill_mastery WHERE skill_id = $1",
      [skill["id"]],
    );
    expect(Number(rows.rows[0]!["n"])).toBe(0);
  });

  it("records an inferred estimate with inferred provenance", async () => {
    const skill = await createSkill("Explain lift in incompressible flow");
    const result = await recordInferredEstimate(
      masteryRepo,
      principalOf(ownerId),
      {
        skillId: skill["id"],
        estimate: "acquired",
        rationale: "Engineering degree with fluid mechanics courses.",
        idempotencyKey: randomUUID(),
      },
    );
    expect(result.replayed).toBe(false);
    expect(result.mastery.state).toBe("acquired");
    expect(result.mastery.provenance).toBe("inferred");
    expect(result.mastery.revision).toBe(1);
    expect(result.observation?.provenance).toBe("inferred");
    expect(result.observation?.source.kind).toBe("agent_inference");
    expect(result.observation?.fromState).toBe("unknown");
    expect(result.observation?.toState).toBe("acquired");
    // Reading the projection through HTTP shows the same estimate.
    const projection = await get(`/skills/${skill["id"]}`);
    expect(projection.body["state"]).toBe("acquired");
    expect(projection.body["provenance"]).toBe("inferred");
  });

  it("records a learner correction with server-assigned declared provenance", async () => {
    const skill = await createSkill("Recite the Krebs cycle steps");
    const correction = await post(`/skills/${skill["id"]}/corrections`, {
      estimate: "not_acquired",
      note: "I never memorized it.",
      expectedRevision: 0,
      idempotencyKey: randomUUID(),
    });
    expect(correction.status).toBe(200);
    expect((correction.body["mastery"] as JsonBody)["state"]).toBe(
      "not_acquired",
    );
    expect((correction.body["mastery"] as JsonBody)["provenance"]).toBe(
      "declared",
    );
    expect((correction.body["observation"] as JsonBody)["provenance"]).toBe(
      "declared",
    );
    expect(correction.body["replayed"]).toBe(false);
  });

  it("records a demonstrated observation from a committed tutor question", async () => {
    const skill = await createSkill("Derive the continuity equation");
    const source = await createTutorSource();
    const result = await recordDemonstratedObservation(
      masteryRepo,
      principalOf(ownerId),
      demonstratedInput(skill["id"], source.runId, {
        idempotencyKey: randomUUID(),
      }),
    );
    expect(result.mastery.state).toBe("acquired");
    expect(result.mastery.provenance).toBe("demonstrated");
    expect(result.observation?.source.kind).toBe("tutor_question");
    expect(result.observation?.source.runId).toBe(source.runId);
    expect(result.observation?.reason).toBe("demonstration_established");
    // The last-demonstration date is derived from the ledger, not stored.
    expect(result.mastery.lastDemonstratedAt).not.toBeNull();
    const projection = await get(`/skills/${skill["id"]}`);
    expect(projection.body["lastDemonstratedAt"]).toBe(
      result.mastery.lastDemonstratedAt,
    );
  });

  it("keeps projection and history retrievable and newest-first", async () => {
    const skill = await createSkill("Sketch a P-V diagram cycle");
    await recordInferredEstimate(masteryRepo, principalOf(ownerId), {
      skillId: skill["id"],
      estimate: "partial",
      rationale: "Some exposure in thermodynamics class.",
      idempotencyKey: randomUUID(),
    });
    await recordLearnerDeclaration(masteryRepo, principalOf(ownerId), {
      skillId: skill["id"],
      estimate: "partial",
      note: "I remember the basics.",
      idempotencyKey: randomUUID(),
    });
    const source = await createTutorSource();
    await recordDemonstratedObservation(
      masteryRepo,
      principalOf(ownerId),
      demonstratedInput(skill["id"], source.runId, {
        outcome: "partial",
        autonomy: "assisted",
        rationale: "Correct shape with the axis labels supplied.",
        idempotencyKey: randomUUID(),
      }),
    );
    const history = await get(`/skills/${skill["id"]}/observations`);
    expect(history.status).toBe(200);
    const observations = history.body["observations"] as JsonBody[];
    expect(observations.length).toBe(3);
    expect(observations.map((o) => o["seq"])).toEqual([3, 2, 1]);
    expect(observations[0]!["provenance"]).toBe("demonstrated");
    expect(observations[2]!["provenance"]).toBe("inferred");
    // The final projection reflects the assisted performance.
    const projection = await get(`/skills/${skill["id"]}`);
    expect(projection.body["state"]).toBe("partial");
    expect(projection.body["provenance"]).toBe("demonstrated");
  });

  it("preserves prior demonstrations through an explicit learner correction", async () => {
    const skill = await createSkill("Balance a redox equation");
    const source = await createTutorSource();
    await recordDemonstratedObservation(
      masteryRepo,
      principalOf(ownerId),
      demonstratedInput(skill["id"], source.runId, {
        idempotencyKey: randomUUID(),
      }),
    );
    const before = await get(`/skills/${skill["id"]}`);
    expect(before.body["state"]).toBe("acquired");
    const demonstratedAt = before.body["lastDemonstratedAt"];
    // "I have forgotten this and cannot do it anymore."
    const correction = await post(`/skills/${skill["id"]}/corrections`, {
      estimate: "not_acquired",
      note: "I have forgotten this and cannot do it anymore.",
      expectedRevision: 1,
      idempotencyKey: randomUUID(),
    });
    expect(correction.status).toBe(200);
    expect((correction.body["mastery"] as JsonBody)["state"]).toBe(
      "not_acquired",
    );
    expect((correction.body["mastery"] as JsonBody)["provenance"]).toBe(
      "declared",
    );
    // The demonstration is still in the ledger with its date preserved.
    const after = await get(`/skills/${skill["id"]}`);
    expect(after.body["state"]).toBe("not_acquired");
    expect(after.body["lastDemonstratedAt"]).toBe(demonstratedAt);
    const history = await get(`/skills/${skill["id"]}/observations`);
    const observations = history.body["observations"] as JsonBody[];
    expect(observations.length).toBe(2);
    expect(observations[1]!["provenance"]).toBe("demonstrated");
    expect(observations[1]!["toState"]).toBe("acquired");
  });

  it("keeps one mastery per skill reused across domains", async () => {
    const skill = await createSkill("Explain the Fourier transform");
    const concept = await createConcept("Fourier analysis");
    const math = await createDomain("Mathematics");
    const optics = await createDomain("Optics");
    await relate({
      kind: "concept_skill",
      conceptId: concept["id"],
      skillId: skill["id"],
    });
    for (const domain of [math, optics]) {
      // The concept needs its foundational skill to be mappable.
      const explain = await createSkill(`Explain ${concept["name"]}`);
      await relate({
        kind: "concept_skill",
        conceptId: concept["id"],
        skillId: explain["id"],
      });
      const linked = await relate({
        kind: "domain_concept",
        domainId: domain["id"],
        conceptId: concept["id"],
      });
      expect(linked.status).toBe(200);
    }
    await recordLearnerDeclaration(masteryRepo, principalOf(ownerId), {
      skillId: skill["id"],
      estimate: "acquired",
      idempotencyKey: randomUUID(),
    });
    // One skill, two domains, exactly one mastery row.
    const rows = await asOwner(
      ownerId,
      "SELECT count(*)::int AS n FROM app.skill_mastery WHERE skill_id = $1",
      [skill["id"]],
    );
    expect(Number(rows.rows[0]!["n"])).toBe(1);
    const projection = await get(`/skills/${skill["id"]}`);
    expect(projection.body["state"]).toBe("acquired");
  });

  it("lets one source support separately justified observations for different skills", async () => {
    const lift = await createSkill("Explain lift with Bernoulli");
    const angle = await createSkill("Relate angle of attack to lift");
    const source = await createTutorSource();
    const first = await recordDemonstratedObservation(
      masteryRepo,
      principalOf(ownerId),
      demonstratedInput(lift["id"], source.runId, {
        idempotencyKey: randomUUID(),
      }),
    );
    const second = await recordDemonstratedObservation(
      masteryRepo,
      principalOf(ownerId),
      demonstratedInput(angle["id"], source.runId, {
        outcome: "partial",
        autonomy: "assisted",
        rationale: "The causal direction was reversed until hinted.",
        idempotencyKey: randomUUID(),
      }),
    );
    expect(first.mastery.state).toBe("acquired");
    expect(second.mastery.state).toBe("partial");
    // But not twice for the same skill, whatever key or interpretation the
    // retry brings.
    await expect(
      recordDemonstratedObservation(
        masteryRepo,
        principalOf(ownerId),
        demonstratedInput(lift["id"], source.runId, {
          outcome: "partial",
          autonomy: "assisted",
          idempotencyKey: randomUUID(),
        }),
      ),
    ).rejects.toMatchObject({ status: 409, code: "DUPLICATE_OBSERVATION" });
    expect(await observationCountFor(String(lift["id"]))).toBe(1);
    expect(await observationCountFor(String(angle["id"]))).toBe(1);
  });

  it("leaves unobserved prerequisites unchanged (no propagation)", async () => {
    const prerequisite = await createSkill("Differentiate a polynomial");
    const dependent = await createSkill("Solve a differential equation");
    const edge = await relate({
      kind: "prerequisite",
      prerequisiteSkillId: prerequisite["id"],
      dependentSkillId: dependent["id"],
    });
    expect(edge.status).toBe(200);
    const source = await createTutorSource();
    await recordDemonstratedObservation(
      masteryRepo,
      principalOf(ownerId),
      demonstratedInput(dependent["id"], source.runId, {
        idempotencyKey: randomUUID(),
      }),
    );
    const prerequisiteProjection = await get(`/skills/${prerequisite["id"]}`);
    expect(prerequisiteProjection.body["state"]).toBe("unknown");
    expect(prerequisiteProjection.body["revision"]).toBe(0);
  });

  it("rejects nonexistent, uncommitted and non-tutor sources", async () => {
    const skill = await createSkill("Explain entropy microstates");
    await expect(
      recordDemonstratedObservation(
        masteryRepo,
        principalOf(ownerId),
        demonstratedInput(skill["id"], randomUUID()),
      ),
    ).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });

    // A turn that never succeeded: no committed exchange to cite.
    const failed = await createTutorSource(ownerId, "failed");
    await expect(
      recordDemonstratedObservation(
        masteryRepo,
        principalOf(ownerId),
        demonstratedInput(skill["id"], failed.runId),
      ),
    ).rejects.toMatchObject({
      status: 422,
      code: "SOURCE_NOT_COMMITTED",
    });

    // A succeeded run that is not a tutor turn at all: no learner question.
    const diagnosticRun = randomUUID();
    await asOwner(
      ownerId,
      `INSERT INTO app.agent_runs (id, owner_id, run_type, status, idempotency_key, request)
       VALUES ($1, $2, 'diagnostic', 'succeeded', $3, '{}'::jsonb)`,
      [diagnosticRun, ownerId, randomUUID()],
    );
    await expect(
      recordDemonstratedObservation(
        masteryRepo,
        principalOf(ownerId),
        demonstratedInput(skill["id"], diagnosticRun),
      ),
    ).rejects.toMatchObject({
      status: 422,
      code: "SOURCE_NOT_COMMITTED",
    });

    // An agent answer is structurally not a citable source kind.
    await expect(
      recordDemonstratedObservation(masteryRepo, principalOf(ownerId), {
        skillId: skill["id"],
        source: { kind: "tutor_answer", runId: randomUUID() },
        outcome: "correct",
        autonomy: "independent",
        rationale: "n/a",
      }),
    ).rejects.toMatchObject({ status: 400, code: "VALIDATION_ERROR" });
  });

  it("rejects cross-owner skills and sources", async () => {
    const mine = await createSkill("Explain moment of inertia");
    currentSession = { id: otherOwnerId, role: "learner" };
    const theirs = await createSkill("Explain angular momentum");
    currentSession = { id: ownerId, role: "learner" };
    const theirSource = await createTutorSource(otherOwnerId);
    // My skill, their source: the run does not exist for this owner.
    await expect(
      recordDemonstratedObservation(
        masteryRepo,
        principalOf(ownerId),
        demonstratedInput(mine["id"], theirSource.runId),
      ),
    ).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });
    // Their skill, my source: the skill does not exist for this owner.
    const mySource = await createTutorSource();
    await expect(
      recordDemonstratedObservation(
        masteryRepo,
        principalOf(ownerId),
        demonstratedInput(theirs["id"], mySource.runId),
      ),
    ).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });
    // And the other learner cannot record against their own skill with my
    // source either: the run is not theirs.
    await expect(
      recordDemonstratedObservation(
        masteryRepo,
        principalOf(otherOwnerId),
        demonstratedInput(theirs["id"], mySource.runId),
      ),
    ).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });
    // Cross-owner projection references are impossible at the database
    // level: the supporting-observation FK covers (id, owner, skill).
    const myObservation = await asOwner(
      ownerId,
      "SELECT id FROM app.skill_observations WHERE owner_id = $1 LIMIT 1",
      [ownerId],
    );
    const violation = await asApp(
      `INSERT INTO app.skill_mastery (owner_id, skill_id, state, provenance, supporting_observation_id, revision)
       VALUES ($1, $2, 'partial', 'demonstrated', $3, 1)`,
      { "app.principal_id": otherOwnerId, "app.principal_role": "learner" },
      [otherOwnerId, mine["id"], String(myObservation.rows[0]!["id"])],
    );
    expect(violation.error).toContain("violates foreign key constraint");
  });

  it("rejects failed, cancelled and queued assessment-run lineage", async () => {
    const skill = await createSkill("Compute a contour integral");
    const source = await createTutorSource();
    for (const status of ["queued", "running", "failed", "cancelled"]) {
      const assessment = randomUUID();
      await asOwner(
        ownerId,
        `INSERT INTO app.agent_runs (id, owner_id, run_type, status, idempotency_key, request)
         VALUES ($1, $2, 'diagnostic', $3, $4, '{}'::jsonb)`,
        [assessment, ownerId, status, randomUUID()],
      );
      await expect(
        recordDemonstratedObservation(
          masteryRepo,
          principalOf(ownerId),
          demonstratedInput(skill["id"], source.runId, {
            assessmentRunId: assessment,
          }),
        ),
      ).rejects.toMatchObject({
        status: 422,
        code: "ASSESSMENT_RUN_NOT_SUCCEEDED",
      });
    }
    expect(await observationCountFor(String(skill["id"]))).toBe(0);
  });

  it("keeps an ordinary administrator out of learner mastery", async () => {
    const skill = await createSkill("Explain gauge symmetry");
    await recordLearnerDeclaration(masteryRepo, principalOf(ownerId), {
      skillId: skill["id"],
      estimate: "partial",
      idempotencyKey: randomUUID(),
    });
    // Database level: the admin principal sees no learner rows and cannot
    // write a learner's ownership either way.
    const adminRead = await asApp(
      "SELECT count(*)::int AS n FROM app.skill_mastery WHERE owner_id = $1",
      { "app.principal_id": adminId, "app.principal_role": "admin" },
      [ownerId],
    );
    expect(Number(adminRead.rows[0]!["n"])).toBe(0);
    const adminObservations = await asApp(
      "SELECT count(*)::int AS n FROM app.skill_observations WHERE owner_id = $1",
      { "app.principal_id": adminId, "app.principal_role": "admin" },
      [ownerId],
    );
    expect(Number(adminObservations.rows[0]!["n"])).toBe(0);
    const adminWrite = await asApp(
      `INSERT INTO app.skill_mastery (owner_id, skill_id, state, provenance, revision)
       VALUES ($1, $2, 'acquired', 'declared', 1)`,
      { "app.principal_id": adminId, "app.principal_role": "admin" },
      [ownerId, skill["id"]],
    );
    expect(adminWrite.error).toContain("violates row-level security policy");
    // HTTP level: an administrator session gets 404 for the learner's skill.
    currentSession = { id: adminId, role: "admin" };
    const adminProjection = await get(`/skills/${skill["id"]}`);
    expect(adminProjection.status).toBe(404);
    currentSession = { id: ownerId, role: "learner" };
  });

  it("refuses mutations from a disabled owner", async () => {
    const skill = await createSkill("Explain buoyancy");
    await superDb.query(
      `UPDATE public."user" SET banned = true WHERE id = $1`,
      [ownerId],
    );
    const refused = await post(`/skills/${skill["id"]}/corrections`, {
      estimate: "partial",
      expectedRevision: 0,
    });
    expect(refused.status).toBe(403);
    expect(refused.body["error"]).toBe("OWNER_DISABLED");
    await superDb.query(
      `UPDATE public."user" SET banned = false WHERE id = $1`,
      [ownerId],
    );
    const recovered = await post(`/skills/${skill["id"]}/corrections`, {
      estimate: "partial",
      expectedRevision: 0,
    });
    expect(recovered.status).toBe(200);
  });

  it("does not expose inferred or demonstrated evidence over public HTTP", async () => {
    const skill = await createSkill("Explain the uncertainty principle");
    const source = await createTutorSource();
    // No route exists for demonstrated or inferred submission; unmatched
    // paths fall through to the app's plain-text 404.
    const attempted = await masteryApp.request(
      `/api/mastery/skills/${skill["id"]}/demonstrations`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost:3000",
        },
        body: JSON.stringify({
          source: { kind: "tutor_question", runId: source.runId },
          outcome: "correct",
          autonomy: "independent",
          rationale: "fabricated",
        }),
      },
    );
    expect(attempted.status).toBe(404);
    expect(((await attempted.text()) as string).toLowerCase()).toContain(
      "not found",
    );
    // A correction cannot smuggle provenance or evidence fields in.
    const smuggle = await post(`/skills/${skill["id"]}/corrections`, {
      estimate: "acquired",
      provenance: "demonstrated",
      outcome: "correct",
      expectedRevision: 0,
    });
    expect(smuggle.status).toBe(400);
    expect(smuggle.body["error"]).toBe("VALIDATION_ERROR");
    // Nothing was recorded by either attempt.
    const projection = await get(`/skills/${skill["id"]}`);
    expect(projection.body["state"]).toBe("unknown");
    expect(await observationCountFor(String(skill["id"]))).toBe(0);
  });

  it("rolls back atomically on an inadmissible observation", async () => {
    const skill = await createSkill("Explain spin-statistics");
    const source = await createTutorSource();
    const before = await observationCountFor(String(skill["id"]));
    const claimsBefore = await asOwner(
      ownerId,
      "SELECT count(*)::int AS n FROM app.graph_operations WHERE owner_id = $1",
      [ownerId],
    );
    // A contrary claim against an unknown skill is rejected by the policy
    // (the revision fence is satisfied, so the policy is what refuses).
    await expect(
      recordDemonstratedObservation(
        masteryRepo,
        principalOf(ownerId),
        demonstratedInput(skill["id"], source.runId, {
          outcome: "incorrect",
          contrary: { targetState: "partial" },
          expectedRevision: 0,
          idempotencyKey: randomUUID(),
        }),
      ),
    ).rejects.toMatchObject({ status: 422, code: "POLICY_REJECTED" });
    expect(await observationCountFor(String(skill["id"]))).toBe(before);
    const projection = await get(`/skills/${skill["id"]}`);
    expect(projection.body["state"]).toBe("unknown");
    // The idempotency claim of the rejected operation disappeared with the
    // transaction: a retry is re-evaluated, not replayed as a stale refusal.
    const claimsAfter = await asOwner(
      ownerId,
      "SELECT count(*)::int AS n FROM app.graph_operations WHERE owner_id = $1",
      [ownerId],
    );
    expect(Number(claimsAfter.rows[0]!["n"])).toBe(
      Number(claimsBefore.rows[0]!["n"]),
    );
  });

  it("replays idempotent mutations and conflicts on changed content", async () => {
    const skill = await createSkill("Explain Pauli exclusion");
    const key = randomUUID();
    const first = await recordLearnerDeclaration(
      masteryRepo,
      principalOf(ownerId),
      {
        skillId: skill["id"],
        estimate: "partial",
        idempotencyKey: key,
      },
    );
    expect(first.replayed).toBe(false);
    const retry = await recordLearnerDeclaration(
      masteryRepo,
      principalOf(ownerId),
      {
        skillId: skill["id"],
        estimate: "partial",
        idempotencyKey: key,
      },
    );
    expect(retry.replayed).toBe(true);
    expect(retry.observation?.id).toBe(first.observation?.id);
    expect(retry.mastery.revision).toBe(first.mastery.revision);
    expect(await observationCountFor(String(skill["id"]))).toBe(1);
    // Same key, different content: controlled conflict, nothing applied.
    await expect(
      recordLearnerDeclaration(masteryRepo, principalOf(ownerId), {
        skillId: skill["id"],
        estimate: "acquired",
        idempotencyKey: key,
      }),
    ).rejects.toMatchObject({ status: 409, code: "OPERATION_CONFLICT" });
    expect(await observationCountFor(String(skill["id"]))).toBe(1);
  });

  it("deduplicates a repeated source under a different operation key", async () => {
    const skill = await createSkill("Explain renormalization");
    const source = await createTutorSource();
    await recordDemonstratedObservation(
      masteryRepo,
      principalOf(ownerId),
      demonstratedInput(skill["id"], source.runId, {
        idempotencyKey: randomUUID(),
      }),
    );
    const count = await observationCountFor(String(skill["id"]));
    // Same source, same skill, fresh key: rejected, never duplicated and
    // never silently replaced — including with a conflicting interpretation.
    await expect(
      recordDemonstratedObservation(
        masteryRepo,
        principalOf(ownerId),
        demonstratedInput(skill["id"], source.runId, {
          outcome: "partial",
          autonomy: "assisted",
          idempotencyKey: randomUUID(),
        }),
      ),
    ).rejects.toMatchObject({ status: 409, code: "DUPLICATE_OBSERVATION" });
    expect(await observationCountFor(String(skill["id"]))).toBe(count);
    const history = await get(`/skills/${skill["id"]}/observations`);
    const observations = history.body["observations"] as JsonBody[];
    expect(observations.length).toBe(1);
    expect(observations[0]!["outcome"]).toBe("correct");
  });

  it("arbitrates concurrent duplicate submissions to exactly one observation", async () => {
    const skill = await createSkill("Explain Noether's theorem");
    const source = await createTutorSource();
    const results = await Promise.allSettled([
      recordDemonstratedObservation(
        masteryRepo,
        principalOf(ownerId),
        demonstratedInput(skill["id"], source.runId, {
          idempotencyKey: randomUUID(),
        }),
      ),
      recordDemonstratedObservation(
        masteryRepo,
        principalOf(ownerId),
        demonstratedInput(skill["id"], source.runId, {
          idempotencyKey: randomUUID(),
        }),
      ),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled.length).toBe(1);
    expect(rejected.length).toBe(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      code: "DUPLICATE_OBSERVATION",
    });
    const rows = await asOwner(
      ownerId,
      "SELECT count(*)::int AS n FROM app.skill_observations WHERE skill_id = $1",
      [skill["id"]],
    );
    expect(Number(rows.rows[0]!["n"])).toBe(1);
  });

  it("serializes concurrent distinct observations into a consistent projection", async () => {
    const skill = await createSkill("Explain the ergodic hypothesis");
    const source = await createTutorSource();
    const results = await Promise.allSettled([
      recordLearnerDeclaration(masteryRepo, principalOf(ownerId), {
        skillId: skill["id"],
        estimate: "not_acquired",
        idempotencyKey: randomUUID(),
      }),
      recordDemonstratedObservation(
        masteryRepo,
        principalOf(ownerId),
        demonstratedInput(skill["id"], source.runId, {
          outcome: "partial",
          autonomy: "assisted",
          rationale: "Recognized the statement with a hint.",
          idempotencyKey: randomUUID(),
        }),
      ),
      recordInferredEstimate(masteryRepo, principalOf(ownerId), {
        skillId: skill["id"],
        estimate: "partial",
        rationale: "Statistical mechanics exposure.",
        idempotencyKey: randomUUID(),
      }),
    ]);
    for (const result of results) {
      expect(result.status).toBe("fulfilled");
    }
    // A consistent serial order with a projection exactly equal to the
    // deterministic replay of the ledger (the final state depends on the
    // serialized order; the projection/replay equality must not).
    const verification = await verifySkillMasteryProjection(
      masteryRepo,
      principalOf(ownerId),
      String(skill["id"]),
    );
    expect(verification.matches).toBe(true);
    expect(verification.persisted.revision).toBe(3);
  });

  it("rejects stale expected revisions without touching current state", async () => {
    const skill = await createSkill("Explain Wick rotation");
    await recordLearnerDeclaration(masteryRepo, principalOf(ownerId), {
      skillId: skill["id"],
      estimate: "partial",
      idempotencyKey: randomUUID(),
    });
    const stale = await post(`/skills/${skill["id"]}/corrections`, {
      estimate: "acquired",
      expectedRevision: 0,
      idempotencyKey: randomUUID(),
    });
    expect(stale.status).toBe(409);
    expect(stale.body["error"]).toBe("STALE_REVISION");
    const current = await get(`/skills/${skill["id"]}`);
    expect(current.body["state"]).toBe("partial");
    expect(current.body["revision"]).toBe(1);
    const fresh = await post(`/skills/${skill["id"]}/corrections`, {
      estimate: "acquired",
      expectedRevision: 1,
      idempotencyKey: randomUUID(),
    });
    expect(fresh.status).toBe(200);

    // A replay of an already-committed correction returns the original
    // result even after newer observations advanced the projection.
    const key = randomUUID();
    const original = await post(`/skills/${skill["id"]}/corrections`, {
      estimate: "not_acquired",
      expectedRevision: 2,
      idempotencyKey: key,
    });
    expect(original.status).toBe(200);
    await recordInferredEstimate(masteryRepo, principalOf(ownerId), {
      skillId: skill["id"],
      estimate: "acquired",
      rationale: "New evidence in the profile.",
      idempotencyKey: randomUUID(),
    });
    const replayed = await post(`/skills/${skill["id"]}/corrections`, {
      estimate: "not_acquired",
      expectedRevision: 2,
      idempotencyKey: key,
    });
    expect(replayed.status).toBe(200);
    expect(replayed.body["replayed"]).toBe(true);
    expect((replayed.body["mastery"] as JsonBody)["revision"]).toBe(
      (original.body["mastery"] as JsonBody)["revision"],
    );
    // The projection still reflects the later inference revision.
    const final = await get(`/skills/${skill["id"]}`);
    expect(final.body["revision"]).toBe(4);
    expect(final.body["state"]).toBe("not_acquired");
  });

  it("paginates the observation history stably and rejects bad cursors", async () => {
    const skill = await createSkill("Explain the Riemann zeta function");
    // 30 distinct declarations, each its own explicit learner action.
    for (let index = 0; index < 30; index += 1) {
      const result = await recordLearnerDeclaration(
        masteryRepo,
        principalOf(ownerId),
        {
          skillId: skill["id"],
          estimate: index % 2 === 0 ? "partial" : "acquired",
          idempotencyKey: randomUUID(),
        },
      );
      expect(result.replayed).toBe(false);
    }
    const seen: number[] = [];
    let after: string | null = null;
    for (let page = 0; page < 4; page += 1) {
      const history = await get(
        `/skills/${skill["id"]}/observations?limit=10` +
          (after === null ? "" : `&after=${encodeURIComponent(after)}`),
      );
      expect(history.status).toBe(200);
      const observations = history.body["observations"] as JsonBody[];
      for (const observation of observations) {
        seen.push(Number(observation["seq"]));
      }
      after =
        history.body["nextAfter"] === null
          ? null
          : String(history.body["nextAfter"]);
      if (after === null) break;
    }
    expect(seen.length).toBe(30);
    expect(new Set(seen).size).toBe(30);
    expect([...seen].sort((a, b) => b - a)).toEqual(seen);
    // Invalid cursors and limits are controlled 400s before any SQL.
    for (const bad of ["%%%", "x", "e30ke30k", `{"seq":-1}`]) {
      const invalid = await get(
        `/skills/${skill["id"]}/observations?after=${encodeURIComponent(bad)}`,
      );
      expect(invalid.status).toBe(400);
      expect(invalid.body["error"]).toBe("INVALID_REQUEST");
    }
    for (const badLimit of ["0", "101", "-1", "abc"]) {
      const invalid = await get(
        `/skills/${skill["id"]}/observations?limit=${badLimit}`,
      );
      expect(invalid.status).toBe(400);
    }
  });

  it("resolves canonical mixed-case UUID identities", async () => {
    const skill = await createSkill("Explain Killing vectors");
    const source = await createTutorSource();
    await recordDemonstratedObservation(
      masteryRepo,
      principalOf(ownerId),
      demonstratedInput(
        String(skill["id"]).toUpperCase(),
        String(source.runId).toUpperCase(),
        { idempotencyKey: randomUUID().toUpperCase() },
      ),
    );
    const projection = await get(
      `/skills/${String(skill["id"]).toUpperCase()}`,
    );
    expect(projection.status).toBe(200);
    expect(projection.body["state"]).toBe("acquired");
    expect(projection.body["skillId"]).toBe(skill["id"]);
    const correction = await post(
      `/skills/${String(skill["id"]).toUpperCase()}/corrections`,
      {
        estimate: "partial",
        expectedRevision: 1,
        idempotencyKey: randomUUID().toUpperCase(),
      },
    );
    expect(correction.status).toBe(200);
    expect((correction.body["mastery"] as JsonBody)["state"]).toBe("partial");
  });

  it("rejects NUL and malformed UTF-16 input at the HTTP boundary", async () => {
    const skill = await createSkill("Explain Berry phase");
    const nul = await post(`/skills/${skill["id"]}/corrections`, {
      estimate: "partial",
      note: `bad${String.fromCharCode(0)}note`,
      expectedRevision: 0,
    });
    expect(nul.status).toBe(400);
    expect(nul.body["error"]).toBe("VALIDATION_ERROR");
    const surrogate = await post(`/skills/${skill["id"]}/corrections`, {
      estimate: "partial",
      note: `bad${String.fromCharCode(0xd800)}note`,
      expectedRevision: 0,
    });
    expect(surrogate.status).toBe(400);
    // Valid international text is preserved byte-identically.
    const valid = await post(`/skills/${skill["id"]}/corrections`, {
      estimate: "partial",
      note: " Je connais 𝕃ℯ𝓂𝓂𝒶 🜛",
      expectedRevision: 0,
    });
    expect(valid.status).toBe(200);
    const history = await get(`/skills/${skill["id"]}/observations`);
    const observations = history.body["observations"] as JsonBody[];
    expect(observations[0]!["rationale"]).toBe(" Je connais 𝕃ℯ𝓂𝓂𝒶 🜛");
  });

  it("persists mastery across a server restart", async () => {
    const skill = await createSkill("Explain Landau levels");
    const source = await createTutorSource();
    const before = await recordDemonstratedObservation(
      masteryRepo,
      principalOf(ownerId),
      demonstratedInput(skill["id"], source.runId, {
        idempotencyKey: randomUUID(),
      }),
    );
    const restartedPool = createPool(appUrl, "lemma-test-mastery-restarted");
    const restartedApp = buildApp(restartedPool);
    const response = await restartedApp.request(
      `/api/mastery/skills/${skill["id"]}`,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as JsonBody;
    expect(body["state"]).toBe("acquired");
    expect(body["provenance"]).toBe("demonstrated");
    expect(body["lastDemonstratedAt"]).toBe(before.mastery.lastDemonstratedAt);
    await restartedPool.end();
  });

  it("admits an inference against a declared estimate without overwriting it", async () => {
    const skill = await createSkill("Explain staggered spin ordering");
    await post(`/skills/${skill["id"]}/corrections`, {
      estimate: "not_acquired",
      expectedRevision: 0,
      idempotencyKey: randomUUID(),
    });
    const result = await recordInferredEstimate(
      masteryRepo,
      principalOf(ownerId),
      {
        skillId: skill["id"],
        estimate: "acquired",
        rationale: "The profile suggests solid state physics training.",
        idempotencyKey: randomUUID(),
      },
    );
    // Admitted as history (the revision advances), estimate untouched.
    expect(result.mastery.state).toBe("not_acquired");
    expect(result.mastery.provenance).toBe("declared");
    expect(result.mastery.revision).toBe(2);
    expect(result.observation?.reason).toBe("inference_preserves_estimate");
    const verification = await verifySkillMasteryProjection(
      masteryRepo,
      principalOf(ownerId),
      String(skill["id"]),
    );
    expect(verification.matches).toBe(true);
  });

  it("records ordinary failures without downgrading, and contrary evidence with justification", async () => {
    const skill = await createSkill("Explain the Meissner effect");
    const successSource = await createTutorSource();
    await recordDemonstratedObservation(
      masteryRepo,
      principalOf(ownerId),
      demonstratedInput(skill["id"], successSource.runId, {
        idempotencyKey: randomUUID(),
      }),
    );
    // An ordinary failed answer: admitted as history, no demotion.
    const failureSource = await createTutorSource(
      ownerId,
      "succeeded",
      "Wait, is the Meissner effect about perfect conductivity?",
    );
    const failure = await recordDemonstratedObservation(
      masteryRepo,
      principalOf(ownerId),
      demonstratedInput(skill["id"], failureSource.runId, {
        outcome: "incorrect",
        autonomy: "independent",
        rationale: "The response confused it with perfect conductivity.",
        idempotencyKey: randomUUID(),
      }),
    );
    expect(failure.mastery.state).toBe("acquired");
    expect(failure.observation?.reason).toBe("failure_recorded");
    // An assisted performance against acquired: still no downgrade.
    const assistedSource = await createTutorSource();
    const assisted = await recordDemonstratedObservation(
      masteryRepo,
      principalOf(ownerId),
      demonstratedInput(skill["id"], assistedSource.runId, {
        outcome: "partial",
        autonomy: "assisted",
        rationale: "Correct only after the tutor supplied the framing.",
        idempotencyKey: randomUUID(),
      }),
    );
    expect(assisted.mastery.state).toBe("acquired");
    expect(assisted.observation?.reason).toBe("assisted_no_downgrade");
    // A materially justified contradiction revises the estimate with its
    // justification recorded, and the prior demonstration stays in the
    // ledger with its date. The fence is satisfied: the assessment names
    // the revision it was computed against (3, the current one).
    const contrarySource = await createTutorSource();
    const contrary = await recordDemonstratedObservation(
      masteryRepo,
      principalOf(ownerId),
      demonstratedInput(skill["id"], contrarySource.runId, {
        outcome: "incorrect",
        autonomy: "independent",
        rationale:
          "Material contrary evidence: the learner could not apply the effect to a levitating magnet scenario.",
        contrary: { targetState: "partial" },
        expectedRevision: 3,
        idempotencyKey: randomUUID(),
      }),
    );
    expect(contrary.mastery.state).toBe("partial");
    expect(contrary.mastery.provenance).toBe("demonstrated");
    expect(contrary.observation?.reason).toBe("contrary_revision");
    const projection = await get(`/skills/${skill["id"]}`);
    expect(projection.body["lastDemonstratedAt"]).not.toBeNull();
    const verification = await verifySkillMasteryProjection(
      masteryRepo,
      principalOf(ownerId),
      String(skill["id"]),
    );
    expect(verification.matches).toBe(true);
  });

  it("rejects a delayed contrary assessment after a newer learner correction", async () => {
    const skill = await createSkill("Explain the Ising transition");
    await post(`/skills/${skill["id"]}/corrections`, {
      estimate: "acquired",
      expectedRevision: 0,
      idempotencyKey: randomUUID(),
    });
    // A trusted assessment classifies material contrary evidence against
    // revision 1 — but it is delayed, and the learner corrects again first.
    const newer = await post(`/skills/${skill["id"]}/corrections`, {
      estimate: "partial",
      note: "On reflection I only partly follow the derivation.",
      expectedRevision: 1,
      idempotencyKey: randomUUID(),
    });
    expect(newer.status).toBe(200);
    const source = await createTutorSource();
    const ledgerBefore = await observationCountFor(String(skill["id"]));
    // The stale proposal still names the revision it was computed against.
    // The current state (partial/declared, revision 2) would semantically
    // still permit the downgrade — the revision fence must refuse it
    // anyway, or a stale assessment overwrites a newer learner correction.
    await expect(
      recordDemonstratedObservation(
        masteryRepo,
        principalOf(ownerId),
        demonstratedInput(skill["id"], source.runId, {
          outcome: "incorrect",
          autonomy: "independent",
          rationale:
            "Assessment computed before the learner's newer correction.",
          contrary: { targetState: "partial" },
          expectedRevision: 1,
        }),
      ),
    ).rejects.toMatchObject({ status: 409, code: "STALE_REVISION" });
    // Nothing was recorded and the newer correction stands untouched.
    expect(await observationCountFor(String(skill["id"]))).toBe(ledgerBefore);
    const after = await get(`/skills/${skill["id"]}`);
    expect(after.body["state"]).toBe("partial");
    expect(after.body["provenance"]).toBe("declared");
    expect(after.body["revision"]).toBe(2);
    // A contrary claim that does not carry its expected revision at all is
    // invalid input and never reaches the ledger.
    await expect(
      recordDemonstratedObservation(
        masteryRepo,
        principalOf(ownerId),
        demonstratedInput(skill["id"], source.runId, {
          outcome: "incorrect",
          autonomy: "independent",
          rationale: "Assessment with no revision fence at all.",
          contrary: { targetState: "partial" },
          expectedRevision: undefined,
        }),
      ),
    ).rejects.toMatchObject({ status: 400, code: "VALIDATION_ERROR" });
    expect(await observationCountFor(String(skill["id"]))).toBe(ledgerBefore);
    // A fresh contrary assessment carrying the current revision is admitted
    // through the fence, and its retry replays without duplicating.
    const key = randomUUID();
    const fresh = await recordDemonstratedObservation(
      masteryRepo,
      principalOf(ownerId),
      demonstratedInput(skill["id"], source.runId, {
        outcome: "incorrect",
        autonomy: "independent",
        rationale:
          "Fresh assessment against the current revision: the derivation stalled at the transfer-matrix step.",
        contrary: { targetState: "partial" },
        expectedRevision: 2,
        idempotencyKey: key,
      }),
    );
    expect(fresh.observation?.reason).toBe("contrary_revision");
    expect(fresh.mastery.state).toBe("partial");
    expect(fresh.mastery.provenance).toBe("demonstrated");
    const replayedContrary = await recordDemonstratedObservation(
      masteryRepo,
      principalOf(ownerId),
      demonstratedInput(skill["id"], source.runId, {
        outcome: "incorrect",
        autonomy: "independent",
        rationale:
          "Fresh assessment against the current revision: the derivation stalled at the transfer-matrix step.",
        contrary: { targetState: "partial" },
        expectedRevision: 2,
        idempotencyKey: key,
      }),
    );
    expect(replayedContrary.replayed).toBe(true);
    expect(replayedContrary.observation?.id).toBe(fresh.observation?.id);
    expect(await observationCountFor(String(skill["id"]))).toBe(3);
  });

  it("rejects a handwritten-only tutor turn as a demonstrated source", async () => {
    const skill = await createSkill("Explain the Seebeck coefficient sign");
    // The legitimate P1.2-D2 shape of a handwritten-only turn: a succeeded
    // contextual ask whose committed learner question is empty because the
    // submission was ink-only — the run request carries the accepted ink
    // attachment summary and the payload row is persisted.
    const source = await createTutorSource(ownerId, "succeeded", "", true);
    const attachmentRows = await asOwner(
      ownerId,
      "SELECT count(*)::int AS n FROM app.ask_attachments WHERE run_id = $1",
      [source.runId],
    );
    expect(Number(attachmentRows.rows[0]!["n"])).toBe(1);
    const claimsBefore = await graphOperationCount();
    // Attachments are never independently demonstrated performance in this
    // increment: the empty learner text cannot produce demonstrated mastery.
    await expect(
      recordDemonstratedObservation(
        masteryRepo,
        principalOf(ownerId),
        demonstratedInput(skill["id"], source.runId),
      ),
    ).rejects.toMatchObject({ status: 422, code: "SOURCE_NOT_TEXTUAL" });
    // The rejection leaves the ledger, the projection and the operation
    // log completely unchanged.
    expect(await observationCountFor(String(skill["id"]))).toBe(0);
    expect(await masteryRowCountFor(String(skill["id"]))).toBe(0);
    expect(await graphOperationCount()).toBe(claimsBefore);
    const projection = await get(`/skills/${skill["id"]}`);
    expect(projection.body["state"]).toBe("unknown");
    expect(projection.body["revision"]).toBe(0);

    // A legitimate textual response is not excluded merely because the
    // same turn also carried attachments: the learner's authored text is
    // the admissible demonstrated source.
    const textual = await createTutorSource(
      ownerId,
      "succeeded",
      "Derive the sign of the Seebeck coefficient for an n-type conductor.",
      true,
    );
    const admitted = await recordDemonstratedObservation(
      masteryRepo,
      principalOf(ownerId),
      demonstratedInput(skill["id"], textual.runId),
    );
    expect(admitted.mastery.state).toBe("acquired");
    expect(admitted.mastery.provenance).toBe("demonstrated");
  });

  it("audits the ledger and the projection from one consistent snapshot", async () => {
    const skill = await createSkill(
      "Explain the fractional quantum Hall effect",
    );
    await recordLearnerDeclaration(masteryRepo, principalOf(ownerId), {
      skillId: skill["id"],
      estimate: "partial",
      idempotencyKey: randomUUID(),
    });
    // Park the audit right after its ledger read; while it is parked, a
    // real mastery mutation commits; then the audit's projection read
    // proceeds. The audit must report the consistent pre-mutation state —
    // a concurrent committed mutation is never false projection drift.
    let parked!: () => void;
    let resume!: () => void;
    const auditParked = new Promise<void>((resolve) => {
      parked = resolve;
    });
    const resumeAudit = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const auditRepo: MasteryRepo = {
      db: dbParkedAfterLedgerRead(masteryRepo.db, async () => {
        parked();
        await resumeAudit;
      }),
    };
    const audit = verifySkillMasteryProjection(
      auditRepo,
      principalOf(ownerId),
      String(skill["id"]),
    );
    await auditParked;
    const mutation = await recordLearnerDeclaration(
      masteryRepo,
      principalOf(ownerId),
      {
        skillId: skill["id"],
        estimate: "acquired",
        idempotencyKey: randomUUID(),
      },
    );
    expect(mutation.mastery.revision).toBe(2);
    resume();
    const during = await audit;
    expect(during.matches).toBe(true);
    expect(during.persisted.state).toBe("partial");
    expect(during.persisted.revision).toBe(1);
    // The committed post-mutation state is consistent as well.
    const after = await verifySkillMasteryProjection(
      masteryRepo,
      principalOf(ownerId),
      String(skill["id"]),
    );
    expect(after.matches).toBe(true);
    expect(after.persisted.state).toBe("acquired");
    expect(after.persisted.revision).toBe(2);
  });

  it("rejects blank rationales before persistence and preserves meaningful text", async () => {
    const skill = await createSkill("Explain neutron moderation");
    const claimsBefore = await graphOperationCount();
    await expect(
      recordInferredEstimate(masteryRepo, principalOf(ownerId), {
        skillId: skill["id"],
        estimate: "partial",
        rationale: " \t ",
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toMatchObject({ status: 400, code: "VALIDATION_ERROR" });
    const source = await createTutorSource();
    await expect(
      recordDemonstratedObservation(
        masteryRepo,
        principalOf(ownerId),
        demonstratedInput(skill["id"], source.runId, {
          rationale: "  \u00a0 ",
        }),
      ),
    ).rejects.toMatchObject({ status: 400, code: "VALIDATION_ERROR" });
    // Controlled validation failures: nothing reached the ledger, the
    // projection or the operation log.
    expect(await observationCountFor(String(skill["id"]))).toBe(0);
    expect(await masteryRowCountFor(String(skill["id"]))).toBe(0);
    expect(await graphOperationCount()).toBe(claimsBefore);
    // Meaningful space-padded text is preserved verbatim, never trimmed.
    const result = await recordInferredEstimate(
      masteryRepo,
      principalOf(ownerId),
      {
        skillId: skill["id"],
        estimate: "partial",
        rationale: "  Reactor physics coursework.  ",
        idempotencyKey: randomUUID(),
      },
    );
    expect(result.observation?.rationale).toBe(
      "  Reactor physics coursework.  ",
    );
  });

  it("requires idempotency keys for agent-originated mutations and replays retries", async () => {
    const skill = await createSkill("Explain beta decay spectra");
    const claimsBefore = await graphOperationCount();
    // Trusted agent-originated operations cannot depend on the caller
    // remembering an idempotency identity: a missing key is invalid input
    // before any transaction opens.
    await expect(
      recordInferredEstimate(masteryRepo, principalOf(ownerId), {
        skillId: skill["id"],
        estimate: "partial",
        rationale: "Nuclear physics module.",
      }),
    ).rejects.toMatchObject({ status: 400, code: "VALIDATION_ERROR" });
    const source = await createTutorSource();
    await expect(
      recordDemonstratedObservation(
        masteryRepo,
        principalOf(ownerId),
        demonstratedInput(skill["id"], source.runId, {
          idempotencyKey: undefined,
        }),
      ),
    ).rejects.toMatchObject({ status: 400, code: "VALIDATION_ERROR" });
    expect(await observationCountFor(String(skill["id"]))).toBe(0);
    expect(await graphOperationCount()).toBe(claimsBefore);
    // A run-less inference has no source-level deduplication to fall back
    // on: its retry safety is exactly the operation key, and a repeated
    // valid operation replays without duplicating the observation.
    const key = randomUUID();
    const first = await recordInferredEstimate(
      masteryRepo,
      principalOf(ownerId),
      {
        skillId: skill["id"],
        estimate: "partial",
        rationale: "Nuclear physics module.",
        idempotencyKey: key,
      },
    );
    const retry = await recordInferredEstimate(
      masteryRepo,
      principalOf(ownerId),
      {
        skillId: skill["id"],
        estimate: "partial",
        rationale: "Nuclear physics module.",
        idempotencyKey: key,
      },
    );
    expect(retry.replayed).toBe(true);
    expect(retry.observation?.id).toBe(first.observation?.id);
    expect(await observationCountFor(String(skill["id"]))).toBe(1);
    // The same replay guarantee holds for demonstrated observations, which
    // remain independently protected by source-level deduplication.
    const demonstratedKey = randomUUID();
    const demonstrated = await recordDemonstratedObservation(
      masteryRepo,
      principalOf(ownerId),
      demonstratedInput(skill["id"], source.runId, {
        idempotencyKey: demonstratedKey,
      }),
    );
    const demonstratedRetry = await recordDemonstratedObservation(
      masteryRepo,
      principalOf(ownerId),
      demonstratedInput(skill["id"], source.runId, {
        idempotencyKey: demonstratedKey,
      }),
    );
    expect(demonstratedRetry.replayed).toBe(true);
    expect(demonstratedRetry.observation?.id).toBe(
      demonstrated.observation?.id,
    );
    expect(await observationCountFor(String(skill["id"]))).toBe(2);
    // The explicit HTTP correction keeps its semantics: no key required.
    const correction = await post(`/skills/${skill["id"]}/corrections`, {
      estimate: "acquired",
      expectedRevision: 2,
    });
    expect(correction.status).toBe(200);
  });

  it("normalizes a contract-valid empty note to no note", async () => {
    const skill = await createSkill("Explain the Seebeck effect");
    const empty = await post(`/skills/${skill["id"]}/corrections`, {
      estimate: "partial",
      note: "",
      expectedRevision: 0,
      idempotencyKey: randomUUID(),
    });
    expect(empty.status).toBe(200);
    const history = await get(`/skills/${skill["id"]}/observations`);
    const observations = history.body["observations"] as JsonBody[];
    expect(observations[0]!["rationale"]).toBeNull();
  });

  it("lets a learner withdraw their estimate to unknown", async () => {
    const skill = await createSkill("Explain chiral anomalies");
    await post(`/skills/${skill["id"]}/corrections`, {
      estimate: "partial",
      expectedRevision: 0,
      idempotencyKey: randomUUID(),
    });
    const withdrawn = await post(`/skills/${skill["id"]}/corrections`, {
      estimate: "unknown",
      note: "I am no longer sure where I stand on this.",
      expectedRevision: 1,
      idempotencyKey: randomUUID(),
    });
    expect(withdrawn.status).toBe(200);
    expect((withdrawn.body["mastery"] as JsonBody)["state"]).toBe("unknown");
    expect((withdrawn.body["mastery"] as JsonBody)["provenance"]).toBeNull();
    expect((withdrawn.body["observation"] as JsonBody)["reason"]).toBe(
      "declaration_withdrew_estimate",
    );
    const verification = await verifySkillMasteryProjection(
      masteryRepo,
      principalOf(ownerId),
      String(skill["id"]),
    );
    expect(verification.matches).toBe(true);
  });

  it("reconstructs every persisted projection from the ledger", async () => {
    const skills = await asOwner(
      ownerId,
      "SELECT DISTINCT skill_id FROM app.skill_observations WHERE owner_id = $1",
      [ownerId],
    );
    expect(skills.rows.length).toBeGreaterThan(5);
    for (const row of skills.rows) {
      const verification = await verifySkillMasteryProjection(
        masteryRepo,
        principalOf(ownerId),
        String(row["skill_id"]),
      );
      expect(verification.matches).toBe(true);
    }
  });

  it("restores mastery tables from a backup into a fresh database", async () => {
    const skill = await createSkill("Explain topological charge");
    const source = await createTutorSource();
    const original = await recordDemonstratedObservation(
      masteryRepo,
      principalOf(ownerId),
      demonstratedInput(skill["id"], source.runId, {
        idempotencyKey: randomUUID(),
      }),
    );
    expect(original.mastery.state).toBe("acquired");

    // Restore order respects the foreign keys: user → graph_skills →
    // agent_runs (observation source lineage) → operations → ledger →
    // projection.
    const tableNames = [
      "graph_skills",
      "agent_runs",
      "graph_operations",
      "skill_observations",
      "skill_mastery",
    ];
    const dumped: Record<string, Record<string, unknown>[]> = {};
    for (const table of tableNames) {
      const result = await superDb.query(`SELECT * FROM app.${table}`);
      dumped[table] = result.rows;
    }
    expect(dumped["skill_observations"]!.length).toBeGreaterThan(0);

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
      // The full reviewed chain: the dumped agent_runs rows carry the
      // lifecycle columns of 0004 and the run types of 0008, so a subset
      // would reject them at restore time.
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

    // A production app over the restored database reads the same mastery,
    // and the projection still equals the deterministic ledger replay.
    const backupUrl = connString(
      parsedUrl,
      backupName,
      roles.app,
      passwords.app,
    );
    const savedUrl = appUrl;
    appUrl = backupUrl;
    const backupPool = createPool(backupUrl, "lemma-test-mastery-backup");
    const backupApp = buildApp(backupPool);
    try {
      const response = await backupApp.request(
        `/api/mastery/skills/${skill["id"]}`,
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as JsonBody;
      expect(body["state"]).toBe("acquired");
      expect(body["provenance"]).toBe("demonstrated");
      expect(body["lastDemonstratedAt"]).toBe(
        original.mastery.lastDemonstratedAt,
      );
      const backupRepo: MasteryRepo = { db: createDb(backupPool) };
      const verification = await verifySkillMasteryProjection(
        backupRepo,
        principalOf(ownerId),
        String(skill["id"]),
      );
      expect(verification.matches).toBe(true);
    } finally {
      await backupPool.end();
      appUrl = savedUrl;
      await superClient.query(`DROP DATABASE IF EXISTS ${backupName}`);
    }
  }, 120_000);

  it("serves batch reads bounded, owner-scoped and synthesized", async () => {
    const observed = await createSkill("Explain variational principles");
    const unobserved = await createSkill("Explain canonical ensembles");
    await recordLearnerDeclaration(masteryRepo, principalOf(ownerId), {
      skillId: observed["id"],
      estimate: "acquired",
      idempotencyKey: randomUUID(),
    });
    // A nonexistent third id resolves to nothing.
    const batch = await get(
      `/skills?ids=${observed["id"]},${unobserved["id"]},${randomUUID()}`,
    );
    expect(batch.status).toBe(200);
    const entries = batch.body["entries"] as JsonBody[];
    expect(entries.length).toBe(2);
    const states = entries.map((entry) => entry["mastery"] as JsonBody);
    expect(states.map((m) => m["skillId"])).toEqual(
      expect.arrayContaining([observed["id"], unobserved["id"]]),
    );
    const observedEntry = states.find((m) => m["skillId"] === observed["id"])!;
    expect(observedEntry["state"]).toBe("acquired");
    expect(observedEntry["provenance"]).toBe("declared");
    const unobservedEntry = states.find(
      (m) => m["skillId"] === unobserved["id"],
    )!;
    expect(unobservedEntry["state"]).toBe("unknown");
    expect(unobservedEntry["revision"]).toBe(0);
    // Bounds and malformed ids are controlled 400s.
    const tooMany = await get(
      `/skills?ids=${Array.from({ length: 101 }, () => randomUUID()).join(",")}`,
    );
    expect(tooMany.status).toBe(400);
    const malformed = await get(`/skills?ids=not-a-uuid`);
    expect(malformed.status).toBe(400);
    const empty = await get(`/skills`);
    expect(empty.status).toBe(400);
  });

  it("keeps a learner out of another learner's mastery over HTTP", async () => {
    const skill = await createSkill("Explain Aharonov-Bohm");
    await recordLearnerDeclaration(masteryRepo, principalOf(ownerId), {
      skillId: skill["id"],
      estimate: "partial",
      idempotencyKey: randomUUID(),
    });
    currentSession = { id: otherOwnerId, role: "learner" };
    const foreign = await get(`/skills/${skill["id"]}`);
    expect(foreign.status).toBe(404);
    const foreignCorrection = await post(`/skills/${skill["id"]}/corrections`, {
      estimate: "acquired",
      expectedRevision: 1,
    });
    expect(foreignCorrection.status).toBe(404);
    const foreignHistory = await get(`/skills/${skill["id"]}/observations`);
    expect(foreignHistory.status).toBe(404);
    currentSession = { id: ownerId, role: "learner" };
    // The owner's projection is untouched by the foreign attempts.
    const untouched = await getSkillMastery(
      masteryRepo,
      principalOf(ownerId),
      String(skill["id"]),
    );
    expect(untouched.state).toBe("partial");
    expect(untouched.revision).toBe(1);
  });

  it("returns 404 for unknown skills and invalid ids", async () => {
    const missing = await get(`/skills/${randomUUID()}`);
    expect(missing.status).toBe(404);
    expect(missing.body["error"]).toBe("NOT_FOUND");
    const invalid = await get(`/skills/not-a-uuid`);
    expect(invalid.status).toBe(400);
    const missingHistory = await get(`/skills/${randomUUID()}/observations`);
    expect(missingHistory.status).toBe(404);
    const missingCorrection = await post(
      `/skills/${randomUUID()}/corrections`,
      {
        estimate: "partial",
        expectedRevision: 0,
      },
    );
    expect(missingCorrection.status).toBe(404);
  });

  it("requires the same-origin guard on corrections", async () => {
    const skill = await createSkill("Explain gauge fixing");
    const response = await masteryApp.request(
      `/api/mastery/skills/${skill["id"]}/corrections`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ estimate: "partial", expectedRevision: 0 }),
      },
    );
    expect(response.status).toBe(403);
    expect(((await response.json()) as JsonBody)["error"]).toBe(
      "ORIGIN_REQUIRED",
    );
  });
});
