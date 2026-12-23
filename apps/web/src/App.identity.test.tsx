// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Me } from "./types";
import type * as ApiModule from "./api";

(globalThis as Record<string, unknown>)["IS_REACT_ACT_ENVIRONMENT"] = true;

const mocks = vi.hoisted(() => ({
  me: vi.fn(),
  signOut: vi.fn(),
}));

vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return {
    ...actual,
    authApi: {
      ...actual.authApi,
      signOut: (...args: unknown[]) => mocks.signOut(...args),
    },
    meApi: {
      ...actual.meApi,
      get: (signal?: AbortSignal) => mocks.me(signal),
    },
  };
});

vi.mock("./pages/HomePage", () => ({
  HomePage: () => <div data-testid="private-home">Private Home</div>,
}));
vi.mock("./pages/LibraryPage", () => ({
  LibraryPage: () => <div data-testid="private-library">Private Library</div>,
}));
vi.mock("./pages/DocumentPage", () => ({
  DocumentPage: () => <div data-testid="offline-reader">Cached Reader</div>,
}));
vi.mock("./pages/RunDetailPage", () => ({
  RunDetailPage: ({ runId }: { runId: string }) => {
    const [initialRunId] = useState(runId);
    return <div data-testid="run-detail-id">{initialRunId}</div>;
  },
}));

import { ApiError } from "./api";
import { App } from "./App";
import { AuthProvider, useAuth } from "./auth";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function makeMe(): Me {
  return {
    id: "account-a",
    name: "Account A",
    email: "a@example.com",
    role: "learner",
  } as Me;
}

interface AuthSnapshotValue {
  me: Me | null;
  offline: boolean;
  identityConfirmed: boolean;
  preservePageDuringVerification: boolean;
  revalidateLostSession: () => void;
  sessionEpoch: number;
  canMutateSession: (epoch: number) => boolean;
  verifySession: () => Promise<unknown>;
  signOut: () => Promise<void>;
}

let container: HTMLDivElement;
let root: Root;
let auth!: AuthSnapshotValue;

function AuthSnapshot() {
  auth = useAuth();
  return null;
}

async function mount(path: string) {
  window.history.replaceState(null, "", path);
  await act(async () => {
    root.render(
      <AuthProvider>
        <>
          <App />
          <AuthSnapshot />
        </>
      </AuthProvider>,
    );
  });
}

async function refusedSignOutRecovery(path: string, pageTestId: string) {
  await mount(path);
  expect(
    container.querySelector(`[data-testid="${pageTestId}"]`),
  ).not.toBeNull();

  const recheck = deferred<Me>();
  const recheckStarted = deferred<void>();
  mocks.signOut.mockRejectedValueOnce(new ApiError(403, "Forbidden"));
  mocks.me.mockImplementationOnce(() => {
    recheckStarted.resolve();
    return recheck.promise;
  });

  let signOut!: Promise<void>;
  await act(async () => {
    signOut = auth.signOut();
    await recheckStarted.promise;
  });

  expect(auth.me?.id).toBe("account-a");
  expect(auth.identityConfirmed).toBe(false);
  expect(auth.canMutateSession(auth.sessionEpoch)).toBe(false);
  expect(container.querySelector(`[data-testid="${pageTestId}"]`)).toBeNull();
  expect(
    [...container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Sign out",
    )?.disabled,
  ).toBe(true);
  expect(
    [...container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Retry session check",
    )?.disabled,
  ).toBe(true);

  await act(async () => {
    recheck.reject(new ApiError(503, "Unavailable"));
    await signOut;
  });

  expect(auth.identityConfirmed).toBe(false);
  expect(auth.canMutateSession(auth.sessionEpoch)).toBe(false);
  expect(container.querySelector(`[data-testid="${pageTestId}"]`)).toBeNull();
  const retry = [...container.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === "Retry session check",
  );
  expect(retry).toBeDefined();
  expect(retry?.disabled).toBe(false);

  const confirmed = deferred<Me>();
  const retryStarted = deferred<void>();
  mocks.me.mockImplementationOnce(() => {
    retryStarted.resolve();
    return confirmed.promise;
  });
  let retryRequest!: Promise<unknown>;
  await act(async () => {
    retry?.click();
    retryRequest = auth.verifySession();
    await retryStarted.promise;
  });
  await act(async () => {
    confirmed.resolve(makeMe());
    await retryRequest;
  });

  expect(auth.identityConfirmed).toBe(true);
  expect(auth.canMutateSession(auth.sessionEpoch)).toBe(true);
  expect(
    container.querySelector(`[data-testid="${pageTestId}"]`),
  ).not.toBeNull();
}

describe("App session identity gate", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    window.localStorage.clear();
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      value: true,
    });
    mocks.me.mockResolvedValue(makeMe());
    mocks.signOut.mockResolvedValue(undefined);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    window.localStorage.clear();
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      value: true,
    });
  });

  it("resets run-specific state when the route ID changes", async () => {
    await mount("/#/runs/run-a");
    expect(
      container.querySelector('[data-testid="run-detail-id"]')?.textContent,
    ).toBe("run-a");

    const changed = new Promise<void>((resolve) => {
      window.addEventListener("hashchange", () => resolve(), { once: true });
    });
    window.location.hash = "#/runs/run-b";
    await act(async () => {
      await changed;
    });

    expect(
      container.querySelector('[data-testid="run-detail-id"]')?.textContent,
    ).toBe("run-b");
  });

  it("keeps the current route mounted while an operation 401 is revalidated", async () => {
    await mount("/#/");
    const held = deferred<Me>();
    mocks.me.mockReturnValueOnce(held.promise);

    let verification!: Promise<unknown>;
    await act(async () => {
      auth.revalidateLostSession();
      verification = auth.verifySession();
      await Promise.resolve();
    });

    expect(auth.preservePageDuringVerification).toBe(true);
    expect(
      container.querySelector('[data-testid="private-home"]'),
    ).not.toBeNull();

    await act(async () => {
      held.reject(new ApiError(503, "Unavailable"));
      await verification;
    });

    expect(auth.preservePageDuringVerification).toBe(false);
    expect(container.querySelector('[data-testid="private-home"]')).toBeNull();
  });

  it("keeps Home private until a refused sign-out is authoritatively retried", async () => {
    await refusedSignOutRecovery("/#/", "private-home");
  });

  it("keeps Library private until a refused sign-out is authoritatively retried", async () => {
    await refusedSignOutRecovery("/#/documents", "private-library");
  });

  for (const { name, path, testId } of [
    { name: "Home", path: "/#/", testId: "private-home" },
    { name: "Library", path: "/#/documents", testId: "private-library" },
  ] as const) {
    it(`keeps ${name} available while genuinely offline`, async () => {
      Object.defineProperty(navigator, "onLine", {
        configurable: true,
        value: false,
      });
      window.localStorage.setItem(
        "lemma:last-account:v1",
        JSON.stringify(makeMe()),
      );
      mocks.me.mockRejectedValueOnce(new ApiError(0, "Offline"));

      await mount(path);

      expect(auth.offline).toBe(true);
      expect(auth.identityConfirmed).toBe(false);
      expect(
        container.querySelector(`[data-testid="${testId}"]`),
      ).not.toBeNull();
      expect(container.textContent).not.toContain(
        "Private pages are unavailable until your session is confirmed.",
      );
    });
  }

  it("does not treat a Reader URL with extra segments as an offline lesson", async () => {
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      value: false,
    });
    window.localStorage.setItem(
      "lemma:last-account:v1",
      JSON.stringify(makeMe()),
    );
    mocks.me.mockRejectedValueOnce(new ApiError(0, "Offline"));

    await mount("/#/documents/doc-1/extra");

    expect(auth.offline).toBe(true);
    expect(
      container.querySelector('[data-testid="offline-reader"]'),
    ).toBeNull();
    expect(container.textContent).toContain("Not found");
    expect(container.textContent).not.toContain(
      "Private pages are unavailable until your session is confirmed.",
    );
  });

  it("keeps the cached Reader reachable for an offline-restored identity", async () => {
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      value: false,
    });
    window.localStorage.setItem(
      "lemma:last-account:v1",
      JSON.stringify(makeMe()),
    );
    mocks.me.mockRejectedValueOnce(new ApiError(0, "Offline"));

    await mount("/#/documents/doc-1");

    expect(auth.me?.id).toBe("account-a");
    expect(auth.offline).toBe(true);
    expect(auth.identityConfirmed).toBe(false);
    expect(
      container.querySelector('[data-testid="offline-reader"]'),
    ).not.toBeNull();

    const transientCheck = deferred<void>();
    mocks.me.mockImplementationOnce(() => {
      transientCheck.resolve();
      return Promise.reject(new ApiError(503, "Unavailable"));
    });
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      value: true,
    });
    let onlineVerification!: Promise<unknown>;
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await transientCheck.promise;
      onlineVerification = auth.verifySession();
    });
    await act(async () => {
      await onlineVerification;
    });

    expect(auth.offline).toBe(true);
    expect(auth.identityConfirmed).toBe(false);
    expect(
      container.querySelector('[data-testid="offline-reader"]'),
    ).toBeNull();
    const retry = [...container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Retry session check",
    );
    expect(retry).toBeDefined();
    expect(retry?.disabled).toBe(false);

    const confirmed = deferred<Me>();
    const retryStarted = deferred<void>();
    mocks.me.mockImplementationOnce(() => {
      retryStarted.resolve();
      return confirmed.promise;
    });
    let retryVerification!: Promise<unknown>;
    await act(async () => {
      retry?.click();
      retryVerification = auth.verifySession();
      await retryStarted.promise;
    });
    await act(async () => {
      confirmed.resolve(makeMe());
      await retryVerification;
    });

    expect(auth.identityConfirmed).toBe(true);
    expect(auth.offline).toBe(false);
    expect(
      container.querySelector('[data-testid="offline-reader"]'),
    ).not.toBeNull();
  });
});
