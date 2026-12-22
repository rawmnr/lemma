// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as ApiModule from "../api";
import type * as OfflineModule from "../offline";
import { purgeMemorySWR, writeMemorySWR } from "../cache/queryCache";

(globalThis as Record<string, unknown>)["IS_REACT_ACT_ENVIRONMENT"] = true;

const state = vi.hoisted(() => ({
  epoch: 7,
  listDocuments: vi.fn(),
  listRuns: vi.fn(),
  verifySession: vi.fn(),
}));

vi.mock("../auth", () => ({
  useAuth: () => ({
    me: { id: "account-a" },
    workspaceOffline: false,
    sessionEpoch: state.epoch,
    isCurrentSession: (epoch: number) => epoch === state.epoch,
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
  state.verifySession.mockReset();
  state.listDocuments
    .mockReset()
    .mockRejectedValueOnce(new Error("offline read failed"))
    .mockResolvedValueOnce([]);
  state.listRuns.mockReset().mockResolvedValue([]);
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

    await act(async () => {
      const retry = [...container.querySelectorAll("button")].find((button) =>
        button.textContent?.includes("Retry loading lessons"),
      );
      retry?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).not.toContain("Cached lesson");
    expect(container.textContent).toContain("No published lessons yet");
  });
});
