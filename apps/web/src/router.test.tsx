// @vitest-environment jsdom
/**
 * F1.2 route regression: guarded parsing (malformed percent escapes, encoded
 * separators), canonical Atlas detail guards with optional UUID context,
 * one-push / identical-no-op / replace-only-normalization history semantics,
 * and the synchronous route-visit fence. Browser-level Back/Forward
 * traversal itself is exercised by the Playwright suite; the hashchange
 * handler exercised here is the same code path it drives.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import {
  getRouteVisit,
  navigate,
  parseRouteHash,
  replaceRoute,
  useRoute,
} from "./router";

(globalThis as Record<string, unknown>)["IS_REACT_ACT_ENVIRONMENT"] = true;

const UUID = "01234567-89ab-4cde-8f01-23456789abcd";
const PARENT = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

/** jsdom updates the URL on `location.hash` writes but never fires
 * `hashchange`; real browsers do, so tests dispatch it manually. */
function fireHashChange() {
  window.dispatchEvent(new HashChangeEvent("hashchange"));
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function Probe({ report }: { report: (value: string) => void }) {
  const route = useRoute();
  report(
    `${route.segments.join("/")}|${route.normalizedHash}|${route.notFound}`,
  );
  return null;
}

function renderProbe(): () => string {
  let value = "";
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<Probe report={(v) => (value = v)} />);
  });
  return () => value;
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  // Reset through the router so its URL, route state and visit fence agree
  // with the URL before the next test.
  act(() => {
    replaceRoute("/");
  });
});

describe("parseRouteHash", () => {
  it("parses the root and plain legacy routes without a query", () => {
    const root = parseRouteHash("#/");
    expect(root.segments).toEqual([]);
    expect(root.canonical).toBeNull();
    expect(root.notFound).toBe(false);
    expect(root.normalizedHash).toBe("#/");

    const empty = parseRouteHash("");
    expect(empty.segments).toEqual([]);
    expect(empty.normalizedHash).toBe("#/");

    const runs = parseRouteHash("#/runs/abc-123");
    expect(runs.segments).toEqual(["runs", "abc-123"]);
    expect(runs.canonical).toBeNull();
    expect(runs.normalizedHash).toBe("#/runs/abc-123");

    // Legacy routes drop any query, exactly like the pre-F1 parser that
    // discarded query parameters for routing.
    const withQuery = parseRouteHash("#/documents?tab=all");
    expect(withQuery.segments).toEqual(["documents"]);
    expect(withQuery.normalizedHash).toBe("#/documents");
  });

  it("never throws on malformed percent escapes", () => {
    const docs = parseRouteHash("#/documents/%zz");
    expect(docs.segments).toEqual(["documents", "%zz"]);
    const memory = parseRouteHash("#/memory/%zz%");
    expect(memory.segments).toEqual(["memory", "%zz%"]);
    // A malformed escape inside a route still yields a parseable route.
    const runs = parseRouteHash("#/runs/%zz");
    expect(runs.segments).toEqual(["runs", "%zz"]);
    expect(runs.notFound).toBe(false);
  });

  it("decodes encoded separators inside one segment, never splitting", () => {
    const encoded = parseRouteHash("#/atlas/concepts/abc%2Fdef");
    expect(encoded.segments).toEqual(["atlas", "concepts", "abc/def"]);
    // The decoded value is not a UUID, so the detail stays safe not-found.
    expect(encoded.notFound).toBe(true);
  });

  it("guards canonical atlas detail ids as UUIDs", () => {
    const ok = parseRouteHash(`#/atlas/domains/${UUID}`);
    expect(ok.canonical).toEqual({ section: "domains", id: UUID, context: {} });
    expect(ok.notFound).toBe(false);

    const bad = parseRouteHash("#/atlas/concepts/not-a-uuid");
    expect(bad.canonical).toBeNull();
    expect(bad.notFound).toBe(true);

    const extra = parseRouteHash(`#/atlas/domains/${UUID}/junk`);
    expect(extra.notFound).toBe(true);

    const index = parseRouteHash("#/atlas/domains");
    expect(index.canonical).toBeNull();
    expect(index.notFound).toBe(false);
    expect(index.segments).toEqual(["atlas", "domains"]);
  });

  it("keeps valid optional UUID context and drops invalid or foreign keys", () => {
    const concept = parseRouteHash(
      `#/atlas/concepts/${UUID}?domain=${PARENT}&utm=tracker`,
    );
    expect(concept.canonical?.context).toEqual({ domain: PARENT });
    expect(concept.normalizedHash).toBe(
      `#/atlas/concepts/${UUID}?domain=${PARENT}`,
    );

    const skill = parseRouteHash(
      `#/atlas/skills/${UUID}?concept=${PARENT}&domain=not-a-uuid`,
    );
    expect(skill.canonical?.context).toEqual({ concept: PARENT });
    expect(skill.normalizedHash).toBe(
      `#/atlas/skills/${UUID}?concept=${PARENT}`,
    );

    const invalid = parseRouteHash(`#/atlas/domains/${UUID}?domain=junk`);
    expect(invalid.canonical?.context).toEqual({});
    expect(invalid.normalizedHash).toBe(`#/atlas/domains/${UUID}`);

    // Encoded values are parsed, then still subject to the UUID guard.
    const encoded = parseRouteHash(
      `#/atlas/domains/${UUID}?domain=${encodeURIComponent("x y")}`,
    );
    expect(encoded.canonical?.context).toEqual({});
    expect(encoded.normalizedHash).toBe(`#/atlas/domains/${UUID}`);
  });
});

describe("navigate and history semantics", () => {
  it("pushes exactly one entry and treats the identical route as a no-op", () => {
    window.history.replaceState(null, "", "/");
    const before = window.history.length;
    navigate("/documents");
    expect(window.location.hash).toBe("#/documents");
    expect(window.history.length).toBe(before + 1);
    navigate("/documents");
    expect(window.history.length).toBe(before + 1);
  });

  it("normalizes a malformed prefix and invalid context with replace, not push", () => {
    window.history.replaceState(null, "", "/");
    const before = window.history.length;
    window.location.hash = "#atlas/domains/bad-id?domain=nope";
    fireHashChange();
    expect(window.location.hash).toBe("#/atlas/domains/bad-id");
    // The hash write created one entry; normalization replaced it in place.
    expect(window.history.length).toBe(before + 1);

    window.location.hash = `#/atlas/concepts/${UUID}?domain=zzz&utm=1`;
    fireHashChange();
    expect(window.location.hash).toBe(`#/atlas/concepts/${UUID}`);
    expect(window.history.length).toBe(before + 2);
  });

  it("replaceRoute writes no history entry and normalizes", () => {
    window.history.replaceState(null, "", "/");
    const before = window.history.length;
    replaceRoute("/atlas");
    expect(window.location.hash).toBe("#/atlas");
    expect(window.history.length).toBe(before);
    // Identical normalized target: no write at all.
    replaceRoute("/atlas");
    expect(window.history.length).toBe(before);
  });
});

describe("route-visit fence", () => {
  it("keeps the canonical visit when invalid optional context is removed", () => {
    const canonical = `#/atlas/concepts/${UUID}`;
    window.location.hash = `${canonical}?domain=${PARENT}`;
    fireHashChange();
    const visit = getRouteVisit();
    const entries = history.length;
    replaceRoute(canonical);
    expect(window.location.hash).toBe(canonical);
    expect(getRouteVisit()).toBe(visit);
    expect(history.length).toBe(entries);
    navigate(`${canonical}?domain=${PARENT}`);
    expect(getRouteVisit()).toBe(visit + 1);
  });

  it("increments on every change, including A→B→A, via any hash source", () => {
    window.history.replaceState(null, "", "/");
    const start = getRouteVisit();
    window.location.hash = "#/a";
    fireHashChange();
    const a = getRouteVisit();
    expect(a).toBe(start + 1);
    window.location.hash = "#/b";
    fireHashChange();
    const b = getRouteVisit();
    expect(b).toBe(a + 1);
    // Revisiting the first route is still a new visit.
    window.location.hash = "#/a";
    fireHashChange();
    expect(getRouteVisit()).toBe(b + 1);
  });

  it("advances synchronously for navigate, before any event, without double-count", () => {
    window.history.replaceState(null, "", "/");
    const start = getRouteVisit();
    navigate("/a");
    expect(window.location.hash).toBe("#/a");
    // The write is synchronous, so the fence must already have moved; a
    // queued network microtask may settle before the hashchange event.
    expect(getRouteVisit()).toBe(start + 1);
    // The event that follows in a real browser re-observes the same hash and
    // must not count a second visit.
    fireHashChange();
    expect(getRouteVisit()).toBe(start + 1);
  });
});

describe("useRoute", () => {
  it("keeps consumers in sync with anchors and direct hash edits", () => {
    const latest = renderProbe();
    expect(latest()).toBe("|#/|false");

    act(() => {
      window.location.hash = `#/atlas/concepts/${UUID}?domain=${PARENT}`;
      fireHashChange();
    });
    expect(latest()).toBe(
      `atlas/concepts/${UUID}|#/atlas/concepts/${UUID}?domain=${PARENT}|false`,
    );

    act(() => {
      window.location.hash = "#/";
      fireHashChange();
    });
    expect(latest()).toBe("|#/|false");
  });

  it("reports safe not-found for a malformed canonical detail", () => {
    const latest = renderProbe();
    act(() => {
      window.location.hash = `#/atlas/skills/${UUID}/extra`;
      fireHashChange();
    });
    expect(latest()).toBe(
      `atlas/skills/${UUID}/extra|#/atlas/skills/${UUID}/extra|true`,
    );
  });
});
