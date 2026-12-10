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
  "ink client recovery against real PostgreSQL",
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
    const currentUser: string | null = ownerId;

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

    // eslint-disable-next-line @typescript-eslint/no-unused-vars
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

    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const deleteOp = (baseSeq: number, opId = randomUUID()) => ({
      opId,
      kind: "delete" as const,
      ...page,
      annotationId,
      baseSeq,
      deletedAtMs: 5_000,
    });

    // eslint-disable-next-line @typescript-eslint/no-unused-vars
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
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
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

    /**
     * Integrated recovery slice: the *real* web outbox module, the *real* HTTP
     * surface and *real* PostgreSQL, carrying the exact bytes the native shell
     * emits. Offline capture -> sign-out/server switch (browser storage gone,
     * device mirror kept) -> original account reconnect -> fresh-client restore.
     * No fixture stands in for a tier: only the native capture itself is synthetic.
     */
    it("recovers an offline snapshot through a server switch and restores it on a fresh client", async () => {
      const outbox = (await import(
        /* @vite-ignore */ new URL(
          "../../../web/src/annotationSync.ts",
          import.meta.url,
        ).href
      )) as {
        applyPageSnapshot: (
          accountId: string,
          scope: unknown,
          annotations: { id: string; payload: unknown }[],
          options: { complete: boolean; emitSeq?: number },
          env: unknown,
        ) => unknown;
        syncInk: (
          accountId: string,
          env: unknown,
        ) => Promise<{ applied: number; failed: boolean }>;
        stopInkSync: (accountId: string) => void;
        exportOutbox: (accountId: string, env: unknown) => string;
        importOutbox: (
          accountId: string,
          raw: string | null,
          env: unknown,
        ) => number;
        restorePageInk: (
          accountId: string,
          scope: unknown,
          env: unknown,
          live?: () => boolean,
        ) => Promise<{
          annotations: { id: string; payload: unknown }[];
          error: string | null;
        }>;
        committedEmitSeq: (
          accountId: string,
          scope: unknown,
          env: unknown,
        ) => number;
      };

      function storage() {
        const data = new Map<string, string>();
        return {
          getItem: (key: string) => data.get(key) ?? null,
          setItem: (key: string, value: string) => {
            data.set(key, value);
          },
        };
      }

      // The same HTTP contract the browser uses, straight into the real app.
      const pageScope = {
        documentId,
        revisionId,
        layoutId: "layout-integrated",
        pageId: "page-integrated",
      };
      const api = {
        submit: async (ops: unknown[]) => {
          const response = await inkApp.request("/api/ink/operations", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              origin: "http://localhost:3000",
            },
            body: JSON.stringify({ ops }),
          });
          if (response.status !== 200)
            throw new Error(`submit failed: ${response.status}`);
          return ((await response.json()) as AckBody).acks ?? [];
        },
        listPage: async (scope: typeof pageScope, after: string | null) => {
          const response = await inkApp.request(
            pageQuery(
              scope,
              after === null ? "" : `&after=${encodeURIComponent(after)}`,
            ),
          );
          if (response.status !== 200)
            throw new Error(`list failed: ${response.status}`);
          const body = (await response.json()) as PageBody;
          return {
            annotations: body.annotations ?? [],
            nextAfter: body.nextAfter ?? null,
          };
        },
      };

      const annotations = NATIVE_FIXTURE.annotations.map((annotation) => ({
        id: annotation.annotationId,
        payload: {
          ...annotation.payload,
          anchor:
            annotation.payload.anchor.kind === "block"
              ? { kind: "block", blockId }
              : { kind: "page" },
        },
      }));

      // 1. Offline capture: queued on the device, no server contact.
      const device = storage();
      const offlineApi: typeof api = {
        submit: async () => {
          throw new Error("offline");
        },
        listPage: api.listPage,
      };
      let env = { storage: device, api: offlineApi };
      outbox.applyPageSnapshot(
        ownerId,
        pageScope,
        annotations,
        { complete: true, emitSeq: 1 },
        env,
      );
      const offline = await outbox.syncInk(ownerId, env);
      expect(offline.failed).toBe(true);
      expect(outbox.committedEmitSeq(ownerId, pageScope, env)).toBe(0);

      // 2. Sign-out and server switch: browser storage is gone, the device mirror is not.
      const stash = outbox.exportOutbox(ownerId, env);
      outbox.stopInkSync(ownerId);
      const wiped = storage();
      env = { storage: wiped, api };
      expect(outbox.importOutbox(ownerId, stash, env)).toBe(annotations.length);

      // 3. Reconnect: the recovered operation applies to real PostgreSQL.
      const synced = await outbox.syncInk(ownerId, env);
      expect(synced.failed).toBe(false);
      expect(synced.applied).toBe(2);
      expect(outbox.committedEmitSeq(ownerId, pageScope, env)).toBe(1);
      const rows = await asOwner(
        `SELECT id FROM app.ink_annotations
         WHERE owner_id = $1 AND layout_id = $2 AND page_id = $3 AND deleted = false
         ORDER BY id`,
        [ownerId, pageScope.layoutId, pageScope.pageId],
      );
      expect((rows as { id: string }[]).map((row) => row.id).sort()).toEqual(
        annotations.map((annotation) => annotation.id).sort(),
      );

      // 4. A fresh authorized client with empty storage restores the same vectors.
      const fresh = storage();
      const restored = await outbox.restorePageInk(ownerId, pageScope, {
        storage: fresh,
        api,
      });
      expect(restored.error).toBeNull();
      expect(restored.annotations).toHaveLength(annotations.length);
      for (const annotation of annotations) {
        const copy = restored.annotations.find(
          (candidate) => candidate.id === annotation.id,
        );
        expect(copy?.payload).toStrictEqual(annotation.payload);
      }

      // 5. Nothing is resent once the queue is converged.
      const again = await outbox.syncInk(ownerId, env);
      expect(again.applied).toBe(0);
      expect(again.failed).toBe(false);
    });
  },
);
