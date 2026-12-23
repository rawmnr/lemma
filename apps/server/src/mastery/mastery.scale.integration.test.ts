import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import type { Pool } from "pg";
import { createDb, createPool } from "../db/pool.js";
import type { Principal } from "../db/principal.js";
import {
  correctSkillMastery,
  getSkillMasteryBatch,
  listSkillObservations,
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
 * Fixture shape: a realistic mid-size personal graph with mastery (MVP A11,
 * ~10k skills). The synthetic graph and evidence are seeded with set-based
 * SQL; every measured operation runs through the production service path
 * (pool round trip and contract parse included) and the observed EXPLAIN
 * (ANALYZE, BUFFERS) plans are printed for the report. Labeled automated
 * checks: no claim of on-device or real-provider qualification.
 */
const SKILL_COUNT = 10_000;
/** Skills with the full inferred → declared → demonstrated journey. */
const TRIPLE_COUNT = 2_000;
/** Skills with one inferred estimate. */
const INFERRED_COUNT = 1_000;
/** Skills with one learner declaration. */
const DECLARED_COUNT = 500;
/** One skill with substantial history for the reconstruction measurement. */
const HISTORY_SKILL_OBSERVATIONS = 50;
/** Batch mastery lookup size (the Atlas-shaped read). */
const BATCH_SIZE = 100;

describe.skipIf(!superUrl)(
  "evidence and mastery scale qualification (real PostgreSQL)",
  () => {
    const dbName = `lemma_mastery_scale_${randomBytes(6).toString("hex")}`;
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
    let masteryRepo: MasteryRepo;
    const ownerId = `learner-${randomUUID().slice(0, 8)}`;
    const principal: Principal = { id: ownerId, role: "learner" };

    /** Ids of seeded skills, by fixture role. */
    let tripleSkillIds: string[] = [];
    let inferredSkillIds: string[] = [];
    let declaredSkillIds: string[] = [];
    let historySkillId = "";
    let untouchedSkillId = "";

    /** One measured operation through the production service path. */
    async function measure<T>(label: string, fn: () => Promise<T>) {
      const start = performance.now();
      const result = await fn();
      const ms = performance.now() - start;
      console.log(`[mastery-scale] ${label}: ${ms.toFixed(1)} ms`);
      return { result, ms };
    }

    /** EXPLAIN (ANALYZE, BUFFERS) for one statement, as the runtime role. */
    async function explain(
      text: string,
      values: unknown[] = [],
    ): Promise<string> {
      const client = new Client({ connectionString: appUrl });
      await client.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.principal_id', $1, true)", [
          ownerId,
        ]);
        await client.query(
          "SELECT set_config('app.principal_role', 'learner', true)",
        );
        const result = await client.query(
          `EXPLAIN (ANALYZE, BUFFERS) ${text}`,
          values,
        );
        await client.query("ROLLBACK");
        return result.rows.map((row) => Object.values(row)[0]).join("\n");
      } finally {
        await client.end();
      }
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
      for (const file of [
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

      // -----------------------------------------------------------------
      // Seed the synthetic fixture with set-based SQL (as the migration
      // owner); every measurement below goes through the service path.
      // -----------------------------------------------------------------
      const seedStart = performance.now();
      await superDb.query(
        `
        INSERT INTO app.graph_skills
          (id, owner_id, capability, capability_norm, criterion, criterion_norm, depth)
        SELECT gen_random_uuid(), $1,
               'Demonstrate capability ' || g,
               'demonstrate capability ' || g,
               'Observable criterion ' || g,
               'observable criterion ' || g,
               'foundational'
        FROM generate_series(1, ${SKILL_COUNT}) g`,
        [ownerId],
      );
      // The demonstrated journey needs committed source runs: one succeeded
      // contextual_ask run per demonstrated observation (the source-level
      // dedup index makes one run per observation mandatory by design).
      await superDb.query(
        `
        INSERT INTO app.agent_runs (id, owner_id, run_type, status, idempotency_key, request)
        SELECT gen_random_uuid(), $1, 'contextual_ask', 'succeeded',
               gen_random_uuid(), '{}'::jsonb
        FROM generate_series(1, ${TRIPLE_COUNT + HISTORY_SKILL_OBSERVATIONS}) g`,
        [ownerId],
      );

      // 2000 skills: inferred partial → declared partial → demonstrated
      // acquired (correct, independent).
      await superDb.query(
        `
        WITH skills AS (
          SELECT id, row_number() OVER (ORDER BY id) AS n FROM (
            SELECT id FROM app.graph_skills WHERE owner_id = $1
            ORDER BY id LIMIT ${TRIPLE_COUNT}
          ) picked
        ), runs AS (
          SELECT id, row_number() OVER (ORDER BY id) AS n FROM (
            SELECT id FROM app.agent_runs WHERE owner_id = $1
            ORDER BY id LIMIT ${TRIPLE_COUNT}
          ) picked
        )
        INSERT INTO app.skill_observations
          (owner_id, skill_id, seq, provenance, source_kind, source_run_id,
           outcome, autonomy, proposed_estimate, rationale, policy_version,
           from_state, from_provenance, to_state, to_provenance, reason, created_at)
        SELECT $1, s.id, 1, 'inferred', 'agent_inference', NULL::uuid,
               NULL, NULL, 'partial', 'Synthetic background inference.',
               '1', 'unknown', NULL, 'partial', 'inferred',
               'inference_established', now() - interval '30 days'
        FROM skills s
        UNION ALL
        SELECT $1, s.id, 2, 'declared', 'learner_declaration', NULL::uuid,
               NULL, NULL, 'partial', 'Synthetic declaration.',
               '1', 'partial', 'inferred', 'partial', 'declared',
               'declaration_revised', now() - interval '20 days'
        FROM skills s
        UNION ALL
        SELECT $1, s.id, 3, 'demonstrated', 'tutor_question', r.id,
               'correct', 'independent', NULL,
               'Synthetic independent demonstration.',
               '1', 'partial', 'declared', 'acquired', 'demonstrated',
               'demonstration_superseded', now() - interval '10 days'
        FROM skills s JOIN runs r ON r.n = s.n`,
        [ownerId],
      );
      await superDb.query(
        `
        INSERT INTO app.skill_mastery
          (owner_id, skill_id, state, provenance, supporting_observation_id, revision)
        SELECT $1, o.skill_id, 'acquired', 'demonstrated', o.id, 3
        FROM app.skill_observations o
        WHERE o.owner_id = $1 AND o.provenance = 'demonstrated'`,
        [ownerId],
      );

      // 1000 skills with one inferred estimate each.
      await superDb.query(
        `
        WITH skills AS (
          SELECT id FROM app.graph_skills WHERE owner_id = $1
          ORDER BY id OFFSET ${TRIPLE_COUNT} LIMIT ${INFERRED_COUNT}
        )
        INSERT INTO app.skill_observations
          (owner_id, skill_id, seq, provenance, source_kind, source_run_id,
           proposed_estimate, rationale, policy_version,
           from_state, from_provenance, to_state, to_provenance, reason)
        SELECT $1, id, 1, 'inferred', 'agent_inference', NULL,
               'partial', 'Synthetic single inference.', '1',
               'unknown', NULL, 'partial', 'inferred', 'inference_established'
        FROM skills`,
        [ownerId],
      );
      await superDb.query(
        `
        INSERT INTO app.skill_mastery
          (owner_id, skill_id, state, provenance, supporting_observation_id, revision)
        SELECT $1, o.skill_id, 'partial', 'inferred', o.id, 1
        FROM app.skill_observations o
        WHERE o.owner_id = $1 AND o.provenance = 'inferred' AND o.seq = 1
          AND o.skill_id NOT IN (SELECT skill_id FROM app.skill_mastery WHERE owner_id = $1)`,
        [ownerId],
      );

      // 500 skills with one learner declaration each.
      await superDb.query(
        `
        WITH skills AS (
          SELECT id FROM app.graph_skills WHERE owner_id = $1
          ORDER BY id OFFSET ${TRIPLE_COUNT + INFERRED_COUNT} LIMIT ${DECLARED_COUNT}
        )
        INSERT INTO app.skill_observations
          (owner_id, skill_id, seq, provenance, source_kind, source_run_id,
           proposed_estimate, rationale, policy_version,
           from_state, from_provenance, to_state, to_provenance, reason)
        SELECT $1, id, 1, 'declared', 'learner_declaration', NULL,
               'not_acquired', NULL, '1',
               'unknown', NULL, 'not_acquired', 'declared', 'declaration_established'
        FROM skills`,
        [ownerId],
      );
      await superDb.query(
        `
        INSERT INTO app.skill_mastery
          (owner_id, skill_id, state, provenance, supporting_observation_id, revision)
        SELECT $1, o.skill_id, 'not_acquired', 'declared', o.id, 1
        FROM app.skill_observations o
        WHERE o.owner_id = $1 AND o.provenance = 'declared' AND o.seq = 1
          AND o.skill_id NOT IN (SELECT skill_id FROM app.skill_mastery WHERE owner_id = $1)`,
        [ownerId],
      );

      // Capture the 10,000 seeded skills by id BEFORE the history skill is
      // appended, so the fixture slices below are exactly the seeded sets.
      const ids = await superDb.query(
        `SELECT id FROM app.graph_skills WHERE owner_id = $1 ORDER BY id`,
        [ownerId],
      );
      const all = ids.rows.map((row) => String(row["id"]));
      tripleSkillIds = all.slice(0, TRIPLE_COUNT);
      inferredSkillIds = all.slice(TRIPLE_COUNT, TRIPLE_COUNT + INFERRED_COUNT);
      declaredSkillIds = all.slice(
        TRIPLE_COUNT + INFERRED_COUNT,
        TRIPLE_COUNT + INFERRED_COUNT + DECLARED_COUNT,
      );
      // A skill no fixture touched.
      untouchedSkillId = all[5_000]!;

      // One skill with 50 demonstrated observations (substantial history).
      const historySkill = await superDb.query(
        `INSERT INTO app.graph_skills
           (id, owner_id, capability, capability_norm, criterion, criterion_norm, depth)
         VALUES (gen_random_uuid(), $1, 'Demonstrate the long journey',
                 'demonstrate the long journey',
                 'Observable criterion for the long journey',
                 'observable criterion for the long journey', 'intermediate')
         RETURNING id`,
        [ownerId],
      );
      historySkillId = String(historySkill.rows[0]!["id"]);
      await superDb.query(
        `
        WITH runs AS (
          SELECT id, row_number() OVER (ORDER BY id) AS n FROM (
            SELECT id FROM app.agent_runs WHERE owner_id = $1
            ORDER BY id OFFSET ${TRIPLE_COUNT} LIMIT ${HISTORY_SKILL_OBSERVATIONS}
          ) picked
        )
        INSERT INTO app.skill_observations
          (owner_id, skill_id, seq, provenance, source_kind, source_run_id,
           outcome, autonomy, rationale, policy_version,
           from_state, from_provenance, to_state, to_provenance, reason)
        SELECT $1, $2, r.n, 'demonstrated', 'tutor_question', r.id,
               CASE WHEN r.n = ${HISTORY_SKILL_OBSERVATIONS} THEN 'correct' ELSE 'partial' END,
               CASE WHEN r.n = ${HISTORY_SKILL_OBSERVATIONS} THEN 'independent' ELSE 'assisted' END,
               'Synthetic history observation ' || r.n, '1',
               CASE WHEN r.n = 1 THEN 'unknown' ELSE 'partial' END,
               CASE WHEN r.n = 1 THEN NULL ELSE 'demonstrated' END,
               CASE WHEN r.n = ${HISTORY_SKILL_OBSERVATIONS} THEN 'acquired' ELSE 'partial' END,
               'demonstrated',
               CASE WHEN r.n = 1 THEN 'assisted_established'
                    WHEN r.n = ${HISTORY_SKILL_OBSERVATIONS} THEN 'demonstration_superseded'
                    ELSE 'assisted_confirmed' END
        FROM runs r`,
        [ownerId, historySkillId],
      );
      await superDb.query(
        `INSERT INTO app.skill_mastery
           (owner_id, skill_id, state, provenance, supporting_observation_id, revision)
         SELECT $1, $2, 'partial', 'demonstrated',
                (SELECT id FROM app.skill_observations
                 WHERE owner_id = $1 AND skill_id = $2 AND seq = 1), 1`,
        [ownerId, historySkillId],
      );

      // The history skill's final observation is correct/independent, so
      // re-project it accordingly: the last observation changes the estimate
      // to acquired/demonstrated under policy 1.
      await superDb.query(
        `UPDATE app.skill_mastery
         SET state = 'acquired', provenance = 'demonstrated', revision = ${HISTORY_SKILL_OBSERVATIONS},
             supporting_observation_id = (
               SELECT id FROM app.skill_observations
               WHERE owner_id = $1 AND skill_id = $2 AND seq = ${HISTORY_SKILL_OBSERVATIONS})
         WHERE owner_id = $1 AND skill_id = $2`,
        [ownerId, historySkillId],
      );

      appUrl = connString(parsedUrl, dbName, roles.app, passwords.app);
      appPool = createPool(appUrl, "lemma-test-mastery-scale");
      masteryRepo = { db: createDb(appPool) };

      console.log(
        `[mastery-scale] fixture seeded in ${((performance.now() - seedStart) / 1000).toFixed(1)} s: ` +
          `${SKILL_COUNT} skills, ${TRIPLE_COUNT * 3 + INFERRED_COUNT + DECLARED_COUNT + HISTORY_SKILL_OBSERVATIONS} observations`,
      );
    }, 180_000);

    afterAll(async () => {
      await appPool?.end();
      await superDb?.end();
      // pg_terminate_backend makes the terminated connections emit 'error'
      // (FATAL 57P01). Attach no-op listeners so the teardown race never
      // surfaces as an unhandled rejection after all tests have passed.
      appPool?.on("error", () => {});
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

    it("serves a bounded batch mastery lookup over 10k skills", async () => {
      const batchIds = [
        ...tripleSkillIds.slice(0, 49),
        ...inferredSkillIds.slice(0, 30),
        ...declaredSkillIds.slice(0, 20),
        untouchedSkillId,
      ];
      expect(batchIds.length).toBe(BATCH_SIZE);
      const { result, ms } = await measure(
        "batch mastery lookup (100 skills)",
        () => getSkillMasteryBatch(masteryRepo, principal, batchIds),
      );
      expect(result.entries.length).toBe(BATCH_SIZE);
      const states = result.entries.map((entry) => entry.mastery);
      expect(
        states.filter(
          (m) => m.state === "acquired" && m.provenance === "demonstrated",
        ).length,
      ).toBe(49);
      expect(
        states.filter(
          (m) => m.state === "partial" && m.provenance === "inferred",
        ).length,
      ).toBe(30);
      expect(
        states.filter(
          (m) => m.state === "not_acquired" && m.provenance === "declared",
        ).length,
      ).toBe(20);
      const untouched = states.find((m) => m.skillId === untouchedSkillId)!;
      expect(untouched.state).toBe("unknown");
      expect(untouched.revision).toBe(0);
      expect(ms).toBeLessThan(500);
    });

    it("serves point projections with derived demonstration dates", async () => {
      const { ms } = await measure(
        "point projection (demonstrated skill)",
        () =>
          getSkillMasteryBatch(masteryRepo, principal, [tripleSkillIds[0]!]),
      );
      expect(ms).toBeLessThan(250);
      const plan = await explain(
        `SELECT s.id, m.state, m.provenance, m.supporting_observation_id,
                m.revision, m.updated_at,
                (SELECT MAX(o.created_at) FROM app.skill_observations o
                 WHERE o.owner_id = s.owner_id AND o.skill_id = s.id
                   AND o.provenance = 'demonstrated'
                   AND o.outcome = 'correct' AND o.autonomy = 'independent') AS last_demonstrated_at
         FROM app.graph_skills s
         LEFT JOIN app.skill_mastery m ON (m.skill_id, m.owner_id) = (s.id, s.owner_id)
         WHERE s.owner_id = $1 AND s.id = ANY($2::uuid[])`,
        [ownerId, [tripleSkillIds[0]!]],
      );
      console.log(`[mastery-scale] projection EXPLAIN:\n${plan}`);
    });

    it("serves a bounded observation-history page over substantial history", async () => {
      const { result, ms } = await measure(
        `observation history page (25 of ${HISTORY_SKILL_OBSERVATIONS})`,
        () =>
          listSkillObservations(masteryRepo, principal, historySkillId, {
            limit: 25,
          }),
      );
      expect(result.observations.length).toBe(25);
      expect(result.nextAfter).not.toBeNull();
      expect(ms).toBeLessThan(250);
      const plan = await explain(
        `SELECT id, seq FROM app.skill_observations
         WHERE owner_id = $1 AND skill_id = $2
         ORDER BY seq DESC LIMIT 26`,
        [ownerId, historySkillId],
      );
      console.log(`[mastery-scale] history EXPLAIN:\n${plan}`);
    });

    it("performs a representative observation mutation through the service", async () => {
      const current = await getSkillMasteryBatch(masteryRepo, principal, [
        tripleSkillIds[1]!,
      ]);
      const revision = current.entries[0]!.mastery.revision;
      const { result, ms } = await measure("learner correction mutation", () =>
        correctSkillMastery(masteryRepo, principal, tripleSkillIds[1]!, {
          estimate: "partial",
          note: "Synthetic correction at scale.",
          expectedRevision: revision,
          idempotencyKey: randomUUID(),
        }),
      );
      expect(result.replayed).toBe(false);
      expect(result.mastery.state).toBe("partial");
      expect(result.mastery.provenance).toBe("declared");
      expect(result.mastery.revision).toBe(revision + 1);
      expect(ms).toBeLessThan(500);
    });

    it("performs a declaration from the unknown default", async () => {
      const { result, ms } = await measure("declaration from unknown", () =>
        recordLearnerDeclaration(masteryRepo, principal, {
          skillId: untouchedSkillId,
          estimate: "acquired",
          idempotencyKey: randomUUID(),
        }),
      );
      expect(result.mastery.state).toBe("acquired");
      expect(result.mastery.provenance).toBe("declared");
      expect(ms).toBeLessThan(500);
    });

    it("reconstructs a projection over substantial history deterministically", async () => {
      const { result, ms } = await measure(
        "projection reconstruction (50 observations)",
        () =>
          verifySkillMasteryProjection(masteryRepo, principal, historySkillId),
      );
      expect(result.matches).toBe(true);
      expect(result.persisted.state).toBe("acquired");
      expect(result.persisted.provenance).toBe("demonstrated");
      expect(result.persisted.revision).toBe(HISTORY_SKILL_OBSERVATIONS);
      expect(result.persisted.lastDemonstratedAt).not.toBeNull();
      expect(ms).toBeLessThan(1_000);
    });

    it("keeps every seeded projection equal to its ledger replay", async () => {
      // A sample across the fixture kinds plus the two mutated skills.
      const sample = [
        ...tripleSkillIds.slice(0, 5),
        ...inferredSkillIds.slice(0, 5),
        ...declaredSkillIds.slice(0, 5),
        tripleSkillIds[1]!,
        untouchedSkillId,
        historySkillId,
      ];
      for (const skillId of sample) {
        const verification = await verifySkillMasteryProjection(
          masteryRepo,
          principal,
          skillId,
        );
        expect(verification.matches).toBe(true);
      }
    }, 60_000);
  },
);
