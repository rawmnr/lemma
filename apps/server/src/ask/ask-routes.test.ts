import { describe, expect, it, vi } from "vitest";
import { askApi } from "./ask.js";
import type { AppContext } from "../app.js";
import type { Auth } from "../auth/auth.js";

function appFor(session: unknown) {
  const context = {
    auth: {
      api: { getSession: vi.fn().mockResolvedValue(session) },
    } as unknown as Auth,
    config: { trustedOrigins: [] },
    db: {},
    pool: {},
    boss: null,
    envelope: null,
    repo: {},
  } as unknown as AppContext;
  return askApi(context);
}

describe("Ask marker route", () => {
  it("requires an authenticated user", async () => {
    const app = appFor(null);
    const response = await app.request("/marked-blocks");
    expect(response.status).toBe(401);
  });

  it("validates both immutable anchor ids before querying", async () => {
    const app = appFor({
      user: {
        id: "learner-1",
        name: "Learner",
        email: "learner@example.test",
        role: "user",
        banned: false,
        createdAt: new Date(),
      },
    });
    const response = await app.request(
      "/marked-blocks?documentId=invalid&revisionId=invalid",
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "VALIDATION_ERROR" });
  });
});
