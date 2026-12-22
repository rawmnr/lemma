// @vitest-environment jsdom
import { act } from "react";
import { lazy, Suspense } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RouteErrorBoundary } from "./RouteErrorBoundary";

(globalThis as Record<string, unknown>)["IS_REACT_ACT_ENVIRONMENT"] = true;

const FailedPage = lazy<() => null>(() =>
  Promise.reject(new Error("chunk unavailable")),
);

function Routes({ route }: { route: string }) {
  return (
    <RouteErrorBoundary key={route}>
      <Suspense fallback={<p>Loading page…</p>}>
        {route === "broken" ? <FailedPage /> : <p>Recovered route</p>}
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
