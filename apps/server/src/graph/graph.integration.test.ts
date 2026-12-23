import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import type { Pool } from "pg";
import {
  canonicalConceptPair,
  normalizeGraphName,
  pgTextArrayBytes,
} from "@lemma/contracts";
import type { Auth } from "../auth/auth.js";
import { createApp, type AppContext } from "../app.js";
import { loadConfig } from "../config.js";
import { createDb, createPool } from "../db/pool.js";
import { createEnvelope } from "../crypto/envelope.js";
import { getGraphNeighborPage, searchGraph } from "./graph-service.js";
import { createAgentReadHandlers } from "../agent-read/agent-read.js";
import type { GraphRepo } from "./store.js";

const MIGRATIONS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "migrations",
);

const superUrl = process.env["TEST_DATABASE_URL"];

/** The full reviewed migration chain of current main plus 0013, in order. */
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
  "0020_onboarding.sql",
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

describe.skipIf(!superUrl)("knowledge graph (real PostgreSQL)", () => {
  const dbName = `lemma_graph_${randomBytes(6).toString("hex")}`;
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
  /** Superuser connection to the test database itself (backup, CHECK, user flags). */
  let superDb: Client;
  let appClient: Client;
  let appPool: Pool;
  let appUrl: string;
  let parsedUrl: URL;
  let graphApp: ReturnType<typeof createApp>;

  const ownerId = `learner-${randomUUID().slice(0, 8)}`;
  const otherOwnerId = `learner-${randomUUID().slice(0, 8)}`;
  const adminId = `admin-${randomUUID().slice(0, 8)}`;

  /** Mutable session stub: one app instance speaks as any account. */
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
      envelope: createEnvelope(Buffer.alloc(32).fill(7), "graph-test"),
      repo: { db: createDb(pool), boss: null as never },
    };
    return createApp(ctx);
  }

  /** Runs one statement as the runtime role with explicit principal GUCs. */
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

  async function post(path: string, body: unknown) {
    const response = await graphApp.request(`/api/graph${path}`, {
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
    const response = await graphApp.request(`/api/graph${path}`);
    return {
      status: response.status,
      body: (await response.json()) as JsonBody,
    };
  }

  async function createDomain(name: string, parentId?: string) {
    const result = await post("/domains", {
      name,
      ...(parentId ? { parentId } : {}),
    });
    expect(result.status).toBe(200);
    return result.body["domain"] as JsonBody;
  }

  async function createConcept(
    name: string,
    definition: string,
    aliases?: string[],
  ) {
    const result = await post("/concepts", {
      name,
      definition,
      ...(aliases ? { aliases } : {}),
    });
    expect(result.status).toBe(200);
    return result.body["concept"] as JsonBody;
  }

  async function createSkill(capability: string, depth: string) {
    const result = await post("/skills", {
      capability,
      criterion: `Observable success criterion for: ${capability}`,
      depth,
    });
    expect(result.status).toBe(200);
    return result.body["skill"] as JsonBody;
  }

  async function relate(body: unknown) {
    return post("/relations", body);
  }

  /** A ready-to-map concept: one concept plus its foundational explain skill. */
  async function createMappedConcept(name: string) {
    const concept = await createConcept(name, `Definition of ${name}.`);
    const skill = await createSkill(
      `Explain ${name} in your own words`,
      "foundational",
    );
    const linked = await relate({
      kind: "concept_skill",
      conceptId: concept["id"],
      skillId: skill["id"],
    });
    expect(linked.status).toBe(200);
    return { concept, skill };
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
    // The migration qualification: 0013 applies on top of the exact schema of
    // current main, in the reviewed order the migrator uses.
    for (const file of ALL_MIGRATIONS) {
      await apply(dbName, file);
    }

    appUrl = connString(parsedUrl, dbName, roles.app, passwords.app);
    superDb = new Client({ connectionString: connString(parsedUrl, dbName) });
    await superDb.connect();
    appClient = new Client({ connectionString: appUrl });
    await appClient.connect();
    appPool = createPool(appUrl, "lemma-test-graph-app");
    graphApp = buildApp(appPool);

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
  });

  it("creates a domain hierarchy with multiple roots and nested subdomains", async () => {
    const mathematics = await createDomain("Mathematics");
    const physics = await createDomain("Physics");
    expect(mathematics["parentId"]).toBeNull();
    expect(physics["parentId"]).toBeNull();

    const calculus = await createDomain("Calculus", String(mathematics["id"]));
    expect(calculus["parentId"]).toBe(String(mathematics["id"]));

    const roots = await get("/domains");
    expect(roots.status).toBe(200);
    const rootNames = (roots.body["domains"] as JsonBody[]).map(
      (d) => d["name"],
    );
    expect(rootNames).toContain("Mathematics");
    expect(rootNames).toContain("Physics");
    expect(rootNames).not.toContain("Calculus");

    const children = await get(`/domains?parentId=${mathematics["id"]}`);
    expect(
      (children.body["domains"] as JsonBody[]).map((d) => d["name"]),
    ).toEqual(["Calculus"]);

    const detail = await get(`/domains/${mathematics["id"]}`);
    expect(detail.status).toBe(200);
    expect(
      (detail.body["children"] as JsonBody[]).map((d) => d["name"]),
    ).toEqual(["Calculus"]);
    expect(detail.body["parent"]).toBeNull();
  });

  it("reuses one concept and skill across domains with a stable identity, while a related capability stays distinct", async () => {
    // The Fourier example of the learning core: the same explain skill is
    // reused when the Optics domain is created later; deriving an optical
    // PSF is a different capability with its own identity.
    const { concept: fourier, skill: explain } =
      await createMappedConcept("Fourier transform");
    const mathematics = await createDomain("Mathematics");
    const optics = await createDomain("Optics");

    const mapToMath = await relate({
      kind: "domain_concept",
      domainId: mathematics["id"],
      conceptId: fourier["id"],
    });
    expect(mapToMath.status).toBe(200);

    const mapToOptics = await relate({
      kind: "domain_concept",
      domainId: optics["id"],
      conceptId: fourier["id"],
    });
    expect(mapToOptics.status).toBe(200);
    expect(mapToOptics.body["replayed"]).toBe(false);

    const psf = await createSkill(
      "Derive the optical PSF from a pupil function",
      "advanced",
    );
    expect(String(psf["id"])).not.toBe(String(explain["id"]));

    const conceptDetail = await get(`/concepts/${fourier["id"]}`);
    expect(
      (conceptDetail.body["domains"] as JsonBody[]).map((d) => d["name"]),
    ).toEqual(["Mathematics", "Optics"]);
    expect(
      (conceptDetail.body["skills"] as JsonBody[]).map((s) => s["id"]),
    ).toEqual([explain["id"]]);

    // The original identity is untouched by the reuse.
    const skillDetail = await get(`/skills/${explain["id"]}`);
    expect(skillDetail.body["skill"]).toMatchObject({
      id: explain["id"],
      depth: "foundational",
    });
  });

  it("rejects duplicate relations in every direction", async () => {
    const { concept } = await createMappedConcept("Wavefront");
    const domain = await createDomain("Optics Lab");
    const first = await relate({
      kind: "domain_concept",
      domainId: domain["id"],
      conceptId: concept["id"],
    });
    expect(first.status).toBe(200);
    const second = await relate({
      kind: "domain_concept",
      domainId: domain["id"],
      conceptId: concept["id"],
    });
    expect(second.status).toBe(409);
    expect(second.body["error"]).toBe("DUPLICATE_RELATION");

    const a = await createSkill("Explain wavefront aberration", "foundational");
    const b = await createSkill("Compute Strehl ratio", "intermediate");
    const edge = await relate({
      kind: "prerequisite",
      prerequisiteSkillId: a["id"],
      dependentSkillId: b["id"],
    });
    expect(edge.status).toBe(200);
    const edgeAgain = await relate({
      kind: "prerequisite",
      prerequisiteSkillId: a["id"],
      dependentSkillId: b["id"],
    });
    expect(edgeAgain.status).toBe(409);

    const c1 = await createConcept(
      "Aberration",
      "Deviations from an ideal wavefront.",
    );
    const c2 = await createConcept(
      "Strehl ratio",
      "Metric of optical quality.",
    );
    const pair = canonicalConceptPair(String(c1["id"]), String(c2["id"]));
    const assoc = await relate({
      kind: "association",
      conceptAId: c1["id"],
      conceptBId: c2["id"],
    });
    expect(assoc.status).toBe(200);
    expect(assoc.body["conceptAId"]).toBe(pair.conceptAId);
    expect(assoc.body["conceptBId"]).toBe(pair.conceptBId);
    // Symmetric: the reversed direction is the same canonical relation.
    const assocReverse = await relate({
      kind: "association",
      conceptAId: c2["id"],
      conceptBId: c1["id"],
    });
    expect(assocReverse.status).toBe(409);
    expect(assocReverse.body["error"]).toBe("DUPLICATE_RELATION");
  });

  it("rejects self-edges", async () => {
    const s = await createSkill("Explain interference", "foundational");
    const self = await relate({
      kind: "prerequisite",
      prerequisiteSkillId: s["id"],
      dependentSkillId: s["id"],
    });
    expect(self.status).toBe(400);
    expect(self.body["error"]).toBe("SELF_EDGE");

    const c = await createConcept("Interference", "Superposition of waves.");
    const selfAssoc = await relate({
      kind: "association",
      conceptAId: c["id"],
      conceptBId: c["id"],
    });
    expect(selfAssoc.status).toBe(400);
    expect(selfAssoc.body["error"]).toBe("SELF_EDGE");
  });

  it("rejects prerequisite cycles", async () => {
    const s1 = await createSkill("Explain linear systems", "foundational");
    const s2 = await createSkill(
      "Solve a convolution integral",
      "intermediate",
    );
    const s3 = await createSkill("Design a matched filter", "advanced");
    const e1 = await relate({
      kind: "prerequisite",
      prerequisiteSkillId: s1["id"],
      dependentSkillId: s2["id"],
    });
    expect(e1.status).toBe(200);
    const e2 = await relate({
      kind: "prerequisite",
      prerequisiteSkillId: s2["id"],
      dependentSkillId: s3["id"],
    });
    expect(e2.status).toBe(200);
    const closes = await relate({
      kind: "prerequisite",
      prerequisiteSkillId: s3["id"],
      dependentSkillId: s1["id"],
    });
    expect(closes.status).toBe(409);
    expect(closes.body["error"]).toBe("GRAPH_CYCLE");
    const direct = await relate({
      kind: "prerequisite",
      prerequisiteSkillId: s2["id"],
      dependentSkillId: s1["id"],
    });
    expect(direct.status).toBe(409);
  });

  it("proves concurrent opposite prerequisite edges cannot both apply", async () => {
    const a = await createSkill("Explain photon energy", "foundational");
    const b = await createSkill(
      "Compute photoelectric threshold",
      "intermediate",
    );
    const [forward, backward] = await Promise.all([
      relate({
        kind: "prerequisite",
        prerequisiteSkillId: a["id"],
        dependentSkillId: b["id"],
      }),
      relate({
        kind: "prerequisite",
        prerequisiteSkillId: b["id"],
        dependentSkillId: a["id"],
      }),
    ]);
    // The owner advisory lock serializes the two transactions: exactly one
    // edge commits; the other sees it and is rejected as a cycle.
    const statuses = [forward.status, backward.status].sort();
    expect(statuses).toEqual([200, 409]);
    const rejected = forward.status === 409 ? forward : backward;
    expect(rejected.body["error"]).toBe("GRAPH_CYCLE");
    const edges = await asOwner(
      ownerId,
      `SELECT
         (SELECT count(*)::int FROM app.graph_skill_prerequisites
          WHERE owner_id = $1 AND prerequisite_skill_id = $2 AND dependent_skill_id = $3) AS forward_n,
         (SELECT count(*)::int FROM app.graph_skill_prerequisites
          WHERE owner_id = $1 AND prerequisite_skill_id = $3 AND dependent_skill_id = $2) AS backward_n`,
      [ownerId, a["id"], b["id"]],
    );
    expect(edges.rows[0]).toMatchObject({ forward_n: 1, backward_n: 0 });
  });

  it("keeps the domain hierarchy append-only: no self-parent, no redefinition", async () => {
    // A domain cannot be its own parent (database CHECK, proven directly).
    const selfId = randomUUID();
    let checkError = "";
    try {
      await superDb.query(
        `INSERT INTO app.graph_domains (id, owner_id, name, name_norm, parent_id)
         VALUES ($1, $2, 'Self', 'self', $1)`,
        [selfId, ownerId],
      );
    } catch (err) {
      checkError = (err as Error).message;
    }
    expect(checkError).toContain("graph_domains_parent_self_check");

    // The runtime role cannot update any graph node (no UPDATE grant), so no
    // operation can silently redefine an existing node.
    const redefine = await asOwner(
      ownerId,
      `UPDATE app.graph_domains SET name = 'Renamed' WHERE owner_id = $1`,
      [ownerId],
    );
    expect(redefine.error).toContain("permission denied");
  });

  it("applies an atomic addition and replays idempotent retries without duplicating", async () => {
    const opKey = randomUUID();
    const batch = {
      idempotencyKey: opKey,
      domains: [{ ref: "signals", name: "Signals and Systems" }],
      concepts: [
        {
          ref: "sampling",
          name: "Sampling theorem",
          definition: "Bandlimited reconstruction.",
        },
      ],
      skills: [
        {
          ref: "explain-sampling",
          capability: "Explain the sampling theorem",
          criterion: "States the bandlimit condition and its consequence.",
          depth: "foundational",
        },
      ],
      relations: [
        {
          kind: "domain_concept",
          domainRef: "signals",
          conceptRef: "sampling",
        },
        {
          kind: "concept_skill",
          conceptRef: "sampling",
          skillRef: "explain-sampling",
        },
      ],
    };
    const applied = await post("/additions", batch);
    expect(applied.status).toBe(200);
    expect(applied.body["replayed"]).toBe(false);
    const domainId = (applied.body["domains"] as JsonBody[])[0]!["id"];

    // Retry with the same key and content: replay, same identities.
    const retry = await post("/additions", batch);
    expect(retry.status).toBe(200);
    expect(retry.body["replayed"]).toBe(true);
    expect((retry.body["domains"] as JsonBody[])[0]!["id"]).toBe(domainId);
    const counts = await asOwner(
      ownerId,
      `SELECT
           (SELECT count(*)::int FROM app.graph_domains
            WHERE owner_id = $1 AND name = 'Signals and Systems') AS domains_n,
           (SELECT count(*)::int FROM app.graph_concepts
            WHERE owner_id = $1 AND name = 'Sampling theorem') AS concepts_n`,
      [ownerId],
    );
    expect(counts.rows[0]).toMatchObject({ domains_n: 1, concepts_n: 1 });

    // Same key, different content: rejected as a conflict.
    const conflict = await post("/additions", {
      ...batch,
      domains: [{ ref: "signals", name: "Signals and Systems v2" }],
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body["error"]).toBe("OPERATION_CONFLICT");

    // A failing addition commits nothing: the bad domain id rolls back the
    // domain, the concept and every relation of the batch.
    const before = await asOwner(
      ownerId,
      "SELECT count(*)::int AS n FROM app.graph_domains WHERE owner_id = $1",
      [ownerId],
    );
    const failing = await post("/additions", {
      idempotencyKey: randomUUID(),
      domains: [{ ref: "orphan", name: "Orphan Domain" }],
      concepts: [
        {
          ref: "orphan-concept",
          name: "Orphan Concept",
          definition: "Never persisted.",
        },
      ],
      relations: [
        {
          kind: "domain_concept",
          domainId: randomUUID(),
          conceptRef: "orphan-concept",
        },
      ],
    });
    expect(failing.status).toBe(404);
    const after = await asOwner(
      ownerId,
      "SELECT count(*)::int AS n FROM app.graph_domains WHERE owner_id = $1",
      [ownerId],
    );
    expect(after.rows[0]!["n"]).toBe(before.rows[0]!["n"]);

    // An addition whose edges close a cycle rolls back entirely.
    const cyclical = await post("/additions", {
      idempotencyKey: randomUUID(),
      skills: [
        {
          ref: "sa",
          capability: "Explain skill A",
          criterion: "c",
          depth: "foundational",
        },
        {
          ref: "sb",
          capability: "Explain skill B",
          criterion: "c",
          depth: "foundational",
        },
      ],
      relations: [
        {
          kind: "prerequisite",
          prerequisiteSkillRef: "sa",
          dependentSkillRef: "sb",
        },
        {
          kind: "prerequisite",
          prerequisiteSkillRef: "sb",
          dependentSkillRef: "sa",
        },
      ],
    });
    expect(cyclical.status).toBe(409);
    expect(cyclical.body["error"]).toBe("GRAPH_CYCLE");
    const orphanSkills = await asOwner(
      ownerId,
      `SELECT count(*)::int AS n FROM app.graph_skills
         WHERE owner_id = $1 AND capability IN ('Explain skill A', 'Explain skill B')`,
      [ownerId],
    );
    expect(orphanSkills.rows[0]!["n"]).toBe(0);

    // Forward parent refs are rejected deterministically.
    const forwardRef = await post("/additions", {
      idempotencyKey: randomUUID(),
      domains: [
        { ref: "child-first", name: "Child First", parentRef: "parent-later" },
        { ref: "parent-later", name: "Parent Later" },
      ],
    });
    expect(forwardRef.status).toBe(400);
    const orphans = await asOwner(
      ownerId,
      `SELECT count(*)::int AS n FROM app.graph_domains
         WHERE owner_id = $1 AND name IN ('Child First', 'Parent Later')`,
      [ownerId],
    );
    expect(orphans.rows[0]!["n"]).toBe(0);
  }, 30_000);

  it("replays single mutations by idempotency key and rejects stale batch parents as 404", async () => {
    const opKey = randomUUID();
    const created = await post("/domains", {
      name: "Idempotent Domain",
      idempotencyKey: opKey,
    });
    expect(created.status).toBe(200);
    expect(created.body["replayed"]).toBe(false);

    // Same key, same content: the recorded result replays, nothing duplicates.
    const replay = await post("/domains", {
      name: "Idempotent Domain",
      idempotencyKey: opKey,
    });
    expect(replay.status).toBe(200);
    expect(replay.body["replayed"]).toBe(true);
    expect(replay.body["domain"]).toEqual(created.body["domain"]);
    const count = await asOwner(
      ownerId,
      `SELECT count(*)::int AS n FROM app.graph_domains
       WHERE owner_id = $1 AND name = 'Idempotent Domain'`,
      [ownerId],
    );
    expect(count.rows[0]!["n"]).toBe(1);

    // Same key, different content: a conflict, nothing applied.
    const conflict = await post("/domains", {
      name: "Idempotent Domain v2",
      idempotencyKey: opKey,
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body["error"]).toBe("OPERATION_CONFLICT");

    // A batch naming a stale parent id by id fails with 404 and nothing
    // persists (the parent is validated before any node is inserted).
    const before = await asOwner(
      ownerId,
      "SELECT count(*)::int AS n FROM app.graph_domains WHERE owner_id = $1",
      [ownerId],
    );
    const staleParent = await post("/additions", {
      idempotencyKey: randomUUID(),
      domains: [
        { ref: "orphan-child", name: "Orphan Child", parentId: randomUUID() },
      ],
    });
    expect(staleParent.status).toBe(404);
    expect(staleParent.body["error"]).toBe("NOT_FOUND");
    const after = await asOwner(
      ownerId,
      "SELECT count(*)::int AS n FROM app.graph_domains WHERE owner_id = $1",
      [ownerId],
    );
    expect(after.rows[0]!["n"]).toBe(before.rows[0]!["n"]);
  });

  it("requires an active foundational skill before a concept can be mapped", async () => {
    const concept = await createConcept(
      "Nuclear binding energy",
      "Energy holding a nucleus together.",
    );
    const domain = await createDomain("Nuclear Physics");
    const bare = await relate({
      kind: "domain_concept",
      domainId: domain["id"],
      conceptId: concept["id"],
    });
    expect(bare.status).toBe(422);
    expect(bare.body["error"]).toBe("CONCEPT_NEEDS_SKILL");

    const skill = await createSkill(
      "Explain nuclear binding energy",
      "foundational",
    );
    await relate({
      kind: "concept_skill",
      conceptId: concept["id"],
      skillId: skill["id"],
    });
    const mapped = await relate({
      kind: "domain_concept",
      domainId: domain["id"],
      conceptId: concept["id"],
    });
    expect(mapped.status).toBe(200);

    // A batch that maps a concept without providing a skill is rejected whole.
    const batch = await post("/additions", {
      idempotencyKey: randomUUID(),
      concepts: [
        { ref: "bare", name: "Bare Concept", definition: "No skill." },
      ],
      relations: [
        { kind: "domain_concept", domainId: domain["id"], conceptRef: "bare" },
      ],
    });
    expect(batch.status).toBe(422);
    const leaked = await asOwner(
      ownerId,
      `SELECT count(*)::int AS n FROM app.graph_concepts
       WHERE owner_id = $1 AND name = 'Bare Concept'`,
      [ownerId],
    );
    expect(leaked.rows[0]!["n"]).toBe(0);
  });

  it("pages one-hop relations by canonical kind with owner-scoped sources", async () => {
    const { concept, skill } = await createMappedConcept("Fourier analysis");
    const mathematics = await createDomain("Mathematics");
    const optics = await createDomain("Optics");
    const child = await createDomain("Applied optics", String(optics["id"]));
    for (const domain of [mathematics, optics]) {
      expect(
        (
          await relate({
            kind: "domain_concept",
            domainId: domain["id"],
            conceptId: concept["id"],
          })
        ).status,
      ).toBe(200);
    }
    const related = await createConcept("Diffraction", "Wave spreading.");
    await relate({
      kind: "association",
      conceptAId: concept["id"],
      conceptBId: related["id"],
    });
    const prerequisite = await createSkill(
      "Explain Fourier optics",
      "foundational",
    );
    const dependent = await createSkill(
      "Predict Fraunhofer diffraction",
      "intermediate",
    );
    await relate({
      kind: "prerequisite",
      prerequisiteSkillId: prerequisite["id"],
      dependentSkillId: dependent["id"],
    });

    const repo: GraphRepo = { db: createDb(appPool) };
    const principal = { id: ownerId, role: "learner" as const };
    const page1 = await getGraphNeighborPage(repo, principal, {
      kind: "concept_domains",
      id: String(concept["id"]),
      limit: 1,
    });
    expect(page1.kind).toBe("concept_domains");
    if (page1.kind !== "concept_domains") throw new Error("unreachable");
    expect(page1.items.map((row) => row.name)).toEqual(["Mathematics"]);
    expect(page1.nextAfter).not.toBeNull();
    const page2 = await getGraphNeighborPage(repo, principal, {
      kind: "concept_domains",
      id: String(concept["id"]),
      limit: 1,
      after: page1.nextAfter,
    });
    expect(page2.kind).toBe("concept_domains");
    if (page2.kind !== "concept_domains") throw new Error("unreachable");
    expect(page2.items.map((row) => row.name)).toEqual(["Optics"]);
    expect(page2.nextAfter).toBeNull();

    const cases = [
      {
        kind: "domain_children",
        id: optics["id"],
        target: String(child["id"]),
      },
      {
        kind: "domain_concepts",
        id: mathematics["id"],
        target: String(concept["id"]),
      },
      {
        kind: "concept_skills",
        id: concept["id"],
        target: String(skill["id"]),
      },
      {
        kind: "concept_associations",
        id: concept["id"],
        target: String(related["id"]),
      },
      {
        kind: "skill_concepts",
        id: skill["id"],
        target: String(concept["id"]),
      },
      {
        kind: "skill_prerequisites",
        id: dependent["id"],
        target: String(prerequisite["id"]),
      },
      {
        kind: "skill_dependents",
        id: prerequisite["id"],
        target: String(dependent["id"]),
      },
    ] as const;
    for (const item of cases) {
      const page = await getGraphNeighborPage(repo, principal, {
        kind: item.kind,
        id: String(item.id),
        limit: 5,
      });
      expect(
        page.items.map((row) =>
          "id" in row
            ? row.id
            : "conceptId" in row
              ? row.conceptId
              : row.skillId,
        ),
      ).toContain(item.target);
    }
    await expect(
      getGraphNeighborPage(
        repo,
        { id: otherOwnerId, role: "learner" },
        { kind: "concept_domains", id: String(concept["id"]) },
      ),
    ).rejects.toMatchObject({ status: 404 });
    const db = createDb(appPool);
    const handlers = createAgentReadHandlers({
      principal,
      db,
      graph: repo,
      mastery: { db },
      memory: { db },
      documents: { db },
      ask: { db },
    });
    const before = await superDb.query(
      `SELECT
         (SELECT count(*) FROM app.graph_domains WHERE owner_id = $1) AS domains,
         (SELECT count(*) FROM app.graph_concepts WHERE owner_id = $1) AS concepts,
         (SELECT count(*) FROM app.graph_skills WHERE owner_id = $1) AS skills,
         (SELECT count(*) FROM app.graph_operations WHERE owner_id = $1) AS operations`,
      [ownerId],
    );
    expect(
      (await handlers.searchGraph({ kind: "concept", q: "Fourier" })).ok,
    ).toBe(true);
    expect(
      (await handlers.searchGraph({ kind: "concept", q: "Fourier" })).ok,
    ).toBe(true);
    const after = await superDb.query(
      `SELECT
         (SELECT count(*) FROM app.graph_domains WHERE owner_id = $1) AS domains,
         (SELECT count(*) FROM app.graph_concepts WHERE owner_id = $1) AS concepts,
         (SELECT count(*) FROM app.graph_skills WHERE owner_id = $1) AS skills,
         (SELECT count(*) FROM app.graph_operations WHERE owner_id = $1) AS operations`,
      [ownerId],
    );
    expect(after.rows).toEqual(before.rows);

    const blocked = await superDb.query(
      `UPDATE public."user" SET banned = true WHERE id = $1`,
      [ownerId],
    );
    expect(blocked.rowCount).toBe(1);
    try {
      expect(
        await handlers.searchGraph({ kind: "concept", q: "Fourier" }),
      ).toMatchObject({
        ok: false,
        error: { code: "UNAUTHORIZED_PRINCIPAL" },
      });
    } finally {
      await superDb.query(
        `UPDATE public."user" SET banned = false WHERE id = $1`,
        [ownerId],
      );
    }
    const adminHandlers = createAgentReadHandlers({
      principal: { id: adminId, role: "admin" },
      db,
      graph: repo,
      mastery: { db },
      memory: { db },
      documents: { db },
      ask: { db },
    });
    expect(
      await adminHandlers.searchGraph({ kind: "concept", q: "Fourier" }),
    ).toMatchObject({
      ok: false,
      error: { code: "UNAUTHORIZED_PRINCIPAL" },
    });
  });

  it("searches deterministically with normalization, aliases, ranks and stable pagination", async () => {
    await createConcept(
      "Laplace transform",
      "Integral transform of a function.",
    );
    await createConcept("Integral transforms table", "Summary of transforms.", [
      "Laplace transform",
    ]);
    await createConcept(
      "Laplace transform applications",
      "Uses in engineering.",
    );
    await createConcept(
      "Applications of the Laplace transform in control theory",
      "Classical control design.",
    );

    const results = await get("/search?kind=concept&q=laplace%20transform");
    expect(results.status).toBe(200);
    const candidates = results.body["candidates"] as JsonBody[];
    expect(
      candidates.map((candidate) => (candidate["concept"] as JsonBody)["name"]),
    ).toEqual([
      "Laplace transform",
      "Integral transforms table",
      "Laplace transform applications",
      "Applications of the Laplace transform in control theory",
    ]);
    expect(candidates.map((candidate) => candidate["match"])).toEqual([
      "exact",
      "alias",
      "prefix",
      "contains",
    ]);

    // Normalized lookup: case and spacing differences find the same node.
    const messy = await get("/search?kind=concept&q=LAPLACE   TRANSFORM");
    expect((messy.body["candidates"] as JsonBody[])[0]!["match"]).toBe("exact");

    // Skill search ranks capability matches before criterion text.
    await createSkill("Explain the Rayleigh quotient", "foundational");
    const criterionSkill = await createSkill(
      "Estimate eigenvalues",
      "intermediate",
    );
    void criterionSkill;
    const skillSearch = await get(
      "/search?kind=skill&q=explain%20the%20rayleigh",
    );
    const skillCandidates = skillSearch.body["candidates"] as JsonBody[];
    expect(skillCandidates[0]!["match"]).toBe("prefix");

    // Bounded pagination with a stable (rank, name_norm, id) order.
    for (let i = 0; i < 5; i += 1) {
      await createDomain(`Pagination Domain ${i}`);
    }
    const page1 = await get("/search?kind=domain&q=pagination&limit=2");
    expect((page1.body["candidates"] as JsonBody[]).length).toBe(2);
    const nextAfter = page1.body["nextAfter"];
    expect(typeof nextAfter).toBe("string");
    const page2 = await get(
      `/search?kind=domain&q=pagination&limit=2&after=${encodeURIComponent(String(nextAfter))}`,
    );
    expect(page2.status).toBe(200);
    const names = [
      ...(page1.body["candidates"] as JsonBody[]).map(
        (c) => (c["domain"] as JsonBody)["name"],
      ),
      ...(page2.body["candidates"] as JsonBody[]).map(
        (c) => (c["domain"] as JsonBody)["name"],
      ),
    ];
    expect(names.length).toBe(4);
    expect([...names].sort()).toEqual(names);
    const invalidCursor = await get(
      `/search?kind=domain&q=pagination&after=${encodeURIComponent("%%%")}`,
    );
    expect(invalidCursor.status).toBe(400);
  });

  it("isolates two accounts at the service, HTTP and database level", async () => {
    const mine = await createDomain("Private Domain of A");
    currentSession = { id: otherOwnerId, role: "learner" };
    const otherRoots = await get("/domains");
    expect(
      (otherRoots.body["domains"] as JsonBody[]).map((d) => d["name"]),
    ).not.toContain("Private Domain of A");
    const otherDetail = await get(`/domains/${mine["id"]}`);
    expect(otherDetail.status).toBe(404);
    const otherSearch = await get("/search?kind=domain&q=private");
    expect((otherSearch.body["candidates"] as JsonBody[]).length).toBe(0);

    // Referencing another learner's node by id is impossible through the
    // service: the id simply does not resolve for this owner.
    const bConcept = await createMappedConcept("Owner B Concept");
    const crossLink = await relate({
      kind: "domain_concept",
      domainId: mine["id"],
      conceptId: bConcept.concept["id"],
    });
    expect(crossLink.status).toBe(404);
    currentSession = { id: ownerId, role: "learner" };

    // And below the application layer: the composite owner foreign key
    // rejects a cross-owner reference even in a hand-written insert.
    const foreign = await asOwner(
      ownerId,
      "SELECT id FROM app.graph_concepts WHERE owner_id = $1 LIMIT 1",
      [ownerId],
    );
    const foreignId = String(foreign.rows[0]!["id"]);
    const fkViolation = await asApp(
      `INSERT INTO app.graph_domain_concepts (owner_id, domain_id, concept_id)
       VALUES ($1, $2, $3)`,
      { "app.principal_id": otherOwnerId, "app.principal_role": "learner" },
      [otherOwnerId, mine["id"], foreignId],
    );
    expect(fkViolation.error).toContain("violates foreign key constraint");
  });

  it("keeps an ordinary administrator out of learner graphs", async () => {
    await createDomain("Admin Invisible Domain");
    // Database level: the admin principal sees no learner rows and cannot
    // even write its own rows here (graph writes are learner-role shaped).
    const adminRead = await asApp(
      "SELECT count(*)::int AS n FROM app.graph_domains WHERE owner_id = $1",
      { "app.principal_id": adminId, "app.principal_role": "admin" },
      [ownerId],
    );
    expect(adminRead.rows[0]!["n"]).toBe(0);
    const adminWrite = await asApp(
      `INSERT INTO app.graph_domains (owner_id, name, name_norm)
       VALUES ($1, 'Admin Domain', 'admin domain')`,
      { "app.principal_id": adminId, "app.principal_role": "admin" },
      [ownerId],
    );
    expect(adminWrite.error).toContain("violates row-level security policy");

    // HTTP level: an administrator session gets its own (empty) graph only.
    currentSession = { id: adminId, role: "admin" };
    const adminRoots = await get("/domains");
    expect(adminRoots.status).toBe(200);
    expect(
      (adminRoots.body["domains"] as JsonBody[]).map((d) => d["name"]),
    ).not.toContain("Admin Invisible Domain");
    currentSession = { id: ownerId, role: "learner" };
  });

  it("refuses mutations from a disabled owner", async () => {
    await superDb.query(
      `UPDATE public."user" SET banned = true WHERE id = $1`,
      [ownerId],
    );
    const refused = await post("/domains", { name: "Disabled Owner Domain" });
    expect(refused.status).toBe(403);
    expect(refused.body["error"]).toBe("OWNER_DISABLED");
    await superDb.query(
      `UPDATE public."user" SET banned = false WHERE id = $1`,
      [ownerId],
    );
    const recovered = await post("/domains", {
      name: "Recovered Owner Domain",
    });
    expect(recovered.status).toBe(200);
  });

  it("bounds retrieval and keeps listing pagination stable", async () => {
    const bulk = await createDomain("Bulk Parent");
    // Seed the overflow fixture with one set-based insert (the create path is
    // covered by every other test); the assertions below still walk the
    // production listing query.
    await superDb.query(
      `INSERT INTO app.graph_domains (owner_id, name, name_norm, parent_id)
       SELECT $1, 'Bulk Child ' || lpad(g::text, 3, '0'),
              'bulk child ' || lpad(g::text, 3, '0'), $2
       FROM generate_series(0, 204) g`,
      [ownerId, bulk["id"]],
    );
    const detail = await get(`/domains/${bulk["id"]}`);
    expect((detail.body["children"] as JsonBody[]).length).toBe(200);
    expect(detail.body["childrenTruncated"]).toBe(true);

    // Full keyset walk: every child exactly once, no truncation.
    const seen: string[] = [];
    let after: string | null = null;
    for (let guard = 0; guard < 10; guard += 1) {
      const page = await get(
        `/domains?parentId=${bulk["id"]}&limit=100` +
          (after === null ? "" : `&after=${encodeURIComponent(after)}`),
      );
      expect(page.status).toBe(200);
      for (const domain of page.body["domains"] as JsonBody[]) {
        seen.push(String(domain["id"]));
      }
      after =
        page.body["nextAfter"] === null ? null : String(page.body["nextAfter"]);
      if (after === null) break;
    }
    expect(seen.length).toBe(205);
    expect(new Set(seen).size).toBe(seen.length);
  }, 60_000);

  it("persists the graph across a server restart", async () => {
    const durable = await createDomain("Durable Domain");
    // A fresh pool and app instance over the same database is the restart
    // model: nothing is cached in the process.
    const restartedPool = createPool(appUrl, "lemma-test-graph-restarted");
    const restartedApp = buildApp(restartedPool);
    const response = await restartedApp.request(
      `/api/graph/domains/${durable["id"]}`,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as JsonBody;
    expect((body["domain"] as JsonBody)["name"]).toBe("Durable Domain");
    await restartedPool.end();
  });

  it("restores the graph tables from a backup into a fresh database", async () => {
    const tableNames = [
      "graph_domains",
      "graph_concepts",
      "graph_skills",
      "graph_domain_concepts",
      "graph_concept_skills",
      "graph_skill_prerequisites",
      "graph_concept_associations",
      "graph_operations",
    ];
    // Dump every graph row as superuser (the backup).
    const dumped: Record<string, Record<string, unknown>[]> = {};
    for (const table of tableNames) {
      const result = await superDb.query(`SELECT * FROM app.${table}`);
      dumped[table] = result.rows;
    }
    expect(dumped["graph_domains"]!.length).toBeGreaterThan(0);

    // Restore into a fresh database built from the same reviewed schema.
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
      for (const file of [
        "0001_platform.sql",
        "0002_auth.sql",
        "0013_learning_graph.sql",
      ]) {
        await schemaClient.query(
          readFileSync(join(MIGRATIONS_DIR, file), "utf8")
            .replaceAll("lemma_migrator", roles.migrator)
            .replaceAll("lemma_app", roles.app)
            .replaceAll("lemma_pgboss", roles.pgboss),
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
      for (const [id, role] of [
        [ownerId, "user"],
        [otherOwnerId, "user"],
        [adminId, "admin"],
      ] as const) {
        await restoreClient.query(
          `INSERT INTO public."user" (id, name, email, email_verified, role, banned, created_at, updated_at)
             VALUES ($1, 'Learner', $2, true, $3, false, now(), now())`,
          [id, `${id}@lemma.test`, role],
        );
      }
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
            `INSERT INTO app.${table} (${columns.map((c) => `"${c}"`).join(", ")})
               VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")})
               ON CONFLICT DO NOTHING`,
            values,
          );
        }
      }
    } finally {
      await restoreClient.end();
    }

    // The restored database enforces the same owner isolation.
    const restoredApp = new Client({
      connectionString: connString(
        parsedUrl,
        backupName,
        roles.app,
        passwords.app,
      ),
    });
    await restoredApp.connect();
    try {
      await restoredApp.query("BEGIN");
      await restoredApp.query(
        "SELECT set_config('app.principal_id', $1, true)",
        [ownerId],
      );
      await restoredApp.query(
        "SELECT set_config('app.principal_role', 'learner', true)",
      );
      const mine = await restoredApp.query(
        "SELECT count(*)::int AS n FROM app.graph_domains WHERE owner_id = $1",
        [ownerId],
      );
      expect(Number(mine.rows[0]!["n"])).toBe(
        dumped["graph_domains"]!.filter((r) => r["owner_id"] === ownerId)
          .length,
      );
      await restoredApp.query(
        "SELECT set_config('app.principal_id', $1, true)",
        [otherOwnerId],
      );
      const theirs = await restoredApp.query(
        "SELECT count(*)::int AS n FROM app.graph_domains WHERE owner_id = $1",
        [otherOwnerId],
      );
      expect(Number(theirs.rows[0]!["n"])).toBe(
        dumped["graph_domains"]!.filter((r) => r["owner_id"] === otherOwnerId)
          .length,
      );
      await restoredApp.query("COMMIT");
    } finally {
      await restoredApp.end();
      await superClient.query(`DROP DATABASE IF EXISTS ${backupName}`);
    }
  }, 60_000);

  it("validates input contracts at the HTTP boundary", async () => {
    const badDepth = await post("/skills", {
      capability: "Explain nothing",
      criterion: "Nothing observable.",
      depth: "legendary",
    });
    expect(badDepth.status).toBe(400);
    const badName = await post("/domains", { name: " " });
    expect(badName.status).toBe(400);
    const oversizedBatch = await post("/additions", {
      idempotencyKey: randomUUID(),
      domains: Array.from({ length: 13 }, (_, i) => ({
        ref: `d${i}`,
        name: `Domain ${i}`,
      })),
    });
    expect(oversizedBatch.status).toBe(400);
    const unknownRelation = await post("/relations", {
      kind: "graph_edge",
      aId: randomUUID(),
      bId: randomUUID(),
    });
    expect(unknownRelation.status).toBe(400);
    const missingKey = await post("/additions", { domains: [] });
    expect(missingKey.status).toBe(400);
  });

  // -------------------------------------------------------------------------
  // Maintainer review remediation (PR #26): pagination cursor contract,
  // storage-aligned input validation, canonical UUID identities. Each test
  // below was written against a reported defect and reproduced it (HTTP 500
  // or a wrong status) on the pre-remediation HEAD before its fix.
  // -------------------------------------------------------------------------

  it("bounds pagination cursors for maximum-length values and traverses every page", async () => {
    // Maximum-length ASCII capabilities: the keyset cursor over a 500-character
    // capability_norm must be accepted by the response contract (it encodes to
    // ~752 base64url characters) and keep working as the next request's cursor.
    for (let i = 0; i < 3; i += 1) {
      await createSkill(
        `needle ${String(i).padStart(3, "0")}${"x".repeat(490)}`,
        "foundational",
      );
    }
    const seenSkillIds: string[] = [];
    let after: string | null = null;
    for (let page = 0; page < 3; page += 1) {
      const search = await get(
        `/search?kind=skill&q=needle&limit=2${
          after === null ? "" : `&after=${encodeURIComponent(after)}`
        }`,
      );
      expect(search.status).toBe(200);
      const candidates = search.body["candidates"] as JsonBody[];
      for (const candidate of candidates) {
        seenSkillIds.push(String((candidate["skill"] as JsonBody)["id"]));
      }
      after =
        search.body["nextAfter"] === null
          ? null
          : String(search.body["nextAfter"]);
      if (after === null) break;
    }
    expect(seenSkillIds.length).toBe(3);
    expect(new Set(seenSkillIds).size).toBe(3);
    expect(after).toBeNull();

    // Maximum-length CJK domain names under one parent: the listing cursor
    // over a 200-character (600 UTF-8 byte) name_norm must survive the same
    // round trip.
    const cjkParent = await createDomain("Cursor CJK Parent");
    const cjkNames = Array.from(
      { length: 3 },
      (_, i) => `領域${"学".repeat(196)}${String(i).padStart(2, "0")}`,
    );
    for (const name of cjkNames) {
      await createDomain(name, String(cjkParent["id"]));
    }
    const seenCjkNames: string[] = [];
    let cjkAfter: string | null = null;
    for (let page = 0; page < 3; page += 1) {
      const listing = await get(
        `/domains?parentId=${cjkParent["id"]}&limit=2${
          cjkAfter === null ? "" : `&after=${encodeURIComponent(cjkAfter)}`
        }`,
      );
      expect(listing.status).toBe(200);
      for (const domain of listing.body["domains"] as JsonBody[]) {
        seenCjkNames.push(String(domain["name"]));
      }
      cjkAfter =
        listing.body["nextAfter"] === null
          ? null
          : String(listing.body["nextAfter"]);
      if (cjkAfter === null) break;
    }
    expect(new Set(seenCjkNames).size).toBe(3);
    expect([...seenCjkNames].sort()).toEqual([...cjkNames].sort());
    expect(cjkAfter).toBeNull();
  });

  it("rejects invalid pagination cursors with 400 before any SQL", async () => {
    const encode = (value: unknown) =>
      Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
    const id = randomUUID();
    const cases: [string, string][] = [
      ["oversized encoded cursor", "A".repeat(65_536)],
      [
        "valid cursor with an oversized norm",
        encode({ norm: "x".repeat(4_096), id }),
      ],
      [
        "valid cursor with a norm beyond the skill bound",
        encode({ norm: "x".repeat(501), id }),
      ],
      ["not base64url", "%%%"],
      [
        "valid base64url but not JSON",
        Buffer.from("not json", "utf8").toString("base64url"),
      ],
      ["decoded value is not an object", encode([1, 2, 3])],
      ["missing norm", encode({ id })],
      ["empty norm", encode({ norm: "", id })],
      ["non-string id", encode({ norm: "a", id: 5 })],
      ["malformed uuid id", encode({ norm: "a", id: "not-a-uuid" })],
      ["rank beyond the kind's range", encode({ rank: 4, norm: "a", id })],
      ["non-integer rank", encode({ rank: 2.5, norm: "a", id })],
      ["missing rank on a search cursor", encode({ norm: "a", id })],
    ];
    for (const [label, cursor] of cases) {
      const search = await get(
        `/search?kind=skill&q=needle&after=${encodeURIComponent(cursor)}`,
      );
      expect(search.status, label).toBe(400);
      expect(String(search.body["error"])).toBe("INVALID_REQUEST");
    }
    // A listing cursor must not carry a search rank.
    const listing = await get(
      `/domains?after=${encodeURIComponent(encode({ rank: 0, norm: "a", id }))}`,
    );
    expect(listing.status).toBe(400);
  });

  it("aligns input validation with the PostgreSQL storage limits", async () => {
    // A 167-character capability of U+FB03 ligatures normalizes (NFKC) to 501
    // characters, over the capability_norm char_length ceiling of 500.
    const expanded = await post("/skills", {
      capability: "ﬃ".repeat(167),
      criterion: "Names a thing.",
      depth: "foundational",
    });
    expect(expanded.status).toBe(400);
    // The 166-ligature boundary (498 normalized characters) is accepted.
    const boundary = await post("/skills", {
      capability: "ﬃ".repeat(166),
      criterion: "Names a thing.",
      depth: "foundational",
    });
    expect(boundary.status).toBe(200);

    // A 67-ligature domain name normalizes to 201 characters (limit 200).
    const expandedName = await post("/domains", { name: "ﬃ".repeat(67) });
    expect(expandedName.status).toBe(400);
    const boundaryName = await post("/domains", { name: "ﬃ".repeat(66) });
    expect(boundaryName.status).toBe(200);

    // A whitespace-only success criterion normalizes to the empty string,
    // which the criterion_norm CHECK (char_length BETWEEN 1 AND 1000) refuses.
    const whitespaceCriterion = await post("/skills", {
      capability: "Explain whitespace criteria",
      criterion: "   ",
      depth: "foundational",
    });
    expect(whitespaceCriterion.status).toBe(400);

    // Eight aliases of 200 CJK characters exceed the aliases array byte
    // ceiling (octet_length(aliases::text) <= 4000).
    const overCeiling = await post("/concepts", {
      name: "Wide Alias Concept Over",
      definition: "Boundary probe.",
      aliases: Array.from({ length: 8 }, () => "物".repeat(200)),
    });
    expect(overCeiling.status).toBe(400);
    // The exact boundary (8 x 166 CJK characters = 3993 stored bytes) is
    // accepted, and the stored array literal matches the shared validator's
    // computed size byte for byte.
    const edgeAliases = Array.from({ length: 8 }, () => "物".repeat(166));
    const atCeiling = await post("/concepts", {
      name: "Wide Alias Concept Edge",
      definition: "Boundary probe.",
      aliases: edgeAliases,
    });
    expect(atCeiling.status).toBe(200);
    const stored = await asOwner(
      ownerId,
      "SELECT octet_length(aliases::text) AS raw_bytes, octet_length(aliases_norm::text) AS norm_bytes FROM app.graph_concepts WHERE id = $1",
      [String((atCeiling.body["concept"] as JsonBody)["id"])],
    );
    // Differential proof: the shared contract validator computes exactly
    // the bytes PostgreSQL stores, raw and normalized alike.
    expect(Number(stored.rows[0]!["raw_bytes"])).toBe(
      pgTextArrayBytes(edgeAliases),
    );
    expect(Number(stored.rows[0]!["norm_bytes"])).toBe(
      pgTextArrayBytes(edgeAliases.map(normalizeGraphName)),
    );

    // Quoting and escaping paths of the array literal are mirrored exactly:
    // spaces, quotes, backslashes, commas, braces, tabs and the word NULL all
    // force quoting in PostgreSQL's array output.
    const quotingAliases = [
      'say "hi"',
      "back\\slash",
      " pad ",
      "a,b",
      "NULL",
      "tab\there",
      "brace{",
      "end}",
    ];
    const quoting = await post("/concepts", {
      name: "Quoted Alias Concept",
      definition: "Quoting probe.",
      aliases: quotingAliases,
    });
    expect(quoting.status).toBe(200);
    const quotedStored = await asOwner(
      ownerId,
      "SELECT octet_length(aliases::text) AS raw_bytes, octet_length(aliases_norm::text) AS norm_bytes FROM app.graph_concepts WHERE id = $1",
      [String((quoting.body["concept"] as JsonBody)["id"])],
    );
    expect(Number(quotedStored.rows[0]!["raw_bytes"])).toBe(
      pgTextArrayBytes(quotingAliases),
    );
    expect(Number(quotedStored.rows[0]!["norm_bytes"])).toBe(
      pgTextArrayBytes(quotingAliases.map(normalizeGraphName)),
    );

    // Legitimate maximum-length international text remains accepted.
    const cjk = await post("/domains", { name: "物".repeat(200) });
    expect(cjk.status).toBe(200);
  });

  it("rejects an invalid addition before anything is applied", async () => {
    const counts = async () =>
      asOwner(
        ownerId,
        "SELECT (SELECT count(*) FROM app.graph_domains WHERE owner_id = $1) AS domains, (SELECT count(*) FROM app.graph_concepts WHERE owner_id = $1) AS concepts, (SELECT count(*) FROM app.graph_skills WHERE owner_id = $1) AS skills, (SELECT count(*) FROM app.graph_operations WHERE owner_id = $1) AS operations",
        [ownerId],
      );
    const before = await counts();
    // One invalid member (whitespace-only criterion) fails the whole batch.
    const invalid = await post("/additions", {
      idempotencyKey: randomUUID(),
      domains: [{ ref: "d", name: "Atomic Invalid Domain" }],
      concepts: [
        {
          ref: "c",
          name: "Atomic Invalid Concept",
          definition: "Atomicity probe.",
        },
      ],
      skills: [
        {
          ref: "s",
          capability: "Explain atomic invalid additions",
          criterion: "   ",
          depth: "foundational",
        },
      ],
    });
    expect(invalid.status).toBe(400);
    // An NFKC-expanding capability is equally rejected up front.
    const expanded = await post("/additions", {
      idempotencyKey: randomUUID(),
      skills: [
        {
          ref: "s",
          capability: "ﬃ".repeat(167),
          criterion: "Names a thing.",
          depth: "foundational",
        },
      ],
    });
    expect(expanded.status).toBe(400);
    const after = await counts();
    expect(after.rows).toEqual(before.rows);
  });

  it("treats uppercase and lowercase uuids as one canonical identity", async () => {
    const parent = await createDomain("Canonical Parent Domain");
    const parentUpper = String(parent["id"]).toUpperCase();
    const detail = await get(`/domains/${parentUpper}`);
    expect(detail.status).toBe(200);

    // An addition referencing existing nodes by uppercase ids applies.
    const addition = await post("/additions", {
      idempotencyKey: randomUUID(),
      domains: [
        {
          ref: "child",
          name: "Canonical Child Domain",
          parentId: parentUpper,
        },
      ],
      concepts: [
        {
          ref: "c",
          name: "Canonical Concept",
          definition: "Canonical identity probe.",
        },
      ],
      skills: [
        {
          ref: "s",
          capability: "Explain canonical identities",
          criterion: "Names the rule.",
          depth: "foundational",
        },
      ],
      relations: [
        { kind: "domain_concept", domainId: parentUpper, conceptRef: "c" },
        { kind: "concept_skill", conceptRef: "c", skillRef: "s" },
      ],
    });
    expect(addition.status).toBe(200);
    expect(
      (addition.body["domains"] as JsonBody[]).map((d) => d["name"]),
    ).toContain("Canonical Child Domain");

    // Self-edges are detected across case variants of the same id.
    const concept = await createConcept("Case Self Edge", "Definition.");
    const selfAssociation = await relate({
      kind: "association",
      conceptAId: String(concept["id"]).toUpperCase(),
      conceptBId: String(concept["id"]),
    });
    expect(selfAssociation.status).toBe(400);
    expect(selfAssociation.body["error"]).toBe("SELF_EDGE");
    const skill = await createSkill("Explain case self edges", "foundational");
    const selfPrerequisite = await relate({
      kind: "prerequisite",
      prerequisiteSkillId: String(skill["id"]).toUpperCase(),
      dependentSkillId: String(skill["id"]),
    });
    expect(selfPrerequisite.status).toBe(400);
    expect(selfPrerequisite.body["error"]).toBe("SELF_EDGE");

    // A reversed association is the same relation whatever the casing, and
    // the response carries the canonical lowercase ids.
    const pairA = await createConcept("Case Pair A", "Definition.");
    const pairB = await createConcept("Case Pair B", "Definition.");
    const forward = await relate({
      kind: "association",
      conceptAId: String(pairA["id"]).toUpperCase(),
      conceptBId: String(pairB["id"]),
    });
    expect(forward.status).toBe(200);
    // The response carries the canonical lowercase pair whatever the casing.
    const canonical = canonicalConceptPair(
      String(pairA["id"]),
      String(pairB["id"]),
    );
    expect(forward.body["conceptAId"]).toBe(canonical.conceptAId);
    expect(forward.body["conceptBId"]).toBe(canonical.conceptBId);
    const backward = await relate({
      kind: "association",
      conceptAId: String(pairB["id"]),
      conceptBId: String(pairA["id"]).toUpperCase(),
    });
    expect(backward.status).toBe(409);
    expect(backward.body["error"]).toBe("DUPLICATE_RELATION");

    // An idempotent retry with different uuid casing replays the same result.
    const key = randomUUID();
    const created = await post("/domains", {
      name: "Case Retry Domain",
      parentId: parent["id"],
      idempotencyKey: key,
    });
    expect(created.status).toBe(200);
    expect(created.body["replayed"]).toBe(false);
    const replayed = await post("/domains", {
      name: "Case Retry Domain",
      parentId: parentUpper,
      idempotencyKey: key,
    });
    expect(replayed.status).toBe(200);
    expect(replayed.body["replayed"]).toBe(true);

    // Cross-owner protection holds for any casing of the foreign id.
    currentSession = { id: otherOwnerId, role: "learner" };
    const otherDomain = await createDomain("Other Owner Canonical Domain");
    currentSession = { id: ownerId, role: "learner" };
    const cross = await post("/additions", {
      idempotencyKey: randomUUID(),
      relations: [
        {
          kind: "domain_concept",
          domainId: String(otherDomain["id"]).toUpperCase(),
          conceptId: String(concept["id"]),
        },
      ],
    });
    expect(cross.status).toBe(404);
  });
  it("rejects NUL and unpaired surrogates before any SQL runs", async () => {
    const NUL = String.fromCharCode(0);
    const loneHigh = String.fromCharCode(0xd800);
    const loneLow = String.fromCharCode(0xdc00);

    // Persisted fields: name, description, definition, aliases, capability,
    // criterion. NUL would reach PostgreSQL as byte 0x00 (invalid byte
    // sequence -> 500); unpaired surrogates would be silently stored as
    // U+FFFD. Both must be controlled 400s instead.
    const badName = await post("/domains", { name: `a${NUL}b` });
    expect(badName.status).toBe(400);
    const badDescription = await post("/domains", {
      name: "Nul Probe Domain",
      description: `a${NUL}b`,
    });
    expect(badDescription.status).toBe(400);
    const badDefinition = await post("/concepts", {
      name: "Nul Probe Concept",
      definition: `a${NUL}b`,
    });
    expect(badDefinition.status).toBe(400);
    const badAlias = await post("/concepts", {
      name: "Nul Probe Alias",
      definition: "Definition.",
      aliases: [`a${NUL}b`],
    });
    expect(badAlias.status).toBe(400);
    const badCapability = await post("/skills", {
      capability: `a${NUL}b`,
      criterion: "Criterion.",
      depth: "foundational",
    });
    expect(badCapability.status).toBe(400);
    const badCriterion = await post("/skills", {
      capability: "Explain nul probes",
      criterion: `a${NUL}b`,
      depth: "foundational",
    });
    expect(badCriterion.status).toBe(400);
    for (const bad of [loneHigh, loneLow]) {
      const surrogateName = await post("/domains", { name: `a${bad}b` });
      expect(surrogateName.status).toBe(400);
      const surrogateDescription = await post("/domains", {
        name: "Surrogate Probe Domain",
        description: `a${bad}b`,
      });
      expect(surrogateDescription.status).toBe(400);
    }

    // Search text never reaches SQL (LIKE parameters would carry the NUL).
    const nulSearch = await get(
      `/search?kind=domain&q=${encodeURIComponent(`a${NUL}b`)}`,
    );
    expect(nulSearch.status).toBe(400);
    expect(nulSearch.body["error"]).toBe("INVALID_REQUEST");
    // A lone surrogate cannot be expressed in a URI query string (it has no
    // UTF-8 encoding), so the service-level rule is exercised directly: the
    // transport-free boundary refuses it the same way.
    const repo: GraphRepo = { db: createDb(appPool) };
    await expect(
      searchGraph(
        repo,
        { id: ownerId, role: "learner" },
        {
          kind: "domain",
          q: `a${loneHigh}b`,
        },
      ),
    ).rejects.toMatchObject({ status: 400, code: "INVALID_REQUEST" });

    // Cursor sort keys never reach SQL either.
    const encode = (value: unknown) =>
      Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
    const id = randomUUID();
    const nulCursor = await get(
      `/search?kind=domain&q=probe&after=${encodeURIComponent(encode({ rank: 0, norm: `a${NUL}b`, id }))}`,
    );
    expect(nulCursor.status).toBe(400);
    const surrogateCursor = await get(
      `/search?kind=domain&q=probe&after=${encodeURIComponent(encode({ rank: 0, norm: `a${loneLow}b`, id }))}`,
    );
    expect(surrogateCursor.status).toBe(400);

    // An invalid batch member fails the whole addition with nothing applied.
    const counts = async () =>
      asOwner(
        ownerId,
        "SELECT (SELECT count(*) FROM app.graph_domains WHERE owner_id = $1) AS domains, (SELECT count(*) FROM app.graph_concepts WHERE owner_id = $1) AS concepts",
        [ownerId],
      );
    const before = await counts();
    const batch = await post("/additions", {
      idempotencyKey: randomUUID(),
      domains: [{ ref: "d", name: "Nul Batch Domain" }],
      concepts: [
        { ref: "c", name: "Nul Batch Concept", definition: `a${NUL}b` },
      ],
    });
    expect(batch.status).toBe(400);
    const after = await counts();
    expect(after.rows).toEqual(before.rows);

    // Valid international Unicode and scientific notation is preserved.
    const valid = await post("/domains", {
      name: "Café " + String.fromCodePoint(0x1f600) + " Ⅷ",
    });
    expect(valid.status).toBe(200);
    const detail = await get(
      `/domains/${(valid.body["domain"] as JsonBody)["id"]}`,
    );
    expect(detail.status).toBe(200);
    expect((detail.body["domain"] as JsonBody)["name"]).toBe(
      "Café " + String.fromCodePoint(0x1f600) + " Ⅷ",
    );
  });
});
