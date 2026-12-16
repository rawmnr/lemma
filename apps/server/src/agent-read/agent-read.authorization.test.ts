import { expect, it, vi } from "vitest";
import { createAgentReadHandlers } from "./agent-read.js";

const graphMocks = vi.hoisted(() => ({ listDomains: vi.fn() }));

vi.mock("../graph/graph-service.js", () => ({
  getConcept: vi.fn(),
  getDomain: vi.fn(),
  getGraphNeighborPage: vi.fn(),
  getSkill: vi.fn(),
  listDomains: graphMocks.listDomains,
  searchGraph: vi.fn(),
}));

function context(
  databaseRole: string,
  banned = false,
  principalRole = "learner",
) {
  let statement = 0;
  const db = {
    transaction: async (run: (tx: never) => Promise<unknown>) =>
      run({
        execute: async () => {
          statement += 1;
          return statement === 4
            ? { rows: [{ role: databaseRole, banned }] }
            : { rows: [] };
        },
      } as never),
  };
  return {
    principal: { id: "synthetic-learner", role: principalRole },
    db,
    graph: { db: {} },
    mastery: { db: {} },
    memory: { db: {} },
    documents: { db: {} },
    ask: { db: {} },
  } as never;
}

async function listDomains(
  databaseRole: string,
  banned = false,
  principalRole = "learner",
) {
  graphMocks.listDomains.mockResolvedValue({ domains: [], nextAfter: null });
  return createAgentReadHandlers(
    context(databaseRole, banned, principalRole),
  ).listDomains({});
}

it("authorizes provisioned learner rows and legacy Better Auth user rows", async () => {
  await expect(listDomains("learner")).resolves.toMatchObject({ ok: true });
  await expect(listDomains("user")).resolves.toMatchObject({ ok: true });
});

it("still rejects administrator principals and disabled accounts", async () => {
  await expect(listDomains("admin", false, "admin")).resolves.toMatchObject({
    ok: false,
    error: { code: "UNAUTHORIZED_PRINCIPAL" },
  });
  await expect(listDomains("learner", true)).resolves.toMatchObject({
    ok: false,
    error: { code: "UNAUTHORIZED_PRINCIPAL" },
  });
});
