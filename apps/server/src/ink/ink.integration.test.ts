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

/**
 * Deterministic synthetic-pen fixture emitted by the native encoder
 * (apps/android/reader) and replayed here, so the shell, the outbox and the
 * server agree on the exact bytes: vectors, tools, order, timestamps, anchor.
 */
interface NativeFixture {
  page: {
    documentId: string;
    revisionId: string;
    layoutId: string;
    pageId: string;
  };
  annotations: {
    annotationId: string;
    payload: {
      version: 1;
      anchor: { kind: "page" } | { kind: "block"; blockId: string };
      strokes: {
        id: string;
        tool: "pen" | "eraser";
        order: number;
        samples: unknown[];
      }[];
      createdAtMs: number;
      updatedAtMs: number;
    };
  }[];
}

const NATIVE_FIXTURE: NativeFixture = JSON.parse(
  readFileSync(
    join(
      dirname(fileURLToPath(import.meta.url)),
      "..",
      "..",
      "..",
      "..",
      "fixtures",
      "ink",
      "native-annotation-payload.json",
    ),
    "utf8",
  ),
) as NativeFixture;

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

interface AckBody {
  acks?: {
    opId: string;
    annotationId: string;
    outcome: string;
    seq: number;
    reason: string | null;
    replayed: boolean;
  }[];
  error?: string;
  message?: string;
}

interface PageBody {
  annotations?: {
    id: string;
    seq: number;
    deleted: boolean;
    layoutId: string;
    pageId: string;
    payload: {
      version: number;
      anchor: { kind: "page" } | { kind: "block"; blockId: string };
      strokes: {
        id: string;
        tool: string;
        order: number;
        samples: unknown[];
      }[];
      createdAtMs: number;
      updatedAtMs: number;
    } | null;
  }[];
  nextAfter?: string | null;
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

    // The session stub reads mutable state so one app instance can be exercised as
    // two accounts (isolation) and as a disabled account.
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

    const penStrokes = (count = 1) =>
      Array.from({ length: count }, (_, index) => ({
        id: `stroke-${index}`,
        tool: "pen" as const,
        order: index,
        samples: [
          [0.1 + index * 0.01, 0.2, 0, 0.55],
          [0.18 + index * 0.01, 0.26, 9, 0.6],
        ],
      }));

    const putOp = (
      overrides: Partial<{
        opId: string;
        baseSeq: number;
        annotationId: string;
        layoutId: string;
        pageId: string;
        documentId: string;
        revisionId: string;
        payload: Record<string, unknown>;
      }> = {},
    ) => ({
      opId: overrides.opId ?? randomUUID(),
      kind: "put" as const,
      ...page,
      documentId: overrides.documentId ?? page.documentId,
      revisionId: overrides.revisionId ?? page.revisionId,
      layoutId: overrides.layoutId ?? page.layoutId,
      pageId: overrides.pageId ?? page.pageId,
      annotationId: overrides.annotationId ?? annotationId,
      baseSeq: overrides.baseSeq ?? 0,
      payload: overrides.payload ?? {
        version: 1,
        anchor: { kind: "block" as const, blockId },
        strokes: penStrokes(),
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
        body: (await response.json()) as AckBody,
      };
    };

    const pageQuery = (scope = page, extra = "") =>
      `/api/ink/annotations?documentId=${scope.documentId}&revisionId=${scope.revisionId}&layoutId=${scope.layoutId}&pageId=${scope.pageId}${extra}`;

    const list = async (scope = page, extra = "") => {
      const response = await inkApp.request(pageQuery(scope, extra));
      return {
        status: response.status,
        body: (await response.json()) as PageBody,
      };
    };

    /** Reads every page of one page identity, proving nothing is truncated. */
    const listAll = async (scope = page) => {
      const all: NonNullable<PageBody["annotations"]> = [];
      let after: string | null = null;
      for (let guard = 0; guard < 40; guard += 1) {
        const extra =
          after === null
            ? "&limit=5"
            : `&limit=5&after=${encodeURIComponent(after)}`;
        const result = await list(scope, extra);
        expect(result.status).toBe(200);
        all.push(...(result.body.annotations ?? []));
        after = result.body.nextAfter ?? null;
        if (after === null) return all;
      }
      throw new Error("pagination did not terminate");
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
      // One immutable published revision whose AST contains exactly one block id.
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
        expect((await post([putOp()])).status).toBe(401);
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
        replayed: false,
      });

      const listed = await listAll();
      expect(listed).toHaveLength(1);
      expect(listed[0]).toMatchObject({
        id: annotationId,
        seq: 1,
        deleted: false,
      });
      expect(listed[0]?.payload?.strokes.map((s) => s.id)).toEqual([
        "stroke-0",
      ]);

      const second = await post([putOp({ baseSeq: 1 })]);
      expect(second.body.acks?.[0]).toMatchObject({
        outcome: "applied",
        seq: 2,
      });
      expect((await listAll())[0]?.seq).toBe(2);
    });

    it("replays an applied operation from the log without applying it twice", async () => {
      const opId = randomUUID();
      const op = putOp({ opId, baseSeq: 2 });
      const first = await post([op]);
      expect(first.body.acks?.[0]).toMatchObject({
        outcome: "applied",
        seq: 3,
        replayed: false,
      });
      const replay = await post([op]);
      expect(replay.status).toBe(200);
      expect(replay.body.acks?.[0]).toMatchObject({
        outcome: "applied",
        seq: 3,
        replayed: true,
      });
      expect((await listAll())[0]?.seq).toBe(3);
    });

    it("rejects a reused operation id carrying different content", async () => {
      const opId = randomUUID();
      const first = putOp({ opId, baseSeq: 3 });
      expect((await post([first])).body.acks?.[0]).toMatchObject({
        outcome: "applied",
        seq: 4,
      });
      // Same id, different bytes (an extra stroke): must never be applied again.
      const mutated = putOp({
        opId,
        baseSeq: 3,
        payload: {
          version: 1,
          anchor: { kind: "block", blockId },
          strokes: penStrokes(2),
          createdAtMs: 1_000,
          updatedAtMs: 3_000,
        },
      });
      const reused = await post([mutated]);
      expect(reused.body.acks?.[0]).toMatchObject({
        outcome: "rejected",
        seq: 0,
        replayed: true,
        reason: "Operation id reused with different content.",
      });
      const stored = (await listAll())[0]!;
      expect(stored.seq).toBe(4);
      expect(stored.payload?.strokes).toHaveLength(1);
    });

    it("replays a recorded stale or rejected refusal as that refusal, never as success", async () => {
      const staleOp = putOp({ baseSeq: 1 });
      const staleFirst = await post([staleOp]);
      expect(staleFirst.body.acks?.[0]).toMatchObject({
        outcome: "stale",
        seq: 4,
        replayed: false,
      });
      const staleReplay = await post([staleOp]);
      expect(staleReplay.body.acks?.[0]).toMatchObject({
        outcome: "stale",
        seq: 4,
        replayed: true,
      });

      const rejectedOp = putOp({
        documentId: randomUUID(),
        revisionId: randomUUID(),
      });
      expect((await post([rejectedOp])).body.acks?.[0]).toMatchObject({
        outcome: "rejected",
        replayed: false,
      });
      const rejectedReplay = await post([rejectedOp]);
      expect(rejectedReplay.body.acks?.[0]).toMatchObject({
        outcome: "rejected",
        replayed: true,
        reason: "Unknown document revision for this account.",
      });
    });

    it("refuses a stale write and keeps the newer stored version", async () => {
      const stale = await post([putOp({ baseSeq: 1 })]);
      expect(stale.body.acks?.[0]).toMatchObject({
        outcome: "stale",
        seq: 4,
        reason: "Newer annotation version on the server.",
      });
      expect((await listAll())[0]?.seq).toBe(4);
    });

    it("refuses a destructive operation aimed at a newer version", async () => {
      const conflicting = await post([deleteOp(3)]);
      expect(conflicting.body.acks?.[0]).toMatchObject({
        outcome: "stale",
        seq: 4,
      });
      const kept = (await listAll())[0]!;
      expect(kept.deleted).toBe(false);
      expect(kept.payload).not.toBeNull();
    });

    it("tombstones at the acknowledged sequence and converges on repeats", async () => {
      const removed = await post([deleteOp(4)]);
      expect(removed.body.acks?.[0]).toMatchObject({
        outcome: "applied",
        seq: 5,
      });
      const listed = (await listAll())[0]!;
      expect(listed).toMatchObject({ seq: 5, deleted: true });
      expect(listed.payload).toBeNull();

      const again = await post([deleteOp(5)]);
      expect(again.body.acks?.[0]).toMatchObject({
        outcome: "applied",
        seq: 5,
      });
      expect((await listAll())[0]?.seq).toBe(5);
    });

    it("never resurrects a tombstoned annotation", async () => {
      const resurrect = await post([putOp({ baseSeq: 5 })]);
      expect(resurrect.body.acks?.[0]).toMatchObject({
        outcome: "rejected",
        seq: 0,
        reason:
          "Annotation is deleted; new ink needs a new annotation identity.",
      });
      expect((await listAll())[0]).toMatchObject({ deleted: true, seq: 5 });
    });

    it("keeps several independent annotations on one page and pages the listing completely", async () => {
      const ids: string[] = [];
      for (let index = 0; index < 12; index += 1) {
        const id = randomUUID();
        ids.push(id);
        const result = await post([putOp({ annotationId: id })]);
        expect(result.body.acks?.[0]).toMatchObject({
          outcome: "applied",
          seq: 1,
        });
      }
      const all = await listAll();
      expect(all).toHaveLength(13); // 12 new + the tombstoned original
      for (const id of ids) expect(all.some((a) => a.id === id)).toBe(true);
      // A default page is bounded and advertises more: nothing is silently lost.
      const firstPage = await list(page);
      expect(firstPage.body.annotations).toHaveLength(13);
      expect(firstPage.body.nextAfter).toBeNull();
      const limited = await list(page, "&limit=5");
      expect(limited.body.annotations).toHaveLength(5);
      expect(limited.body.nextAfter).not.toBeNull();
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
      // The third operation is a repeated tombstone at its acknowledged version:
      // converged, so it stays at 5 instead of bumping the sequence again.
      expect(result.body.acks?.map((a) => a.seq)).toEqual([1, 5, 5]);
    });

    it("validates the block anchor against the immutable revision AST", async () => {
      const unknownBlock = await post([
        putOp({
          annotationId: randomUUID(),
          payload: {
            version: 1,
            anchor: { kind: "block", blockId: randomUUID() },
            strokes: penStrokes(),
            createdAtMs: 1_000,
            updatedAtMs: 2_000,
          },
        }),
      ]);
      expect(unknownBlock.body.acks?.[0]).toMatchObject({
        outcome: "rejected",
        reason: "Block anchor is not part of this revision.",
      });
      const pageAnchor = await post([
        putOp({
          annotationId: randomUUID(),
          payload: {
            version: 1,
            anchor: { kind: "page" },
            strokes: penStrokes(),
            createdAtMs: 1_000,
            updatedAtMs: 2_000,
          },
        }),
      ]);
      expect(pageAnchor.body.acks?.[0]).toMatchObject({
        outcome: "applied",
        seq: 1,
      });
    });

    it("rejects an operation pinned to another owner's document revision", async () => {
      const foreign = putOp({
        annotationId: randomUUID(),
        documentId: randomUUID(),
        revisionId: randomUUID(),
      });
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

    it("rejects malformed geometry before anything is stored", async () => {
      const outside = await post([
        putOp({
          annotationId: randomUUID(),
          payload: {
            version: 1,
            anchor: { kind: "page" },
            strokes: [
              {
                id: "s-x",
                tool: "pen",
                order: 0,
                samples: [[1.5, 0.2, 0, 0.5]],
              },
            ],
            createdAtMs: 1_000,
            updatedAtMs: 2_000,
          },
        }),
      ]);
      expect(outside.status).toBe(400);
      expect(outside.body.error).toBe("VALIDATION_ERROR");
      expect((await post([])).status).toBe(400);
    });

    it("bounds the request body before parsing it", async () => {
      const response = await inkApp.request("/api/ink/operations", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost:3000",
        },
        body: JSON.stringify({ ops: [], padding: "x".repeat(1_100_000) }),
      });
      expect(response.status).toBe(413);
      expect(((await response.json()) as { error: string }).error).toBe(
        "REQUEST_TOO_LARGE",
      );
    });

    it("isolates owners: another account sees nothing and cannot write", async () => {
      currentUser = otherOwnerId;
      try {
        expect((await list(page)).body.annotations).toEqual([]);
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

    it("restores a deterministic native snapshot byte for byte on a fresh client", async () => {
      const nativePage = {
        documentId,
        revisionId,
        layoutId: "layout-native",
        pageId: "page-native",
      };
      const expected = NATIVE_FIXTURE.annotations.map((annotation) => ({
        id: annotation.annotationId,
        payload: {
          ...annotation.payload,
          anchor:
            annotation.payload.anchor.kind === "block"
              ? { kind: "block" as const, blockId }
              : { kind: "page" as const },
        },
      }));
      const ops = expected.map((annotation) =>
        putOp({
          annotationId: annotation.id,
          layoutId: nativePage.layoutId,
          pageId: nativePage.pageId,
          payload: annotation.payload,
        }),
      );

      const applied = await post(ops);
      expect(applied.status).toBe(200);
      expect(applied.body.acks?.map((ack) => ack.outcome)).toEqual([
        "applied",
        "applied",
      ]);
      expect(applied.body.acks?.map((ack) => ack.seq)).toEqual([1, 1]);

      // A fresh authorized client (a new app instance, no local state) reads the
      // page back and gets the native vectors unchanged.
      const freshClient = buildApp();
      const listed = await freshClient.request(pageQuery(nativePage));
      expect(listed.status).toBe(200);
      const body = (await listed.json()) as PageBody;
      expect(body.nextAfter).toBeNull();
      const restored = (body.annotations ?? []).map((annotation) => ({
        id: annotation.id,
        payload: annotation.payload,
      }));
      expect(restored).toHaveLength(expected.length);
      for (const annotation of expected) {
        const stored = restored.find(
          (candidate) => candidate.id === annotation.id,
        );
        expect(stored?.payload).toStrictEqual(annotation.payload);
      }

      // Replaying the identical operations (a lost acknowledgement) is answered from
      // the operation log and changes nothing.
      const replay = await post(ops);
      expect(
        replay.body.acks?.every(
          (ack) => ack.replayed && ack.outcome === "applied",
        ),
      ).toBe(true);
      const afterReplay = await list(nativePage);
      expect(
        afterReplay.body.annotations?.map((annotation) => annotation.seq),
      ).toEqual([1, 1]);
    });

    it("keeps the earliest capture time when a later writer re-sends an annotation", async () => {
      const scope = {
        documentId,
        revisionId,
        layoutId: "layout-time",
        pageId: "page-time",
      };
      const id = randomUUID();
      const payload = {
        version: 1 as const,
        anchor: { kind: "page" as const },
        strokes: penStrokes(),
        createdAtMs: 1_700_000_000_000,
        updatedAtMs: 1_700_000_000_500,
      };
      const first = await post([
        putOp({ annotationId: id, ...scope, payload }),
      ]);
      expect(first.body.acks?.[0]).toMatchObject({
        outcome: "applied",
        seq: 1,
      });

      const later = await post([
        putOp({
          annotationId: id,
          ...scope,
          baseSeq: 1,
          payload: {
            ...payload,
            strokes: penStrokes(2),
            createdAtMs: 1_700_000_900_000,
            updatedAtMs: 1_700_000_900_000,
          },
        }),
      ]);
      expect(later.body.acks?.[0]).toMatchObject({
        outcome: "applied",
        seq: 2,
      });
      const stored = (await list(scope)).body.annotations?.[0];
      // Capture time belongs to the identity: a late writer cannot move it forward.
      expect(stored?.payload?.createdAtMs).toBe(1_700_000_000_000);
      expect(stored?.payload?.strokes).toHaveLength(2);
    });

    it("requires a complete page identity and a valid cursor on the read path", async () => {
      const missing = await inkApp.request(
        `/api/ink/annotations?documentId=${documentId}&revisionId=${revisionId}`,
      );
      expect(missing.status).toBe(400);
      expect((await list(page, "&after=not-a-uuid")).status).toBe(400);
    });
  },
);
