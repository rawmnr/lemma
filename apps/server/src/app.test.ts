import { describe, expect, it } from "vitest";
import { createApp, type AppContext } from "./app.js";
import { loadConfig } from "./config.js";
import type { Auth } from "./auth/auth.js";

function stubContext(overrides: Partial<AppContext> = {}): AppContext {
  const config = loadConfig({
    DATABASE_URL:
      "postgres://lemma_app:not-used@127.0.0.1:54329/lemma_app_test",
    BETTER_AUTH_SECRET: "0123456789abcdef0123456789abcdef0123456789abcdef",
  });
  const auth = {
    handler: async () =>
      new Response(JSON.stringify({ error: "not-found" }), { status: 404 }),
    api: { getSession: async () => null },
  } as unknown as Auth;
  return {
    config,
    db: undefined as never,
    pool: { query: async () => ({ rows: [] }) } as never,
    auth,
    boss: null,
    envelope: null,
    repo: { db: undefined as never, boss: null },
    ...overrides,
  };
}

describe("server surface", () => {
  it("serves the unauthenticated liveness endpoint", async () => {
    const response = await createApp(stubContext()).request("/api/health/live");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
  });
  it("does not report ready until the database-backed job queue is available", async () => {
    const app = createApp(stubContext());
    const response = await app.request("/api/health/ready");
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: "not_ready" });
  });

  it("reports readiness when database and diagnostic queue are available", async () => {
    const boss = { getQueue: async () => ({ queuedCount: 0, activeCount: 0 }) };
    const response = await createApp(
      stubContext({ boss: boss as never }),
    ).request("/api/health/ready");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
  });

  it("rejects unauthenticated tenant endpoints", async () => {
    const app = createApp(stubContext());
    expect((await app.request("/api/me")).status).toBe(401);
    expect((await app.request("/api/runs")).status).toBe(401);
    expect(
      (
        await app.request("/api/runs", {
          method: "POST",
          body: JSON.stringify({
            idempotencyKey: "de305d54-75b4-431b-adb2-eb6b9e546014",
          }),
          headers: { "content-type": "application/json" },
        })
      ).status,
    ).toBe(401);
    expect((await app.request("/api/admin/health")).status).toBe(401);
    expect((await app.request("/api/admin/providers")).status).toBe(401);
  });

  it("proxies Better Auth routes to the auth handler", async () => {
    const auth = {
      handler: async () =>
        new Response(JSON.stringify({ user: null }), { status: 200 }),
      api: { getSession: async () => null },
    } as unknown as Auth;
    const response = await createApp(stubContext({ auth })).request(
      "/api/auth/get-session",
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ user: null });
  });
});
