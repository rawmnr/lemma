import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import type { Pool } from "pg";
import {
  agentReadDocumentInputSchema,
  agentSearchLibraryInputSchema,
  MAX_AGENT_READ_RESULT_BYTES,
} from "@lemma/contracts";
import type { AgentReadDocumentResult } from "@lemma/contracts";
import { createDb, createPool } from "../db/pool.js";
import { ApiError } from "../http/errors.js";
import {
  readPublishedRevision,
  searchPublishedLibrary,
} from "./agent-document-read.js";
import type { DocumentRepo } from "./documents.js";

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

const serializedBytes = (value: unknown): number =>
  Buffer.byteLength(JSON.stringify(value), "utf8");

interface SeededDoc {
  documentId: string;
  revisionId: string;
  blockIds: string[];
}

describe.skipIf(!superUrl)("agent document reads (real PostgreSQL)", () => {
  const dbName = `lemma_agent_doc_read_${randomBytes(6).toString("hex")}`;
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
  let repo: DocumentRepo;

  const ownerId = `learner-${randomUUID().slice(0, 8)}`;
  const otherOwnerId = `learner-${randomUUID().slice(0, 8)}`;
  const ownerPrincipal = { id: ownerId, role: "learner" as const };
  const otherPrincipal = { id: otherOwnerId, role: "learner" as const };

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
  const asOther = (text: string, values: unknown[] = []) =>
    asApp(
      text,
      { "app.principal_id": otherOwnerId, "app.principal_role": "learner" },
      values,
    );

  const seedPublished = async (
    owner: string,
    run: () => { title: string; summary: string; blocks: { id: string }[] },
    publishedAt?: string,
    identity?: { documentId: string; revisionId: string },
  ): Promise<SeededDoc> => {
    const documentId = identity?.documentId ?? randomUUID();
    const revisionId = identity?.revisionId ?? randomUUID();
    const ast = run();
    const insert = async (as: typeof asOwner) => {
      await as(
        `INSERT INTO app.agent_runs (id, owner_id, run_type, idempotency_key, request)
         VALUES ($1, $2, 'document_generation', $3, $4)`,
        [
          documentId,
          owner,
          randomUUID(),
          JSON.stringify({ idempotencyKey: randomUUID() }),
        ],
      );
      await as(`INSERT INTO app.documents (id, owner_id) VALUES ($1, $2)`, [
        documentId,
        owner,
      ]);
      await as(
        `INSERT INTO app.document_revisions (id, document_id, owner_id, ast, published_at)
         VALUES ($1, $2, $3, $4, ${publishedAt ?? "now()"})`,
        [revisionId, documentId, owner, JSON.stringify(ast)],
      );
    };
    if (owner === otherOwnerId) {
      await insert(asOther);
    } else {
      await insert(asOwner);
    }
    return { documentId, revisionId, blockIds: ast.blocks.map((b) => b.id) };
  };

  /**
   * Two revisions inserted in one transaction so both inherit the same
   * `now()` (transaction start): exact-timestamp tie, resolved by id.
   */
  const seedTiePair = async (): Promise<[SeededDoc, SeededDoc]> => {
    const docs: SeededDoc[] = [];
    await appClient.query("BEGIN");
    try {
      await appClient.query(`SELECT set_config('app.principal_id', $1, true)`, [
        ownerId,
      ]);
      await appClient.query(
        `SELECT set_config('app.principal_role', $1, true)`,
        ["learner"],
      );
      for (let i = 0; i < 2; i += 1) {
        const documentId = randomUUID();
        const revisionId = randomUUID();
        const blockId = randomUUID();
        await appClient.query(
          `INSERT INTO app.agent_runs (id, owner_id, run_type, idempotency_key, request)
           VALUES ($1, $2, 'document_generation', $3, $4)`,
          [
            documentId,
            ownerId,
            randomUUID(),
            JSON.stringify({ idempotencyKey: randomUUID() }),
          ],
        );
        await appClient.query(
          `INSERT INTO app.documents (id, owner_id) VALUES ($1, $2)`,
          [documentId, ownerId],
        );
        await appClient.query(
          `INSERT INTO app.document_revisions (id, document_id, owner_id, ast)
           VALUES ($1, $2, $3, $4)`,
          [
            revisionId,
            documentId,
            ownerId,
            JSON.stringify({
              version: 1,
              title: i === 0 ? "Tie first" : "Tie second",
              summary: "Same exact timestamp.",
              blocks: [{ type: "paragraph", id: blockId, text: "tie" }],
            }),
          ],
        );
        docs.push({ documentId, revisionId, blockIds: [blockId] });
      }
      await appClient.query("COMMIT");
    } catch (error) {
      await appClient.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
    return [docs[0]!, docs[1]!];
  };

  let docA: SeededDoc;
  let docB: SeededDoc;
  let docC: SeededDoc;
  let foreignDoc: SeededDoc;
  let tie1: SeededDoc;
  let tie2: SeededDoc;
  const bulk: SeededDoc[] = [];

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
    ]) {
      await apply(file);
    }

    appClient = new Client({
      connectionString: connString(parsed, dbName, roles.app, passwords.app),
    });
    await appClient.connect();
    appPool = createPool(
      connString(parsed, dbName, roles.app, passwords.app),
      "lemma-test-agent-doc-read-app",
    );
    repo = { db: createDb(appPool) };
    const ownerDb = new Client({
      connectionString: connString(parsed, dbName),
    });
    await ownerDb.connect();
    try {
      for (const id of [ownerId, otherOwnerId]) {
        await ownerDb.query(
          `INSERT INTO public."user"
             (id, name, email, email_verified, role, banned, created_at, updated_at)
           VALUES ($1, 'Learner', $2, true, 'user', false, now(), now())`,
          [id, `${id}@lemma.test`],
        );
      }
    } finally {
      await ownerDb.end();
    }

    docA = await seedPublished(
      ownerId,
      () => ({
        version: 1,
        title: "Rayleigh Scattering",
        summary: "Why the sky is blue.",
        blocks: [
          {
            type: "paragraph",
            id: randomUUID(),
            text: "Light scatters off small particles.",
          },
          { type: "heading", id: randomUUID(), level: 2, text: "Mechanism" },
          {
            type: "code",
            id: randomUUID(),
            language: "python",
            code: "print('blue')",
          },
        ],
      }),
      "now() - interval '3 hours'",
    );
    docB = await seedPublished(
      ownerId,
      () => ({
        version: 1,
        title: "Osmosis and Diffusion",
        summary: "Water movement across membranes.",
        blocks: [
          { type: "paragraph", id: randomUUID(), text: "Osmosis is passive." },
          {
            type: "paragraph",
            id: randomUUID(),
            text: "Diffusion spreads solutes.",
          },
        ],
      }),
      "now() - interval '2 hours'",
    );
    docC = await seedPublished(
      ownerId,
      () => ({
        version: 1,
        title: "Definite integrals",
        summary: "Area under curves.",
        blocks: [
          { type: "equation", id: randomUUID(), latex: "\\int_a^b f(x) dx" },
        ],
      }),
      "now() - interval '1 hour'",
    );
    foreignDoc = await seedPublished(otherOwnerId, () => ({
      version: 1,
      title: "Private Notes",
      summary: "Secret content nobody else sees.",
      blocks: [{ type: "paragraph", id: randomUUID(), text: "top secret" }],
    }));
    [tie1, tie2] = await seedTiePair();
    for (let i = 0; i < 40; i += 1) {
      bulk.push(
        await seedPublished(
          ownerId,
          () => ({
            version: 1,
            title: `Bulk document ${i}`,
            summary: `S.${i} ` + "x".repeat(980),
            blocks: [{ type: "paragraph", id: randomUUID(), text: "bulk" }],
          }),
          `now() - interval '7 hours' - ${i} * interval '1 minute'`,
        ),
      );
    }
  }, 60_000);

  afterAll(async () => {
    await appPool?.end().catch(() => undefined);
    await appClient?.end().catch(() => undefined);
    if (superClient) {
      await superClient.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      for (const value of Object.values(roles)) {
        await superClient
          .query(`DROP ROLE IF EXISTS ${value}`)
          .catch(() => undefined);
      }
      await superClient.end().catch(() => undefined);
    }
  });

  describe("searchPublishedLibrary", () => {
    it("returns published metadata newest first with exact microsecond timestamps", async () => {
      const result = await searchPublishedLibrary(repo, ownerPrincipal, {
        q: "",
        limit: 20,
      });
      expect(serializedBytes(result)).toBeLessThanOrEqual(32768);
      expect(result.items).toHaveLength(20);
      expect(result.next).not.toBeNull();
      expect(/\.\d{6}Z$/.test(result.items[0]!.publishedAt)).toBe(true);
      expect(result.items[0]).toMatchObject({
        id: expect.any(String),
        revisionId: expect.any(String),
        title: expect.any(String),
        summary: expect.any(String),
      });
      for (const item of result.items) {
        expect(item.id).not.toBe(foreignDoc.documentId);
      }
    });

    it("matches title and summary literally and case-insensitively", async () => {
      const lower = await searchPublishedLibrary(repo, ownerPrincipal, {
        q: "scattering",
        limit: 50,
      });
      expect(lower.items.map((i) => i.title)).toEqual(["Rayleigh Scattering"]);
      const upper = await searchPublishedLibrary(repo, ownerPrincipal, {
        q: "SCATTERING",
        limit: 50,
      });
      expect(upper.items.map((i) => i.title)).toEqual(["Rayleigh Scattering"]);
      const summaryHit = await searchPublishedLibrary(repo, ownerPrincipal, {
        q: "sky is blue",
        limit: 50,
      });
      expect(summaryHit.items.map((i) => i.title)).toEqual([
        "Rayleigh Scattering",
      ]);
      const membrane = await searchPublishedLibrary(repo, ownerPrincipal, {
        q: "membrane",
        limit: 50,
      });
      expect(membrane.items.map((i) => i.title)).toEqual([
        "Osmosis and Diffusion",
      ]);
    });

    it("treats wildcard characters literally", async () => {
      const percent = await searchPublishedLibrary(repo, ownerPrincipal, {
        q: "ray%",
        limit: 50,
      });
      expect(percent.items).toHaveLength(0);
      const underline = await searchPublishedLibrary(repo, ownerPrincipal, {
        q: "_",
        limit: 50,
      });
      expect(underline.items).toHaveLength(0);
    });

    it("walks every page exactly once in stable keyset order", async () => {
      const items = [];
      let cursor: string | null = null;
      for (let guard = 0; guard < 50; guard += 1) {
        const page = await searchPublishedLibrary(
          repo,
          ownerPrincipal,
          cursor === null ? { q: "", limit: 2 } : { q: "", limit: 2, cursor },
        );
        expect(serializedBytes(page)).toBeLessThanOrEqual(32768);
        items.push(...page.items.map((i) => i.id));
        cursor = page.next;
        if (cursor === null) break;
      }
      expect(cursor).toBeNull();
      expect(new Set(items).size).toBe(items.length);
      expect(items.slice(0, 5)).toEqual(
        expect.arrayContaining([
          tie1.documentId,
          tie2.documentId,
          docC.documentId,
          docB.documentId,
          docA.documentId,
        ]),
      );
      expect(items.slice(5)).toEqual(bulk.map((d) => d.documentId));
      expect(items).toHaveLength(45);
    });

    it("keeps the cursor scoped to the principal and query", async () => {
      const ownerPage = await searchPublishedLibrary(repo, ownerPrincipal, {
        q: "",
        limit: 3,
      });
      expect(ownerPage.next).not.toBeNull();
      await expect(
        searchPublishedLibrary(repo, otherPrincipal, {
          q: "",
          limit: 3,
          cursor: ownerPage.next!,
        }),
      ).rejects.toThrow(ApiError);

      await expect(
        searchPublishedLibrary(repo, ownerPrincipal, {
          q: "membrane",
          limit: 3,
          cursor: ownerPage.next!,
        }),
      ).rejects.toThrow(ApiError);
      await expect(
        searchPublishedLibrary(repo, ownerPrincipal, {
          q: "",
          limit: 3,
          cursor:
            "2999-12-31T23:59:59.999999Z|00000000-0000-4000-8000-000000000000|" +
            "0".repeat(64),
        }),
      ).rejects.toThrow(ApiError);
    });

    it("rejects malformed cursors", async () => {
      await expect(
        searchPublishedLibrary(repo, ownerPrincipal, {
          q: "",
          limit: 3,
          cursor: "garbage",
        }),
      ).rejects.toThrow(ApiError);
      await expect(
        searchPublishedLibrary(repo, ownerPrincipal, {
          q: "",
          limit: 3,
          cursor:
            "2026-02-30T00:00:00.000000Z|00000000-0000-4000-8000-000000000000",
        }),
      ).rejects.toThrow(ApiError);
      await expect(
        searchPublishedLibrary(repo, ownerPrincipal, {
          q: "",
          limit: 3,
          cursor: "2026-01-01T00:00:00Z|not-a-uuid",
        }),
      ).rejects.toThrow(ApiError);
    });

    it("fills a continuation page to the exact serialized response limit", async () => {
      const q = `Boundary-${randomUUID()}`;
      const publishedAt = "'2026-01-01 00:00:00+00'::timestamptz";
      const identities = Array.from({ length: 6 }, () => ({
        documentId: randomUUID(),
        revisionId: randomUUID(),
      }));
      const ordered = [...identities].sort((a, b) =>
        b.documentId.localeCompare(a.documentId),
      );
      const timestamp = "2026-01-01T00:00:00.000000Z";
      const cursor = `${timestamp}|${ordered[4]!.documentId}|${createHash("sha256").update(otherOwnerId).update("\0").update(q).digest("hex")}`;
      const empty = {
        ok: true,
        data: {
          items: ordered.slice(0, 5).map((identity) => ({
            id: identity.documentId,
            revisionId: identity.revisionId,
            publishedAt: timestamp,
            title: `${q} ${"\u0001".repeat(200 - q.length - 1)}`,
            summary: "",
          })),
          next: cursor,
        },
      };
      const remaining = MAX_AGENT_READ_RESULT_BYTES - serializedBytes(empty);
      const controlCount = Math.floor(remaining / (5 * 6));
      const padding = remaining % (5 * 6);
      expect(controlCount).toBeGreaterThan(0);
      expect(controlCount + padding).toBeLessThanOrEqual(1_000);
      const summary = "\u0001".repeat(controlCount);
      for (const identity of identities) {
        await seedPublished(
          otherOwnerId,
          () => ({
            title: `${q} ${"\u0001".repeat(200 - q.length - 1)}`,
            summary:
              summary +
              (identity.documentId === ordered[0]!.documentId
                ? "x".repeat(padding)
                : ""),
            blocks: [],
          }),
          publishedAt,
          identity,
        );
      }
      const page = await searchPublishedLibrary(repo, otherPrincipal, {
        q,
        limit: 5,
      });
      expect(page.items.map((item) => item.id)).toEqual(
        ordered.slice(0, 5).map((doc) => doc.documentId),
      );
      expect(page.next).not.toBeNull();
      expect(serializedBytes({ ok: true, data: page })).toBe(
        MAX_AGENT_READ_RESULT_BYTES,
      );
    });

    it("caps the serialized page at 32768 bytes without splitting items", async () => {
      const page = await searchPublishedLibrary(repo, ownerPrincipal, {
        q: "",
        limit: 50,
      });
      expect(page.items.length).toBeLessThan(50);
      expect(serializedBytes(page)).toBeLessThanOrEqual(32768);
      expect(page.next).not.toBeNull();
      const seen = new Set(page.items.map((i) => i.id));
      let cursor = page.next;
      for (let guard = 0; guard < 10 && cursor !== null; guard += 1) {
        const next = await searchPublishedLibrary(repo, ownerPrincipal, {
          q: "",
          limit: 50,
          cursor,
        });
        expect(serializedBytes(next)).toBeLessThanOrEqual(32768);
        for (const item of next.items) {
          expect(seen.has(item.id)).toBe(false);
          seen.add(item.id);
        }
        cursor = next.next;
      }
      expect(cursor).toBeNull();
      expect(seen.size).toBe(45);
    });

    it("orders same-timestamp revisions deterministically by id", async () => {
      const first = await searchPublishedLibrary(repo, ownerPrincipal, {
        q: "Tie",
        limit: 5,
      });
      const second = await searchPublishedLibrary(repo, ownerPrincipal, {
        q: "Tie",
        limit: 5,
      });
      expect(first.items.map((i) => i.id)).toHaveLength(2);
      expect(first.items.map((i) => i.id)).toEqual(
        second.items.map((i) => i.id),
      );
      expect(new Set(first.items.map((i) => i.publishedAt)).size).toBe(1);
    });
  });

  describe("readPublishedRevision", () => {
    it("returns metadata and structure descriptors in ordinal order", async () => {
      const result = await readPublishedRevision(repo, ownerPrincipal, {
        mode: "metadata",
        documentId: docA.documentId,
        revisionId: docA.revisionId,
      });
      expect(result).not.toBeNull();
      expect(serializedBytes(result)).toBeLessThanOrEqual(32768);
      if (result === null || result.kind !== "metadata")
        throw new Error("unreachable");
      expect(result).toMatchObject({
        kind: "metadata",
        id: docA.documentId,
        revisionId: docA.revisionId,
        title: "Rayleigh Scattering",
        summary: "Why the sky is blue.",
        blockCount: 3,
      });
      expect(/\.\d{6}Z$/.test(result.publishedAt)).toBe(true);
      expect(result.blocks.map((b) => b.ordinal)).toEqual([0, 1, 2]);
      expect(result.blocks.map((b) => b.type)).toEqual([
        "paragraph",
        "heading",
        "code",
      ]);
      expect(result.blocks.map((b) => b.id)).toEqual(docA.blockIds);
    });

    it("reads a canonical block by id and by ordinal", async () => {
      const byId = await readPublishedRevision(repo, ownerPrincipal, {
        mode: "block",
        documentId: docA.documentId,
        blockId: docA.blockIds[1],
      });
      expect(byId).not.toBeNull();
      if (byId === null || byId.kind !== "block")
        throw new Error("unreachable");
      expect(byId.block).toMatchObject({
        type: "heading",
        id: docA.blockIds[1],
        ordinal: 1,
        level: 2,
        text: "Mechanism",
        oversized: false,
      });
      const byOrdinal = await readPublishedRevision(repo, ownerPrincipal, {
        mode: "block",
        documentId: docA.documentId,
        ordinal: 1,
      });
      expect(byOrdinal).not.toBeNull();
      if (byOrdinal === null || byOrdinal.kind !== "block")
        throw new Error("unreachable");
      expect(byOrdinal.block.id).toBe(docA.blockIds[1]);
      expect(byOrdinal.block.ordinal).toBe(1);
    });

    it("does not resolve a different immutable revision identity", async () => {
      await expect(
        readPublishedRevision(repo, ownerPrincipal, {
          mode: "block",
          documentId: docA.documentId,
          revisionId: randomUUID(),
          ordinal: 0,
        }),
      ).resolves.toBeNull();
    });

    it("returns null for unknown, foreign or missing-block reads", async () => {
      await expect(
        readPublishedRevision(repo, ownerPrincipal, {
          mode: "metadata",
          documentId: foreignDoc.documentId,
        }),
      ).resolves.toBeNull();
      await expect(
        readPublishedRevision(repo, otherPrincipal, {
          mode: "metadata",
          documentId: docA.documentId,
        }),
      ).resolves.toBeNull();
      await expect(
        readPublishedRevision(repo, ownerPrincipal, {
          mode: "metadata",
          documentId: randomUUID(),
        }),
      ).resolves.toBeNull();
      await expect(
        readPublishedRevision(repo, ownerPrincipal, {
          mode: "block",
          documentId: docA.documentId,
          blockId: randomUUID(),
        }),
      ).resolves.toBeNull();
      await expect(
        readPublishedRevision(repo, ownerPrincipal, {
          mode: "block",
          documentId: docA.documentId,
          ordinal: 39,
        }),
      ).resolves.toBeNull();
    });

    it("pages blocks with ordinal continuation", async () => {
      const first = await readPublishedRevision(repo, ownerPrincipal, {
        mode: "blocks",
        documentId: docA.documentId,
        limit: 2,
      });
      expect(first).not.toBeNull();
      if (first === null || first.kind !== "blocks")
        throw new Error("unreachable");
      expect(serializedBytes(first)).toBeLessThanOrEqual(32768);
      expect(first.blockCount).toBe(3);
      expect(first.blocks.map((b) => b.ordinal)).toEqual([0, 1]);
      expect(first.next).toBe(1);
      const second = await readPublishedRevision(repo, ownerPrincipal, {
        mode: "blocks",
        documentId: docA.documentId,
        limit: 2,
        after: first.next!,
      });
      expect(second).not.toBeNull();
      if (second === null || second.kind !== "blocks")
        throw new Error("unreachable");
      expect(second.blocks.map((b) => b.ordinal)).toEqual([2]);
      expect(second.next).toBeNull();
      const pastEnd = await readPublishedRevision(repo, ownerPrincipal, {
        mode: "blocks",
        documentId: docA.documentId,
        limit: 2,
        after: 10,
      });
      expect(pastEnd).not.toBeNull();
      if (pastEnd === null || pastEnd.kind !== "blocks")
        throw new Error("unreachable");
      expect(pastEnd.blocks).toHaveLength(0);
      expect(pastEnd.next).toBeNull();
    });

    it("pages a maximum-size lesson without splitting semantic blocks", async () => {
      const content = "Fourier optics λ=0.532 μm. ".repeat(200);
      const blockIds: string[] = [];
      const document = await seedPublished(ownerId, () => {
        const blocks = Array.from({ length: 40 }, () => {
          const id = randomUUID();
          blockIds.push(id);
          return {
            type: "paragraph",
            id,
            text: content.slice(0, 4_000),
          };
        });
        return {
          version: 1,
          title: "Maximum-size Fourier lesson",
          summary: "Forty semantic blocks near the canonical text limit.",
          blocks,
        };
      });

      const pages: Extract<AgentReadDocumentResult, { kind: "blocks" }>[] = [];
      const started = performance.now();
      let after: number | undefined;
      for (let pageNumber = 0; pageNumber < 10; pageNumber += 1) {
        const page = await readPublishedRevision(repo, ownerPrincipal, {
          mode: "blocks",
          documentId: document.documentId,
          revisionId: document.revisionId,
          limit: 10,
          ...(after === undefined ? {} : { after }),
        });
        if (page === null || page.kind !== "blocks")
          throw new Error("document disappeared");
        expect(serializedBytes({ ok: true, data: page })).toBeLessThanOrEqual(
          32768,
        );
        pages.push(page);
        if (page.next === null) break;
        after = page.next;
      }

      expect(pages.length).toBeGreaterThan(1);
      expect(pages.at(-1)!.next).toBeNull();
      console.log(
        `[agent-document-scale] blocks=40 max_block_chars=4000 pages=${pages.length} max_page_bytes=${Math.max(...pages.map(serializedBytes))} elapsed_ms=${Number((performance.now() - started).toFixed(2))}`,
      );
      const blocks = pages.flatMap((page) => page.blocks);
      expect(blocks.map((block) => block.id)).toEqual(blockIds);
      for (const block of blocks) {
        expect(block).toMatchObject({
          type: "paragraph",
          oversized: false,
          text: content.slice(0, 4_000),
        });
      }
    });

    it("delivers individually fitting escaped blocks across page boundaries", async () => {
      const document = await seedPublished(ownerId, () => ({
        title: "Escaped blocks",
        summary: "Two blocks each fit in an otherwise empty page.",
        blocks: [
          { type: "paragraph", id: randomUUID(), text: "\u0001".repeat(4_000) },
          { type: "paragraph", id: randomUUID(), text: "漢🧪".repeat(2_000) },
        ],
      }));
      const first = await readPublishedRevision(repo, ownerPrincipal, {
        mode: "blocks",
        documentId: document.documentId,
        limit: 10,
      });
      expect(first).not.toBeNull();
      if (first === null || first.kind !== "blocks")
        throw new Error("unreachable");
      expect(first.blocks).toHaveLength(1);
      expect(first.blocks[0]).toMatchObject({
        ordinal: 0,
        oversized: false,
        text: "\u0001".repeat(4_000),
      });
      expect(first.next).toBe(0);
      const second = await readPublishedRevision(repo, ownerPrincipal, {
        mode: "blocks",
        documentId: document.documentId,
        after: first.next!,
        limit: 10,
      });
      expect(second).not.toBeNull();
      if (second === null || second.kind !== "blocks")
        throw new Error("unreachable");
      expect(second.blocks).toHaveLength(1);
      expect(second.blocks[0]).toMatchObject({
        ordinal: 1,
        oversized: false,
        text: "漢🧪".repeat(2_000),
      });
      expect(second.next).toBeNull();
      expect(serializedBytes({ ok: true, data: first })).toBeLessThanOrEqual(
        32768,
      );
      expect(serializedBytes({ ok: true, data: second })).toBeLessThanOrEqual(
        32768,
      );
      const direct = await readPublishedRevision(repo, ownerPrincipal, {
        mode: "block",
        documentId: document.documentId,
        ordinal: 1,
      });
      expect(direct).not.toBeNull();
      expect(serializedBytes({ ok: true, data: direct })).toBeLessThanOrEqual(
        32768,
      );
    });

    it("preserves a canonical maximum-size block intact in a bounded page", async () => {
      const documentId = randomUUID();
      const revisionId = randomUUID();
      const smallA = randomUUID();
      const giant = randomUUID();
      const smallB = randomUUID();
      await asOwner(
        `INSERT INTO app.agent_runs (id, owner_id, run_type, idempotency_key, request)
         VALUES ($1, $2, 'document_generation', $3, $4)`,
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
            title: "Oversized",
            summary: "One block is too big.",
            blocks: [
              { type: "paragraph", id: smallA, text: "small before" },
              { type: "code", id: giant, code: "x".repeat(4_000) },
              {
                type: "example",
                id: smallB,
                title: "small after",
                text: "still delivered",
              },
            ],
          }),
        ],
      );
      const page = await readPublishedRevision(repo, ownerPrincipal, {
        mode: "blocks",
        documentId,
        limit: 5,
      });
      expect(page).not.toBeNull();
      if (page === null || page.kind !== "blocks")
        throw new Error("unreachable");
      expect(serializedBytes(page)).toBeLessThanOrEqual(32768);
      expect(page.blocks.map((b) => b.ordinal)).toEqual([0, 1, 2]);
      const [first, middle, last] = page.blocks;
      expect(first).toMatchObject({ ordinal: 0, oversized: false, id: smallA });
      expect(middle).toMatchObject({
        oversized: false,
        type: "code",
        id: giant,
        code: "x".repeat(4_000),
        ordinal: 1,
      });
      expect(last).toMatchObject({ ordinal: 2, oversized: false, id: smallB });
      expect(page.next).toBeNull();

      const single = await readPublishedRevision(repo, ownerPrincipal, {
        mode: "block",
        documentId,
        ordinal: 1,
      });
      expect(single).not.toBeNull();
      if (single === null || single.kind !== "block")
        throw new Error("unreachable");
      expect(serializedBytes(single)).toBeLessThanOrEqual(32768);
      expect(single.block).toMatchObject({
        oversized: false,
        id: giant,
        code: "x".repeat(4_000),
        ordinal: 1,
      });
    });

    it("keeps every read result within the 32768-byte budget", async () => {
      const results = [
        await readPublishedRevision(repo, ownerPrincipal, {
          mode: "metadata",
          documentId: docB.documentId,
        }),
        await readPublishedRevision(repo, ownerPrincipal, {
          mode: "block",
          documentId: docB.documentId,
          blockId: docB.blockIds[0],
        }),
        await readPublishedRevision(repo, ownerPrincipal, {
          mode: "blocks",
          documentId: docB.documentId,
          limit: 10,
        }),
        await readPublishedRevision(repo, ownerPrincipal, {
          mode: "blocks",
          documentId: docB.documentId,
          limit: 10,
          after: 0,
        }),
      ];
      for (const result of results) {
        expect(result).not.toBeNull();
        expect(serializedBytes(result)).toBeLessThanOrEqual(32768);
      }
    });
  });

  describe("input schema strictness", () => {
    it("rejects unknown keys and out-of-bounds fields", () => {
      expect(
        agentSearchLibraryInputSchema.safeParse({ q: "", limit: 3, extra: 1 })
          .success,
      ).toBe(false);
      expect(
        agentSearchLibraryInputSchema.safeParse({ q: "", limit: 0 }).success,
      ).toBe(false);
      expect(
        agentSearchLibraryInputSchema.safeParse({ q: "", limit: 51 }).success,
      ).toBe(false);
      expect(
        agentReadDocumentInputSchema.safeParse({
          mode: "block",
          documentId: randomUUID(),
        }).success,
      ).toBe(false);
      expect(
        agentReadDocumentInputSchema.safeParse({
          mode: "block",
          documentId: randomUUID(),
          ordinal: 40,
        }).success,
      ).toBe(false);
      expect(
        agentReadDocumentInputSchema.safeParse({
          mode: "blocks",
          documentId: randomUUID(),
          limit: 11,
        }).success,
      ).toBe(false);
      expect(
        agentReadDocumentInputSchema.safeParse({
          mode: "metadata",
          documentId: randomUUID(),
          unknown: 1,
        }).success,
      ).toBe(false);
      expect(
        agentReadDocumentInputSchema.safeParse({
          mode: "blocks",
          documentId: randomUUID(),
        }).success,
      ).toBe(true);
    });
  });
});
