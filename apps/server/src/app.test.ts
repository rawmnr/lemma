import { describe, expect, it } from "vitest";
import { createApp, type AppContext } from "./app.js";
import { adminHealthApi } from "./admin/health.js";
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
    db: { execute: async () => ({ rows: [] }) } as never,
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

  it.each([
    [null, 200],
    ["interactive", 503],
    ["background", 503],
    ["interactive-dlq", 503],
    ["background-dlq", 503],
  ])("checks readiness with unavailable queue %s", async (missing, status) => {
    const boss = {
      getQueue: async (name: string) =>
        name === missing
          ? null
          : { deadLetter: name.endsWith("-dlq") ? null : `${name}-dlq` },
    };
    const response = await createApp(
      stubContext({ boss: boss as never }),
    ).request("/api/health/ready");
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({
      status: status === 200 ? "ok" : "not_ready",
    });
  });

  it.each(["diagnostic", "diagnostic-dlq"])(
    "does not require inactive legacy queue %s",
    async (missing) => {
      const boss = {
        getQueue: async (name: string) =>
          name === missing
            ? null
            : { deadLetter: name.endsWith("-dlq") ? null : `${name}-dlq` },
      };
      const response = await createApp(
        stubContext({ boss: boss as never }),
      ).request("/api/health/ready");
      expect(response.status).toBe(200);
    },
  );

  it.each(["diagnostic", "diagnostic-dlq"])(
    "requires legacy queue %s while legacy jobs are live",
    async (missing) => {
      const boss = {
        getQueue: async (name: string) =>
          name === missing
            ? null
            : { deadLetter: name.endsWith("-dlq") ? null : `${name}-dlq` },
      };
      const ctx = stubContext({ boss: boss as never });
      ctx.db = { execute: async () => ({ rows: [{ id: 1 }] }) } as never;
      const response = await createApp(ctx).request("/api/health/ready");
      expect(response.status).toBe(503);
    },
  );

  it("reports the SQL job backlog instead of cached queue statistics", async () => {
    let query = 0;
    const app = adminHealthApi({
      pool: { query: async () => ({ rows: [] }) } as never,
      db: {
        execute: async () => ({
          rows: query++ === 0 ? [{ count: 4 }] : [{ id: 1 }],
        }),
      } as never,
      boss: {
        getQueue: async (name: string) => ({
          deadLetter: name.endsWith("-dlq") ? null : `${name}-dlq`,
          queuedCount: 0,
          activeCount: 0,
        }),
      } as never,
      envelope: null,
    });
    const response = await app.request("/");
    expect((await response.json()).queueBacklog).toBe(4);
  });

  it("rejects unauthenticated tenant endpoints", async () => {
    const app = createApp(stubContext());
    expect((await app.request("/api/me")).status).toBe(401);
    expect((await app.request("/api/runs")).status).toBe(401);
    expect((await app.request("/api/ask")).status).toBe(401);
    expect((await app.request("/api/ask/interactions")).status).toBe(401);
    expect((await app.request("/api/ask/conversations")).status).toBe(401);
    expect(
      (
        await app.request(
          "/api/ask/conversations/00000000-0000-0000-0000-000000000000",
        )
      ).status,
    ).toBe(401);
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
    ).toBe(403);
    expect((await app.request("/api/admin/health")).status).toBe(401);
    expect((await app.request("/api/admin/providers")).status).toBe(401);
    expect((await app.request("/api/stt/status")).status).toBe(401);
    expect(
      (
        await app.request("/api/stt/transcribe", {
          method: "POST",
          body: "audio",
          headers: { "content-type": "audio/webm" },
        })
      ).status,
    ).toBe(403);
  });

  it("allows only ordinary Better Auth HTTP operations", async () => {
    let handlerCalls = 0;
    const auth = {
      handler: async () => {
        handlerCalls += 1;
        return new Response(JSON.stringify({ user: null }), { status: 200 });
      },
      api: { getSession: async () => null },
    } as unknown as Auth;
    const app = createApp(stubContext({ auth }));
    const response = await app.request("/api/auth/get-session");
    expect(response.status).toBe(200);
    expect(
      (
        await app.request("/api/auth/sign-in/email", {
          method: "POST",
          headers: { "content-type": "application/json" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request("/api/auth/sign-in/email", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "https://attacker.example",
          },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request("/api/auth/sign-in/email", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "http://localhost:3000",
          },
        })
      ).status,
    ).toBe(200);
    expect(await response.json()).toEqual({ user: null });
    for (const path of [
      "/api/auth/admin/impersonate-user",
      "/api/auth/admin/remove-user",
      "/api/auth/admin/set-user-password",
      "/api/auth/admin/revoke-user-sessions",
      "/api/auth/sign-up/email",
      "/api/auth/request-password-reset",
    ]) {
      expect((await app.request(path, { method: "POST" })).status).toBe(404);
    }
    expect(handlerCalls).toBe(2);
  });

  it("returns 500 INTERNAL_ERROR when session resolution fails instead of masking as 401", async () => {
    const auth = {
      handler: async () => new Response(null, { status: 404 }),
      api: {
        getSession: async () => {
          throw new Error("database connection lost");
        },
      },
    } as unknown as Auth;
    const response = await createApp(stubContext({ auth })).request("/api/me");
    expect(response.status).toBe(500);
    expect((await response.json()).error).toBe("INTERNAL_ERROR");
  });

  it("returns 500 INTERNAL_ERROR when a resolved session user lacks createdAt", async () => {
    const auth = {
      handler: async () => new Response(null, { status: 404 }),
      api: {
        getSession: async () => ({
          user: {
            id: "u-1",
            name: "Learner",
            email: "learner@lemma.test",
            role: "learner",
            banned: false,
          },
        }),
      },
    } as unknown as Auth;
    const response = await createApp(stubContext({ auth })).request("/api/me");
    expect(response.status).toBe(500);
    expect((await response.json()).error).toBe("INTERNAL_ERROR");
  });
});
