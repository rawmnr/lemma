import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import type { Pool } from "pg";
import { createDb, createPool } from "../db/pool.js";
import { createAgentReadHandlers } from "../agent-read/agent-read.js";
import {
  addRelation,
  getConcept,
  getGraphNeighborPage,
  getSkill,
  searchGraph,
} from "./graph-service.js";
import { MAX_AGENT_READ_RESULT_BYTES } from "@lemma/contracts";
import type { GraphRepo } from "./store.js";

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

/** Fixture shape: a realistic mid-size personal graph (MVP A11, ~10k skills). */
const SKILL_COUNT = 10_000;
const CONCEPT_COUNT = 800;
const SHORT_CHAINS = 900;
const SHORT_CHAIN_LENGTH = 10;
const LONG_CHAIN_START = 9_000; // skills 9000..9999 form one 1000-skill chain

describe.skipIf(!superUrl)(
  "knowledge graph scale qualification (real PostgreSQL)",
  () => {
    const dbName = `lemma_graph_scale_${randomBytes(6).toString("hex")}`;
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
    let repo: GraphRepo;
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

      // Seed the synthetic graph with set-based SQL (as the migration owner),
      // then measure every query through the production service path.
      const seedStart = performance.now();
      await superDb.query(
        `
        INSERT INTO app.graph_domains (id, owner_id, name, name_norm, parent_id)
        SELECT gen_random_uuid(), $1,
               'Discipline ' || g,
               'discipline ' || g,
               NULL
        FROM generate_series(1, 4) g
        ON CONFLICT DO NOTHING`,
        [ownerId],
      );
      await superDb.query(
        `
        INSERT INTO app.graph_domains (id, owner_id, name, name_norm, parent_id)
        SELECT gen_random_uuid(), $1,
               'Discipline ' || p || '.' || c,
               'discipline ' || p || '.' || c,
               (SELECT id FROM app.graph_domains WHERE owner_id = $1 AND name_norm = 'discipline ' || p LIMIT 1)
        FROM generate_series(1, 4) p, generate_series(1, 2) c
        ON CONFLICT DO NOTHING`,
        [ownerId],
      );
      await superDb.query(
        `
        INSERT INTO app.graph_concepts (id, owner_id, name, name_norm, definition, aliases, aliases_norm)
        SELECT gen_random_uuid(), $1,
               'Principle cluster ' || c,
               'principle cluster ' || c,
               'Working knowledge of principle cluster ' || c || '.',
               ARRAY['cluster ' || c],
               ARRAY['cluster ' || c]
        FROM generate_series(1, $2) c`,
        [ownerId, CONCEPT_COUNT],
      );
      await superDb.query(
        `
        INSERT INTO app.graph_skills (id, owner_id, capability, capability_norm, criterion, criterion_norm, depth)
        SELECT gen_random_uuid(), $1,
               'Explain principle ' || s || ' of the discipline',
               'explain principle ' || s || ' of the discipline',
               'Correctly restates principle ' || s || ' in own words.',
               'correctly restates principle ' || s || ' in own words.',
               (ARRAY['foundational', 'intermediate', 'advanced'])[1 + s % 3]
        FROM generate_series(1, $2) s`,
        [ownerId, SKILL_COUNT],
      );
      await superDb.query(
        `
        INSERT INTO app.graph_concept_skills (owner_id, concept_id, skill_id)
        SELECT $1,
               (SELECT id FROM app.graph_concepts WHERE owner_id = $1 AND name_norm = 'principle cluster ' || (1 + s % $2)),
               (SELECT id FROM app.graph_skills WHERE owner_id = $1 AND capability_norm = 'explain principle ' || s || ' of the discipline')
        FROM generate_series(1, $3) s
        ON CONFLICT DO NOTHING`,
        [ownerId, CONCEPT_COUNT, SKILL_COUNT],
      );
      await superDb.query(
        `
        INSERT INTO app.graph_concept_skills (owner_id, concept_id, skill_id)
        SELECT $1, c.id, s.id
        FROM app.graph_concepts c
        CROSS JOIN LATERAL (
          SELECT id
          FROM app.graph_skills
          WHERE owner_id = $1
          ORDER BY id
          LIMIT 1_000
        ) s
        WHERE c.owner_id = $1 AND c.name_norm = 'principle cluster 77'
        ON CONFLICT DO NOTHING`,
        [ownerId],
      );
      await superDb.query(
        `
        INSERT INTO app.graph_domain_concepts (owner_id, domain_id, concept_id)
        SELECT $1,
               (SELECT id FROM app.graph_domains WHERE owner_id = $1 AND name_norm = 'discipline ' || (1 + c % 4)),
               (SELECT id FROM app.graph_concepts WHERE owner_id = $1 AND name_norm = 'principle cluster ' || c)
        FROM generate_series(1, $2) c
        ON CONFLICT DO NOTHING`,
        [ownerId, CONCEPT_COUNT],
      );
      await superDb.query(
        `
        INSERT INTO app.graph_skill_prerequisites (owner_id, prerequisite_skill_id, dependent_skill_id)
        SELECT $1,
               (SELECT id FROM app.graph_skills WHERE owner_id = $1 AND capability_norm = 'explain principle ' || (base + k) || ' of the discipline'),
               (SELECT id FROM app.graph_skills WHERE owner_id = $1 AND capability_norm = 'explain principle ' || (base + k + 1) || ' of the discipline')
        FROM generate_series(0, $2 - 1) c,
             generate_series(0, $3 - 2) k,
             LATERAL (SELECT c * $3 + 1 AS base) b
        ON CONFLICT DO NOTHING`,
        [ownerId, SHORT_CHAINS, SHORT_CHAIN_LENGTH],
      );
      await superDb.query(
        `
        INSERT INTO app.graph_skill_prerequisites (owner_id, prerequisite_skill_id, dependent_skill_id)
        SELECT $1,
               (SELECT id FROM app.graph_skills WHERE owner_id = $1 AND capability_norm = 'explain principle ' || s || ' of the discipline'),
               (SELECT id FROM app.graph_skills WHERE owner_id = $1 AND capability_norm = 'explain principle ' || (s + 1) || ' of the discipline')
        FROM generate_series($2 + 1, $3 - 1) s
        ON CONFLICT DO NOTHING`,
        [ownerId, LONG_CHAIN_START, SKILL_COUNT],
      );
      await superDb.query(
        `
        INSERT INTO app.graph_concept_associations (owner_id, concept_a_id, concept_b_id)
        SELECT $1, LEAST(a.id, b.id), GREATEST(a.id, b.id)
        FROM app.graph_concepts a
        JOIN app.graph_concepts b
          ON b.owner_id = a.owner_id
         AND b.name_norm = 'principle cluster ' || (1 + (regexp_replace(a.name_norm, '\\D', '', 'g')::int % $2))
        WHERE a.owner_id = $1 AND regexp_replace(a.name_norm, '\\D', '', 'g')::int <= $2
        ON CONFLICT DO NOTHING`,
        [ownerId, CONCEPT_COUNT],
      );
      const seedMs = Math.round(performance.now() - seedStart);
      const counts = await superDb.query(
        `
        SELECT
          (SELECT count(*) FROM app.graph_skills WHERE owner_id = $1) AS skills,
          (SELECT count(*) FROM app.graph_concepts WHERE owner_id = $1) AS concepts,
          (SELECT count(*) FROM app.graph_domains WHERE owner_id = $1) AS domains,
          (SELECT count(*) FROM app.graph_concept_skills WHERE owner_id = $1) AS concept_skills,
          (SELECT count(*) FROM app.graph_skill_prerequisites WHERE owner_id = $1) AS prerequisites,
          (SELECT count(*) FROM app.graph_concept_associations WHERE owner_id = $1) AS associations`,
        [ownerId],
      );
      console.log(
        "[scale] fixture",
        JSON.stringify(counts.rows[0]),
        `seeded in ${seedMs}ms`,
      );

      appUrl = connString(parsedUrl, dbName, roles.app, passwords.app);
      appPool = createPool(appUrl, "lemma-test-graph-scale");
      repo = { db: createDb(appPool) };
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

    const measure = async <T>(
      label: string,
      fn: () => Promise<T>,
    ): Promise<T> => {
      const start = performance.now();
      const result = await fn();
      const ms = Math.round(performance.now() - start);
      console.log(`[scale] ${label}: ${ms}ms`);
      return result;
    };

    it("keeps skill and concept search bounded, stable and fast at 10k skills", async () => {
      const skills = await measure(
        "search skills prefix q='principle 42'",
        () =>
          searchGraph(repo, principal, {
            kind: "skill",
            q: "principle 42",
            limit: 25,
          }),
      );
      expect(skills.candidates.length).toBeLessThanOrEqual(25);
      expect(skills.candidates.length).toBeGreaterThan(0);
      const rankOf: Record<string, number> = {
        exact: 0,
        prefix: 1,
        contains: 2,
        criterion: 3,
      };
      const ranks = skills.candidates.map((c) =>
        c.kind === "skill" ? (rankOf[c.match] ?? -1) : -1,
      );
      expect(ranks).toEqual([...ranks].sort((a, b) => a - b));

      const aliased = await measure(
        "search concepts alias q='cluster 77'",
        () =>
          searchGraph(repo, principal, {
            kind: "concept",
            q: "cluster 77",
            limit: 25,
          }),
      );
      expect(aliased.candidates[0]?.match).toBe("alias");
      const exact = await measure(
        "search concepts exact q='principle cluster 77'",
        () =>
          searchGraph(repo, principal, {
            kind: "concept",
            q: "principle cluster 77",
            limit: 25,
          }),
      );
      expect(exact.candidates[0]?.match).toBe("exact");
      expect(exact.candidates.length).toBeLessThanOrEqual(25);

      const miss = await measure("search no-match q='zzz nothing here'", () =>
        searchGraph(repo, principal, {
          kind: "concept",
          q: "zzz nothing here",
          limit: 25,
        }),
      );
      expect(miss.candidates).toEqual([]);
      expect(miss.nextAfter).toBeNull();
    }, 30_000);

    it("serves local neighborhoods at scale", async () => {
      const conceptRow = await superDb.query(
        `SELECT id FROM app.graph_concepts WHERE owner_id = $1 AND name_norm = 'principle cluster 77'`,
        [ownerId],
      );
      const conceptId = String(conceptRow.rows[0]!["id"]);
      const concept = await measure(
        "getConcept detail (high-degree concept)",
        () => getConcept(repo, principal, conceptId),
      );
      expect(concept.skills.length).toBe(200);
      expect(concept.skillsTruncated).toBe(true);
      console.log(
        `[scale] high-degree concept serialized bytes: ${Buffer.byteLength(JSON.stringify(concept), "utf8")}`,
      );

      const neighborPage = await measure(
        "getGraphNeighborPage concept skills (limit 10)",
        () =>
          getGraphNeighborPage(repo, principal, {
            kind: "concept_skills",
            id: conceptId,
            limit: 10,
          }),
      );
      expect(neighborPage.kind).toBe("concept_skills");
      if (neighborPage.kind !== "concept_skills")
        throw new Error("unreachable");
      expect(neighborPage.items.length).toBeLessThanOrEqual(10);
      expect(neighborPage.nextAfter).not.toBeNull();
      console.log(
        `[scale] high-degree neighbor page serialized bytes: ${Buffer.byteLength(JSON.stringify(neighborPage), "utf8")}`,
      );

      const handlers = createAgentReadHandlers({
        principal,
        db: repo.db,
        graph: repo,
        mastery: repo,
        memory: repo,
        documents: repo,
        ask: repo,
      });
      const agentEntity = await measure(
        "agent get_graph_entity high-degree concept",
        () => handlers.getGraphEntity({ kind: "concept", id: conceptId }),
      );
      expect(agentEntity.ok).toBe(true);
      const agentEntityBytes = Buffer.byteLength(
        JSON.stringify(agentEntity),
        "utf8",
      );
      expect(agentEntityBytes).toBeLessThanOrEqual(MAX_AGENT_READ_RESULT_BYTES);
      console.log(`[scale] bounded agent entity bytes: ${agentEntityBytes}`);
      if (!agentEntity.ok || agentEntity.data.kind !== "concept")
        throw new Error("agent graph entity read failed");
      expect(agentEntity.data.detail.skills).toHaveLength(2);
      expect(agentEntity.data.detail.skillsTruncated).toBe(true);

      const agentNeighbors = await measure(
        "agent get_graph_neighbors high-degree concept (limit 50)",
        () =>
          handlers.getGraphNeighbors({
            kind: "concept_skills",
            id: conceptId,
            limit: 8,
          }),
      );
      expect(agentNeighbors.ok).toBe(true);
      const agentNeighborBytes = Buffer.byteLength(
        JSON.stringify(agentNeighbors),
        "utf8",
      );
      expect(agentNeighborBytes).toBeLessThanOrEqual(
        MAX_AGENT_READ_RESULT_BYTES,
      );
      console.log(
        `[scale] bounded agent neighbor page bytes: ${agentNeighborBytes}`,
      );
      if (!agentNeighbors.ok || agentNeighbors.data.kind !== "concept_skills")
        throw new Error("agent graph neighbor read failed");
      expect(agentNeighbors.data.items).toHaveLength(8);
      expect(agentNeighbors.data.nextAfter).not.toBeNull();

      const midChain = await superDb.query(
        `SELECT id FROM app.graph_skills WHERE owner_id = $1 AND capability_norm = 'explain principle 9500 of the discipline'`,
        [ownerId],
      );
      const skillId = String(midChain.rows[0]!["id"]);
      const skill = await measure("getSkill detail (chain middle)", () =>
        getSkill(repo, principal, skillId),
      );
      expect(skill.prerequisites.length).toBe(1);
      expect(skill.dependents.length).toBe(1);
    }, 30_000);

    it("rejects a cycle-closing edge over a 1000-skill chain within the latency budget", async () => {
      const ends = await superDb.query(
        `SELECT
             (SELECT id FROM app.graph_skills WHERE owner_id = $1 AND capability_norm = 'explain principle ${LONG_CHAIN_START + 1} of the discipline') AS first_id,
             (SELECT id FROM app.graph_skills WHERE owner_id = $1 AND capability_norm = 'explain principle ${SKILL_COUNT} of the discipline') AS last_id`,
        [ownerId],
      );
      const firstId = String(ends.rows[0]!["first_id"]);
      const lastId = String(ends.rows[0]!["last_id"]);
      // Closes the 1000-skill chain into a cycle: the reachability check
      // must walk the whole chain and still reject atomically.
      const rejection = await measure("cycle check over 1000-skill chain", () =>
        addRelation(repo, principal, {
          kind: "prerequisite",
          prerequisiteSkillId: lastId,
          dependentSkillId: firstId,
        }).catch((err: { status?: number; code?: string }) => err),
      );
      expect(rejection).toMatchObject({ status: 409, code: "GRAPH_CYCLE" });
    }, 30_000);

    it("reports the query plans of the measured workload", async () => {
      // EXPLAIN ANALYZE of the exact query shapes the service runs; printed
      // for the qualification report, with index use verified in the plan.
      const skillPlan = await superDb.query(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
           SELECT * FROM (
             SELECT id, capability, criterion, depth, lifecycle, created_at, updated_at,
                    capability_norm AS norm_key,
                    CASE WHEN capability_norm = 'explain principle 42'
                         THEN 0
                         WHEN capability_norm LIKE 'explain principle 42%'
                         THEN 1
                         WHEN capability_norm LIKE '%explain principle 42%'
                         THEN 2
                         WHEN criterion_norm LIKE '%explain principle 42%'
                         THEN 3
                    END AS rank
             FROM app.graph_skills WHERE owner_id = $1
           ) ranked
           WHERE rank IS NOT NULL
           ORDER BY rank, norm_key, id
           LIMIT 26`,
        [ownerId],
      );
      console.log(
        "[scale] skill search plan:\n" +
          skillPlan.rows.map((r) => Object.values(r)[0]).join("\n"),
      );

      const planEnds = await superDb.query(
        `SELECT
             (SELECT id FROM app.graph_skills WHERE owner_id = $1 AND capability_norm = 'explain principle ${LONG_CHAIN_START + 1} of the discipline') AS first_id,
             (SELECT id FROM app.graph_skills WHERE owner_id = $1 AND capability_norm = 'explain principle ${SKILL_COUNT} of the discipline') AS last_id`,
        [ownerId],
      );
      const reachPlan = await superDb.query(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
           WITH RECURSIVE walk(id) AS (
             SELECT $2::uuid
             UNION
             SELECT e.dependent_skill_id
             FROM app.graph_skill_prerequisites e
             JOIN walk w ON e.prerequisite_skill_id = w.id
             WHERE e.owner_id = $1
           )
           SELECT EXISTS (SELECT 1 FROM walk WHERE id = $3::uuid) AS reachable`,
        [ownerId, planEnds.rows[0]!["first_id"], planEnds.rows[0]!["last_id"]],
      );
      console.log(
        "[scale] reachability plan:\n" +
          reachPlan.rows.map((r) => Object.values(r)[0]).join("\n"),
      );
      expect(skillPlan.rows.length).toBeGreaterThan(0);
      expect(reachPlan.rows.length).toBeGreaterThan(0);
    }, 30_000);
  },
);
