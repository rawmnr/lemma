import { afterEach, describe, expect, it, vi } from "vitest";
import {
  beginOpenRouterLogin,
  completeOpenRouterLogin,
} from "./openrouter-login.js";

afterEach(() => vi.unstubAllGlobals());

describe("Pi OpenRouter OAuth login", () => {
  it("uses Pi's OAuth interaction and returns the exchanged key only to the caller", async () => {
    const tokenRequests: Array<{ url: string; body: Record<string, unknown> }> =
      [];
    vi.stubGlobal(
      "fetch",
      async (input: RequestInfo | URL, init?: RequestInit) => {
        tokenRequests.push({
          url: String(input),
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        return new Response(JSON.stringify({ key: "sk-openrouter-test" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    );

    const started = await beginOpenRouterLogin("admin-test", "provider-test");
    const authUrl = new URL(started.authorizationUrl);
    expect(authUrl.origin).toBe("https://openrouter.ai");
    expect(authUrl.pathname).toBe("/auth");
    expect(authUrl.searchParams.has("code_challenge")).toBe(true);
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");

    const key = await completeOpenRouterLogin({
      loginId: started.loginId,
      adminId: "admin-test",
      providerId: "provider-test",
      authorizationCode: "authorization-code-test",
    });

    expect(key).toBe("sk-openrouter-test");
    expect(tokenRequests).toHaveLength(1);
    expect(tokenRequests[0]?.url).toBe(
      "https://openrouter.ai/api/v1/auth/keys",
    );
    expect(tokenRequests[0]?.body).toMatchObject({
      code: "authorization-code-test",
      code_challenge_method: "S256",
    });
  });

  it("does not let another administrator complete a login session", async () => {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(JSON.stringify({ key: "sk-openrouter-test" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    const started = await beginOpenRouterLogin("admin-owner", "provider-test");

    await expect(
      completeOpenRouterLogin({
        loginId: started.loginId,
        adminId: "admin-other",
        providerId: "provider-test",
        authorizationCode: "authorization-code-test",
      }),
    ).rejects.toThrow("expired or unavailable");

    await completeOpenRouterLogin({
      loginId: started.loginId,
      adminId: "admin-owner",
      providerId: "provider-test",
      authorizationCode: "authorization-code-test",
    });
  });
});
