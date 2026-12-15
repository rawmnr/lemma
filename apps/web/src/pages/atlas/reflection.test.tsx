// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunSummary, RunStatus } from "@lemma/contracts";
import type * as ApiModule from "../../api";

(globalThis as Record<string, unknown>)["IS_REACT_ACT_ENVIRONMENT"] = true;

const runApi = vi.hoisted(() => ({
  list: vi.fn(),
  detail: vi.fn(),
}));
const authState = vi.hoisted(() => ({
  verifyingIdentity: false,
  identityConfirmed: true,
  canMutateSession: () => authState.identityConfirmed,
  revalidateLostSession: () => {},
}));

vi.mock("../../api", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return {
    ...actual,
    runsApi: {
      ...actual.runsApi,
      list: (query: { status: RunStatus }, signal?: AbortSignal) =>
        runApi.list(query, signal),
      detail: (id: string, signal?: AbortSignal) => runApi.detail(id, signal),
    },
  };
});

vi.mock("../../auth", () => ({
  useAuth: () => ({
    sessionEpoch: 0,
    verifyingIdentity: authState.verifyingIdentity,
    identityConfirmed: authState.identityConfirmed,
    canMutateSession: authState.canMutateSession,
    revalidateLostSession: authState.revalidateLostSession,
  }),
}));

import { useAtlasReflection } from "./reflection";

let container: HTMLDivElement;
let root: Root;

function summary(status: RunStatus): RunSummary {
  return {
    id: "70000007-0000-4000-8000-000000000001",
    runType: "reflection",
    status,
    createdAt: "2026-01-01T00:00:00.000Z",
    providerName: null,
    modelName: null,
  };
}

function Probe() {
  const { reflection } = useAtlasReflection();
  return <output>{reflection.kind}</output>;
}

beforeEach(() => {
  window.location.hash = "#/atlas";
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "visible",
  });
  runApi.list
    .mockReset()
    .mockImplementation(async (query: { status: RunStatus }) =>
      query.status === "queued" ? [summary("queued")] : [],
    );
  runApi.detail.mockReset();
  authState.verifyingIdentity = false;
  authState.identityConfirmed = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("Atlas reflection observer", () => {
  it("suspends private discovery while identity is unconfirmed and resumes after recovery", async () => {
    authState.identityConfirmed = false;
    await act(async () => {
      root.render(<Probe />);
      await Promise.resolve();
    });
    expect(runApi.list).not.toHaveBeenCalled();

    authState.identityConfirmed = true;
    await act(async () => {
      root.render(<Probe />);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(runApi.list).toHaveBeenCalledTimes(3);
  });

  it("stops automatic discovery after verification becomes inconclusive", async () => {
    await act(async () => {
      root.render(<Probe />);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(runApi.list).toHaveBeenCalledTimes(3);

    authState.identityConfirmed = false;
    authState.verifyingIdentity = true;
    await act(async () => {
      root.render(<Probe />);
    });
    authState.verifyingIdentity = false;
    await act(async () => {
      root.render(<Probe />);
      await Promise.resolve();
    });

    expect(runApi.list).toHaveBeenCalledTimes(3);
    expect((runApi.list.mock.calls[0]?.[1] as AbortSignal).aborted).toBe(true);
  });

  it("keeps observation active on visible and gives each discovery request its own deadline", async () => {
    await act(async () => {
      root.render(<Probe />);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toBe("active");
    const signals = runApi.list.mock.calls.map(
      (call) => call[1] as AbortSignal,
    );
    expect(signals).toHaveLength(3);
    expect(new Set(signals).size).toBe(3);
    expect(signals.every((signal) => !signal.aborted)).toBe(true);

    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
    });
    expect(container.textContent).toBe("active");
  });
});
