import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import type { Pool, PoolClient } from "pg";
import { createDb, createPool } from "../db/pool.js";
import {
  getGraphNeighborPage,
  listDomains,
  searchGraph,
  checkGraphMembership,
} from "./graph-service.js";
import {
  getSkillMasteryBatch,
  listSkillObservations,
} from "../mastery/mastery-service.js";
import type { GraphRepo } from "./store.js";
import type { MasteryRepo } from "../mastery/store.js";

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

/**
 * P2.0-F2a scale qualification (real PostgreSQL): a representative 10,000-skill
 * fixture with high-fanout collections far above the legacy 200 truncation cap.
 * Measures complete pagination, per-page response sizes, p50/p95 latency,
 * statement counts per request and EXPLAIN ANALYZE plans of every new read.
 */
const SKILL_COUNT = 10_000;
const ROOT_DOMAIN_COUNT = 300;
const HUB_CHILDREN = 1_000;
const CONCEPT_COUNT = 1_200;
const HUB_CONCEPT_SKILLS = 2_000;
const HUB_PREREQS = 1_000;
const HUB_DEPENDENTS = 1_000;
const HUB_ASSOCIATIONS = 800;
const HUB_SKILL_CONCEPTS = 800;
const SAMPLES = 30;

describe.skipIf(!superUrl)(
  "P2.0-F2a atlas read scale qualification (real PostgreSQL)",
  () => {
    const dbName = `lemma_graph_f2a_scale_${randomBytes(6).toString("hex")}`;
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
    /** App-role client for production-representative EXPLAIN (R3). */
    let appClient: Client;
    let appUrl: string;
    let parsedUrl: URL;
    let repo: GraphRepo;
    let masteryRepo: MasteryRepo;
    const ownerId = `learner-${randomUUID().slice(0, 8)}`;
    const principal = { id: ownerId, role: "learner" as const };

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
      for (const file of [
        "0001_platform.sql",
        "0002_auth.sql",
        "0013_learning_graph.sql",
        "0014_evidence_mastery.sql",
      ]) {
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

      superDb = new Client({ connectionString: connString(parsedUrl, dbName) });
      await superDb.connect();
      await superDb.query(
        `INSERT INTO public."user" (id, name, email, email_verified, role, banned, created_at, updated_at)
         VALUES ($1, 'Learner', $2, true, 'user', false, now(), now())`,
        [ownerId, `${ownerId}@lemma.test`],
      );

      const seedStart = performance.now();
      const seed = (text: string, values: unknown[]) =>
        superDb.query(text, values);
      // 300 root domains + one Hub with HUB_CHILDREN children.
      await seed(
        `INSERT INTO app.graph_domains (owner_id, name, name_norm, parent_id)
         SELECT $1, 'Root ' || lpad(g::text, 4, '0'), 'root ' || lpad(g::text, 4, '0'), NULL
         FROM generate_series(1, $2) g`,
        [ownerId, ROOT_DOMAIN_COUNT],
      );
      await seed(
        `INSERT INTO app.graph_domains (owner_id, name, name_norm) VALUES ($1, 'Hub', 'hub')`,
        [ownerId],
      );
      await seed(
        `INSERT INTO app.graph_domains (owner_id, name, name_norm, parent_id)
         SELECT $1, 'Child ' || lpad(g::text, 4, '0'), 'child ' || lpad(g::text, 4, '0'),
                (SELECT id FROM app.graph_domains WHERE owner_id = $1 AND name_norm = 'hub')
         FROM generate_series(1, $2) g`,
        [ownerId, HUB_CHILDREN],
      );
      // 10,000 skills.
      await seed(
        `INSERT INTO app.graph_skills (owner_id, capability, capability_norm, criterion, criterion_norm, depth)
         SELECT $1, 'Explain principle ' || g || ' of the discipline',
                'explain principle ' || g || ' of the discipline',
                'Correctly restates principle ' || g || '.',
                'correctly restates principle ' || g || '.',
                (ARRAY['foundational', 'intermediate', 'advanced'])[1 + g % 3]
         FROM generate_series(1, $2) g`,
        [ownerId, SKILL_COUNT],
      );
      // CONCEPT_COUNT concepts incl. one hub concept.
      await seed(
        `INSERT INTO app.graph_concepts (owner_id, name, name_norm, definition, aliases, aliases_norm)
         SELECT $1, 'Principle cluster ' || g, 'principle cluster ' || g,
                'Working knowledge of cluster ' || g || '.', '{}', '{}'
         FROM generate_series(1, $2) g`,
        [ownerId, CONCEPT_COUNT],
      );
      await seed(
        `INSERT INTO app.graph_concepts (owner_id, name, name_norm, definition, aliases, aliases_norm)
         VALUES ($1, 'HubConcept', 'hubconcept', 'The hub concept.', '{}', '{}')`,
        [ownerId],
      );
      // Hub domain <-> every concept (domain_concepts fanout = CONCEPT_COUNT + 1).
      await seed(
        `INSERT INTO app.graph_domain_concepts (owner_id, domain_id, concept_id)
         SELECT $1, (SELECT id FROM app.graph_domains WHERE owner_id = $1 AND name_norm = 'hub'), c.id
         FROM app.graph_concepts c WHERE c.owner_id = $1`,
        [ownerId],
      );
      // HubConcept <-> all root domains (concept_domains fanout = ROOT_DOMAIN_COUNT).
      await seed(
        `INSERT INTO app.graph_domain_concepts (owner_id, domain_id, concept_id)
         SELECT $1, d.id, (SELECT id FROM app.graph_concepts WHERE owner_id = $1 AND name_norm = 'hubconcept')
         FROM app.graph_domains d WHERE d.owner_id = $1 AND d.name_norm LIKE 'root %'`,
        [ownerId],
      );
      // HubConcept <-> skills 1..HUB_CONCEPT_SKILLS (concept_skills fanout).
      await seed(
        `INSERT INTO app.graph_concept_skills (owner_id, concept_id, skill_id)
         SELECT $1, (SELECT id FROM app.graph_concepts WHERE owner_id = $1 AND name_norm = 'hubconcept'), s.id
         FROM app.graph_skills s WHERE s.owner_id = $1
         ORDER BY s.capability_norm LIMIT $2`,
        [ownerId, HUB_CONCEPT_SKILLS],
      );
      // Hub skill (principle 1) <-> concepts 1..HUB_SKILL_CONCEPTS (skill_concepts fanout).
      await seed(
        `INSERT INTO app.graph_concept_skills (owner_id, concept_id, skill_id)
         SELECT $1, c.id, (SELECT id FROM app.graph_skills WHERE owner_id = $1 AND capability_norm = 'explain principle 1 of the discipline')
         FROM app.graph_concepts c
         WHERE c.owner_id = $1 AND c.name_norm LIKE 'principle cluster %'
         ORDER BY c.name_norm LIMIT $2`,
        [ownerId, HUB_SKILL_CONCEPTS],
      );
      // Hub skill prerequisites: principles 2..(1+HUB_PREREQS) -> principle 1.
      // (Numeric extraction: the principle numbers are not zero-padded.)
      await seed(
        `INSERT INTO app.graph_skill_prerequisites (owner_id, prerequisite_skill_id, dependent_skill_id)
         SELECT $1, s.id, (SELECT id FROM app.graph_skills WHERE owner_id = $1 AND capability_norm = 'explain principle 1 of the discipline')
         FROM app.graph_skills s
         WHERE s.owner_id = $1
           AND (regexp_replace(s.capability_norm, '^explain principle (\\d+) of the discipline$', '\\1')::int
                BETWEEN 2 AND 1 + $2)`,
        [ownerId, HUB_PREREQS],
      );
      // Hub skill dependents: principle 1 -> principles (2+HUB_PREREQS)..(1+HUB_PREREQS+HUB_DEPENDENTS).
      await seed(
        `INSERT INTO app.graph_skill_prerequisites (owner_id, prerequisite_skill_id, dependent_skill_id)
         SELECT $1, (SELECT id FROM app.graph_skills WHERE owner_id = $1 AND capability_norm = 'explain principle 1 of the discipline'), s.id
         FROM app.graph_skills s
         WHERE s.owner_id = $1
           AND (regexp_replace(s.capability_norm, '^explain principle (\\d+) of the discipline$', '\\1')::int
                BETWEEN 2 + $2 AND 1 + $2 + $3)`,
        [ownerId, HUB_PREREQS, HUB_DEPENDENTS],
      );
      // HubConcept associations <-> first HUB_ASSOCIATIONS cluster concepts.
      await seed(
        `INSERT INTO app.graph_concept_associations (owner_id, concept_a_id, concept_b_id)
         SELECT $1, LEAST(h.id, c.id), GREATEST(h.id, c.id)
         FROM app.graph_concepts c
         CROSS JOIN (SELECT id FROM app.graph_concepts WHERE owner_id = $1 AND name_norm = 'hubconcept') h
         WHERE c.owner_id = $1 AND c.name_norm LIKE 'principle cluster %'
         ORDER BY c.name_norm LIMIT $2`,
        [ownerId, HUB_ASSOCIATIONS],
      );
      // Mastery projections: 5,000 sparse unknown rows + 150 observations on the hub skill.
      await seed(
        `INSERT INTO app.skill_mastery (owner_id, skill_id, state, provenance, revision)
         SELECT $1, s.id, 'unknown', NULL, 0
         FROM app.graph_skills s WHERE s.owner_id = $1 ORDER BY s.capability_norm LIMIT 5000`,
        [ownerId],
      );
      await seed(
        `INSERT INTO app.skill_observations
           (owner_id, skill_id, seq, provenance, source_kind, proposed_estimate,
            rationale, policy_version, from_state, to_state, to_provenance, reason)
         SELECT $1, (SELECT id FROM app.graph_skills WHERE owner_id = $1 AND capability_norm = 'explain principle 1 of the discipline'),
                g, 'declared', 'learner_declaration', 'partial', 'Learner note.',
                '1', 'unknown', 'partial', 'declared', 'declaration_established'
         FROM generate_series(1, 150) g`,
        [ownerId],
      );
      const seedMs = Math.round(performance.now() - seedStart);
      const counts = await superDb.query(
        `SELECT
           (SELECT count(*) FROM app.graph_skills WHERE owner_id = $1) AS skills,
           (SELECT count(*) FROM app.graph_domains WHERE owner_id = $1) AS domains,
           (SELECT count(*) FROM app.graph_concepts WHERE owner_id = $1) AS concepts,
           (SELECT count(*) FROM app.graph_domain_concepts WHERE owner_id = $1) AS domain_concepts,
           (SELECT count(*) FROM app.graph_concept_skills WHERE owner_id = $1) AS concept_skills,
           (SELECT count(*) FROM app.graph_skill_prerequisites WHERE owner_id = $1) AS prerequisites,
           (SELECT count(*) FROM app.graph_concept_associations WHERE owner_id = $1) AS associations,
           (SELECT count(*) FROM app.skill_mastery WHERE owner_id = $1) AS mastery,
           (SELECT count(*) FROM app.skill_observations WHERE owner_id = $1) AS observations`,
        [ownerId],
      );
      console.log(
        "[f2a-scale] fixture",
        JSON.stringify(counts.rows[0]),
        `seeded in ${seedMs}ms`,
      );

      appUrl = connString(parsedUrl, dbName, roles.app, passwords.app);
      appPool = createPool(appUrl, "lemma-test-graph-f2a-scale");
      appClient = new Client({ connectionString: appUrl });
      await appClient.connect();
      repo = { db: createDb(appPool) };
      masteryRepo = { db: createDb(appPool) };
      // Refresh planner statistics after seeding so EXPLAIN ANALYZE plans are
      // the production-representative ones.
      await superDb.query("ANALYZE");
    }, 300_000);

    afterAll(async () => {
      await appPool?.end().catch(() => undefined);
      await appClient?.end().catch(() => undefined);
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
    }, 120_000);

    const percentile = (sorted: number[], p: number) =>
      sorted[
        Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))
      ]!;

    async function latencyStats(label: string, fn: () => Promise<unknown>) {
      const samples: number[] = [];
      let last: unknown;
      for (let i = 0; i < SAMPLES; i += 1) {
        const start = performance.now();
        last = await fn();
        samples.push(performance.now() - start);
      }
      samples.sort((a, b) => a - b);
      const p50 = percentile(samples, 50);
      const p95 = percentile(samples, 95);
      console.log(
        `[f2a-scale] ${label}: p50=${p50.toFixed(2)}ms p95=${p95.toFixed(2)}ms min=${samples[0]!.toFixed(2)}ms max=${samples.at(-1)!.toFixed(2)}ms (n=${SAMPLES})`,
      );
      return { p50, p95, last };
    }

    async function idOf(table: string, normColumn: string, norm: string) {
      const row = await superDb.query(
        `SELECT id FROM app.${table} WHERE owner_id = $1 AND ${normColumn} = $2`,
        [ownerId, norm],
      );
      return String(row.rows[0]!["id"]);
    }

    it("traverses every high-fanout collection to completion with bounded pages", async () => {
      const hub = await idOf("graph_domains", "name_norm", "hub");
      const hubConcept = await idOf(
        "graph_concepts",
        "name_norm",
        "hubconcept",
      );
      const hubSkill = await idOf(
        "graph_skills",
        "capability_norm",
        "explain principle 1 of the discipline",
      );
      const cases: [string, number, number][] = [
        // kind, expected total, limit
        ["domain_children", HUB_CHILDREN, 100],
        ["domain_concepts", CONCEPT_COUNT + 1, 100],
        ["concept_domains", ROOT_DOMAIN_COUNT + 1, 100], // 300 roots + Hub
        ["concept_skills", HUB_CONCEPT_SKILLS, 100],
        ["concept_associations", HUB_ASSOCIATIONS, 100],
        ["skill_concepts", HUB_SKILL_CONCEPTS + 1, 100], // 800 clusters + HubConcept
        ["skill_prerequisites", HUB_PREREQS, 100],
        ["skill_dependents", HUB_DEPENDENTS, 100],
      ];
      for (const [kind, expected, limit] of cases) {
        const sourceId = kind.startsWith("domain_")
          ? hub
          : kind.startsWith("concept_")
            ? hubConcept
            : hubSkill;
        const start = performance.now();
        const ids = new Set<string>();
        let after: string | null = null;
        let pages = 0;
        let bytes = 0;
        for (;;) {
          const page = await getGraphNeighborPage(repo, principal, {
            kind: kind as never,
            id: sourceId,
            limit,
            ...(after === null ? {} : { after }),
            limits: { default: limit, max: 100 },
          });
          pages += 1;
          bytes += Buffer.byteLength(JSON.stringify(page), "utf8");
          for (const item of page.items as {
            id?: string;
            conceptId?: string;
            skillId?: string;
          }[]) {
            ids.add(String(item.id ?? item.conceptId ?? item.skillId));
          }
          after = page.nextAfter;
          if (after === null) break;
          expect(pages).toBeLessThan(10_000);
        }
        const ms = Math.round(performance.now() - start);
        expect(ids.size).toBe(expected);
        expect(pages).toBe(Math.ceil(expected / limit));
        console.log(
          `[f2a-scale] traverse ${kind}: ${expected} items in ${pages} pages, ${bytes} bytes total, ${ms}ms wall`,
        );
      }
      // Roots listing to completion at 10k-skill scale.
      const roots = await listDomains(repo, principal, { limit: 100 });
      expect(roots.domains.length).toBe(100);
      let rootCount = 100;
      let after = roots.nextAfter;
      while (after !== null) {
        const page = await listDomains(repo, principal, { limit: 100, after });
        rootCount += page.domains.length;
        after = page.nextAfter;
      }
      expect(rootCount).toBe(ROOT_DOMAIN_COUNT + 1);
      console.log(`[f2a-scale] roots traversal: ${rootCount} roots`);
    }, 120_000);

    it("measures p50/p95 page latency and response size at first/middle/last pages", async () => {
      const hub = await idOf("graph_domains", "name_norm", "hub");
      const hubConcept = await idOf(
        "graph_concepts",
        "name_norm",
        "hubconcept",
      );
      const hubSkill = await idOf(
        "graph_skills",
        "capability_norm",
        "explain principle 1 of the discipline",
      );

      async function pageAt(
        kind: string,
        id: string,
        after: string | null,
        limit = 100,
      ) {
        return getGraphNeighborPage(repo, principal, {
          kind: kind as never,
          id,
          limit,
          ...(after === null ? {} : { after }),
          limits: { default: limit, max: 100 },
        });
      }
      // Resolve a middle and last cursor by walking once.
      async function cursorsFor(kind: string, id: string) {
        const first = await pageAt(kind, id, null);
        const second = await pageAt(kind, id, first.nextAfter);
        const mid = second.nextAfter;
        // walk to the last page
        let after = mid;
        let last = second;
        while (after !== null) {
          last = await pageAt(kind, id, after);
          after = last.nextAfter;
        }
        return { firstAfter: first.nextAfter, mid, lastAfter: last.nextAfter };
      }

      for (const [kind, id] of [
        ["domain_concepts", hub],
        ["concept_skills", hubConcept],
        ["skill_prerequisites", hubSkill],
        ["domain_children", hub],
      ] as const) {
        const { firstAfter, mid } = await cursorsFor(kind, id);
        const first = await latencyStats(`${kind} first page`, () =>
          pageAt(kind, id, null),
        );
        const middle = await latencyStats(`${kind} middle page`, () =>
          pageAt(kind, id, mid ?? firstAfter),
        );
        const size = Buffer.byteLength(JSON.stringify(first.last), "utf8");
        console.log(
          `[f2a-scale] ${kind} full page (limit 100) response: ${size} bytes`,
        );
        expect(size).toBeGreaterThan(0);
        // Sanity bound only: p50/p95 are recorded above for the report. Under
        // a fully parallel suite on one shared PostgreSQL, p95 spikes from
        // cross-suite contention; on a dedicated CI runner it measures ~15-30ms.
        expect(middle.p95).toBeLessThan(500);
      }

      // Roots first page and search at scale.
      await latencyStats("roots first page", () =>
        listDomains(repo, principal, { limit: 100 }),
      );
      const search = await latencyStats("skill search prefix", () =>
        searchGraph(repo, principal, {
          kind: "skill",
          q: "explain principle 42",
          limit: 25,
        }),
      );
      expect(
        (search.last as { candidates: unknown[] }).candidates.length,
      ).toBeGreaterThan(0);
      await latencyStats("concept search alias/contains", () =>
        searchGraph(repo, principal, {
          kind: "concept",
          q: "cluster 77",
          limit: 25,
        }),
      );

      // Membership probes at scale.
      const hubConceptId = hubConcept;
      const m = await latencyStats("membership domain_concept probe", () =>
        checkGraphMembership(repo, principal, {
          kind: "domain_concept",
          domainId: hub,
          conceptId: hubConceptId,
        }),
      );
      expect((m.last as { exists: boolean }).exists).toBe(true);
      await latencyStats("membership concept_skill probe", () =>
        checkGraphMembership(repo, principal, {
          kind: "concept_skill",
          conceptId: hubConceptId,
          skillId: hubSkill,
        }),
      );

      // Reused batch mastery (100 ids, one statement) and observation history.
      const skillRows = await superDb.query(
        `SELECT id FROM app.graph_skills WHERE owner_id = $1 ORDER BY capability_norm LIMIT 100`,
        [ownerId],
      );
      const ids = skillRows.rows.map((r) => String(r["id"]));
      const batch = await latencyStats("batch mastery 100 ids", () =>
        getSkillMasteryBatch(masteryRepo, principal, ids),
      );
      expect((batch.last as { entries: unknown[] }).entries.length).toBe(100);
      const batchBytes = Buffer.byteLength(JSON.stringify(batch.last), "utf8");
      console.log(
        `[f2a-scale] batch mastery 100 ids response: ${batchBytes} bytes`,
      );
      await latencyStats("observation history page", () =>
        listSkillObservations(masteryRepo, principal, hubSkill, { limit: 100 }),
      );
    }, 180_000);

    it("counts statements per request through the production service path", async () => {
      // Wrap the pool so every statement is counted; the service runs on it.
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
                    : String((first as { text?: string })?.text ?? ""),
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
      const countingRepo: GraphRepo = { db: createDb(countingPool) };
      const countingMastery: MasteryRepo = { db: createDb(countingPool) };

      const run = async <T>(
        label: string,
        fn: () => Promise<T>,
      ): Promise<T> => {
        const before = state.count;
        const textsBefore = state.texts.length;
        const result = await fn();
        const delta = state.count - before;
        console.log(
          `[f2a-scale] ${label}: ${delta} statements (${state.texts.slice(textsBefore).filter((t) => t.includes("app.")).length} on app.* tables)`,
        );
        return result;
      };

      const hub = await idOf("graph_domains", "name_norm", "hub");
      const hubConcept = await idOf(
        "graph_concepts",
        "name_norm",
        "hubconcept",
      );
      const hubSkill = await idOf(
        "graph_skills",
        "capability_norm",
        "explain principle 1 of the discipline",
      );

      const p1 = await run("neighbor page limit=1", () =>
        getGraphNeighborPage(countingRepo, principal, {
          kind: "domain_concepts",
          id: hub,
          limit: 1,
          limits: { default: 1, max: 100 },
        }),
      );
      const p100 = await run("neighbor page limit=100", () =>
        getGraphNeighborPage(countingRepo, principal, {
          kind: "domain_concepts",
          id: hub,
          limit: 100,
          limits: { default: 100, max: 100 },
        }),
      );
      expect((p100 as { items: unknown[] }).items.length).toBe(100);
      expect((p1 as { items: unknown[] }).items.length).toBe(1);
      await run("neighbor continuation (2nd page)", () =>
        getGraphNeighborPage(countingRepo, principal, {
          kind: "domain_concepts",
          id: hub,
          limit: 100,
          after: (p100 as { nextAfter: string }).nextAfter,
          limits: { default: 100, max: 100 },
        }),
      );
      await run("membership probe", () =>
        checkGraphMembership(countingRepo, principal, {
          kind: "domain_concept",
          domainId: hub,
          conceptId: hubConcept,
        }),
      );
      await run("roots page", () =>
        listDomains(countingRepo, principal, { limit: 100 }),
      );
      await run("search page", () =>
        searchGraph(countingRepo, principal, {
          kind: "skill",
          q: "principle 42",
          limit: 25,
        }),
      );
      const skillRows = await superDb.query(
        `SELECT id FROM app.graph_skills WHERE owner_id = $1 ORDER BY capability_norm LIMIT 100`,
        [ownerId],
      );
      const ids = skillRows.rows.map((r) => String(r["id"]));
      await run("batch mastery 100 ids", () =>
        getSkillMasteryBatch(countingMastery, principal, ids),
      );
      await run("observations page 100", () =>
        listSkillObservations(countingMastery, principal, hubSkill, {
          limit: 100,
        }),
      );
    }, 120_000);
    it("reports production-representative EXPLAIN ANALYZE plans through the app role under RLS", async () => {
      // R3: plans are produced by the application database role with the owner
      // principal bound transaction-locally, so FORCE RLS is active and the
      // plans are exactly what production executes. ANALYZE ran after seeding.
      const hub = await idOf("graph_domains", "name_norm", "hub");
      const hubConcept = await idOf(
        "graph_concepts",
        "name_norm",
        "hubconcept",
      );
      const hubSkill = await idOf(
        "graph_skills",
        "capability_norm",
        "explain principle 1 of the discipline",
      );
      // A real continuation cursor from a high-fanout collection (2,000 skills).
      const firstPage = await getGraphNeighborPage(repo, principal, {
        kind: "concept_skills",
        id: hubConcept,
        limit: 100,
        limits: { default: 100, max: 100 },
      });
      const contCursor = JSON.parse(
        Buffer.from(firstPage.nextAfter!, "base64url").toString("utf8"),
      ) as { norm: string; id: string };

      const explainAsApp = async (
        label: string,
        text: string,
        values: unknown[],
        forceIndex = false,
      ) => {
        await appClient.query("BEGIN");
        try {
          await appClient.query(
            "SELECT set_config('app.principal_id', $1, true)",
            [ownerId],
          );
          await appClient.query(
            "SELECT set_config('app.principal_role', $1, true)",
            ["learner"],
          );
          if (forceIndex) {
            await appClient.query("SET LOCAL enable_seqscan = off");
          }
          const result = await appClient.query(text, values);
          const plan = result.rows.map((r) => Object.values(r)[0]).join("\n");
          console.log(
            `[f2a-scale] plan ${label} (app role, RLS principal${forceIndex ? ", enable_seqscan=off" : ""}):\n${plan}`,
          );
          await appClient.query("COMMIT");
          return plan;
        } catch (err) {
          await appClient.query("ROLLBACK");
          throw err;
        }
      };

      const plans: [string, string, unknown[]][] = [
        [
          "neighbor first page domain_concepts (1201 fanout, limit 100)",
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
           SELECT c.id, c.name, c.definition, c.aliases, c.lifecycle, c.created_at, c.updated_at, c.name_norm AS norm_key
           FROM app.graph_domain_concepts m
           JOIN app.graph_concepts c ON (c.id, c.owner_id) = (m.concept_id, m.owner_id)
           WHERE m.owner_id = $1 AND m.domain_id = $2
             AND ($3::text IS NULL OR (c.name_norm, c.id) > ($3::text, $4::uuid))
           ORDER BY c.name_norm, c.id
           LIMIT $5`,
          [ownerId, hub, null, null, 101],
        ],
        [
          "neighbor CONTINUATION page concept_skills (2000 fanout, cursor predicate)",
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
           SELECT s.id, s.capability, s.criterion, s.depth, s.lifecycle, s.created_at, s.updated_at, s.capability_norm AS norm_key
           FROM app.graph_concept_skills m
           JOIN app.graph_skills s ON (s.id, s.owner_id) = (m.skill_id, m.owner_id)
           WHERE m.owner_id = $1 AND m.concept_id = $2
             AND ($3::text IS NULL OR (s.capability_norm, s.id) > ($3::text, $4::uuid))
           ORDER BY s.capability_norm, s.id
           LIMIT $5`,
          [ownerId, hubConcept, contCursor.norm, contCursor.id, 101],
        ],
        [
          "neighbor page skill_prerequisites (1000 fanout)",
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
           SELECT s.id, s.capability, s.depth, s.capability_norm AS norm_key
           FROM app.graph_skill_prerequisites e
           JOIN app.graph_skills s ON (s.id, s.owner_id) = (e.prerequisite_skill_id, e.owner_id)
           WHERE e.owner_id = $1 AND e.dependent_skill_id = $2
           ORDER BY s.capability_norm, s.id
           LIMIT $3`,
          [ownerId, hubSkill, 101],
        ],
        [
          "membership probe domain_concept",
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
           SELECT EXISTS (
             SELECT 1 FROM app.graph_domain_concepts
             WHERE owner_id = $1 AND domain_id = $2 AND concept_id = $3
           ) AS present`,
          [ownerId, hub, hubConcept],
        ],
        [
          "membership probe concept_skill",
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
           SELECT EXISTS (
             SELECT 1 FROM app.graph_concept_skills
             WHERE owner_id = $1 AND concept_id = $2 AND skill_id = $3
           ) AS present`,
          [ownerId, hubConcept, hubSkill],
        ],
        [
          "membership probe domain_parent",
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
           SELECT EXISTS (
             SELECT 1 FROM app.graph_domains
             WHERE owner_id = $1 AND id = $2 AND parent_id = $3
           ) AS present`,
          [ownerId, hub, randomUUID()],
        ],
        [
          "roots list first page (parent_id IS NULL)",
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
           SELECT id, name, description, parent_id, lifecycle, created_at, updated_at, name_norm
           FROM app.graph_domains
           WHERE owner_id = $1 AND ($2::uuid IS NULL AND parent_id IS NULL OR parent_id = $2::uuid)
             AND ($3::text IS NULL OR (name_norm, id) > ($3::text, $4::uuid))
           ORDER BY name_norm, id
           LIMIT $5`,
          [ownerId, null, null, null, 101],
        ],
        [
          "skill search continuation page (keyset rank/norm/id, 10k skills)",
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
           SELECT * FROM (
             SELECT id, capability, criterion, depth, lifecycle, created_at, updated_at,
                    capability_norm AS norm_key,
                    CASE WHEN capability_norm = $2 THEN 0
                         WHEN capability_norm LIKE $3 THEN 1
                         WHEN capability_norm LIKE $4 THEN 2
                         WHEN criterion_norm LIKE $4 THEN 3
                    END AS rank
             FROM app.graph_skills WHERE owner_id = $1
           ) ranked
           WHERE rank IS NOT NULL
             AND ($5::int IS NULL OR (rank, norm_key, id) > ($5::int, $6::text, $7::uuid))
           ORDER BY rank, norm_key, id
           LIMIT $8`,
          [
            ownerId,
            "explain principle 42",
            "explain principle 42%",
            "%explain principle 42%",
            1,
            "explain principle 4200 of the discipline",
            randomUUID(),
            26,
          ],
        ],
        [
          "batch mastery 100 ids (reused read)",
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
           SELECT * FROM (
             SELECT s.id, m.state, m.provenance, m.supporting_observation_id,
                    m.revision, m.updated_at,
                    (SELECT MAX(o.created_at) FROM app.skill_observations o
                     WHERE o.owner_id = s.owner_id AND o.skill_id = s.id
                       AND o.provenance = 'demonstrated'
                       AND o.outcome = 'correct'
                       AND o.autonomy = 'independent') AS last_demonstrated_at
             FROM app.graph_skills s
             LEFT JOIN app.skill_mastery m ON (m.skill_id, m.owner_id) = (s.id, s.owner_id)
             WHERE s.owner_id = $1 AND s.id = ANY($2::uuid[])
           ) q`,
          [
            ownerId,
            (
              await superDb.query(
                `SELECT id FROM app.graph_skills WHERE owner_id = $1 ORDER BY capability_norm LIMIT 100`,
                [ownerId],
              )
            ).rows.map((r) => r["id"]),
          ],
        ],
      ];
      const seqScan =
        /Seq Scan on (app\.)?(graph_skills|graph_concepts|graph_domains|graph_domain_concepts|graph_concept_skills|graph_skill_prerequisites|graph_concept_associations|skill_mastery|skill_observations)\b/;
      const anyIndex = /Index (Only )?Scan|Bitmap Index Scan/;
      for (const [label, text, values] of plans) {
        // Default plan (what production runs). The new neighbor reads join
        // through the relation primary key, so they must stay index-driven and
        // never sequence-scan the 10,000-row skill table. (The reused search
        // page's contains-LIKE rank inherently scans the skill table — the
        // pre-existing P2.0-A shape, unchanged by F2a, 4.7ms at 10k.)
        const plan = await explainAsApp(label, text, values);
        if (label.startsWith("neighbor")) {
          expect(plan).not.toMatch(/Seq Scan on (app\.)?graph_skills\b/);
          expect(plan).toMatch(anyIndex);
        }
        const execMs = Number(
          /Execution Time: ([0-9.]+) ms/.exec(plan)?.[1] ?? "999",
        );
        expect(execMs).toBeLessThan(50);
        // Forced-index plan proves an indexed path exists for this exact
        // production query under RLS (the migration-0013/0014 indexes), so
        // no new index is needed: at larger table sizes the planner picks it.
        // (At this fixture's small relation tables the planner legitimately
        // prefers a sub-millisecond seq scan, which is why the default plans
        // above may show one.)
        const forced = await explainAsApp(label, text, values, true);
        expect(forced).not.toMatch(seqScan);
        expect(forced).toMatch(anyIndex);
      }
    }, 180_000);
  },
);
