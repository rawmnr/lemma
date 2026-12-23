import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import type { Pool, PoolClient } from "pg";
import {
  MAX_GRAPH_CURSOR_LENGTH,
  MAX_GRAPH_SCOPED_CURSOR_LENGTH,
} from "@lemma/contracts";
import type { Auth } from "../auth/auth.js";
import { createApp, type AppContext } from "../app.js";
import { loadConfig } from "../config.js";
import {
  getGraphNeighborPage,
  listDomains,
  searchGraph,
} from "./graph-service.js";
import { cursorScopeDigest, decodeCursor, type GraphRepo } from "./store.js";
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
 * P2.0-F2a qualification (real PostgreSQL): bounded collection reads, scoped
 * cursors, direct membership verification, two-account isolation, legacy
 * contract compatibility, concurrent-modification semantics and per-request
 * query counts. The fixture deliberately exceeds the legacy 200-row
 * detail truncation cap on every relation collection.
 */
const MIGRATIONS = [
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
  "0022_tutor_conversation_retention.sql",
];

/** Fanout sizes, all above the MAX_GRAPH_NEIGHBORHOOD_SIZE (200) cap. */
const ROOT_COUNT = 260;
const CHILD_COUNT = 250;
const TIE_COUNT = 5;
const CONCEPT_COUNT = 250;
const SKILL_COUNT = 750;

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

describe.skipIf(!superUrl)(
  "P2.0-F2a atlas read foundation (real PostgreSQL)",
  () => {
    const dbName = `lemma_graph_f2a_${randomBytes(6).toString("hex")}`;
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
    let appPool: Pool;
    let appUrl: string;
    let parsedUrl: URL;
    let f2aApp: ReturnType<typeof createApp>;

    const ownerId = `learner-${randomUUID().slice(0, 8)}`;
    const otherOwnerId = `learner-${randomUUID().slice(0, 8)}`;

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
        envelope: createEnvelope(Buffer.alloc(32).fill(7), "f2a-test"),
        repo: { db: createDb(pool), boss: null as never },
      };
      return createApp(ctx);
    }

    async function get(path: string) {
      const response = await f2aApp.request(path);
      const text = await response.text();
      let body: JsonBody;
      try {
        body = JSON.parse(text) as JsonBody;
      } catch {
        body = { raw: text.slice(0, 160) };
      }
      return { status: response.status, body };
    }

    async function post(path: string, body: unknown) {
      const response = await f2aApp.request(path, {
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

    const encode = (value: unknown) =>
      Buffer.from(JSON.stringify(value), "utf8").toString("base64url");

    /** Pages one collection to completion; returns item ids and page count. */
    async function traverse(path: string, limit = 25) {
      const ids: string[] = [];
      const norms: string[] = [];
      let after: string | null = null;
      let pages = 0;
      for (;;) {
        const sep = path.includes("?") ? "&" : "?";
        const res = await get(
          `${path}${sep}limit=${limit}${after === null ? "" : `&after=${encodeURIComponent(after)}`}`,
        );
        expect(res.status).toBe(200);
        const body = res.body;
        const items = (body["items"] ??
          body["domains"] ??
          body["candidates"]) as JsonBody[] | undefined;
        expect(items).toBeDefined();
        for (const raw of items!) {
          const item = (raw["domain"] ??
            raw["concept"] ??
            raw["skill"] ??
            raw) as JsonBody;
          ids.push(String(item["id"] ?? raw["conceptId"] ?? raw["skillId"]));
          norms.push(
            String(item["name"] ?? item["capability"] ?? "").toLowerCase(),
          );
        }
        pages += 1;
        after = body["nextAfter"] === null ? null : String(body["nextAfter"]);
        if (after === null) break;
        expect(pages).toBeLessThan(10_000);
      }
      return { ids, norms, pages };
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
      for (const file of MIGRATIONS) {
        const migrator = new Client({
          connectionString: connString(
            parsedUrl,
            dbName,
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
      }

      appUrl = connString(parsedUrl, dbName, roles.app, passwords.app);
      superDb = new Client({ connectionString: connString(parsedUrl, dbName) });
      await superDb.connect();
      appPool = createPool(appUrl, "lemma-test-graph-f2a");

      for (const owner of [ownerId, otherOwnerId]) {
        await superDb.query(
          `INSERT INTO public."user" (id, name, email, email_verified, role, banned, created_at, updated_at)
         VALUES ($1, 'Learner', $2, true, 'user', false, now(), now())`,
          [owner, `${owner}@lemma.test`],
        );
      }

      // --- Owner A high-fanout fixture (all seeded set-based, as superuser) ---
      const seed = (text: string, values: unknown[]) =>
        superDb.query(text, values);
      // Roots: Root 001..Root 260 plus Hub.
      await seed(
        `INSERT INTO app.graph_domains (owner_id, name, name_norm, parent_id)
       SELECT $1, 'Root ' || lpad(g::text, 3, '0'), 'root ' || lpad(g::text, 3, '0'), NULL
       FROM generate_series(1, $2) g`,
        [ownerId, ROOT_COUNT],
      );
      await seed(
        `INSERT INTO app.graph_domains (owner_id, name, name_norm) VALUES ($1, 'Hub', 'hub')`,
        [ownerId],
      );
      // Hub children: Child 001..250 plus TIE_COUNT identical-name ties.
      await seed(
        `INSERT INTO app.graph_domains (owner_id, name, name_norm, parent_id)
       SELECT $1, 'Child ' || lpad(g::text, 3, '0'), 'child ' || lpad(g::text, 3, '0'),
              (SELECT id FROM app.graph_domains WHERE owner_id = $1 AND name_norm = 'hub')
       FROM generate_series(1, $2) g`,
        [ownerId, CHILD_COUNT],
      );
      await seed(
        `INSERT INTO app.graph_domains (owner_id, name, name_norm, parent_id)
       SELECT $1, 'Tie', 'tie',
              (SELECT id FROM app.graph_domains WHERE owner_id = $1 AND name_norm = 'hub')
       FROM generate_series(1, $2) g`,
        [ownerId, TIE_COUNT],
      );
      // Concepts: Concept 001..250 plus HubConcept.
      await seed(
        `INSERT INTO app.graph_concepts (owner_id, name, name_norm, definition, aliases, aliases_norm)
       SELECT $1, 'Concept ' || lpad(g::text, 3, '0'), 'concept ' || lpad(g::text, 3, '0'),
              'Definition of concept.', '{}', '{}'
       FROM generate_series(1, $2) g`,
        [ownerId, CONCEPT_COUNT],
      );
      await seed(
        `INSERT INTO app.graph_concepts (owner_id, name, name_norm, definition, aliases, aliases_norm)
       VALUES ($1, 'HubConcept', 'hubconcept', 'The hub concept.', '{}', '{}')`,
        [ownerId],
      );
      // domain_concepts: Hub <-> every concept (251).
      await seed(
        `INSERT INTO app.graph_domain_concepts (owner_id, domain_id, concept_id)
       SELECT $1, (SELECT id FROM app.graph_domains WHERE owner_id = $1 AND name_norm = 'hub'), c.id
       FROM app.graph_concepts c WHERE c.owner_id = $1`,
        [ownerId],
      );
      // concept_domains: HubConcept <-> Root 001..250 (250).
      await seed(
        `INSERT INTO app.graph_domain_concepts (owner_id, domain_id, concept_id)
       SELECT $1, d.id, (SELECT id FROM app.graph_concepts WHERE owner_id = $1 AND name_norm = 'hubconcept')
       FROM app.graph_domains d
       WHERE d.owner_id = $1 AND d.name_norm LIKE 'root %'
       ORDER BY d.name_norm LIMIT $2`,
        [ownerId, CONCEPT_COUNT],
      );
      // Skills: Skill 001..750.
      await seed(
        `INSERT INTO app.graph_skills (owner_id, capability, capability_norm, criterion, criterion_norm, depth)
       SELECT $1, 'Skill ' || lpad(g::text, 3, '0'), 'skill ' || lpad(g::text, 3, '0'),
              'Criterion of the skill.', 'criterion of the skill.',
              (ARRAY['foundational', 'intermediate', 'advanced'])[1 + g % 3]
       FROM generate_series(1, $2) g`,
        [ownerId, SKILL_COUNT],
      );
      // concept_skills: HubConcept <-> Skill 001..250 (250).
      await seed(
        `INSERT INTO app.graph_concept_skills (owner_id, concept_id, skill_id)
       SELECT $1, (SELECT id FROM app.graph_concepts WHERE owner_id = $1 AND name_norm = 'hubconcept'), s.id
       FROM app.graph_skills s WHERE s.owner_id = $1
       ORDER BY s.capability_norm LIMIT $2`,
        [ownerId, CONCEPT_COUNT],
      );
      // skill_concepts: Skill 001 <-> Concept 001..250 (250).
      await seed(
        `INSERT INTO app.graph_concept_skills (owner_id, concept_id, skill_id)
       SELECT $1, c.id, (SELECT id FROM app.graph_skills WHERE owner_id = $1 AND capability_norm = 'skill 001')
       FROM app.graph_concepts c
       WHERE c.owner_id = $1 AND c.name_norm LIKE 'concept %'
       ORDER BY c.name_norm LIMIT $2`,
        [ownerId, CONCEPT_COUNT],
      );
      // skill_prerequisites of Skill 001: Skill 251..500 (250).
      await seed(
        `INSERT INTO app.graph_skill_prerequisites (owner_id, prerequisite_skill_id, dependent_skill_id)
       SELECT $1, s.id, (SELECT id FROM app.graph_skills WHERE owner_id = $1 AND capability_norm = 'skill 001')
       FROM app.graph_skills s
       WHERE s.owner_id = $1 AND s.capability_norm BETWEEN 'skill 251' AND 'skill 500'`,
        [ownerId],
      );
      // skill_dependents of Skill 001: Skill 501..750 (250).
      await seed(
        `INSERT INTO app.graph_skill_prerequisites (owner_id, prerequisite_skill_id, dependent_skill_id)
       SELECT $1, (SELECT id FROM app.graph_skills WHERE owner_id = $1 AND capability_norm = 'skill 001'), s.id
       FROM app.graph_skills s
       WHERE s.owner_id = $1 AND s.capability_norm BETWEEN 'skill 501' AND 'skill 750'`,
        [ownerId],
      );
      // concept_associations of HubConcept: Concept 001..250 (250).
      await seed(
        `INSERT INTO app.graph_concept_associations (owner_id, concept_a_id, concept_b_id)
       SELECT $1, LEAST(h.id, c.id), GREATEST(h.id, c.id)
       FROM app.graph_concepts c
       CROSS JOIN (SELECT id FROM app.graph_concepts WHERE owner_id = $1 AND name_norm = 'hubconcept') h
       WHERE c.owner_id = $1 AND c.name_norm LIKE 'concept %'
       ORDER BY c.name_norm LIMIT $2`,
        [ownerId, CONCEPT_COUNT],
      );
      // A few mastery projections (with their supporting declarations) for the
      // batch-read query-count check.
      await seed(
        `INSERT INTO app.skill_observations
         (owner_id, skill_id, seq, provenance, source_kind, proposed_estimate,
          rationale, policy_version, from_state, to_state, to_provenance, reason)
       SELECT $1, s.id, 1, 'declared', 'learner_declaration', 'partial',
              'Learner declared partial mastery.', '1', 'unknown', 'partial', 'declared',
              'declaration_established'
       FROM app.graph_skills s WHERE s.owner_id = $1 ORDER BY s.capability_norm LIMIT 100`,
        [ownerId],
      );
      await seed(
        `INSERT INTO app.skill_mastery (owner_id, skill_id, state, provenance, supporting_observation_id, revision)
       SELECT o.owner_id, o.skill_id, o.to_state, o.to_provenance, o.id, 1
       FROM app.skill_observations o WHERE o.owner_id = $1`,
        [ownerId],
      );

      // --- Owner B small fixture ---
      await seed(
        `INSERT INTO app.graph_domains (owner_id, name, name_norm, parent_id)
       SELECT $1, 'B Root ' || g, 'b root ' || g, NULL FROM generate_series(1, 3) g`,
        [otherOwnerId],
      );
      await seed(
        `INSERT INTO app.graph_domains (owner_id, name, name_norm, parent_id)
       SELECT $1, 'B Child ' || g, 'b child ' || g,
              (SELECT id FROM app.graph_domains WHERE owner_id = $1 AND name_norm = 'b root 1')
       FROM generate_series(1, 2) g`,
        [otherOwnerId],
      );
      await seed(
        `INSERT INTO app.graph_concepts (owner_id, name, name_norm, definition, aliases, aliases_norm)
       VALUES ($1, 'B Concept', 'b concept', 'B definition.', '{}', '{}')`,
        [otherOwnerId],
      );
      await seed(
        `INSERT INTO app.graph_skills (owner_id, capability, capability_norm, criterion, criterion_norm, depth)
       VALUES ($1, 'B Skill', 'b skill', 'B criterion.', 'b criterion.', 'foundational')`,
        [otherOwnerId],
      );

      f2aApp = buildApp(appPool);
    }, 180_000);

    afterAll(async () => {
      await appPool?.end().catch(() => undefined);
      await superDb?.end().catch(() => undefined);
      await superClient
        .query(`DROP DATABASE IF EXISTS ${dbName}`)
        .catch(() => undefined);
      for (const value of Object.values(roles)) {
        await superClient
          .query(`DROP ROLE IF EXISTS ${value}`)
          .catch(() => undefined);
      }
      await superClient?.end().catch(() => undefined);
    });

    async function idOf(table: string, normColumn: string, norm: string) {
      const row = await superDb.query(
        `SELECT id FROM app.${table} WHERE owner_id = $1 AND ${normColumn} = $2`,
        [ownerId, norm],
      );
      return String(row.rows[0]!["id"]);
    }

    const hubId = () => idOf("graph_domains", "name_norm", "hub");
    const hubConceptId = () =>
      idOf("graph_concepts", "name_norm", "hubconcept");
    const skill001Id = () =>
      idOf("graph_skills", "capability_norm", "skill 001");

    it("traverses every collection to completion above the 200 cap, stable and unique", async () => {
      const hub = await hubId();
      const hubConcept = await hubConceptId();
      const skill001 = await skill001Id();
      const cases: [string, number][] = [
        ["/api/graph/domains", ROOT_COUNT + 1], // roots only: 260 + Hub
        [
          `/api/graph/neighbors/domain_children/${hub}`,
          CHILD_COUNT + TIE_COUNT,
        ],
        [`/api/graph/neighbors/domain_concepts/${hub}`, CONCEPT_COUNT + 1],
        [
          `/api/graph/neighbors/concept_domains/${hubConcept}`,
          CONCEPT_COUNT + 1,
        ], // 250 roots + Hub
        [`/api/graph/neighbors/concept_skills/${hubConcept}`, CONCEPT_COUNT],
        [
          `/api/graph/neighbors/concept_associations/${hubConcept}`,
          CONCEPT_COUNT,
        ],
        [`/api/graph/neighbors/skill_concepts/${skill001}`, CONCEPT_COUNT + 1], // 250 concepts + HubConcept
        [`/api/graph/neighbors/skill_prerequisites/${skill001}`, 250],
        [`/api/graph/neighbors/skill_dependents/${skill001}`, 250],
        ["/api/graph/search?kind=domain&q=child", CHILD_COUNT],
        ["/api/graph/search?kind=concept&q=concept", CONCEPT_COUNT + 1],
        ["/api/graph/search?kind=skill&q=skill", SKILL_COUNT],
      ];
      for (const [path, expected] of cases) {
        const { ids, pages } = await traverse(path, 25);
        expect(ids.length, path).toBe(expected);
        expect(new Set(ids).size, path).toBe(expected); // no duplicates
        expect(pages, path).toBe(Math.ceil(expected / 25));
      }
    });

    it("orders pages by (norm, id) with the uuid tie-breaker", async () => {
      const hub = await hubId();
      const all = await traverse(
        `/api/graph/neighbors/domain_children/${hub}`,
        7,
      );
      // The five identical-name Tie children sort after all 'child ...' names and
      // come out in ascending id order (the unique tie-breaker).
      const tieIds = all.ids.slice(CHILD_COUNT);
      expect(tieIds.length).toBe(TIE_COUNT);
      expect([...tieIds].sort()).toEqual(tieIds);
      // Whole collection is sorted by (name_norm, id): rebuild expected order.
      const rows = await superDb.query(
        `SELECT id, name_norm FROM app.graph_domains
       WHERE owner_id = $1 AND parent_id = $2 ORDER BY name_norm, id`,
        [ownerId, hub],
      );
      expect(all.ids).toEqual(rows.rows.map((r) => String(r["id"])));
    });

    it("keeps the legacy detail truncation flags while pages continue past 200", async () => {
      const hub = await hubId();
      const detail = await get(`/api/graph/domains/${hub}`);
      expect(detail.status).toBe(200);
      expect(detail.body["children"]).toHaveLength(200);
      expect(detail.body["childrenTruncated"]).toBe(true);
      expect(detail.body["concepts"]).toHaveLength(200);
      expect(detail.body["conceptsTruncated"]).toBe(true);
      // The continuation endpoint sees the same collection without the cap.
      const page = await get(
        `/api/graph/neighbors/domain_children/${hub}?limit=100`,
      );
      expect(page.status).toBe(200);
      expect((page.body["items"] as JsonBody[]).length).toBe(100);
      expect(page.body["nextAfter"]).not.toBeNull();
    });

    it("rejects malformed, legacy-scope-less and cross-scope neighbor cursors", async () => {
      const hub = await hubId();
      const other = await idOf("graph_domains", "name_norm", "root 001");
      const first = await get(
        `/api/graph/neighbors/domain_children/${hub}?limit=10`,
      );
      expect(first.status).toBe(200);
      const cursor = String(first.body["nextAfter"]);
      const base = `/api/graph/neighbors/domain_children/${hub}?limit=10&after=`;
      // Wrong relation kind.
      let res = await get(
        `/api/graph/neighbors/domain_concepts/${hub}?limit=10&after=${encodeURIComponent(cursor)}`,
      );
      expect(res.status).toBe(400);
      // Wrong source node.
      res = await get(
        `/api/graph/neighbors/domain_children/${other}?limit=10&after=${encodeURIComponent(cursor)}`,
      );
      expect(res.status).toBe(400);
      // Legacy scope-less cursor (pre-F2a shape): rejected on the new read.
      const legacy = encode({ norm: "child 010", id: randomUUID() });
      res = await get(`${base}${encodeURIComponent(legacy)}`);
      expect(res.status).toBe(400);
      // Well-formed but wrong-scope digest.
      res = await get(
        `${base}${encodeURIComponent(encode({ norm: "child 010", id: randomUUID(), scope: "ab".repeat(32) }))}`,
      );
      expect(res.status).toBe(400);
      // Malformed cursors.
      for (const bad of [
        "%%%",
        encode([1]),
        encode({ id: randomUUID() }),
        "A".repeat(65_536),
      ]) {
        res = await get(`${base}${encodeURIComponent(bad)}`);
        expect(res.status).toBe(400);
      }
      // The original cursor still works on its own collection.
      res = await get(`${base}${encodeURIComponent(cursor)}`);
      expect(res.status).toBe(200);
    });

    it("scopes domain-listing and search cursors, while accepting legacy ones", async () => {
      const hub = await hubId();
      // Roots cursor cannot continue a parent listing, and vice versa.
      const roots = await get("/api/graph/domains?limit=10");
      const rootsCursor = String(roots.body["nextAfter"]);
      let res = await get(
        `/api/graph/domains?parentId=${hub}&limit=10&after=${encodeURIComponent(rootsCursor)}`,
      );
      expect(res.status).toBe(400);
      const children = await get(`/api/graph/domains?parentId=${hub}&limit=10`);
      const childCursor = String(children.body["nextAfter"]);
      res = await get(
        `/api/graph/domains?limit=10&after=${encodeURIComponent(childCursor)}`,
      );
      expect(res.status).toBe(400);
      // Legacy scope-less cursors remain valid on the legacy endpoints.
      const legacyListing = encode({ norm: "child 010", id: randomUUID() });
      res = await get(
        `/api/graph/domains?parentId=${hub}&limit=10&after=${encodeURIComponent(legacyListing)}`,
      );
      expect(res.status).toBe(200);
      // Search cursor is scoped to kind + normalized query.
      const s1 = await get("/api/graph/search?kind=domain&q=root&limit=5");
      const sCursor = String(s1.body["nextAfter"]);
      res = await get(
        `/api/graph/search?kind=domain&q=child&limit=5&after=${encodeURIComponent(sCursor)}`,
      );
      expect(res.status).toBe(400);
      res = await get(
        `/api/graph/search?kind=concept&q=root&limit=5&after=${encodeURIComponent(sCursor)}`,
      );
      expect(res.status).toBe(400);
      const legacySearch = encode({
        rank: 1,
        norm: "root 010",
        id: randomUUID(),
      });
      res = await get(
        `/api/graph/search?kind=domain&q=root&limit=5&after=${encodeURIComponent(legacySearch)}`,
      );
      expect(res.status).toBe(200);
    });

    it("bounds limit and rejects bad ids/kinds at the boundary", async () => {
      const hub = await hubId();
      for (const limit of ["0", "101", "2.5", "-3"]) {
        const res = await get(
          `/api/graph/neighbors/domain_children/${hub}?limit=${limit}`,
        );
        expect(res.status).toBe(400);
      }
      for (const limit of ["1", "100"]) {
        const res = await get(
          `/api/graph/neighbors/domain_children/${hub}?limit=${limit}`,
        );
        expect(res.status).toBe(200);
      }
      expect(
        (await get(`/api/graph/neighbors/domain_children/not-a-uuid`)).status,
      ).toBe(400);
      expect(
        (await get(`/api/graph/neighbors/domain_grandchildren/${hub}`)).status,
      ).toBe(400);
      expect(
        (await get(`/api/graph/neighbors/domain_children/${randomUUID()}`))
          .status,
      ).toBe(404);
    });

    it("verifies direct memberships and never leaks foreign ids", async () => {
      const hub = await hubId();
      const hubConcept = await hubConceptId();
      const skill001 = await skill001Id();
      const concept001 = await idOf(
        "graph_concepts",
        "name_norm",
        "concept 001",
      );
      const otherRoot = await superDb
        .query(
          `SELECT id FROM app.graph_domains WHERE owner_id = $1 AND name_norm = 'b root 1'`,
          [otherOwnerId],
        )
        .then((r) => String(r.rows[0]!["id"]));
      const otherConcept = await superDb
        .query(
          `SELECT id FROM app.graph_concepts WHERE owner_id = $1 AND name_norm = 'b concept'`,
          [otherOwnerId],
        )
        .then((r) => String(r.rows[0]!["id"]));

      const q = (params: string) => `/api/graph/membership?${params}`;
      // True edges.
      expect(
        (
          await get(
            q(`kind=domain_parent&domainId=${hub}&parentId=${randomUUID()}`),
          )
        ).body,
      ).toEqual({ kind: "domain_parent", exists: false }); // Hub is a root
      const child = await idOf("graph_domains", "name_norm", "child 001");
      expect(
        (await get(q(`kind=domain_parent&domainId=${child}&parentId=${hub}`)))
          .body,
      ).toEqual({ kind: "domain_parent", exists: true });
      expect(
        (
          await get(
            q(`kind=domain_concept&domainId=${hub}&conceptId=${hubConcept}`),
          )
        ).body,
      ).toEqual({ kind: "domain_concept", exists: true });
      expect(
        (
          await get(
            q(`kind=concept_skill&conceptId=${hubConcept}&skillId=${skill001}`),
          )
        ).body,
      ).toEqual({ kind: "concept_skill", exists: true });
      // False edges on owned ids (root 260 is outside the HubConcept mapping).
      const root260 = await idOf("graph_domains", "name_norm", "root 260");
      expect(
        (
          await get(
            q(
              `kind=domain_concept&domainId=${root260}&conceptId=${hubConcept}`,
            ),
          )
        ).body,
      ).toEqual({ kind: "domain_concept", exists: false });
      const skill500 = await idOf(
        "graph_skills",
        "capability_norm",
        "skill 500",
      );
      expect(
        (
          await get(
            q(`kind=concept_skill&conceptId=${concept001}&skillId=${skill500}`),
          )
        ).body,
      ).toEqual({ kind: "concept_skill", exists: false });
      // Foreign target id: exists=false, no existence leak, no 404 distinction.
      const foreignTarget = await get(
        q(`kind=domain_concept&domainId=${hub}&conceptId=${otherConcept}`),
      );
      expect(foreignTarget.status).toBe(200);
      expect(foreignTarget.body).toEqual({
        kind: "domain_concept",
        exists: false,
      });
      // Foreign/nonexistent source: safe 404, same as the detail read.
      expect(
        (
          await get(
            q(
              `kind=domain_concept&domainId=${otherRoot}&conceptId=${hubConcept}`,
            ),
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await get(
            q(`kind=domain_parent&domainId=${randomUUID()}&parentId=${hub}`),
          )
        ).status,
      ).toBe(404);
      // Malformed input.
      expect((await get(q(`kind=association&domainId=${hub}`))).status).toBe(
        400,
      );
      expect(
        (await get(q(`kind=domain_concept&domainId=${hub}&conceptId=nope`)))
          .status,
      ).toBe(400);
      expect((await get("/api/graph/membership")).status).toBe(400);
    });

    it("isolates two accounts across every new read", async () => {
      const hub = await hubId();
      const hubConcept = await hubConceptId();
      currentSession = { id: otherOwnerId, role: "learner" };
      try {
        const roots = await get("/api/graph/domains?limit=100");
        expect(roots.status).toBe(200);
        const names = (roots.body["domains"] as JsonBody[]).map(
          (d) => d["name"],
        );
        expect(names).toEqual(["B Root 1", "B Root 2", "B Root 3"]);
        // Owner A's nodes are invisible: 404 / empty / false.
        expect(
          (await get(`/api/graph/neighbors/domain_children/${hub}?limit=10`))
            .status,
        ).toBe(404);
        expect(
          (await get(`/api/graph/neighbors/concept_skills/${hubConcept}`))
            .status,
        ).toBe(404);
        const page = await get(`/api/graph/domains/${hub}`);
        expect(page.status).toBe(404);
        const search = await get(
          "/api/graph/search?kind=domain&q=root&limit=10",
        );
        expect(
          (search.body["candidates"] as JsonBody[]).map(
            (c) => (c["domain"] as JsonBody)["name"],
          ),
        ).toEqual(["B Root 1", "B Root 2", "B Root 3"]);
        // A cursor is scoped to relation+source, never to an account: A's roots
        // cursor continues B's own roots listing (RLS still hides A's rows), but
        // replaying it against a parent listing is a wrong-scope 400.
        const aRoots = await (async () => {
          currentSession = { id: ownerId, role: "learner" };
          const r = await get("/api/graph/domains?limit=10");
          currentSession = { id: otherOwnerId, role: "learner" };
          return String(r.body["nextAfter"]);
        })();
        const sameScope = await get(
          `/api/graph/domains?limit=10&after=${encodeURIComponent(aRoots)}`,
        );
        expect(sameScope.status).toBe(200);
        for (const d of sameScope.body["domains"] as JsonBody[]) {
          expect(String(d["name"]).startsWith("B Root")).toBe(true); // only B's rows
        }
        const bRoot = await superDb
          .query(
            `SELECT id FROM app.graph_domains WHERE owner_id = $1 AND name_norm = 'b root 1'`,
            [otherOwnerId],
          )
          .then((r) => String(r.rows[0]!["id"]));
        const wrongScope = await get(
          `/api/graph/domains?parentId=${bRoot}&limit=10&after=${encodeURIComponent(aRoots)}`,
        );
        expect(wrongScope.status).toBe(400);
      } finally {
        currentSession = { id: ownerId, role: "learner" };
      }
    });

    it("documents concurrent-modification semantics: per-page keyset, dedup, refresh", async () => {
      const hub = await hubId();
      // Page 1 at limit 100, then a concurrent writer adds 10 children.
      const page1 = await get(
        `/api/graph/neighbors/domain_children/${hub}?limit=100`,
      );
      expect(page1.status).toBe(200);
      const page1Ids = (page1.body["items"] as JsonBody[]).map((i) =>
        String(i["id"]),
      );
      const cursor = String(page1.body["nextAfter"]);
      await superDb.query(
        `INSERT INTO app.graph_domains (owner_id, name, name_norm, parent_id)
       SELECT $1, 'Child ' || lpad((250 + g)::text, 3, '0'), 'child ' || lpad((250 + g)::text, 3, '0'), $2
       FROM generate_series(1, 10) g`,
        [ownerId, hub],
      );
      // Continue with the pre-insert cursor: every returned row must sort
      // strictly after the cursor key (per-page keyset guarantee).
      const page2 = await get(
        `/api/graph/neighbors/domain_children/${hub}?limit=100&after=${encodeURIComponent(cursor)}`,
      );
      expect(page2.status).toBe(200);
      const page2Ids = (page2.body["items"] as JsonBody[]).map((i) =>
        String(i["id"]),
      );
      expect(new Set([...page1Ids, ...page2Ids]).size).toBe(
        page1Ids.length + page2Ids.length,
      ); // no duplicates across pages
      const lastNorm = String(
        (page1.body["items"] as JsonBody[]).at(-1)!["name"],
      ).toLowerCase();
      const lastId = page1Ids.at(-1)!;
      const key = (norm: string, id: string) => `${norm} ${id}`;
      for (const item of page2.body["items"] as JsonBody[]) {
        const norm = String(item["name"]).toLowerCase();
        const id = String(item["id"]);
        expect(key(norm, id) > key(lastNorm, lastId)).toBe(true);
      }
      // No snapshot claim: a fresh traversal from page 1 sees the new rows.
      const fresh = await traverse(
        `/api/graph/neighbors/domain_children/${hub}`,
        100,
      );
      expect(fresh.ids.length).toBe(CHILD_COUNT + TIE_COUNT + 10);
      expect(new Set(fresh.ids).size).toBe(CHILD_COUNT + TIE_COUNT + 10);
    });

    it("issues a constant number of queries per read regardless of page size (no N+1)", async () => {
      // Wrap the pool to count statements; a second app speaks through it.
      const state = { count: 0, texts: [] as string[] };
      const wrapClient = (client: PoolClient): PoolClient =>
        new Proxy(client, {
          get(target, prop, receiver) {
            if (prop === "query") {
              return (...args: unknown[]) => {
                state.count += 1;
                const first = args[0];
                state.texts.push(
                  typeof first === "string"
                    ? first
                    : String((first as { text?: string })?.text ?? first),
                );
                return target.query(...(args as [never]));
              };
            }
            const value = Reflect.get(target, prop, receiver) as unknown;
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      const countingPool = new Proxy(appPool, {
        get(target, prop, receiver) {
          if (prop === "connect") {
            return async () => wrapClient(await target.connect());
          }
          const value = Reflect.get(target, prop, receiver) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as Pool;
      const countingApp = buildApp(countingPool);
      const getCounted = async (path: string) => {
        const before = { count: state.count, texts: [...state.texts] };
        const response = await countingApp.request(path);
        const status = response.status;
        await response.json();
        return {
          status,
          queries: state.texts.slice(before.texts.length),
          total: state.count - before.count,
        };
      };

      const hub = await hubId();
      const hubConcept = await hubConceptId();
      const skillIds = (
        await superDb.query(
          `SELECT id FROM app.graph_skills WHERE owner_id = $1 ORDER BY capability_norm LIMIT 100`,
          [ownerId],
        )
      ).rows.map((r) => String(r["id"]));

      const small = await getCounted(
        `/api/graph/neighbors/domain_concepts/${hub}?limit=1`,
      );
      const large = await getCounted(
        `/api/graph/neighbors/domain_concepts/${hub}?limit=100`,
      );
      expect(small.status).toBe(200);
      expect(large.status).toBe(200);
      expect(large.total).toBe(small.total); // page size does not change query count
      expect(
        large.queries.filter((t) => t.includes("app.graph_domain_concepts"))
          .length,
      ).toBe(1); // exactly one page statement
      expect(
        large.queries.filter((t) => t.includes("app.graph_domains")).length,
      ).toBe(1); // exactly one source-validation statement
      console.log(
        `[f2a] neighbor page request issues ${large.total} statements total, ${large.queries.length} tracked, for limit=1 and limit=100 alike`,
      );

      const m1 = await getCounted(
        `/api/graph/membership?kind=domain_concept&domainId=${hub}&conceptId=${hubConcept}`,
      );
      expect(m1.status).toBe(200);
      expect(
        m1.queries.filter((t) => t.includes("app.graph_domain_concepts"))
          .length,
      ).toBe(1);
      expect(
        m1.queries.filter((t) => t.includes("app.graph_domains")).length,
      ).toBe(1);
      console.log(
        `[f2a] membership request issues ${m1.total} statements total`,
      );

      const batch1 = await getCounted(`/api/mastery/skills?ids=${skillIds[0]}`);
      const batch100 = await getCounted(
        `/api/mastery/skills?ids=${skillIds.join(",")}`,
      );
      expect(batch1.status).toBe(200);
      expect(batch100.status).toBe(200);
      expect(batch100.total).toBe(batch1.total); // one statement, no N+1
      const batchResponse = await countingApp.request(
        `/api/mastery/skills?ids=${skillIds.join(",")}`,
      );
      const entries = (await batchResponse.json()) as { entries: unknown[] };
      expect(entries.entries.length).toBe(100);
      console.log(
        `[f2a] batch mastery request issues ${batch100.total} statements for 1 and 100 ids alike`,
      );
    });

    it("R2: native agent path keeps pre-F2a scope-less cursor encoding and decoding", async () => {
      const repo: GraphRepo = { db: createDb(appPool) };
      const principal = { id: ownerId, role: "learner" as const };
      const hub = await hubId();
      const hubConcept = await hubConceptId();

      // Server-issued native cursors carry no scope field (pre-F2a encoding).
      const page1 = await listDomains(repo, principal, {
        parentId: hub,
        limit: 10,
      });
      expect(page1.nextAfter).not.toBeNull();
      const decoded = JSON.parse(
        Buffer.from(page1.nextAfter!, "base64url").toString("utf8"),
      ) as Record<string, unknown>;
      expect(decoded).not.toHaveProperty("scope");
      expect(decoded).toHaveProperty("norm");
      expect(decoded).toHaveProperty("id");

      // Continuation with the issued cursor works, and the whole native
      // traversal completes with scope-less cursors only.
      let after: string | null = page1.nextAfter;
      let count = page1.domains.length;
      while (after !== null) {
        const page = await listDomains(repo, principal, {
          parentId: hub,
          limit: 10,
          after,
        });
        count += page.domains.length;
        after = page.nextAfter;
        if (after !== null) {
          expect(
            JSON.parse(Buffer.from(after, "base64url").toString("utf8")),
          ).not.toHaveProperty("scope");
        }
      }
      // The concurrency test above added 10 children after the first traversal.
      expect(count).toBe(CHILD_COUNT + TIE_COUNT + 10);

      // Hand-crafted pre-F2a cursors (scope-less) are accepted on the native
      // path, including a maximum-length one.
      const legacyCursor = encode({ norm: "child 010", id: randomUUID() });
      const legacyPage = await listDomains(repo, principal, {
        parentId: hub,
        limit: 10,
        after: legacyCursor,
      });
      expect(legacyPage.domains.length).toBeGreaterThan(0);
      // Listing cursors sort on name_norm (<=200 code points), so the reachable
      // maximum listing cursor is 200 control characters: still <= 4088.
      const maxListingCursor = encode({
        norm: "\u0001".repeat(200),
        id: randomUUID(),
      });
      expect(maxListingCursor.length).toBeLessThanOrEqual(4088);
      const maxListingPage = await listDomains(repo, principal, {
        parentId: hub,
        limit: 10,
        after: maxListingCursor,
      });
      // The control-character norm sorts before every real name, so this page
      // is simply the first page again — the point is the 4088-bound cursor
      // was accepted, not rejected.
      expect(maxListingPage.domains.length).toBe(10);

      // Native search_graph: the maximum-length valid cursor (500-code-point
      // control-char norm; 4086 encoded chars after base64url padding strip,
      // within the 4088 contract bound) is accepted, and round trips work.
      // Unknown fields are ignored by the native decoder, as pre-F2a.
      const maxCursor = (withRank: boolean) => {
        const id = randomUUID();
        const norm = "\u0001".repeat(500);
        let best = "";
        for (let pad = 0; pad <= 8; pad += 1) {
          const base: Record<string, unknown> = withRank
            ? { rank: 0, norm, id }
            : { norm, id };
          if (pad > 0) base["pad"] = "p".repeat(pad);
          const cursor = encode(base);
          if (cursor.length <= 4088) best = cursor;
        }
        return best;
      };
      const maxSearchCursor = maxCursor(true);
      expect(maxSearchCursor.length).toBeGreaterThanOrEqual(4086);
      expect(maxSearchCursor.length).toBeLessThanOrEqual(4088);
      const searched = await searchGraph(repo, principal, {
        kind: "skill",
        q: "skill",
        limit: 5,
        after: maxSearchCursor,
      });
      expect(searched.candidates.length).toBeGreaterThan(0);
      const s1 = await searchGraph(repo, principal, {
        kind: "skill",
        q: "skill",
        limit: 25,
      });
      expect(s1.nextAfter).not.toBeNull();
      expect(
        JSON.parse(Buffer.from(s1.nextAfter!, "base64url").toString("utf8")),
      ).not.toHaveProperty("scope");
      const s2 = await searchGraph(repo, principal, {
        kind: "skill",
        q: "skill",
        limit: 25,
        after: s1.nextAfter,
      });
      expect(s2.candidates.length).toBeGreaterThan(0);

      // Native get_graph_neighbors: pre-F2a scope-less cursors (including the
      // 4088 bound on capability-sorted kinds) are accepted and continue.
      const n1 = await getGraphNeighborPage(repo, principal, {
        kind: "concept_skills",
        id: hubConcept,
        limit: 8, // native D2-A bound
      });
      expect(n1.nextAfter).not.toBeNull();
      expect(
        JSON.parse(Buffer.from(n1.nextAfter!, "base64url").toString("utf8")),
      ).not.toHaveProperty("scope");
      const n2 = await getGraphNeighborPage(repo, principal, {
        kind: "concept_skills",
        id: hubConcept,
        limit: 8,
        after: n1.nextAfter,
      });
      expect(n2.items.length).toBe(8);
      const maxNeighborCursor = maxCursor(false);
      expect(maxNeighborCursor.length).toBeGreaterThanOrEqual(4086);
      expect(maxNeighborCursor.length).toBeLessThanOrEqual(4088);
      // Beyond the bound, the native path rejects before any SQL (pre-F2a rule).
      const overBound = encode({
        norm: "\u0001".repeat(500),
        id: randomUUID(),
        pad: "p".repeat(8),
      });
      expect(overBound.length).toBeGreaterThan(4088);
      await expect(
        getGraphNeighborPage(repo, principal, {
          kind: "concept_skills",
          id: hubConcept,
          limit: 8,
          after: overBound,
        }),
      ).rejects.toMatchObject({ status: 400 });
      const nMax = await getGraphNeighborPage(repo, principal, {
        kind: "concept_skills",
        id: hubConcept,
        limit: 8,
        after: maxNeighborCursor,
      });
      expect(nMax.items.length).toBe(8);

      // A scoped Atlas cursor replayed on the native path is ignored (unknown
      // field), matching pre-F2a decodeCursor tolerance.
      const httpPage = await get(
        `/api/graph/neighbors/concept_skills/${hubConcept}?limit=8`,
      );
      const scopedCursor = String(httpPage.body["nextAfter"]);
      expect(
        JSON.parse(Buffer.from(scopedCursor, "base64url").toString("utf8")),
      ).toHaveProperty("scope");
      const nativeWithScoped = await getGraphNeighborPage(repo, principal, {
        kind: "concept_skills",
        id: hubConcept,
        limit: 8,
        after: scopedCursor,
      });
      expect(nativeWithScoped.items.length).toBeGreaterThan(0);

      // Native page budgets are unchanged: limit above the D2-A agent cap is
      // rejected on the native path, while the HTTP surface allows up to 100.
      await expect(
        getGraphNeighborPage(repo, principal, {
          kind: "concept_skills",
          id: hubConcept,
          limit: 51,
        }),
      ).rejects.toMatchObject({ status: 400 });
      const httpBig = await get(
        `/api/graph/neighbors/concept_skills/${hubConcept}?limit=100`,
      );
      expect(httpBig.status).toBe(200);
      expect((httpBig.body["items"] as JsonBody[]).length).toBe(100);
    });

    it("R5: scoped HTTP cursors longer than the native 4088 bound round-trip on their own surface only", async () => {
      const repo: GraphRepo = { db: createDb(appPool) };
      const principal = { id: ownerId, role: "learner" as const };

      // Seed one concept with three skills whose capability_norm is a
      // 500-code-point control-character string: every code point escapes to
      // six JSON bytes, so the encoded scoped cursor exceeds the native
      // MAX_GRAPH_CURSOR_LENGTH (4088) while staying within
      // MAX_GRAPH_SCOPED_CURSOR_LENGTH (4188).
      const longSkillIds: string[] = [];
      for (const g of [1, 2, 3]) {
        const norm = "\u0001".repeat(500 - String(g).length) + String(g);
        const row = await superDb.query(
          `INSERT INTO app.graph_skills (owner_id, capability, capability_norm, criterion, criterion_norm, depth)
           VALUES ($1, $2, $3, 'Criterion.', 'criterion.', 'foundational')
           RETURNING id`,
          [ownerId, `Long cursor skill ${g}`, norm],
        );
        longSkillIds.push(String(row.rows[0]!["id"]));
      }
      const conceptRow = await superDb.query(
        `INSERT INTO app.graph_concepts (owner_id, name, name_norm, definition, aliases, aliases_norm)
         VALUES ($1, 'LongCursorConcept', 'longcursorconcept', 'Long cursor concept.', '{}', '{}')
         RETURNING id`,
        [ownerId],
      );
      const longConceptId = String(conceptRow.rows[0]!["id"]);
      await superDb.query(
        `INSERT INTO app.graph_concept_skills (owner_id, concept_id, skill_id)
         SELECT $1, $2, s.id FROM app.graph_skills s
         WHERE s.owner_id = $1 AND s.capability_norm LIKE $3`,
        [ownerId, longConceptId, `${"\u0001".repeat(10)}%`],
      );
      const neighborScope = cursorScopeDigest(
        `lemma:graph:neighbors:v1:concept_skills:${longConceptId}`,
      );
      const searchScope = cursorScopeDigest(
        "lemma:graph:search:v1:skill:\u0001",
      );

      // concept_skills pagination over HTTP: every issued cursor is longer
      // than 4088 and must continue pagination (the R5 regression — before
      // the surface-selected bound, this replay was rejected with 400).
      const first = await get(
        `/api/graph/neighbors/concept_skills/${longConceptId}?limit=1`,
      );
      expect(first.status).toBe(200);
      const firstCursor = String(first.body["nextAfter"]);
      expect(firstCursor.length).toBeGreaterThan(MAX_GRAPH_CURSOR_LENGTH);
      expect(firstCursor.length).toBeLessThanOrEqual(
        MAX_GRAPH_SCOPED_CURSOR_LENGTH,
      );
      const firstDecoded = JSON.parse(
        Buffer.from(firstCursor, "base64url").toString("utf8"),
      ) as Record<string, unknown>;
      expect(firstDecoded["scope"]).toBe(neighborScope);

      const neighborIds: string[] = [];
      let after: string | null = null;
      for (;;) {
        const res = await get(
          `/api/graph/neighbors/concept_skills/${longConceptId}?limit=1${
            after === null ? "" : `&after=${encodeURIComponent(after)}`
          }`,
        );
        expect(res.status).toBe(200);
        for (const item of res.body["items"] as JsonBody[]) {
          neighborIds.push(String(item["id"]));
        }
        after =
          res.body["nextAfter"] === null ? null : String(res.body["nextAfter"]);
        if (after !== null) {
          // Every issued scoped cursor stays beyond the native bound and
          // within the scoped bound.
          expect(after.length).toBeGreaterThan(MAX_GRAPH_CURSOR_LENGTH);
          expect(after.length).toBeLessThanOrEqual(
            MAX_GRAPH_SCOPED_CURSOR_LENGTH,
          );
        }
        if (after === null) break;
      }
      expect(neighborIds.length).toBe(3);
      expect(new Set(neighborIds).size).toBe(3);
      expect([...neighborIds].sort()).toEqual([...longSkillIds].sort());

      // Skill search over HTTP: the same long scoped cursors round-trip.
      const q = encodeURIComponent("\u0001");
      const s1 = await get(`/api/graph/search?kind=skill&q=${q}&limit=1`);
      expect(s1.status).toBe(200);
      const sCursor = String(s1.body["nextAfter"]);
      expect(sCursor.length).toBeGreaterThan(MAX_GRAPH_CURSOR_LENGTH);
      expect(sCursor.length).toBeLessThanOrEqual(
        MAX_GRAPH_SCOPED_CURSOR_LENGTH,
      );
      const sDecoded = JSON.parse(
        Buffer.from(sCursor, "base64url").toString("utf8"),
      ) as Record<string, unknown>;
      expect(sDecoded["scope"]).toBe(searchScope);
      expect(sDecoded).toHaveProperty("rank");

      const searchIds: string[] = [];
      let sAfter: string | null = null;
      for (;;) {
        const res = await get(
          `/api/graph/search?kind=skill&q=${q}&limit=1${
            sAfter === null ? "" : `&after=${encodeURIComponent(sAfter)}`
          }`,
        );
        expect(res.status).toBe(200);
        for (const candidate of res.body["candidates"] as JsonBody[]) {
          searchIds.push(String((candidate["skill"] as JsonBody)["id"]));
        }
        sAfter =
          res.body["nextAfter"] === null ? null : String(res.body["nextAfter"]);
        if (sAfter === null) break;
      }
      expect(searchIds.length).toBe(3);
      expect(new Set(searchIds).size).toBe(3);
      expect([...searchIds].sort()).toEqual([...longSkillIds].sort());

      // Over-bound and wrong-scope cursors stay rejected on the scoped HTTP
      // surface (400 before any SQL).
      const overBound = encode({
        norm: "\u0001".repeat(500),
        id: randomUUID(),
        scope: neighborScope,
        pad: "p".repeat(64),
      });
      expect(overBound.length).toBeGreaterThan(MAX_GRAPH_SCOPED_CURSOR_LENGTH);
      let res = await get(
        `/api/graph/neighbors/concept_skills/${longConceptId}?limit=1&after=${encodeURIComponent(overBound)}`,
      );
      expect(res.status).toBe(400);
      const longWrongScope = encode({
        norm: "\u0001".repeat(500),
        id: randomUUID(),
        scope: "ab".repeat(32),
      });
      expect(longWrongScope.length).toBeGreaterThan(MAX_GRAPH_CURSOR_LENGTH);
      res = await get(
        `/api/graph/neighbors/concept_skills/${longConceptId}?limit=1&after=${encodeURIComponent(longWrongScope)}`,
      );
      expect(res.status).toBe(400);
      // A scope-less long cursor is rejected on the new neighbor read (it
      // has no legacy cursors).
      const longScopeLess = encode({
        norm: "\u0001".repeat(500),
        id: randomUUID(),
      });
      res = await get(
        `/api/graph/neighbors/concept_skills/${longConceptId}?limit=1&after=${encodeURIComponent(longScopeLess)}`,
      );
      expect(res.status).toBe(400);
      // An over-bound search cursor is rejected on /search too.
      const overBoundSearch = encode({
        rank: 1,
        norm: "\u0001".repeat(500),
        id: randomUUID(),
        scope: searchScope,
        pad: "p".repeat(64),
      });
      res = await get(
        `/api/graph/search?kind=skill&q=${q}&limit=1&after=${encodeURIComponent(overBoundSearch)}`,
      );
      expect(res.status).toBe(400);
      // A maximum-length legacy scope-less cursor (within the native 4088
      // bound) remains valid on the legacy-tolerant /search endpoint.
      const legacySearch = encode({
        rank: 1,
        norm: "\u0001".repeat(500),
        id: randomUUID(),
      });
      expect(legacySearch.length).toBeLessThanOrEqual(MAX_GRAPH_CURSOR_LENGTH);
      res = await get(
        `/api/graph/search?kind=skill&q=${q}&limit=1&after=${encodeURIComponent(legacySearch)}`,
      );
      expect(res.status).toBe(200);

      // The native agent/Pi surface keeps the 4088 bound: the same long
      // scoped cursors are rejected there before any SQL, and decodeCursor
      // selects the encoded-size bound per decoding surface.
      await expect(
        getGraphNeighborPage(repo, principal, {
          kind: "concept_skills",
          id: longConceptId,
          limit: 8,
          after: firstCursor,
        }),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        searchGraph(repo, principal, {
          kind: "skill",
          q: "\u0001",
          limit: 5,
          after: sCursor,
        }),
      ).rejects.toMatchObject({ status: 400 });
      const scopedListing = {
        mode: "listing",
        maxNorm: 500,
        scope: neighborScope,
        allowLegacyScope: false,
      } as const;
      const decoded = decodeCursor(firstCursor, scopedListing);
      expect(decoded).not.toBeNull();
      expect(decoded!.scope).toBe(neighborScope);
      expect(
        decodeCursor(firstCursor, { mode: "listing", maxNorm: 500 }),
      ).toBeNull();
      expect(decodeCursor(overBound, scopedListing)).toBeNull();
      expect(decodeCursor(longWrongScope, scopedListing)).toBeNull();
      const scopedSearch = {
        mode: "search",
        maxRank: 3,
        maxNorm: 500,
        scope: searchScope,
      } as const;
      expect(decodeCursor(sCursor, scopedSearch)).not.toBeNull();
      expect(
        decodeCursor(sCursor, { mode: "search", maxRank: 3, maxNorm: 500 }),
      ).toBeNull();
    });

    it("keeps mutation and search behavior unchanged (regression spot-check)", async () => {
      const created = await post("/api/graph/domains", {
        name: "F2a Smoke Domain",
      });
      expect(created.status).toBe(200);
      const id = String((created.body["domain"] as JsonBody)["id"]);
      const detail = await get(`/api/graph/domains/${id}`);
      expect(detail.status).toBe(200);
      expect(detail.body["children"]).toEqual([]);
      expect(detail.body["childrenTruncated"]).toBe(false);
      const dup = await post("/api/graph/domains", {
        name: "F2a Smoke Domain",
      });
      expect(dup.status).toBe(200); // same-name domain is a distinct node
      const search = await get("/api/graph/search?kind=domain&q=f2a&limit=10");
      expect(search.status).toBe(200);
      expect((search.body["candidates"] as JsonBody[]).length).toBe(2);
    });
  },
);
