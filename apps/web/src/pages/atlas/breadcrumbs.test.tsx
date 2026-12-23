// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GraphDomain, GraphMembershipResult } from "@lemma/contracts";
import type * as Api from "../../api";
import { purgeMemorySWR, writeMemorySWR } from "../../cache/queryCache";
import type { CanonicalRoute } from "../../router";
import { useBreadcrumbs } from "./breadcrumbs";

type MembershipQuery =
  | { kind: "domain_parent"; domainId: string; parentId: string }
  | { kind: "domain_concept"; domainId: string; conceptId: string }
  | { kind: "concept_skill"; conceptId: string; skillId: string };

(globalThis as Record<string, unknown>)["IS_REACT_ACT_ENVIRONMENT"] = true;

const apiState = vi.hoisted(() => ({
  membership: null as
    null | ((query: MembershipQuery) => Promise<GraphMembershipResult>),
}));

vi.mock("../../api", async (importOriginal) => {
  const actual = await importOriginal<typeof Api>();
  return {
    ...actual,
    graphApi: {
      ...actual.graphApi,
      membership: (query: MembershipQuery) => apiState.membership!(query),
    },
  };
});

vi.mock("../../auth", () => ({
  useAuth: () => ({
    sessionEpoch: 0,
    isCurrentSession: () => true,
    canMutateSession: () => true,
    revalidateLostSession: () => {},
    identityConfirmed: true,
    verifyingIdentity: false,
  }),
}));

const PARENT_ID = "10000000-0000-4000-8000-000000000001";
const DOMAIN_ID = "10000000-0000-4000-8000-000000000002";
let container: HTMLDivElement;
let root: Root;

function Probe({
  route,
  parent,
}: {
  route: CanonicalRoute;
  parent: GraphDomain;
}) {
  const breadcrumbs = useBreadcrumbs(route, parent);
  return (
    <output>
      {breadcrumbs.value?.trail.map(({ label }) => label).join(",")}
    </output>
  );
}

beforeEach(() => {
  purgeMemorySWR(0);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("Atlas cached breadcrumbs", () => {
  it("waits for a fresh positive membership probe before retaining route context", async () => {
    const routeHash = `#/atlas/domains/${DOMAIN_ID}?domain=${PARENT_ID}`;
    const route: CanonicalRoute = {
      section: "domains",
      id: DOMAIN_ID,
      context: { domain: PARENT_ID },
    };
    const parent = { id: PARENT_ID, name: "Parent" } as GraphDomain;
    let resolveMembership!: (value: GraphMembershipResult) => void;
    const membership = {
      promise: new Promise<GraphMembershipResult>((resolve) => {
        resolveMembership = resolve;
      }),
    };
    let calls = 0;
    apiState.membership = () => {
      calls += 1;
      return membership.promise;
    };
    window.location.hash = routeHash;
    writeMemorySWR(
      0,
      `atlas:breadcrumbs:${JSON.stringify({
        section: "domains",
        id: DOMAIN_ID,
        domain: PARENT_ID,
        concept: undefined,
        parent: PARENT_ID,
      })}`,
      { trail: [], context: {} },
    );

    await act(async () => {
      root.render(<Probe route={route} parent={parent} />);
      await Promise.resolve();
    });

    expect(calls).toBe(1);
    expect(window.location.hash).toBe(routeHash);

    await act(async () => {
      resolveMembership({ kind: "domain_parent", exists: true });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(window.location.hash).toBe(routeHash);
    expect(container.textContent).toContain("Parent");
  });
});
