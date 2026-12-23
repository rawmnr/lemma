// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as ApiModule from "../api";
import type * as OfflineModule from "../offline";
import { purgeMemorySWR, writeMemorySWR } from "../cache/queryCache";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

(globalThis as Record<string, unknown>)["IS_REACT_ACT_ENVIRONMENT"] = true;

const state = vi.hoisted(() => ({
  epoch: 7,
  identityConfirmed: true,
  listDocuments: vi.fn(),
  listRuns: vi.fn(),
  submitRun: vi.fn(),
  verifySession: vi.fn(),
}));

vi.mock("../auth", () => ({
  useAuth: () => ({
    me: { id: "account-a" },
    workspaceOffline: false,
    sessionEpoch: state.epoch,
    isCurrentSession: (epoch: number) => epoch === state.epoch,
    canMutateSession: (epoch: number) =>
      epoch === state.epoch && state.identityConfirmed,
    identityConfirmed: state.identityConfirmed,
    verifyingIdentity: false,
    verifySession: state.verifySession,
  }),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return {
    ...actual,
    documentsApi: {
      ...actual.documentsApi,
      list: () => state.listDocuments(),
    },
    runsApi: {
      ...actual.runsApi,
      list: () => state.listRuns(),
      submitDocumentGeneration: (...args: unknown[]) =>
        state.submitRun(...args),
    },
  };
});

vi.mock("../offline", async (importOriginal) => ({
  ...(await importOriginal<typeof OfflineModule>()),
  listDownloads: async () => [],
}));

import { LibraryPage } from "./LibraryPage";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  state.epoch = 7;
  state.identityConfirmed = true;
  state.verifySession.mockReset();
  state.listDocuments
    .mockReset()
    .mockRejectedValueOnce(new Error("offline read failed"))
    .mockResolvedValueOnce([]);
  state.listRuns.mockReset().mockResolvedValue([]);
  state.submitRun.mockReset().mockResolvedValue({ id: "run-1" });
  purgeMemorySWR(state.epoch);
  writeMemorySWR(state.epoch, "library:published", [
    {
      id: "lesson-1",
      title: "Cached lesson",
      publishedAt: "2026-12-20T00:00:00.000Z",
    },
  ]);
  writeMemorySWR(state.epoch, "library:runs:type=document_generation", []);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  purgeMemorySWR(state.epoch);
});

describe("Library cached reads", () => {
  it("keeps stale lessons distinct from empty success and retries with cached data", async () => {
    await act(async () => {
      root.render(<LibraryPage />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain("Cached lesson");
    expect(container.textContent).toContain("Could not load published lessons");
    expect(container.textContent).toContain("Showing cached lessons.");
    expect(container.textContent).not.toContain("No published lessons yet");
    expect(container.querySelector('[role="alert"]')).not.toBeNull();

    await act(async () => {
      const retry = [...container.querySelectorAll("button")].find((button) =>
        button.textContent?.includes("Retry loading lessons"),
      );
      expect(retry?.textContent).toBe("Retry loading lessons");
      retry?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).not.toContain("Cached lesson");
    expect(container.textContent).toContain("No published lessons yet");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).not.toContain("Showing cached lessons.");
  });

  it("quietly revalidates cached populated results", async () => {
    const lesson = {
      id: "lesson-fresh",
      title: "Fresh lesson",
      publishedAt: "2026-12-21T00:00:00.000Z",
    };
    let complete!: () => void;
    state.listDocuments.mockReset().mockImplementationOnce(() => {
      const pending = deferred<void>();
      complete = pending.resolve;
      return pending.promise.then(() => [lesson]);
    });

    await act(async () => {
      root.render(<LibraryPage />);
      await Promise.resolve();
    });

    expect(container.textContent).toContain("Cached lesson");
    expect(container.textContent).not.toContain("Refreshing");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).not.toContain("Showing cached lessons.");

    await act(async () => {
      complete();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain("Fresh lesson");
    expect(container.textContent).not.toContain("Cached lesson");
    expect(container.textContent).not.toContain("Refreshing");
    expect(container.textContent).not.toContain("Showing cached lessons.");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("shows empty success without an alert or cached-data suffix", async () => {
    state.listDocuments.mockReset().mockResolvedValue([]);

    await act(async () => {
      root.render(<LibraryPage />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain("No published lessons yet");
    expect(container.textContent).toContain("Nothing here yet");
    expect(container.textContent).not.toContain("Showing cached lessons.");
    expect(container.textContent).not.toContain("Showing cached drafts.");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("does not dispatch draft generation while identity is unconfirmed", async () => {
    state.identityConfirmed = false;

    await act(async () => {
      root.render(<LibraryPage />);
      await Promise.resolve();
    });

    const generate = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Generate lesson"),
    );
    expect(generate).toBeDefined();
    expect(generate?.disabled).toBe(true);
    generate?.click();
    expect(state.submitRun).not.toHaveBeenCalled();
  });

  it("waits for identity confirmation and rejects reads completed while unresolved", async () => {
    const staleLesson = {
      id: "lesson-stale",
      title: "Stale lesson",
      publishedAt: "2026-12-21T00:00:00.000Z",
    };
    const confirmedLesson = {
      id: "lesson-confirmed",
      title: "Confirmed lesson",
      publishedAt: "2026-12-22T00:00:00.000Z",
    };
    let completeDocuments!: () => void;
    let completeRuns!: () => void;
    state.identityConfirmed = false;
    state.listDocuments
      .mockReset()
      .mockResolvedValue([confirmedLesson])
      .mockImplementationOnce(() => {
        const pending = deferred<void>();
        completeDocuments = pending.resolve;
        return pending.promise.then(() => [staleLesson]);
      });
    state.listRuns
      .mockReset()
      .mockResolvedValue([])
      .mockImplementationOnce(() => {
        const pending = deferred<void>();
        completeRuns = pending.resolve;
        return pending.promise.then(() => []);
      });

    await act(async () => {
      root.render(<LibraryPage />);
      await Promise.resolve();
    });
    expect(state.listDocuments).not.toHaveBeenCalled();
    expect(state.listRuns).not.toHaveBeenCalled();

    await act(async () => {
      state.identityConfirmed = true;
      root.render(<LibraryPage />);
      await Promise.resolve();
    });
    expect(state.listDocuments).toHaveBeenCalledTimes(1);
    expect(state.listRuns).toHaveBeenCalledTimes(1);

    await act(async () => {
      state.identityConfirmed = false;
      completeDocuments();
      completeRuns();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).not.toContain("Stale lesson");

    await act(async () => {
      root.render(<LibraryPage />);
      await Promise.resolve();
    });
    expect(state.listDocuments).toHaveBeenCalledTimes(1);
    expect(state.listRuns).toHaveBeenCalledTimes(1);

    await act(async () => {
      state.identityConfirmed = true;
      root.render(<LibraryPage />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(state.listDocuments).toHaveBeenCalledTimes(2);
    expect(state.listRuns).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Confirmed lesson");
  });
});
