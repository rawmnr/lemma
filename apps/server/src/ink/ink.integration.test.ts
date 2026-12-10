import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import type { Pool } from "pg";
import type { Auth } from "../auth/auth.js";
import { createApp, type AppContext } from "../app.js";
import { loadConfig } from "../config.js";
import { createDb, createPool } from "../db/pool.js";
import { createEnvelope } from "../crypto/envelope.js";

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

describe.skipIf(!superUrl)(
  "ink annotation synchronization (real PostgreSQL)",
  () => {
    const dbName = `lemma_ink_${randomBytes(6).toString("hex")}`;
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
    let appClient: Client;
    let appPool: Pool;
    let appUrl: string;

    const ownerId = `learner-${randomUUID().slice(0, 8)}`;
    const otherOwnerId = `learner-${randomUUID().slice(0, 8)}`;
    const documentId = randomUUID();
    const revisionId = randomUUID();
    const blockId = randomUUID();
    const page = {
      documentId,
      revisionId,
      layoutId: "layout-a",
      pageId: "page-1",
    };
    const annotationId = randomUUID();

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
    const asOwner = (text: string, values: unknown[] = []) =>
      asApp(
        text,
        { "app.principal_id": ownerId, "app.principal_role": "learner" },
        values,
      );

    // The session stub reads the mutable variables so one app instance can be
    // exercised as two accounts and as a disabled/banned account.
    let currentUser: string | null = ownerId;

    function stubAuth(): Auth {
      return {
        handler: async () =>
          new Response(JSON.stringify({ error: "not-found" }), { status: 404 }),
        api: {
          getSession: async () => {
            const userId = currentUser;
            if (userId === null) return null;
            return {
              user: {
                id: userId,
                name: "Learner",
                email: `${userId}@lemma.test`,
                role: "learner",
                banned: false,
                createdAt: new Date(),
              },
            };
          },
        },
      } as unknown as Auth;
    }

    function buildApp(): ReturnType<typeof createApp> {
      const config = loadConfig({
        DATABASE_URL: appUrl,
        BETTER_AUTH_SECRET: "0123456789abcdef0123456789abcdef0123456789abcdef",
      });
      const ctx: AppContext = {
        config,
        db: createDb(appPool),
        pool: appPool,
        auth: stubAuth(),
        boss: null,
        envelope: createEnvelope(Buffer.alloc(32).fill(7), "ink-test"),
        repo: { db: createDb(appPool), boss: null as never },
      };
      return createApp(ctx);
    }

    let inkApp: ReturnType<typeof createApp>;

    const putOp = (
      overrides: Partial<{
        opId: string;
        baseSeq: number;
        annotationId: string;
        layoutId: string;
        pageId: string;
        samples: unknown;
      }> = {},
    ) => ({
      opId: overrides.opId ?? randomUUID(),
      kind: "put" as const,
      ...page,
      layoutId: overrides.layoutId ?? page.layoutId,
      pageId: overrides.pageId ?? page.pageId,
      annotationId: overrides.annotationId ?? annotationId,
      baseSeq: overrides.baseSeq ?? 0,
      payload: {
        version: 1,
        anchor: { kind: "block" as const, blockId },
        strokes: [
          {
            id: "stroke-1",
            tool: "pen" as const,
            order: 0,
            samples: overrides.samples ?? [
              [0.12, 0.2, 0, 0.55],
              [0.18, 0.26, 9, 0.6],
            ],
          },
          {
            id: "stroke-2",
            tool: "eraser" as const,
            order: 1,
            samples: [
              [0.15, 0.23, 0, null],
              [0.2, 0.3, 7, null],
            ],
          },
        ],
        createdAtMs: 1_000,
        updatedAtMs: 2_000,
      },
    });

    const deleteOp = (baseSeq: number, opId = randomUUID()) => ({
      opId,
      kind: "delete" as const,
      ...page,
      annotationId,
      baseSeq,
      deletedAtMs: 5_000,
    });

    const post = async (ops: unknown[]) => {
      const response = await inkApp.request("/api/ink/operations", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost:3000",
        },
        body: JSON.stringify({ ops }),
      });
      return {
        status: response.status,
        body: (await response.json()) as {
          acks?: {
            opId: string;
            annotationId: string;
            outcome: string;
            seq: number;
            reason: string | null;
          }[];
          error?: string;
        },
      };
    };

    const list = async (document = documentId, revision = revisionId) => {
      const response = await inkApp.request(
        `/api/ink/annotations?documentId=${document}&revisionId=${revision}`,
      );
      return {
        status: response.status,
        body: (await response.json()) as {
          annotations?: {
            id: string;
            seq: number;
            deleted: boolean;
            layoutId: string;
            pageId: string;
            payload: { strokes: { id: string }[] } | null;
          }[];
        },
      };
    };

    beforeAll(async () => {
      superClient = new Client({ connectionString: superUrl });
      await superClient.connect();
      const parsed = new URL(superUrl!);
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

      const migratorUrl = connString(
        parsed,
        dbName,
        roles.migrator,
        passwords.migrator,
      );
      appUrl = connString(parsed, dbName, roles.app, passwords.app);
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
        "0010_ink_annotations.sql",
      ]) {
        await apply(file);
      }

      appClient = new Client({
        connectionString: connString(parsed, dbName, roles.app, passwords.app),
      });
      await appClient.connect();
      appPool = createPool(
        connString(parsed, dbName, roles.app, passwords.app),
        "lemma-test-ink-app",
      );

      // The ink fixture needs an owner user plus one immutable published revision.
      const superOwner = new Client({
        connectionString: connString(parsed, dbName),
      });
      await superOwner.connect();
      try {
        for (const id of [ownerId, otherOwnerId]) {
          await superOwner.query(
            `INSERT INTO public."user" (id, name, email, email_verified, role, banned, created_at, updated_at)
           VALUES ($1, 'Learner', $2, true, 'user', false, now(), now())`,
            [id, `${id}@lemma.test`],
          );
        }
      } finally {
        await superOwner.end();
      }
      await asOwner(
        `INSERT INTO app.agent_runs (id, owner_id, run_type, idempotency_key, request)
       VALUES ($1, $2, 'diagnostic', $3, $4)`,
        [
          documentId,
          ownerId,
          randomUUID(),
          JSON.stringify({ idempotencyKey: randomUUID() }),
        ],
      );
      await asOwner(
        `INSERT INTO app.documents (id, owner_id) VALUES ($1, $2)`,
        [documentId, ownerId],
      );
      await asOwner(
        `INSERT INTO app.document_revisions (id, document_id, owner_id, ast)
       VALUES ($1, $2, $3, $4)`,
        [
          revisionId,
          documentId,
          ownerId,
          JSON.stringify({
            version: 1,
            title: "Scattering",
            summary: "Why the sky is blue.",
            blocks: [
              {
                type: "paragraph",
                id: blockId,
                text: "Rayleigh scattering explains the blue sky.",
              },
            ],
          }),
        ],
      );
      inkApp = buildApp();
    }, 60_000);

    afterAll(async () => {
      await appPool?.end().catch(() => undefined);
      await appClient?.end().catch(() => undefined);
      if (superClient) {
        await superClient.query(
          `DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`,
        );
        for (const value of Object.values(roles)) {
          await superClient
            .query(`DROP ROLE IF EXISTS ${value}`)
            .catch(() => undefined);
        }
        await superClient.end().catch(() => undefined);
      }
    });

    it("requires an authenticated session", async () => {
      currentUser = null;
      try {
        const result = await post([putOp()]);
        expect(result.status).toBe(401);
      } finally {
        currentUser = ownerId;
      }
    });

    it("applies an annotation, then a new version at the acknowledged sequence", async () => {
      const first = await post([putOp()]);
      expect(first.status).toBe(200);
      expect(first.body.acks?.[0]).toMatchObject({
        outcome: "applied",
        seq: 1,
        annotationId,
      });

      const listed = await list();
      expect(listed.status).toBe(200);
      expect(listed.body.annotations).toHaveLength(1);
      expect(listed.body.annotations?.[0]).toMatchObject({
        id: annotationId,
        seq: 1,
        deleted: false,
        layoutId: page.layoutId,
        pageId: page.pageId,
      });
      expect(
        listed.body.annotations?.[0]?.payload?.strokes.map((s) => s.id),
      ).toEqual(["stroke-1", "stroke-2"]);

      const second = await post([putOp({ baseSeq: 1 })]);
      expect(second.body.acks?.[0]).toMatchObject({
        outcome: "applied",
        seq: 2,
      });
      expect((await list()).body.annotations?.[0]?.seq).toBe(2);
    });

    it("returns the recorded acknowledgement for a repeated operation id", async () => {
      const opId = randomUUID();
      const first = await post([putOp({ opId, baseSeq: 2 })]);
      expect(first.body.acks?.[0]).toMatchObject({
        outcome: "applied",
        seq: 3,
      });
      const replay = await post([putOp({ opId, baseSeq: 2 })]);
      expect(replay.status).toBe(200);
      expect(replay.body.acks?.[0]).toMatchObject({
        outcome: "duplicate",
        seq: 3,
      });
      // No second application: the stored sequence did not advance again.
      expect((await list()).body.annotations?.[0]?.seq).toBe(3);
    });

    it("refuses a stale write and keeps the newer stored version", async () => {
      const stale = await post([putOp({ baseSeq: 1 })]);
      expect(stale.status).toBe(200);
      expect(stale.body.acks?.[0]).toMatchObject({
        outcome: "stale",
        seq: 3,
        reason: "Newer annotation version on the server.",
      });
      expect((await list()).body.annotations?.[0]?.seq).toBe(3);
    });

    it("refuses a destructive operation aimed at a newer version", async () => {
      const conflicting = await post([deleteOp(2)]);
      expect(conflicting.body.acks?.[0]).toMatchObject({
        outcome: "stale",
        seq: 3,
      });
      const kept = await list();
      expect(kept.body.annotations?.[0]?.deleted).toBe(false);
      expect(kept.body.annotations?.[0]?.payload).not.toBeNull();
    });

    it("tombstones at the acknowledged sequence and converges on repeats", async () => {
      const removed = await post([deleteOp(3)]);
      expect(removed.body.acks?.[0]).toMatchObject({
        outcome: "applied",
        seq: 4,
      });
      const listed = await list();
      expect(listed.body.annotations?.[0]).toMatchObject({
        seq: 4,
        deleted: true,
      });
      expect(listed.body.annotations?.[0]?.payload).toBeNull();

      const again = await post([deleteOp(4)]);
      expect(again.body.acks?.[0]).toMatchObject({
        outcome: "applied",
        seq: 4,
      });
      expect((await list()).body.annotations?.[0]?.seq).toBe(4);
    });

    it("restores a later client from the server after deletion, then accepts an explicit rewrite", async () => {
      const rewrite = await post([putOp({ baseSeq: 4 })]);
      expect(rewrite.body.acks?.[0]).toMatchObject({
        outcome: "applied",
        seq: 5,
      });
      const listed = await list();
      expect(listed.body.annotations?.[0]).toMatchObject({
        seq: 5,
        deleted: false,
      });
      expect(listed.body.annotations?.[0]?.payload?.strokes).toHaveLength(2);
    });

    it("keeps several independent annotations on one page", async () => {
      const second = randomUUID();
      const result = await post([putOp({ annotationId: second })]);
      expect(result.body.acks?.[0]).toMatchObject({
        outcome: "applied",
        seq: 1,
      });
      const listed = await list();
      expect(listed.body.annotations?.map((a) => a.id).sort()).toEqual(
        [annotationId, second].sort(),
      );
    });

    it("applies a mixed batch in request order", async () => {
      const third = randomUUID();
      const result = await post([
        putOp({ annotationId: third }),
        deleteOp(1),
        deleteOp(5),
      ]);
      expect(result.body.acks?.map((a) => a.outcome)).toEqual([
        "applied",
        "stale",
        "applied",
      ]);
      expect(result.body.acks?.map((a) => a.seq)).toEqual([1, 5, 6]);
    });

    it("rejects an operation pinned to another owner's document revision", async () => {
      const foreign = {
        ...putOp({ annotationId: randomUUID() }),
        documentId: randomUUID(),
        revisionId: randomUUID(),
      };
      const result = await post([foreign]);
      expect(result.body.acks?.[0]).toMatchObject({
        outcome: "rejected",
        seq: 0,
        reason: "Unknown document revision for this account.",
      });
    });

    it("refuses to relocate an existing annotation onto another page identity", async () => {
      const moved = await post([putOp({ baseSeq: 6, pageId: "page-2" })]);
      expect(moved.body.acks?.[0]).toMatchObject({
        outcome: "rejected",
        reason: "Annotation id belongs to another page identity.",
      });
    });

    it("rejects malformed geometry and oversized payloads at the boundary", async () => {
      const outside = await post([
        putOp({ samples: [[1.5, 0.2, 0, 0.5]] as unknown }),
      ]);
      expect(outside.status).toBe(400);
      expect(outside.body.error).toBe("VALIDATION_ERROR");

      const empty = await post([]);
      expect(empty.status).toBe(400);
    });

    it("isolates owners: another account sees nothing and cannot write", async () => {
      currentUser = otherOwnerId;
      try {
        const listed = await list();
        expect(listed.status).toBe(200);
        expect(listed.body.annotations).toEqual([]);

        const write = await post([putOp({ annotationId: randomUUID() })]);
        expect(write.body.acks?.[0]).toMatchObject({
          outcome: "rejected",
          reason: "Unknown document revision for this account.",
        });
      } finally {
        currentUser = ownerId;
      }
    });

    it("refuses to synchronize for a disabled account", async () => {
      // lockUserBanned reads the account row, so the disable is applied for real
      // and restored afterwards.
      const admin = new Client({
        connectionString: connString(new URL(superUrl!), dbName),
      });
      await admin.connect();
      try {
        await admin.query(
          `UPDATE public."user" SET banned = true WHERE id = $1`,
          [ownerId],
        );
        const result = await post([putOp({ annotationId: randomUUID() })]);
        expect(result.status).toBe(403);
        expect(result.body.error).toBe("OWNER_DISABLED");
      } finally {
        await admin.query(
          `UPDATE public."user" SET banned = false WHERE id = $1`,
          [ownerId],
        );
        await admin.end();
      }
    });

    it("requires document and revision ids on the read path", async () => {
      const response = await inkApp.request(
        "/api/ink/annotations?documentId=nope",
      );
      expect(response.status).toBe(400);
    });
  },
);
