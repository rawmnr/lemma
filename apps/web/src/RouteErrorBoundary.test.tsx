// @vitest-environment jsdom
import { act, useState } from "react";
import { lazy, Suspense } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RouteErrorBoundary } from "./RouteErrorBoundary";

(globalThis as Record<string, unknown>)["IS_REACT_ACT_ENVIRONMENT"] = true;

const FailedPage = lazy<() => null>(() =>
  Promise.reject(new Error("chunk unavailable")),
);

function StatefulPage({ route }: { route: string }) {
  const [count, setCount] = useState(0);
  return (
    <button type="button" onClick={() => setCount((value) => value + 1)}>
      Recovered route {route}: {count}
    </button>
  );
}

function Routes({ route }: { route: string }) {
  return (
    <RouteErrorBoundary resetKey={route}>
      <Suspense fallback={<p>Loading page…</p>}>
        {route === "broken" ? <FailedPage /> : <StatefulPage route={route} />}
      </Suspense>
    </RouteErrorBoundary>
  );
}

describe("RouteErrorBoundary", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("preserves healthy route state across route changes", async () => {
    await act(async () => root.render(<Routes route="healthy-a" />));
    await act(async () => container.querySelector("button")?.click());
    expect(container.textContent).toContain("Recovered route healthy-a: 1");

    await act(async () => root.render(<Routes route="healthy-b" />));
    expect(container.textContent).toContain("Recovered route healthy-b: 1");
  });

  it("shows a reload action for a failed lazy route and recovers on route change", async () => {
    await act(async () => {
      root.render(<Routes route="broken" />);
      await Promise.resolve();
    });

    expect(container.textContent).toContain("This page couldn’t load");
    expect(container.querySelector("button")?.textContent).toBe("Reload app");

    await act(async () => root.render(<Routes route="healthy" />));

    expect(container.textContent).toContain("Recovered route");
  });
});
