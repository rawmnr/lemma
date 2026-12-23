import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import type { Pool } from "pg";
import { createApp, type AppContext } from "../app.js";
import { loadConfig } from "../config.js";
import type { Auth } from "../auth/auth.js";
import { createDb, createPool } from "../db/pool.js";
import { createEnvelope, type Envelope } from "../crypto/envelope.js";
import { providerSecretContext } from "../providers/secrets.js";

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
 * Deterministic fake Whisper-compatible provider. Captures the raw multipart
 * body and headers, then answers per its mode: "ok" returns a fixed
 * transcription, "fail" returns HTTP 500, "hang" never responds (drives the
 * execution-timeout path).
 */
function startFakeSttProvider(mode: {
  current: "ok" | "fail" | "hang";
}): Promise<{
  url: string;
  requests: () => {
    authorization: string | null;
    contentType: string | null;
    body: Buffer;
  }[];
  close: () => Promise<void>;
}> {
  const requests: {
    authorization: string | null;
    contentType: string | null;
    body: Buffer;
  }[] = [];
  let resolveClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    requests.push({
      authorization: req.headers.authorization ?? null,
      contentType: req.headers["content-type"] ?? null,
      body: Buffer.concat(chunks),
    });
    if (mode.current === "hang") {
      // Never respond; destroy the socket when the client gives up so no
      // half-open connection lingers past the test.
      req.on("close", () => res.destroy());
      return;
    }
    if (mode.current === "fail") {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "boom" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ text: "Why is the sky blue?" }));
  });
  server.on("close", resolveClosed);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        requests: () => requests,
        close: () => {
          server.close();
          return closed;
        },
      });
    });
  });
}

// Minimal valid WebM-magic payload (EBML header only) for uploads.
const WEBM_AUDIO = new Uint8Array([
  0x1a, 0x45, 0xdf, 0xa3, 0x81, 0x00, 1, 2, 3,
]);

describe.skipIf(!superUrl)(
  "P1.3-A speech-to-text endpoint on PostgreSQL",
  () => {
    const suffix = randomUUID().slice(0, 8);
    const dbName = `lemma_p1stt_${suffix}`;
    const roles = {
      migrator: `lemma_p1stt_migrator_${suffix}`,
      app: `lemma_p1stt_app_${suffix}`,
      pgboss: `lemma_p1stt_pgboss_${suffix}`,
    };
    const passwords = {
      migrator: randomBytes(16).toString("hex"),
      app: randomBytes(16).toString("hex"),
      pgboss: randomBytes(16).toString("hex"),
    };

    let superClient: Client;
    let appClient: Client;
    let appPool: Pool;
    let envelope: Envelope;
    let fake: Awaited<ReturnType<typeof startFakeSttProvider>>;
    const fakeMode = { current: "ok" as "ok" | "fail" | "hang" };

    const ownerId = `learner-${randomUUID().slice(0, 8)}`;
    const otherOwnerId = `learner-${randomUUID().slice(0, 8)}`;
    const documentId = randomUUID();
    const revisionId = randomUUID();
    const blockId = randomUUID();
    let appUrl: string;
    let sttApp: ReturnType<typeof createApp>;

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
    const asAdmin = (text: string, values: unknown[] = []) =>
      asApp(
        text,
        { "app.principal_id": "system", "app.principal_role": "admin" },
        values,
      );
    const asOwner = (text: string, values: unknown[] = []) =>
      asApp(
        text,
        { "app.principal_id": ownerId, "app.principal_role": "learner" },
        values,
      );

    const createUser = (id: string) =>
      appClient.query(
        `INSERT INTO public."user" (id, name, email, email_verified, role, banned, created_at, updated_at)
       VALUES ($1, 'Learner', $2, true, 'user', false, now(), now())`,
        [id, `${id}@lemma.test`],
      );

    function stubAuth(userId: string | null, banned = false): Auth {
      return {
        handler: async () =>
          new Response(JSON.stringify({ error: "not-found" }), { status: 404 }),
        api: {
          getSession: async () =>
            userId === null
              ? null
              : {
                  user: {
                    id: userId,
                    name: "Learner",
                    email: `${userId}@lemma.test`,
                    role: "learner",
                    banned,
                    createdAt: new Date(),
                  },
                },
        },
      } as unknown as Auth;
    }

    function buildApp(
      userId: string | null,
      env: Record<string, string> = {},
      banned = false,
    ): ReturnType<typeof createApp> {
      const config = loadConfig({
        DATABASE_URL: appUrl,
        BETTER_AUTH_SECRET: "0123456789abcdef0123456789abcdef0123456789abcdef",
        ...env,
      });
      const ctx: AppContext = {
        config,
        db: createDb(appPool),
        pool: appPool,
        auth: stubAuth(userId, banned),
        boss: null,
        envelope,
        repo: { db: createDb(appPool), boss: null as never },
      };
      return createApp(ctx);
    }

    const transcribeUrl = () =>
      `/api/stt/transcribe?documentId=${documentId}&revisionId=${revisionId}&blockId=${blockId}`;

    const postAudio = (
      app: ReturnType<typeof createApp>,
      overrides: {
        url?: string;
        body?: Uint8Array;
        contentType?: string;
        contentLength?: string;
        origin?: string;
      } = {},
    ) =>
      app.request(overrides.url ?? transcribeUrl(), {
        method: "POST",
        headers: {
          "content-type": overrides.contentType ?? "audio/webm",
          origin: overrides.origin ?? "http://localhost:3000",
          ...(overrides.contentLength
            ? { "content-length": overrides.contentLength }
            : {}),
        },
        body: (overrides.body ?? WEBM_AUDIO) as BodyInit,
      });

    beforeAll(async () => {
      superClient = new Client({ connectionString: superUrl });
      await superClient.connect();
      const parsed = new URL(superUrl!);
      await superClient.query(`CREATE DATABASE ${dbName}`);
      const migratorUrl = connString(
        parsed,
        dbName,
        roles.migrator,
        passwords.migrator,
      );
      appUrl = connString(parsed, dbName, roles.app, passwords.app);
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
        "0008_ask.sql",
        "0009_tutor_conversations.sql",
        "0020_onboarding.sql",
        "0022_tutor_conversation_retention.sql",
      ]) {
        await apply(file);
      }

      appClient = new Client({ connectionString: appUrl });
      await appClient.connect();
      appPool = createPool(appUrl, "lemma-test-stt-app");
      envelope = createEnvelope(Buffer.alloc(32).fill(9), "test-key");
      fake = await startFakeSttProvider(fakeMode);

      await createUser(ownerId);
      await createUser(otherOwnerId);

      // One published document with one paragraph block, owned by ownerId.
      // The document id IS the generation run id (composite FK).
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

      // Provider + encrypted key + model + speech_to_text route.
      const providerId = randomUUID();
      await asAdmin(
        `INSERT INTO app.provider_connections
         (id, name, protocol, base_url, allow_private_network, keyless, timeout_ms, enabled)
       VALUES ($1, 'CI fake STT', 'openai_compatible', $2, true, false, 2000, true)`,
        [providerId, `${fake.url}/v1`],
      );
      await asAdmin(
        `INSERT INTO app.encrypted_secrets (provider_connection_id, kind, key_identifier, payload)
       VALUES ($1, 'api_key', $2, $3)`,
        [
          providerId,
          envelope.keyId,
          envelope.seal("test-stt-key", providerSecretContext(providerId)),
        ],
      );
      const modelId = randomUUID();
      await asAdmin(
        `INSERT INTO app.models (id, provider_connection_id, model_id, display_name, capabilities, enabled)
       VALUES ($1, $2, 'whisper-fake', 'Fake Whisper', $3, true)`,
        [
          modelId,
          providerId,
          JSON.stringify({
            text: true,
            image: false,
            tools: false,
            structured: false,
            audio: true,
          }),
        ],
      );
      await asAdmin(
        `INSERT INTO app.role_routes (role, model_id, updated_by)
       VALUES ('speech_to_text', $1, 'test')`,
        [modelId],
      );

      sttApp = buildApp(ownerId);
    });

    afterAll(async () => {
      await fake.close();
      await appPool.end();
      await appClient.end();
      await superClient.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await superClient.end();
    });

    it("reports configured status for the speech_to_text route", async () => {
      const response = await sttApp.request("/api/stt/status", {
        headers: { origin: "http://localhost:3000" },
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        implemented: true,
        configured: true,
        providerName: "CI fake STT",
        modelName: "Fake Whisper",
      });
    });

    it("rejects unauthenticated requests", async () => {
      const anon = buildApp(null);
      expect((await anon.request("/api/stt/status")).status).toBe(401);
      expect((await postAudio(anon)).status).toBe(401);
    });

    it("transcribes a valid recording through the routed provider", async () => {
      fakeMode.current = "ok";
      const response = await postAudio(sttApp);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { text: string; model: string };
      expect(body.text).toBe("Why is the sky blue?");
      expect(body.model).toBe("whisper-fake");
      const seen = fake.requests().at(-1)!;
      expect(seen.authorization).toBe("Bearer test-stt-key");
      expect(seen.contentType).toMatch(/^multipart\/form-data; boundary=/);
      expect(seen.body.toString("latin1")).toContain("whisper-fake");
      expect(seen.body.toString("latin1")).toContain("recording.webm");
    });

    it("rejects malformed anchor query parameters", async () => {
      const response = await postAudio(sttApp, {
        url: "/api/stt/transcribe?documentId=not-a-uuid&revisionId=x&blockId=y",
      });
      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: string }).error).toBe(
        "VALIDATION_ERROR",
      );
    });

    it("rejects an unsupported content type and mismatched magic bytes", async () => {
      const badType = await postAudio(sttApp, { contentType: "video/mp4" });
      expect(badType.status).toBe(400);
      expect(((await badType.json()) as { error: string }).error).toBe(
        "UNSUPPORTED_AUDIO_FORMAT",
      );
      const mismatch = await postAudio(sttApp, {
        contentType: "audio/webm",
        body: new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4]),
      });
      expect(mismatch.status).toBe(400);
      expect(((await mismatch.json()) as { error: string }).error).toBe(
        "AUDIO_CONTENT_MISMATCH",
      );
    });

    it("rejects oversized uploads before reading the body", async () => {
      const response = await postAudio(sttApp, {
        contentLength: String(999_999_999),
      });
      expect(response.status).toBe(413);
      expect(((await response.json()) as { error: string }).error).toBe(
        "AUDIO_TOO_LARGE",
      );
    });

    it("rejects anchors the caller does not own", async () => {
      const stranger = buildApp(otherOwnerId);
      const response = await postAudio(stranger);
      expect(response.status).toBe(404);
      expect(((await response.json()) as { error: string }).error).toBe(
        "DOCUMENT_NOT_FOUND",
      );
    });

    it("returns 503 when no speech_to_text route is configured", async () => {
      await asAdmin(
        `DELETE FROM app.role_routes WHERE role = 'speech_to_text'`,
      );
      try {
        const status = await sttApp.request("/api/stt/status", {
          headers: { origin: "http://localhost:3000" },
        });
        expect(await status.json()).toMatchObject({ configured: false });
        const response = await postAudio(sttApp);
        expect(response.status).toBe(503);
        expect(((await response.json()) as { error: string }).error).toBe(
          "STT_NOT_CONFIGURED",
        );
      } finally {
        await asAdmin(
          `INSERT INTO app.role_routes (role, model_id, updated_by)
         SELECT 'speech_to_text', model_id, 'test' FROM app.role_routes WHERE false`,
        );
        // Restore the route.
        const modelRows = (await asAdmin(
          `SELECT id FROM app.models WHERE model_id = 'whisper-fake'`,
        )) as { id: string }[];
        await asAdmin(
          `INSERT INTO app.role_routes (role, model_id, updated_by) VALUES ('speech_to_text', $1, 'test')`,
          [modelRows[0]!.id],
        );
      }
    });

    it("maps provider failure to 502", async () => {
      fakeMode.current = "fail";
      try {
        const response = await postAudio(sttApp);
        expect(response.status).toBe(502);
        expect(((await response.json()) as { error: string }).error).toBe(
          "PROVIDER_ERROR",
        );
      } finally {
        fakeMode.current = "ok";
      }
    });

    it("times out a hanging provider with 504", async () => {
      fakeMode.current = "hang";
      try {
        const response = await postAudio(sttApp);
        expect(response.status).toBe(504);
        expect(((await response.json()) as { error: string }).error).toBe(
          "TRANSCRIPTION_TIMEOUT",
        );
      } finally {
        fakeMode.current = "ok";
      }
    }, 20_000);

    it("rejects an oversized upload whose Content-Length lies (streamed cap is authoritative)", async () => {
      const smallCapApp = buildApp(ownerId, {
        LEMMA_STT_MAX_AUDIO_BYTES: "1024",
      });
      // Declared length is under the cap, but the actual streamed body is
      // 5000 bytes: the incremental byte-bounded read must trip, not the
      // header pre-check.
      const response = await smallCapApp.request(transcribeUrl(), {
        method: "POST",
        headers: {
          "content-type": "audio/webm",
          "content-length": "5",
          origin: "http://localhost:3000",
        },
        body: new Uint8Array(5_000).fill(7) as BodyInit,
      });
      expect(response.status).toBe(413);
      expect(((await response.json()) as { error: string }).error).toBe(
        "AUDIO_TOO_LARGE",
      );
    });

    it("rejects a disabled account before reading any audio", async () => {
      const bannedApp = buildApp(ownerId, {}, true);
      const response = await postAudio(bannedApp);
      expect(response.status).toBe(403);
      expect(((await response.json()) as { error: string }).error).toBe(
        "ACCOUNT_DISABLED",
      );
      // The provider was never called.
      const before = fake.requests().length;
      await postAudio(bannedApp);
      expect(fake.requests().length).toBe(before);
    });

    it("reports unconfigured status when the routed provider has no credential", async () => {
      const providerRows = (await asAdmin(
        `SELECT id FROM app.provider_connections WHERE name = 'CI fake STT'`,
      )) as { id: string }[];
      const providerId = providerRows[0]!.id;
      await asAdmin(
        `DELETE FROM app.encrypted_secrets WHERE provider_connection_id = $1`,
        [providerId],
      );
      try {
        const status = await sttApp.request("/api/stt/status", {
          headers: { origin: "http://localhost:3000" },
        });
        expect(await status.json()).toMatchObject({
          configured: false,
          providerName: "CI fake STT",
        });
        const response = await postAudio(sttApp);
        expect(response.status).toBe(503);
        expect(((await response.json()) as { error: string }).error).toBe(
          "STT_MISSING_CREDENTIAL",
        );
      } finally {
        await asAdmin(
          `INSERT INTO app.encrypted_secrets (provider_connection_id, kind, key_identifier, payload)
         VALUES ($1, 'api_key', $2, $3)`,
          [
            providerId,
            envelope.keyId,
            envelope.seal("test-stt-key", providerSecretContext(providerId)),
          ],
        );
      }
    });

    it("bounds concurrent admissions per owner and releases slots after settlement", async () => {
      // Fresh app instance: fresh in-memory admission counters.
      const concurrentApp = buildApp(ownerId);
      fakeMode.current = "hang";
      try {
        // Per-owner in-flight cap is 2: two hanging requests are admitted,
        // the third is rejected with 429 before any provider call.
        const hanging = [postAudio(concurrentApp), postAudio(concurrentApp)];
        const third = await postAudio(concurrentApp);
        expect(third.status).toBe(429);
        expect(((await third.json()) as { error: string }).error).toBe(
          "STT_TOO_MANY_INFLIGHT",
        );
        const results = await Promise.all(hanging);
        // Both were admitted and settled (as timeouts), proving the cap is on
        // in-flight work, not on total requests.
        expect(results.every((r) => r.status === 504)).toBe(true);
      } finally {
        fakeMode.current = "ok";
      }
      // Slots were released on the timeout path: a fresh request succeeds.
      const after = await postAudio(concurrentApp);
      expect(after.status).toBe(200);
      expect(((await after.json()) as { text: string }).text).toBe(
        "Why is the sky blue?",
      );
    }, 30_000);
  },
);
