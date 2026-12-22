// @vitest-environment jsdom
/**
 * P2.0-F2b R10–R12 and PR #50 R6 integrated Atlas regressions (real AtlasPage, Details,
 * breadcrumbs, data hooks, UI controls, and router in jsdom):
 *
 *  - R10: coordinated Refresh page revalidates contextual memberships and
 *    parent labels (both domain parent and concept/skill contexts, in either
 *    response order), drops removed memberships via replace-only normalization
 *    without advancing canonical visit or doing unbounded reads, and preserves
 *    context/crumbs with an explicit retry on transient verification failure;
 *  - R11: rapid/concurrent Refresh page activations coalesce without
 *    overlapping full read generations, expose pending status via
 *    aria-disabled/aria-busy, wait for initial Concept mastery batches, and
 *    preserve independent collection retries;
 *  - R12: skill search results display both depth metadata and concise
 *    criterion without extra reads.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act, useState, type ReactNode } from "react";
import type {
  GraphConcept,
  GraphDomain,
  GraphDomainDetail,
  GraphNeighborKind,
  GraphNeighborPage,
  GraphSearchCandidate,
  GraphSearchKind,
  GraphSkill,
  MasteryObservation,
  MasteryProjection,
} from "@lemma/contracts";

(globalThis as Record<string, unknown>)["IS_REACT_ACT_ENVIRONMENT"] = true;
Element.prototype.scrollIntoView = () => undefined;
window.scrollTo = () => undefined;

const DOMAIN_PARENT = "10000000-0000-4000-8000-000000000001";
const DOMAIN_CHILD = "10000000-0000-4000-8000-000000000002";
const CONCEPT_ID = "20000000-0000-4000-8000-000000000001";
const SKILL_ID = "30000000-0000-4000-8000-000000000001";
const STAMP = "2026-12-10T10:00:00.000Z";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeDomain(
  id: string,
  name: string,
  parentId: string | null = null,
): GraphDomain {
  return {
    id,
    name,
    description: `${name} description.`,
    parentId,
    lifecycle: "active",
    createdAt: STAMP,
    updatedAt: STAMP,
  };
}

function makeConcept(id: string, name: string): GraphConcept {
  return {
    id,
    name,
    definition: `${name} definition.`,
    aliases: [],
    lifecycle: "active",
    createdAt: STAMP,
    updatedAt: STAMP,
  };
}

function makeSkill(
  id: string,
  capability: string,
  criterion: string,
  depth: GraphSkill["depth"],
): GraphSkill {
  return {
    id,
    capability,
    criterion,
    depth,
    lifecycle: "active",
    createdAt: STAMP,
    updatedAt: STAMP,
  };
}

function makeProjection(skillId: string): MasteryProjection {
  return {
    skillId,
    state: "unknown",
    provenance: null,
    revision: 0,
    supportingObservationId: null,
    lastDemonstratedAt: null,
    updatedAt: null,
  };
}

type MembershipQuery =
  | { kind: "domain_parent"; domainId: string; parentId: string }
  | { kind: "domain_concept"; domainId: string; conceptId: string }
  | { kind: "concept_skill"; conceptId: string; skillId: string };

const mockState = vi.hoisted(() => ({
  calls: [] as string[],
  listDomains: null as
    | null
    | (() => Promise<{
        domains: GraphDomain[];
        nextAfter: string | null;
      }>),
  getDomain: null as null | ((id: string) => Promise<GraphDomainDetail>),
  getConcept: null as null | ((id: string) => Promise<unknown>),
  getSkill: null as null | ((id: string) => Promise<unknown>),
  search: null as
    | null
    | ((
        kind: GraphSearchKind,
        q: string,
      ) => Promise<{
        candidates: GraphSearchCandidate[];
        nextAfter: string | null;
      }>),
  neighbors: null as
    | null
    | ((
        kind: GraphNeighborKind,
        id: string,
        after: string | null,
      ) => Promise<GraphNeighborPage>),
  membership: null as
    null | ((q: MembershipQuery) => Promise<{ kind: string; exists: boolean }>),
  masteryGet: null as null | ((id: string) => Promise<MasteryProjection>),
  masteryBatch: null as
    | null
    | ((ids: readonly string[]) => Promise<{
        entries: { mastery: MasteryProjection }[];
      }>),
  observations: null as
    | null
    | ((id: string) => Promise<{
        observations: MasteryObservation[];
        nextAfter: string | null;
      }>),
  verifyingIdentity: false,
  identityConfirmed: true,
  verificationResult: null as null | { kind: string },
  notifyAuth: null as null | (() => void),
}));

vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api")>();
  return {
    ...actual,
    runsApi: { ...actual.runsApi, list: async () => [] },
    graphApi: {
      listDomains: () => {
        mockState.calls.push("listDomains");
        return mockState.listDomains!();
      },
      getDomain: (id: string) => {
        mockState.calls.push(`getDomain:${id}`);
        return mockState.getDomain!(id);
      },
      getConcept: (id: string) => {
        mockState.calls.push(`getConcept:${id}`);
        return mockState.getConcept!(id);
      },
      getSkill: (id: string) => {
        mockState.calls.push(`getSkill:${id}`);
        return mockState.getSkill!(id);
      },
      search: (kind: GraphSearchKind, q: string) => {
        mockState.calls.push(`search:${kind}:${q}`);
        return mockState.search!(kind, q);
      },
      neighbors: (
        kind: GraphNeighborKind,
        id: string,
        page: { after: string | null },
      ) => {
        mockState.calls.push(`neighbors:${kind}:${id}`);
        return mockState.neighbors!(kind, id, page.after);
      },
      membership: (q: MembershipQuery) => {
        mockState.calls.push(`membership:${q.kind}`);
        return mockState.membership!(q);
      },
    },
    masteryApi: {
      get: (id: string) => {
        mockState.calls.push(`masteryGet:${id}`);
        return mockState.masteryGet!(id);
      },
      batch: (ids: readonly string[]) => {
        mockState.calls.push(`masteryBatch:${ids.join(",")}`);
        return mockState.masteryBatch!(ids);
      },
      observations: (id: string) => {
        mockState.calls.push(`observations:${id}`);
        return mockState.observations!(id);
      },
      correct: async () => {
        throw new Error("Unexpected write");
      },
    },
  };
});

vi.mock("./auth", () => ({
  useAuth: () => ({
    me: {
      id: "owner-1",
      name: "Owner",
      email: "owner@example.com",
      role: "learner",
    },
    sessionEpoch: 1,
    isCurrentSession: () => true,
    canMutateSession: () => mockState.identityConfirmed,
    revalidateLostSession: () => {
      mockState.identityConfirmed = false;
      mockState.verifyingIdentity = true;
      mockState.notifyAuth?.();
    },
    verifySession: async () => {
      const result = mockState.verificationResult ?? { kind: "confirmed" };
      mockState.identityConfirmed = result.kind === "confirmed";
      return result;
    },
    verifyingIdentity: mockState.verifyingIdentity,
    identityConfirmed: mockState.identityConfirmed,
  }),
}));

import { ApiError } from "./api";
import { purgeMemorySWR } from "./cache/queryCache";
import { AtlasPage } from "./pages/AtlasPage";
import { AtlasCorrectionSession } from "./pages/atlas/correctionSession";
import { getRouteVisit, replaceRoute } from "./router";

let container: HTMLDivElement;
let root: Root;

function AuthRerenderHarness({ children }: { children: () => ReactNode }) {
  const [, rerender] = useState(0);
  mockState.notifyAuth = () => rerender((value) => value + 1);
  return children();
}

beforeEach(() => {
  purgeMemorySWR(1);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  mockState.calls = [];
  mockState.verifyingIdentity = false;
  mockState.identityConfirmed = true;
  mockState.verificationResult = null;
  mockState.notifyAuth = null;
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "visible",
  });
  const parentName = "Parent Domain";
  const conceptName = "Target Concept";
  const childDomain = makeDomain(DOMAIN_CHILD, "Child Domain", DOMAIN_PARENT);
  mockState.listDomains = async () => ({
    domains: [makeDomain(DOMAIN_PARENT, parentName)],
    nextAfter: null,
  });
  mockState.getDomain = async (id: string) => ({
    domain: makeDomain(
      id,
      id === DOMAIN_PARENT ? parentName : "Child Domain",
      id === DOMAIN_CHILD ? DOMAIN_PARENT : null,
    ),
    parent: id === DOMAIN_CHILD ? makeDomain(DOMAIN_PARENT, parentName) : null,
    children: id === DOMAIN_PARENT ? [childDomain] : [],
    childrenTruncated: false,
    concepts: [],
    conceptsTruncated: false,
  });
  mockState.getConcept = async (id: string) => ({
    concept: makeConcept(id, conceptName),
    domains: [],
    domainsTruncated: false,
    skills: [],
    skillsTruncated: false,
    associations: [],
    associationsTruncated: false,
  });
  mockState.getSkill = async (id: string) => ({
    skill: makeSkill(
      id,
      "Explain refraction",
      "Distinguish light path from object shape.",
      "foundational",
    ),
    concepts: [],
    conceptsTruncated: false,
    prerequisites: [],
    prerequisitesTruncated: false,
    dependents: [],
    dependentsTruncated: false,
  });
  mockState.search = async () => ({ candidates: [], nextAfter: null });
  mockState.neighbors = async (kind: GraphNeighborKind) =>
    ({ kind, items: [], nextAfter: null }) as GraphNeighborPage;
  mockState.membership = async (q: MembershipQuery) => ({
    kind: q.kind,
    exists: true,
  });
  mockState.masteryGet = async (id: string) => makeProjection(id);
  mockState.masteryBatch = async (ids: readonly string[]) => ({
    entries: ids.map((id) => ({ mastery: makeProjection(id) })),
  });
  mockState.observations = async () => ({ observations: [], nextAfter: null });
  void parentName;
  void conceptName;
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  act(() => {
    replaceRoute("/");
  });
});

async function mountAt(hash: string) {
  await act(async () => {
    window.location.hash = hash;
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    root.render(
      <AuthRerenderHarness>
        {() => (
          <AtlasCorrectionSession>
            <AtlasPage />
          </AtlasCorrectionSession>
        )}
      </AuthRerenderHarness>,
    );
  });
  await act(async () => {});
}

function refreshButton(): HTMLButtonElement {
  return Array.from(container.querySelectorAll("button")).find(
    (b) => b.textContent === "Refresh page",
  )!;
}

function breadcrumbTexts(): string[] {
  return Array.from(
    container.querySelectorAll('nav[aria-label="Breadcrumb"] li'),
  ).map((li) => li.textContent ?? "");
}

describe("P2.0-F2b R10–R12 Atlas navigation and refresh", () => {
  it("R10: Refresh page strips removed contextual memberships via replace-only normalization without extra reads", async () => {
    let hasDomainConcept = true;
    let hasConceptSkill = true;
    mockState.membership = async (q) => {
      if (q.kind === "domain_concept")
        return { kind: q.kind, exists: hasDomainConcept };
      if (q.kind === "concept_skill")
        return { kind: q.kind, exists: hasConceptSkill };
      return { kind: q.kind, exists: true };
    };

    await mountAt(
      `#/atlas/skills/${SKILL_ID}?concept=${CONCEPT_ID}&domain=${DOMAIN_PARENT}`,
    );
    expect(breadcrumbTexts()).toEqual([
      "Atlas",
      "Parent Domain",
      "Target Concept",
      "Skill",
    ]);

    const visitBefore = getRouteVisit();
    const historyBefore = window.history.length;
    hasDomainConcept = false;
    mockState.calls = [];

    await act(async () => {
      refreshButton().click();
    });
    await act(async () => {});

    expect(window.location.hash).toBe(
      `#/atlas/skills/${SKILL_ID}?concept=${CONCEPT_ID}`,
    );
    expect(window.history.length).toBe(historyBefore);
    expect(getRouteVisit()).toBe(visitBefore);
    expect(breadcrumbTexts()).toEqual(["Atlas", "Target Concept", "Skill"]);
    // Removed domain_concept skips getDomain during refresh and never triggers
    // an extra getSkill from URL normalization.
    expect(
      mockState.calls.filter((c) => c === `getDomain:${DOMAIN_PARENT}`),
    ).toHaveLength(0);
    expect(
      mockState.calls.filter((c) => c === `getSkill:${SKILL_ID}`),
    ).toHaveLength(1);

    hasConceptSkill = false;
    mockState.calls = [];
    await act(async () => {
      refreshButton().click();
    });
    await act(async () => {});

    expect(window.location.hash).toBe(`#/atlas/skills/${SKILL_ID}`);
    expect(window.history.length).toBe(historyBefore);
    expect(getRouteVisit()).toBe(visitBefore);
    expect(breadcrumbTexts()).toEqual(["Atlas", "Skill"]);
    // When concept_skill is gone, domain_concept and label lookups are skipped.
    expect(mockState.calls.filter((c) => c.startsWith("membership:"))).toEqual([
      "membership:concept_skill",
    ]);
    expect(
      mockState.calls.filter((c) => c.startsWith("getConcept:")),
    ).toHaveLength(0);
    expect(
      mockState.calls.filter((c) => c.startsWith("getDomain:")),
    ).toHaveLength(0);
  });

  it("R10: Refresh page updates renamed domain parent regardless of response order", async () => {
    let parentName = "Initial Parent";
    let parentPresent = true;
    const baseGetDomain = mockState.getDomain!;
    mockState.getDomain = async (id: string) => {
      if (id === DOMAIN_CHILD) {
        return {
          domain: makeDomain(
            DOMAIN_CHILD,
            "Child Domain",
            parentPresent ? DOMAIN_PARENT : null,
          ),
          parent: parentPresent ? makeDomain(DOMAIN_PARENT, parentName) : null,
          children: [],
          childrenTruncated: false,
          concepts: [],
          conceptsTruncated: false,
        };
      }
      return baseGetDomain(id);
    };
    mockState.membership = async (q) => ({
      kind: q.kind,
      exists: q.kind === "domain_parent" ? parentPresent : true,
    });

    await mountAt(`#/atlas/domains/${DOMAIN_CHILD}?domain=${DOMAIN_PARENT}`);
    expect(breadcrumbTexts()).toEqual([
      "Atlas",
      "Initial Parent",
      "Child Domain",
    ]);

    // Case 1: membership resolves BEFORE getDomain returns the renamed parent.
    parentName = "Renamed Parent One";
    const domainGate = deferred<GraphDomainDetail>();
    const edgeGate = deferred<{ kind: string; exists: boolean }>();
    const prevGetDomain = mockState.getDomain;
    mockState.getDomain = (id) =>
      id === DOMAIN_CHILD ? domainGate.promise : prevGetDomain(id);
    mockState.membership = () => edgeGate.promise;

    await act(async () => {
      refreshButton().click();
    });
    await act(async () => {
      edgeGate.resolve({ kind: "domain_parent", exists: true });
    });
    await act(async () => {
      domainGate.resolve({
        domain: makeDomain(DOMAIN_CHILD, "Child Domain", DOMAIN_PARENT),
        parent: makeDomain(DOMAIN_PARENT, parentName),
        children: [],
        childrenTruncated: false,
        concepts: [],
        conceptsTruncated: false,
      });
    });
    expect(breadcrumbTexts()).toEqual([
      "Atlas",
      "Renamed Parent One",
      "Child Domain",
    ]);

    // Case 2: getDomain resolves BEFORE membership resolves.
    parentName = "Renamed Parent Two";
    const domainGate2 = deferred<GraphDomainDetail>();
    const edgeGate2 = deferred<{ kind: string; exists: boolean }>();
    mockState.getDomain = (id) =>
      id === DOMAIN_CHILD ? domainGate2.promise : prevGetDomain(id);
    mockState.membership = () => edgeGate2.promise;

    await act(async () => {
      refreshButton().click();
    });
    await act(async () => {
      domainGate2.resolve({
        domain: makeDomain(DOMAIN_CHILD, "Child Domain", DOMAIN_PARENT),
        parent: makeDomain(DOMAIN_PARENT, parentName),
        children: [],
        childrenTruncated: false,
        concepts: [],
        conceptsTruncated: false,
      });
    });
    await act(async () => {
      edgeGate2.resolve({ kind: "domain_parent", exists: true });
    });
    expect(breadcrumbTexts()).toEqual([
      "Atlas",
      "Renamed Parent Two",
      "Child Domain",
    ]);

    // Case 3: domain_parent membership removed -> URL drops ?domain= in place.
    parentPresent = false;
    mockState.getDomain = prevGetDomain;
    mockState.membership = async (q) => ({ kind: q.kind, exists: false });
    const historyBefore = window.history.length;
    await act(async () => {
      refreshButton().click();
    });
    await act(async () => {});
    expect(window.location.hash).toBe(`#/atlas/domains/${DOMAIN_CHILD}`);
    expect(window.history.length).toBe(historyBefore);
    expect(breadcrumbTexts()).toEqual(["Atlas", "Child Domain"]);
  });

  it("R10: transient verification failure keeps context and retries breadcrumbs only", async () => {
    let failProbe = false;
    let domainLabel = "Initial Domain";
    mockState.getDomain = async (id: string) => ({
      domain: makeDomain(id, domainLabel),
      parent: null,
      children: [],
      childrenTruncated: false,
      concepts: [],
      conceptsTruncated: false,
    });
    mockState.membership = async (q) => {
      if (failProbe) throw new ApiError(503, "Unavailable", "UNAVAILABLE");
      return { kind: q.kind, exists: true };
    };

    await mountAt(`#/atlas/concepts/${CONCEPT_ID}?domain=${DOMAIN_PARENT}`);
    expect(breadcrumbTexts()).toEqual([
      "Atlas",
      "Initial Domain",
      "Target Concept",
    ]);

    failProbe = true;
    await act(async () => {
      refreshButton().click();
    });
    await act(async () => {});

    expect(window.location.hash).toBe(
      `#/atlas/concepts/${CONCEPT_ID}?domain=${DOMAIN_PARENT}`,
    );
    expect(breadcrumbTexts()).toEqual([
      "Atlas",
      "Initial Domain",
      "Target Concept",
    ]);
    expect(container.textContent).toContain(
      "Could not load breadcrumb context. Showing the last loaded data (stale).",
    );

    failProbe = false;
    domainLabel = "Revalidated Domain";
    mockState.calls = [];
    const retryBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "Retry breadcrumb context",
    )!;
    await act(async () => {
      retryBtn.click();
    });
    await act(async () => {});

    expect(breadcrumbTexts()).toEqual([
      "Atlas",
      "Revalidated Domain",
      "Target Concept",
    ]);
    expect(container.textContent).not.toContain("Retry breadcrumb context");
    expect(mockState.calls).toEqual([
      "membership:domain_concept",
      `getDomain:${DOMAIN_PARENT}`,
    ]);
  });

  it("R11: coalesces rapid Refresh page activations with held responses while preserving independent retries", async () => {
    await mountAt(`#/atlas/skills/${SKILL_ID}`);
    expect(refreshButton().getAttribute("aria-disabled")).toBe("false");

    const skillGate = deferred<unknown>();
    const prereqGate = deferred<GraphNeighborPage>();
    const depGate = deferred<GraphNeighborPage>();
    let failPrereqs = true;
    mockState.getSkill = () => skillGate.promise;
    mockState.neighbors = (kind) => {
      if (kind === "skill_prerequisites") {
        if (failPrereqs)
          return Promise.reject(
            new ApiError(503, "Unavailable", "UNAVAILABLE"),
          );
        return prereqGate.promise;
      }
      if (kind === "skill_dependents") return depGate.promise;
      return Promise.resolve({
        kind,
        items: [],
        nextAfter: null,
      } as GraphNeighborPage);
    };

    mockState.calls = [];
    // Rapid synchronous double-click plus extra clicks while held.
    await act(async () => {
      refreshButton().click();
      refreshButton().click();
    });
    expect(refreshButton().getAttribute("aria-disabled")).toBe("true");
    expect(refreshButton().getAttribute("aria-busy")).toBe("true");
    expect(container.textContent).toContain("Refreshing skill…");

    await act(async () => {
      refreshButton().click();
    });

    // Only one refresh generation dispatched.
    expect(
      mockState.calls.filter((c) => c === `getSkill:${SKILL_ID}`),
    ).toHaveLength(1);
    expect(
      mockState.calls.filter(
        (c) => c === `neighbors:skill_prerequisites:${SKILL_ID}`,
      ),
    ).toHaveLength(1);

    // Prerequisites failed independently while skill & dependents remain held.
    const retryPrereqs = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "Retry prerequisites",
    )!;
    expect(retryPrereqs).toBeDefined();
    failPrereqs = false;
    mockState.calls = [];
    await act(async () => {
      retryPrereqs.click();
      retryPrereqs.click();
    });
    expect(mockState.calls).toEqual([
      `neighbors:skill_prerequisites:${SKILL_ID}`,
    ]);
    // Page refresh remains pending until skill, prereq retry, and dependents settle.
    expect(refreshButton().getAttribute("aria-disabled")).toBe("true");

    await act(async () => {
      skillGate.resolve({
        skill: makeSkill(
          SKILL_ID,
          "Explain refraction",
          "Distinguish light path from object shape.",
          "foundational",
        ),
        concepts: [],
        conceptsTruncated: false,
        prerequisites: [],
        prerequisitesTruncated: false,
        dependents: [],
        dependentsTruncated: false,
      });
      prereqGate.resolve({
        kind: "skill_prerequisites",
        items: [],
        nextAfter: null,
      });
      depGate.resolve({
        kind: "skill_dependents",
        items: [],
        nextAfter: null,
      });
    });

    expect(refreshButton().getAttribute("aria-disabled")).toBe("false");
    expect(refreshButton().getAttribute("aria-busy")).toBeNull();

    // Settled page allows a subsequent refresh generation.
    mockState.calls = [];
    await act(async () => {
      refreshButton().click();
    });
    await act(async () => {});
    expect(
      mockState.calls.filter((c) => c === `getSkill:${SKILL_ID}`),
    ).toHaveLength(1);
  });

  it("R11: keeps Refresh page pending while initial load or Concept mastery batch is held", async () => {
    const domainsGate = deferred<{
      domains: GraphDomain[];
      nextAfter: string | null;
    }>();
    mockState.listDomains = () => domainsGate.promise;
    await mountAt("#/atlas");
    expect(refreshButton().getAttribute("aria-disabled")).toBe("true");
    await act(async () => {
      refreshButton().click();
    });
    expect(mockState.calls.filter((c) => c === "listDomains")).toHaveLength(1);

    await act(async () => {
      domainsGate.resolve({ domains: [], nextAfter: null });
    });
    expect(refreshButton().getAttribute("aria-disabled")).toBe("false");

    // Concept page mastery batch holds Refresh page pending until settled.
    const batchGate = deferred<{ entries: { mastery: MasteryProjection }[] }>();
    mockState.neighbors = async (kind) =>
      kind === "concept_skills"
        ? {
            kind: "concept_skills",
            items: [
              makeSkill(
                SKILL_ID,
                "Skill one",
                "Criterion one.",
                "foundational",
              ),
            ],
            nextAfter: null,
          }
        : ({ kind, items: [], nextAfter: null } as GraphNeighborPage);
    mockState.masteryBatch = () => batchGate.promise;

    await mountAt(`#/atlas/concepts/${CONCEPT_ID}`);
    expect(refreshButton().getAttribute("aria-disabled")).toBe("true");
    await act(async () => {
      batchGate.resolve({ entries: [{ mastery: makeProjection(SKILL_ID) }] });
    });
    expect(refreshButton().getAttribute("aria-disabled")).toBe("false");
  });

  it("keeps cached mastery visible during automatic route-remount revalidation", async () => {
    purgeMemorySWR(1);
    const skill = makeSkill(
      SKILL_ID,
      "Explain refraction",
      "Distinguish light path from object shape.",
      "foundational",
    );
    const rootRevalidation = deferred<GraphNeighborPage>();
    let neighborReads = 0;
    mockState.neighbors = async (kind) => {
      if (kind !== "concept_skills")
        return { kind, items: [], nextAfter: null } as GraphNeighborPage;
      if (neighborReads++ > 0) return rootRevalidation.promise;
      return { kind, items: [skill], nextAfter: null } as GraphNeighborPage;
    };

    const revalidation = deferred<{
      entries: { mastery: MasteryProjection }[];
    }>();
    let batches = 0;
    mockState.masteryBatch = (ids) => {
      batches += 1;
      if (batches === 2) return revalidation.promise;
      return Promise.resolve({
        entries: ids.map((skillId) => ({ mastery: makeProjection(skillId) })),
      });
    };

    const route = `#/atlas/concepts/${CONCEPT_ID}`;
    await mountAt(route);
    expect(
      container.querySelectorAll('[data-testid="mastery-state"]'),
    ).toHaveLength(1);

    await act(async () => {
      root.render(<span>away</span>);
    });
    await mountAt(route);

    expect(batches).toBe(2);
    expect(
      container.querySelectorAll('[data-testid="mastery-state"]'),
    ).toHaveLength(1);
    expect(container.textContent).not.toContain("Loading mastery…");
    expect(container.textContent).not.toContain("Refreshing skills…");

    await act(async () => {
      revalidation.reject(new Error("Temporary mastery failure"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain("Retry mastery");
    expect(
      container.querySelectorAll('[data-testid="mastery-state"]'),
    ).toHaveLength(1);

    await act(async () => {
      Array.from(container.querySelectorAll("button"))
        .find((button) => button.textContent === "Retry mastery")!
        .click();
      await Promise.resolve();
    });
    expect(batches).toBe(3);
    expect(container.textContent).not.toContain("Retry mastery");

    await act(async () => {
      rootRevalidation.resolve({
        kind: "concept_skills",
        items: [skill],
        nextAfter: null,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
  });

  it("R6: retries discarded mastery batches after same-owner verification", async () => {
    const skills = Array.from({ length: 21 }, (_, index) =>
      makeSkill(
        `30000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
        `Skill ${index + 1}`,
        `Criterion ${index + 1}.`,
        "foundational",
      ),
    );
    mockState.neighbors = async (kind, _id, after) => {
      if (kind === "concept_skills") {
        const first = after === null;
        return {
          kind,
          items: first ? skills.slice(0, 20) : skills.slice(20),
          nextAfter: first ? "skills-next" : null,
        } as GraphNeighborPage;
      }
      return { kind, items: [], nextAfter: null } as GraphNeighborPage;
    };

    const batchIds: string[][] = [];
    const batches: ReturnType<
      typeof deferred<{
        entries: { mastery: MasteryProjection }[];
      }>
    >[] = [];
    mockState.masteryBatch = (ids) => {
      batchIds.push([...ids]);
      const gate = deferred<{ entries: { mastery: MasteryProjection }[] }>();
      batches.push(gate);
      return gate.promise;
    };

    await mountAt(`#/atlas/concepts/${CONCEPT_ID}`);
    expect(batchIds).toHaveLength(1);
    expect(batchIds[0]).toHaveLength(20);

    const loadMore = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Load more skills",
    )!;
    await act(async () => loadMore.click());
    expect(batchIds).toHaveLength(2);
    expect(batchIds[1]).toEqual([skills[20]!.id]);

    await act(async () => {
      batches[0]!.reject(new ApiError(401, "Unauthorized"));
      await Promise.resolve();
    });
    expect(mockState.verifyingIdentity).toBe(true);

    // Batch B settles during /api/me verification and must not be applied.
    await act(async () => {
      batches[1]!.resolve({
        entries: [{ mastery: makeProjection(skills[20]!.id) }],
      });
      await Promise.resolve();
    });
    expect(
      container.querySelectorAll('[data-testid="mastery-state"]'),
    ).toHaveLength(0);

    // /api/me confirms the same owner without changing sessionEpoch.
    await act(async () => {
      mockState.identityConfirmed = true;
      mockState.verifyingIdentity = false;
      mockState.notifyAuth?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(batchIds.map((ids) => ids.length)).toEqual([20, 1, 20, 1]);
    expect(batchIds[2]).toHaveLength(20);
    expect(batchIds[3]).toEqual([skills[20]!.id]);

    await act(async () => {
      batches[2]!.resolve({
        entries: batchIds[2]!.map((skillId) => ({
          mastery: makeProjection(skillId),
        })),
      });
      batches[3]!.resolve({
        entries: [{ mastery: makeProjection(skills[20]!.id) }],
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      container.querySelectorAll('[data-testid="mastery-state"]'),
    ).toHaveLength(21);
    expect(container.textContent).not.toContain("Loading mastery…");
  });

  it("R12: skill search results display both depth and concise criterion without extra reads", async () => {
    mockState.search = async (kind) => {
      if (kind === "skill") {
        return {
          candidates: [
            {
              kind: "skill",
              match: "contains",
              skill: makeSkill(
                SKILL_ID,
                "Compare season words",
                "Explain how two poems use a season word differently.",
                "intermediate",
              ),
            },
          ],
          nextAfter: null,
        };
      }
      return { candidates: [], nextAfter: null };
    };

    await mountAt("#/atlas");
    mockState.calls = [];

    const input = container.querySelector(
      'input[type="search"]',
    ) as HTMLInputElement;
    const form = container.querySelector(
      'form[role="search"]',
    ) as HTMLFormElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        "value",
      )!.set!;
      setter.call(input, "season");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
    await act(async () => {});

    expect(container.textContent).toContain("Compare season words");
    expect(container.textContent).toContain(
      "Intermediate · Criterion: Explain how two poems use a season word differently.",
    );
    expect(mockState.calls.sort()).toEqual([
      "search:concept:season",
      "search:domain:season",
      "search:skill:season",
    ]);
  });

  it("manual refresh explicitly verifies identity before private Atlas reads", async () => {
    await mountAt("#/atlas");
    mockState.calls = [];
    mockState.verificationResult = { kind: "inconclusive" };

    await act(async () => {
      refreshButton().click();
      await Promise.resolve();
    });
    expect(mockState.calls).toEqual([]);
    expect(mockState.identityConfirmed).toBe(false);

    mockState.verificationResult = { kind: "confirmed" };
    await act(async () => {
      refreshButton().click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockState.calls).toContain("listDomains");
  });

  it("does not dispatch private Atlas refreshes when identity verification is inconclusive", async () => {
    await mountAt("#/atlas");
    mockState.calls = [];
    mockState.verificationResult = { kind: "inconclusive" };

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });

    expect(mockState.calls).toEqual([]);
  });
});
