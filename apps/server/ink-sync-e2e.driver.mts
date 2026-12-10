/**
 * P1.2-D1 v2 integrated recovery driver (qualification tooling, not shipped:
 * lives outside src/ so tsc never builds it into dist).
 *
 * Run from apps/server with tsx, against a disposable PostgreSQL
 * (TEST_DATABASE_URL). Two invocations share a state file in --out:
 *
 *   npx tsx ink-sync-e2e.driver.mts upload --out <dir>
 *     - creates a throwaway database + roles, applies the REAL migrations,
 *     provisions a disposable learner + a second learner (real Better Auth,
 *     real sign-in over HTTP), seeds one immutable document revision with two
 *       semantic blocks;
 *     - POSTs the device-produced frozen op batch (<dir>/batch.json) exactly
 *       as the WebView transport would (session cookie + origin), simulates a
 *       LOST response, re-POSTs the identical batch and proves the server
 *       replays the recorded outcome without applying twice (row count and
 *       seq unchanged);
 *     - pages GET /api/ink/annotations completely into <dir>/listing.json;
 *     - proves the second learner cannot read or write the page (RLS).
 *
 *   npx tsx ink-sync-e2e.driver.mts verify-delete --out <dir>
 *     - POSTs the device-produced delete batch (<dir>/delete-batch.json),
 *       then proves the page listing shows final tombstones (deleted=true,
 *       payload=null) and that re-POSTing the same put is refused
 *       (no resurrection).
 *
 * The device legs (capture/restore) are the on-device InkSyncIntegratedTest
 * phases run over adb between these two invocations.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";

const HERE = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(HERE, "migrations");

function arg(name: string): string {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0 || !process.argv[i + 1]) throw new Error(`missing --${name}`);
  return process.argv[i + 1];
}
const MODE = process.argv[2];
const OUT = arg("out");
const STATE_PATH = join(OUT, "driver-state.json");
const superUrl = process.env["TEST_DATABASE_URL"];
if (!superUrl) throw new Error("TEST_DATABASE_URL is required");

const { createApp } = await import("./src/app.js");
const { loadConfig } = await import("./src/config.js");
const { createAuth } = await import("./src/auth/auth.js");
const { provisionAccount } = await import("./src/auth/provisioning.js");
const { createDb, createPool } = await import("./src/db/pool.js");

interface State {
  dbName: string;
  roles: Record<string, string>;
  passwords: Record<string, string>;
  appUrl: string;
  learner: { id: string; email: string; password: string };
  other: { id: string; email: string; password: string };
  page: { documentId: string; revisionId: string; layoutId: string; pageId: string };
}

function connString(url: string, database: string, user?: string, password?: string): string {
  const u = new URL(url);
  u.pathname = `/${database}`;
  if (user !== undefined) u.username = encodeURIComponent(user);
  if (password !== undefined) u.password = encodeURIComponent(password);
  return u.toString();
}

async function setup(): Promise<State> {
  const dbName = `lemma_e2e_${randomBytes(6).toString("hex")}`;
  const roles = {
    migrator: `e2e_migrator_${randomBytes(4).toString("hex")}`,
    app: `e2e_app_${randomBytes(4).toString("hex")}`,
    pgboss: `e2e_pgboss_${randomBytes(4).toString("hex")}`,
  };
  const passwords = {
    migrator: randomBytes(16).toString("hex"),
    app: randomBytes(16).toString("hex"),
    pgboss: randomBytes(16).toString("hex"),
  };
  const superClient = new Client({ connectionString: superUrl });
  await superClient.connect();
  const parsed = new URL(superUrl);
  await superClient.query(`CREATE DATABASE ${dbName}`);
  for (const [key, role] of Object.entries(roles)) {
    await superClient.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[key as keyof typeof passwords]}'`);
  }
  await superClient.query(`GRANT CREATE ON DATABASE ${dbName} TO ${roles.migrator}`);
  await superClient.query(`GRANT CREATE ON DATABASE ${dbName} TO ${roles.pgboss}`);
  await superClient.query(`GRANT CONNECT ON DATABASE ${dbName} TO ${roles.migrator}, ${roles.app}, ${roles.pgboss}`);
  // The public-schema ACL is database-local (PG 15+ has no PUBLIC CREATE).
  const adminDb = new Client({ connectionString: connString(superUrl, dbName) });
  await adminDb.connect();
  await adminDb.query(`GRANT USAGE, CREATE ON SCHEMA public TO ${roles.migrator}`);
  await adminDb.query(`GRANT USAGE ON SCHEMA public TO ${roles.app}`);
  await adminDb.end();
  await superClient.end();

  const migratorUrl = connString(superUrl, dbName, roles.migrator, passwords.migrator);
  const appUrl = connString(superUrl, dbName, roles.app, passwords.app);
  const substitute = (sql: string) =>
    sql.replaceAll("lemma_migrator", roles.migrator).replaceAll("lemma_app", roles.app).replaceAll("lemma_pgboss", roles.pgboss);
  const { readdirSync } = await import("node:fs");
  for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql") && f !== "provision.sql").sort()) {
    const client = new Client({ connectionString: migratorUrl });
    await client.connect();
    try {
      await client.query(substitute(readFileSync(join(MIGRATIONS_DIR, file), "utf8")));
    } finally {
      await client.end();
    }
  }

  const authPool = createPool(appUrl, "lemma-e2e-auth");
  const config = loadConfig({
    DATABASE_URL: appUrl,
    BETTER_AUTH_SECRET: "e2e-only-secret-with-sufficient-length-0123456789",
    BETTER_AUTH_URL: "https://lemma-e2e.example",
  });
  const auth = createAuth(createDb(authPool), config);
  const learner = { id: "", email: `learner-${randomUUID().slice(0, 8)}@e2e.test`, password: "e2e-learner-password-1" };
  const other = { id: "", email: `other-${randomUUID().slice(0, 8)}@e2e.test`, password: "e2e-other-password-1" };
  learner.id = await provisionAccount(createDb(authPool), { name: "Learner", email: learner.email, password: learner.password, role: "learner" });
  other.id = await provisionAccount(createDb(authPool), { name: "Other", email: other.email, password: other.password, role: "learner" });

  const app = createApp({ config, db: createDb(authPool), pool: authPool, auth, boss: null, envelope: null, repo: { db: createDb(authPool), boss: null } as never });

  // Seed the immutable document revision with two semantic blocks, through the
  // app role with the owner principal (as the app itself does).
  const page = JSON.parse(await readFile(join(OUT, "page.json"), "utf8")) as State["page"];
  const appClient = new Client({ connectionString: appUrl });
  await appClient.connect();
  const asOwner = async (text: string, values: unknown[] = []) => {
    await appClient.query("BEGIN");
    await appClient.query(`SELECT set_config('app.principal_id', $1, true)`, [learner.id]);
    await appClient.query(`SELECT set_config('app.principal_role', 'learner', true)`);
    try {
      return await appClient.query(text, values);
    } finally {
      await appClient.query("COMMIT").catch(() => undefined);
    }
  };
  await asOwner(
    `INSERT INTO app.agent_runs (id, owner_id, run_type, idempotency_key, request) VALUES ($1, $2, 'diagnostic', $3, $4)`,
    [page.documentId, learner.id, randomUUID(), JSON.stringify({ idempotencyKey: randomUUID() })],
  );
  await asOwner(`INSERT INTO app.documents (id, owner_id) VALUES ($1, $2)`, [page.documentId, learner.id]);
  await asOwner(
    `INSERT INTO app.document_revisions (id, document_id, owner_id, ast) VALUES ($1, $2, $3, $4)`,
    [page.revisionId, page.documentId, learner.id, JSON.stringify({
      version: 1,
      title: "E2E scattering",
      summary: "integrated sync scenario",
      blocks: [
        { type: "paragraph", id: "blk-alpha", text: "alpha block" },
        { type: "paragraph", id: "blk-beta", text: "beta block" },
      ],
    })],
  );
  await appClient.end();

  const state: State = { dbName, roles, passwords, appUrl, learner, other, page };
  writeFileSync(STATE_PATH, JSON.stringify(state));
  return { state, app };
}

async function loadState(): Promise<{ state: State; app: ReturnType<typeof createApp>; pool: ReturnType<typeof createPool> }> {
  const state = JSON.parse(readFileSync(STATE_PATH, "utf8")) as State;
  const authPool = createPool(state.appUrl, "lemma-e2e-auth");
  authPool.on("error", () => undefined); // cleanup drops the DB under us; ignore
  const config = loadConfig({
    DATABASE_URL: state.appUrl,
    BETTER_AUTH_SECRET: "e2e-only-secret-with-sufficient-length-0123456789",
    BETTER_AUTH_URL: "https://lemma-e2e.example",
  });
  const auth = createAuth(createDb(authPool), config);
  const app = createApp({ config, db: createDb(authPool), pool: authPool, auth, boss: null, envelope: null, repo: { db: createDb(authPool), boss: null } as never });
  return { state, app, pool: authPool };
}

async function signIn(app: ReturnType<typeof createApp>, email: string, password: string): Promise<string> {
  const response = await app.request("/api/auth/sign-in/email", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://lemma-e2e.example" },
    body: JSON.stringify({ email, password }),
  });
  if (response.status !== 200) throw new Error(`sign-in failed: ${response.status} ${await response.text()}`);
  const setCookie = response.headers.get("set-cookie") ?? "";
  const cookie = setCookie.split(";")[0] ?? "";
  if (!cookie.includes("=")) throw new Error("no session cookie");
  return cookie;
}

async function postOps(app: ReturnType<typeof createApp>, cookie: string, ops: unknown[]) {
  return app.request("/api/ink/operations", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://lemma-e2e.example", cookie },
    body: JSON.stringify({ ops }),
  });
}

async function listAll(app: ReturnType<typeof createApp>, cookie: string, page: State["page"]) {
  const all: unknown[] = [];
  let after: string | null = null;
  for (let guard = 0; guard < 50; guard += 1) {
    const params = new URLSearchParams({
      documentId: page.documentId, revisionId: page.revisionId,
      layoutId: page.layoutId, pageId: page.pageId, limit: "5",
      ...(after ? { after } : {}),
    });
    const response = await app.request(`/api/ink/annotations?${params}`, {
      headers: { origin: "https://lemma-e2e.example", cookie },
    });
    if (response.status !== 200) throw new Error(`list failed: ${response.status} ${await response.text()}`);
    const body = (await response.json()) as { annotations: unknown[]; nextAfter: string | null };
    all.push(...body.annotations);
    after = body.nextAfter;
    if (after === null) return all;
  }
  throw new Error("pagination did not terminate");
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(`ASSERTION FAILED: ${message}`);
}

async function upload() {
  const { state, app } = await setup();
  const cookie = await signIn(app, state.learner.email, state.learner.password);
  const batch = JSON.parse(await readFile(join(OUT, "batch.json"), "utf8")) as { ops: unknown[] };
  assert(Array.isArray(batch.ops) && batch.ops.length >= 2, "batch carries the frozen ops");

  // First submission: the response will be "lost" (we just drop it).
  const first = await postOps(app, cookie, batch.ops);
  if (first.status !== 200) throw new Error(`first submit ${first.status} ${await first.text()}`);
  const firstBody = (await first.json()) as { acks: { opId: string; outcome: string; seq: number; replayed: boolean }[] };
  assert(firstBody.acks.every((a) => a.outcome === "applied" && !a.replayed), "first submission applies every op");

  // Retry with identical bytes: recorded outcome replayed, applied exactly once.
  const second = await postOps(app, cookie, batch.ops);
  assert(second.status === 200, "replayed submit is 200");
  const secondBody = (await second.json()) as typeof firstBody;
  assert(secondBody.acks.every((a) => a.replayed), "every ack is marked replayed");
  assert(
    JSON.stringify(secondBody.acks.map((a) => [a.opId, a.outcome, a.seq])) ===
      JSON.stringify(firstBody.acks.map((a) => [a.opId, a.outcome, a.seq])),
    "replayed acks equal the original outcome and seq",
  );
  const appClient = new Client({ connectionString: state.appUrl });
  await appClient.connect();
  await appClient.query("BEGIN");
  await appClient.query(`SELECT set_config('app.principal_id', $1, true)`, [state.learner.id]);
  const count = await appClient.query(
    "SELECT count(*), max(seq) FROM app.ink_annotations WHERE document_id=$1 AND owner_id=$2",
    [state.page.documentId, state.learner.id],
  );
  const opCount = await appClient.query("SELECT count(*) FROM app.ink_operations");
  await appClient.query("COMMIT").catch(() => undefined);
  await appClient.end();
  assert(Number(opCount.rows[0]!.count) === firstBody.acks.length, "one operation-log row per submitted op (no double apply)");
  assert(Number(count.rows[0]!.count) === firstBody.acks.length, "server applied each annotation exactly once");

  // Complete paginated listing for the fresh client.
  const listing = await listAll(app, cookie, state.page);
  writeFileSync(join(OUT, "listing.json"), JSON.stringify(listing));
  assert(listing.length >= 2, "listing contains both annotations");

  // Second learner: cannot read (RLS) and cannot write (unknown revision).
  const otherCookie = await signIn(app, state.other.email, state.other.password);
  const otherList = await listAll(app, otherCookie, state.page);
  assert(otherList.length === 0, "other learner sees no annotations (RLS isolation)");
  const foreignPost = await postOps(app, otherCookie, batch.ops);
  const foreignBody = (await foreignPost.json()) as typeof firstBody;
  assert(foreignBody.acks.every((a) => a.outcome === "rejected"), "other learner's ops are rejected");

  console.log("UPLOAD PHASE OK: applied-once replay proven, listing written, isolation proven.");
  console.log(`state: ${STATE_PATH}`);
}

async function verifyDelete() {
  const { state, app, pool } = await loadState();
  const cookie = await signIn(app, state.learner.email, state.learner.password);
  const batch = JSON.parse(await readFile(join(OUT, "delete-batch.json"), "utf8")) as { ops: unknown[] };
  const response = await postOps(app, cookie, batch.ops);
  if (response.status !== 200) throw new Error(`delete submit ${response.status} ${await response.text()}`);
  const body = (await response.json()) as { acks: { outcome: string; replayed: boolean }[] };
  assert(body.acks.every((a) => a.outcome === "applied"), "deletes applied");

  const listing = (await listAll(app, cookie, state.page)) as { deleted: boolean; payload: unknown }[];
  assert(listing.length >= 2, "tombstones remain listed");
  assert(listing.every((a) => a.deleted && a.payload === null), "final tombstones: deleted=true, payload=null");

  // No resurrection: replaying the original batch returns the recorded outcome
  // without re-applying (rows stay tombstoned)...
  const original = JSON.parse(await readFile(join(OUT, "batch.json"), "utf8")) as { ops: { opId: string; kind: string; annotationId: string; baseSeq: number; payload: unknown }[] };
  const replay = await postOps(app, cookie, original.ops);
  const replayBody = (await replay.json()) as { acks: { outcome: string; replayed: boolean }[] };
  assert(replayBody.acks.every((a) => a.replayed), "original batch replays as recorded");
  const afterReplay = (await listAll(app, cookie, state.page)) as { deleted: boolean; payload: unknown }[];
  assert(afterReplay.every((a) => a.deleted && a.payload === null), "replayed puts do not resurrect tombstones");
  // ...and a NEW put with a fresh opId against the tombstone's seq is refused.
  const listingWithSeq = (await listAll(app, cookie, state.page)) as { id: string; seq: number; deleted: boolean }[];
  const freshOps = original.ops.map((op) => ({
    ...op,
    opId: randomUUID(),
    baseSeq: listingWithSeq.find((a) => a.id === op.annotationId)?.seq ?? 0,
  }));
  const resurrect = await postOps(app, cookie, freshOps);
  const resurrectBody = (await resurrect.json()) as { acks: { outcome: string }[] };
  assert(resurrectBody.acks.every((a) => a.outcome === "rejected"), "fresh puts on tombstoned ids are rejected (no resurrection)");

  console.log("VERIFY-DELETE PHASE OK: tombstones final, no resurrection.");
  // Cleanup the disposable database (after all assertions passed).
  await pool.end().catch(() => undefined);
  const superClient = new Client({ connectionString: superUrl });
  await superClient.connect();
  await superClient.query(`DROP DATABASE IF EXISTS ${state.dbName} WITH (FORCE)`).catch(() => undefined);
  for (const role of Object.values(state.roles)) await superClient.query(`DROP ROLE IF EXISTS ${role}`).catch(() => undefined);
  await superClient.end().catch(() => undefined);
  console.log("Disposable database dropped.");
}

if (MODE === "upload") await upload();
else if (MODE === "verify-delete") await verifyDelete();
else throw new Error("usage: tsx ink-sync-e2e.driver.mts upload|verify-delete --out <dir>");
