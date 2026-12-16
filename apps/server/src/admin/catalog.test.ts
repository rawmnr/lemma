import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { Client, type Pool } from "pg";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createEnvelope } from "../crypto/envelope.js";
import type { ProviderFetch } from "../providers/secure-fetch.js";
import { adminCatalogApi } from "./catalog.js";
import { encryptedSecrets, providerConnections } from "../db/domain-schema.js";
import { createDb, createPool } from "../db/pool.js";
import { withPrincipal } from "../db/principal.js";
import type { AppDb } from "../db/pool.js";
import { defaultErrorHandler } from "../http/errors.js";
import type { AppEnv } from "../http/env.js";

/**
 * Dedicated admin-catalog tests on a throwaway real PostgreSQL database.
 * Gated: run only when TEST_DATABASE_URL (a superuser URL) is set. The fake
 * provider endpoint is a local SSE server on 127.0.0.1 — no real provider is
 * ever contacted and no real credential is ever used.
 */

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
) {
  const u = new URL(url.toString());
  u.pathname = `/${database}`;
  if (user !== undefined) u.username = encodeURIComponent(user);
  if (password !== undefined) u.password = encodeURIComponent(password);
  return u.toString();
}

interface FakeProvider {
  server: Server;
  baseUrl: string;
  requests: Array<{ authorization: string | undefined }>;
  answered: number;
  close(): Promise<void>;
}

async function startFakeProvider(): Promise<FakeProvider> {
  const fake: FakeProvider = {
    server: createServer(handler),
    baseUrl: "",
    requests: [],
    answered: 0,
    close() {
      return new Promise<void>((resolve) => this.server.close(() => resolve()));
    },
  };
  function handler(req: IncomingMessage, res: ServerResponse): void {
    fake.requests.push({ authorization: req.headers.authorization });
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method !== "POST" || url.pathname !== "/v1/chat/completions") {
      res.writeHead(404).end();
      return;
    }
    fake.answered += 1;
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (content: string, finishReason: string | null) =>
      `data: ${JSON.stringify({
        id: "chatcmpl-test",
        object: "chat.completion.chunk",
        created: 0,
        model: "lemma-fake-model",
        choices: [
          { index: 0, delta: { content }, finish_reason: finishReason },
        ],
      })}\n\n`;
    res.write(chunk("", null));
    res.write(chunk("ready", null));
    res.write(chunk("", "stop"));
    res.end("data: [DONE]\n\n");
  }
  await new Promise<void>((resolve) =>
    fake.server.listen(0, "127.0.0.1", resolve),
  );
  const address = fake.server.address() as AddressInfo;
  fake.baseUrl = `http://127.0.0.1:${address.port}`;
  return fake;
}

function adminApp(
  db: AppDb,
  envelope = createEnvelope(Buffer.alloc(32, 7), "test-key"),
  catalogFetch?: ProviderFetch,
) {
  const app = new Hono<AppEnv>();
  // Mirrors app.ts: ApiErrors map to their status codes, nothing leaks.
  app.onError(defaultErrorHandler);
  app.use("*", async (c, next) => {
    c.set("user", {
      id: "catalog-admin",
      name: "Catalog Admin",
      email: "admin@catalog.test",
      role: "admin",
      banned: false,
      createdAt: new Date("2026-01-01T00:00:00Z"),
    });
    await next();
  });
  app.route(
    "/",
    adminCatalogApi({
      db,
      envelope,
      defaultMaxOutputTokens: 2048,
      ...(catalogFetch ? { catalogFetch } : {}),
    }),
  );
  return app;
}

describe.skipIf(!superUrl)(
  "admin catalog — provider correctness on PostgreSQL",
  () => {
    const suffix = randomUUID().slice(0, 8);
    const dbName = `lemma_cat_${suffix}`;
    const roles = {
      migrator: `lemma_cat_migrator_${suffix}`,
      app: `lemma_cat_app_${suffix}`,
      pgboss: `lemma_cat_pgboss_${suffix}`,
    };
    const passwords = {
      migrator: randomBytes(16).toString("hex"),
      app: randomBytes(16).toString("hex"),
      pgboss: randomBytes(16).toString("hex"),
    };

    let superClient: Client;
    let db: AppDb;
    let appPool: Pool | null = null;

    const ADMIN: { id: string; role: "admin" } = {
      id: "catalog-admin",
      role: "admin",
    };

    const asAdmin = <T>(
      fn: (
        tx: Parameters<Parameters<AppDb["transaction"]>[0]>[0],
      ) => Promise<T>,
    ) => withPrincipal(db, ADMIN, fn);

    beforeAll(async () => {
      superClient = new Client({ connectionString: superUrl! });
      await superClient.connect();
      const parsed = new URL(superUrl!);

      await superClient.query(`CREATE DATABASE ${dbName}`);
      const migratorUrl = connString(
        parsed,
        dbName,
        roles.migrator,
        passwords.migrator,
      );
      const appUrl = connString(parsed, dbName, roles.app, passwords.app);
      await superClient.query(
        `CREATE ROLE ${roles.migrator} LOGIN PASSWORD '${passwords.migrator}'`,
      );
      await superClient.query(
        `CREATE ROLE ${roles.app} LOGIN PASSWORD '${passwords.app}'`,
      );
      await superClient.query(
        `CREATE ROLE ${roles.pgboss} LOGIN PASSWORD '${passwords.pgboss}'`,
      );
      await superClient.query(
        `GRANT CREATE ON DATABASE ${dbName} TO ${roles.migrator}`,
      );
      await superClient.query(
        `GRANT CONNECT ON DATABASE ${dbName} TO ${roles.migrator}`,
      );
      await superClient.query(
        `GRANT CONNECT ON DATABASE ${dbName} TO ${roles.app}`,
      );
      await superClient.query(
        `GRANT CONNECT ON DATABASE ${dbName} TO ${roles.pgboss}`,
      );
      await superClient.query(
        `GRANT CREATE ON DATABASE ${dbName} TO ${roles.pgboss}`,
      );
      const adminDb = new Client({
        connectionString: connString(parsed, dbName),
      });
      await adminDb.connect();
      await adminDb.query(
        `GRANT USAGE, CREATE ON SCHEMA public TO ${roles.migrator}`,
      );
      await adminDb.end();

      const substitute = (sql: string) =>
        sql
          .replaceAll("lemma_migrator", roles.migrator)
          .replaceAll("lemma_app", roles.app)
          .replaceAll("lemma_pgboss", roles.pgboss);
      const files = [
        "0001_platform.sql",
        "0002_auth.sql",
        "0003_account_lifecycle.sql",
        "0004_lifecycle.sql",
        "0005_provider_keyless.sql",
        "0006_reconcile_pending.sql",
        "0007_documents.sql",
        "0008_ask.sql",
      ];
      for (const file of files) {
        const migrator = new Client({ connectionString: migratorUrl });
        await migrator.connect();
        try {
          await migrator.query(
            substitute(readFileSync(join(MIGRATIONS_DIR, file), "utf8")),
          );
        } finally {
          await migrator.end();
        }
      }

      appPool = createPool(appUrl, "catalog-test");
      // DROP DATABASE ... FORCE in afterAll terminates our own pooled backends;
      // that expected teardown signal must not surface as an unhandled error.
      appPool.on("error", () => undefined);
      db = createDb(appPool);
      await appPool.query(`SELECT set_config('app.principal_id', '', true)`);
      await appPool.query(`SELECT set_config('app.principal_role', '', true)`);
    }, 90_000);

    afterAll(async () => {
      try {
        await appPool?.end();
      } catch {
        /* best effort */
      }
      try {
        await superClient.query(
          `DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`,
        );
        await superClient.query(`DROP ROLE IF EXISTS ${roles.migrator}`);
        await superClient.query(`DROP ROLE IF EXISTS ${roles.app}`);
        await superClient.query(`DROP ROLE IF EXISTS ${roles.pgboss}`);
      } catch {
        /* best effort */
      } finally {
        await superClient.end().catch(() => undefined);
      }
    }, 30_000);

    async function createCompatProvider(
      body: Record<string, unknown>,
    ): Promise<{ id: string; status: number }> {
      const response = await adminApp(db).request("/providers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: `compat-${randomUUID().slice(0, 8)}`,
          protocol: "openai_compatible",
          baseUrl: "http://127.0.0.1:1/v1",
          allowPrivateNetwork: true,
          ...body,
        }),
      });
      const parsed = (await response.json()) as { id: string };
      return { id: parsed.id, status: response.status };
    }

    async function addModel(
      providerId: string,
      capabilities: Record<string, boolean>,
      overrides: Record<string, unknown> = {},
    ) {
      const response = await adminApp(db).request("/models", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          providerId,
          modelId: `model-${randomUUID().slice(0, 8)}`,
          displayName: "Test model",
          capabilities: {
            text: false,
            image: false,
            tools: false,
            structured: false,
            ...capabilities,
          },
          enabled: true,
          ...overrides,
        }),
      });
      return (await response.json()) as { id: string };
    }

    it("creates an explicit keyless provider (no key permitted)", async () => {
      const { id, status } = await createCompatProvider({ keyless: true });
      expect(status).toBe(201);
      const list = await adminApp(db).request("/providers");
      const providers = (await list.json()) as Array<{
        id: string;
        keyless: boolean;
        hasApiKey: boolean;
      }>;
      const created = providers.find((p) => p.id === id);
      expect(created?.keyless).toBe(true);
      expect(created?.hasApiKey).toBe(false);
    });

    it("rejects a keyless provider that also carries an API key", async () => {
      const response = await adminApp(db).request("/providers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: `compat-${randomUUID().slice(0, 8)}`,
          protocol: "openai_compatible",
          baseUrl: "http://127.0.0.1:1/v1",
          keyless: true,
          apiKey: "sk-should-not-coexist",
        }),
      });
      expect(response.status).toBe(400);
    });

    it("probes a keyless provider with no outbound Authorization and ignores ambient keys", async () => {
      const fake = await startFakeProvider();
      const previous = process.env["OPENAI_API_KEY"];
      process.env["OPENAI_API_KEY"] = "sk-catalog-ambient-fake";
      try {
        const { id, status } = await createCompatProvider({
          keyless: true,
          baseUrl: `${fake.baseUrl}/v1`,
        });
        expect(status).toBe(201);
        await addModel(id, { text: true });

        const response = await adminApp(db).request(`/providers/${id}/test`, {
          method: "POST",
        });
        const result = (await response.json()) as {
          ok: boolean;
          errorCode: string | null;
        };
        expect(result.ok).toBe(true);
        expect(result.errorCode).toBeNull();
        expect(fake.answered).toBe(1);
        // No credential header reached the wire, despite the ambient env key.
        expect(fake.requests[0]?.authorization).toBeUndefined();
      } finally {
        if (previous === undefined) {
          delete process.env["OPENAI_API_KEY"];
        } else {
          process.env["OPENAI_API_KEY"] = previous;
        }
        await fake.close();
      }
    });

    it("loads the OpenRouter catalog through the admin endpoint without exposing credentials", async () => {
      const credential = "sk-catalog-never-return-this";
      const { id, status } = await createCompatProvider({
        name: `openrouter-${randomUUID().slice(0, 8)}`,
        baseUrl: "https://openrouter.ai/api/v1",
        allowPrivateNetwork: false,
        keyless: false,
        apiKey: credential,
      });
      expect(status).toBe(201);
      const fetchCatalog: ProviderFetch = async (_url, init) => {
        expect(new Headers(init?.headers).get("authorization")).toBe(
          `Bearer ${credential}`,
        );
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "qwen/qwen4-35b-a3b",
                name: "Qwen4",
                context_length: 262_144,
                architecture: {
                  input_modalities: ["text"],
                  output_modalities: ["text"],
                  tokenizer: "Qwen",
                  instruct_type: "chat",
                },
                supported_parameters: ["tools", "structured_outputs"],
                endpoints: ["/api/v1/chat/completions"],
                top_provider: { max_completion_tokens: 32_768 },
              },
            ],
            total_count: 1,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      };
      const response = await adminApp(
        db,
        createEnvelope(Buffer.alloc(32, 7), "test-key"),
        fetchCatalog,
      ).request(`/providers/${id}/model-catalog`);
      const body = await response.text();
      expect(response.status).toBe(200);
      expect(body).toContain("qwen/qwen4-35b-a3b");
      expect(body).not.toContain(credential);
    });

    it("returns a sanitized catalog rejection for invalid credentials", async () => {
      const credential = "sk-invalid-do-not-expose";
      const { id, status } = await createCompatProvider({
        name: `openrouter-${randomUUID().slice(0, 8)}`,
        baseUrl: "https://openrouter.ai/api/v1",
        allowPrivateNetwork: false,
        keyless: false,
        apiKey: credential,
      });
      expect(status).toBe(201);
      const fetchCatalog: ProviderFetch = async (_url, init) => {
        expect(new Headers(init?.headers).get("authorization")).toBe(
          `Bearer ${credential}`,
        );
        return new Response(
          JSON.stringify({ error: { message: credential } }),
          {
            status: 401,
            headers: { "content-type": "application/json" },
          },
        );
      };
      const response = await adminApp(
        db,
        createEnvelope(Buffer.alloc(32, 7), "test-key"),
        fetchCatalog,
      ).request(`/providers/${id}/model-catalog`);
      const body = await response.text();
      expect(response.status).toBe(502);
      expect(body).toContain("MODEL_CATALOG_UPSTREAM_REJECTED");
      expect(body).not.toContain(credential);
    });

    it("fails the probe with MISSING_CREDENTIAL when a non-keyless provider has no key", async () => {
      const { id } = await createCompatProvider({ keyless: false });
      await addModel(id, { text: true });
      const response = await adminApp(db).request(`/providers/${id}/test`, {
        method: "POST",
      });
      const result = (await response.json()) as {
        ok: boolean;
        errorCode: string;
      };
      expect(result.ok).toBe(false);
      expect(result.errorCode).toBe("MISSING_CREDENTIAL");
    });

    it("refuses to probe a compat provider that has no enabled model", async () => {
      const { id } = await createCompatProvider({ keyless: true });
      const response = await adminApp(db).request(`/providers/${id}/test`, {
        method: "POST",
      });
      const result = (await response.json()) as {
        ok: boolean;
        errorCode: string;
      };
      expect(result.ok).toBe(false);
      expect(result.errorCode).toBe("MODEL_REQUIRED");
    });

    it("clears a stored key via patch apiKey null", async () => {
      const { id, status } = await createCompatProvider({
        keyless: false,
        apiKey: "sk-keyed-for-now",
      });
      expect(status).toBe(201);
      const list = await adminApp(db).request("/providers");
      const providers = (await list.json()) as Array<{
        id: string;
        hasApiKey: boolean;
      }>;
      expect(providers.find((p) => p.id === id)?.hasApiKey).toBe(true);

      const cleared = await adminApp(db).request(`/providers/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ apiKey: null }),
      });
      const summary = (await cleared.json()) as {
        hasApiKey: boolean;
        keyless: boolean;
      };
      expect(summary.hasApiKey).toBe(false);
      expect(summary.keyless).toBe(false);
    });

    it("rejects a patch that combines keyless with a key", async () => {
      const { id } = await createCompatProvider({ keyless: false });
      const response = await adminApp(db).request(`/providers/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ keyless: true, apiKey: "sk-conflict" }),
      });
      expect(response.status).toBe(400);
    });

    it("validates enabled compatible routing and unavailable modalities", async () => {
      const { id: providerId } = await createCompatProvider({ keyless: true });

      const textModel = await addModel(providerId, { text: true });
      const ok = await adminApp(db).request(`/routes/general_reasoning`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ modelId: textModel.id }),
      });
      expect(ok.status).toBe(200);

      // A model without the text modality cannot fill a text role.
      const noText = await addModel(providerId, { text: false });
      const modality = await adminApp(db).request(`/routes/general_reasoning`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ modelId: noText.id }),
      });
      expect(modality.status).toBe(422);
      expect(((await modality.json()) as { error: string }).error).toBe(
        "MODEL_MODALITY_MISMATCH",
      );

      // Vision additionally requires the image modality.
      const textOnly = await addModel(providerId, { text: true, image: false });
      const vision = await adminApp(db).request(`/routes/vision`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ modelId: textOnly.id }),
      });
      expect(vision.status).toBe(422);
      expect(((await vision.json()) as { error: string }).error).toBe(
        "MODEL_MODALITY_MISMATCH",
      );

      // A disabled model cannot be routed to.
      const disabled = await addModel(
        providerId,
        { text: true },
        { enabled: false },
      );
      const disabledModel = await adminApp(db).request(
        `/routes/general_reasoning`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ modelId: disabled.id }),
        },
      );
      expect(disabledModel.status).toBe(422);
      expect(((await disabledModel.json()) as { error: string }).error).toBe(
        "MODEL_DISABLED",
      );

      // A stale route to a provider disabled after configuration is refused.
      await asAdmin(async (tx) =>
        tx
          .update(providerConnections)
          .set({ enabled: false })
          .where(eq(providerConnections.id, providerId)),
      );
      const stale = await adminApp(db).request(`/routes/general_reasoning`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ modelId: textModel.id }),
      });
      expect(stale.status).toBe(422);
      expect(((await stale.json()) as { error: string }).error).toBe(
        "PROVIDER_DISABLED",
      );
    });

    it("reports margin_tutoring as implemented and routes it via GET and PUT", async () => {
      const { id: providerId } = await createCompatProvider({ keyless: true });
      const textModel = await addModel(providerId, { text: true });

      const list = await adminApp(db).request("/routes");
      expect(list.status).toBe(200);
      const routes = (await list.json()) as Array<{
        role: string;
        implemented: boolean;
      }>;
      expect(
        routes.find((r) => r.role === "margin_tutoring")?.implemented,
      ).toBe(true);
      expect(
        routes.find((r) => r.role === "general_reasoning")?.implemented,
      ).toBe(true);
      // Unimplemented roles stay flagged so the admin UI keeps them disabled.
      expect(routes.find((r) => r.role === "vision")?.implemented).toBe(false);

      const put = await adminApp(db).request("/routes/margin_tutoring", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ modelId: textModel.id }),
      });
      expect(put.status).toBe(200);
      const saved = (await put.json()) as {
        role: string;
        implemented: boolean;
        modelId: string | null;
      };
      expect(saved.role).toBe("margin_tutoring");
      expect(saved.implemented).toBe(true);
      expect(saved.modelId).toBe(textModel.id);

      const reread = await adminApp(db).request("/routes");
      const after = (await reread.json()) as Array<{
        role: string;
        implemented: boolean;
        modelId: string | null;
      }>;
      expect(after.find((r) => r.role === "margin_tutoring")).toMatchObject({
        implemented: true,
        modelId: textModel.id,
      });
    });

    it("routes speech_to_text only to audio-capable models and reports it implemented", async () => {
      const { id: providerId } = await createCompatProvider({ keyless: true });

      // Backwards compatible: a client that does not send the audio flag
      // registers fine (it defaults to false) but is not STT-eligible.
      const textOnly = await addModel(providerId, { text: true });
      const rejected = await adminApp(db).request("/routes/speech_to_text", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ modelId: textOnly.id }),
      });
      expect(rejected.status).toBe(422);
      expect(((await rejected.json()) as { error: string }).error).toBe(
        "MODEL_MODALITY_MISMATCH",
      );

      const audioModel = await addModel(providerId, {
        text: true,
        audio: true,
      });
      const put = await adminApp(db).request("/routes/speech_to_text", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ modelId: audioModel.id }),
      });
      expect(put.status).toBe(200);
      expect(await put.json()).toMatchObject({
        role: "speech_to_text",
        implemented: true,
        modelId: audioModel.id,
      });

      const list = await adminApp(db).request("/routes");
      const routes = (await list.json()) as Array<{
        role: string;
        implemented: boolean;
        modelId: string | null;
      }>;
      expect(routes.find((r) => r.role === "speech_to_text")).toMatchObject({
        implemented: true,
        modelId: audioModel.id,
      });
    });

    it("persists keyless intent and clears secrets end to end", async () => {
      const { id } = await createCompatProvider({
        keyless: false,
        apiKey: "sk-a",
      });
      await adminApp(db).request(`/providers/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ keyless: true }),
      });
      const row = await asAdmin(async (tx) =>
        tx
          .select()
          .from(providerConnections)
          .where(eq(providerConnections.id, id))
          .limit(1),
      );
      expect(row[0]?.keyless).toBe(true);
      const secrets = await asAdmin(async (tx) =>
        tx
          .select()
          .from(encryptedSecrets)
          .where(eq(encryptedSecrets.providerConnectionId, id)),
      );
      expect(secrets.length).toBe(0);
    });

    it("requires an explicit enabled model for pi_native probes and propagates secret decryption failures", async () => {
      const created = await adminApp(db).request("/providers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: `pi-${randomUUID().slice(0, 8)}`,
          protocol: "pi_native",
          providerId: "openai",
          apiKey: "sk-test-only",
        }),
      });
      expect(created.status).toBe(201);
      const { id } = (await created.json()) as { id: string };

      const probeNoModel = await adminApp(db).request(`/providers/${id}/test`, {
        method: "POST",
      });
      expect(probeNoModel.status).toBe(200);
      expect(await probeNoModel.json()).toMatchObject({
        ok: false,
        errorCode: "MODEL_REQUIRED",
      });

      const wrongKeyEnvelope = createEnvelope(
        Buffer.alloc(32, 9),
        "rotated-key",
      );
      const rotated = await adminApp(db, wrongKeyEnvelope).request(
        `/providers/${id}/test`,
        { method: "POST" },
      );
      expect(rotated.status).toBe(500);
      expect((await rotated.json()) as { error: string }).toMatchObject({
        error: "SECRET_KEY_ROTATED",
      });
    });
  },
);
