// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Me } from "./types";
import type * as ApiModule from "./api";

(globalThis as Record<string, unknown>)["IS_REACT_ACT_ENVIRONMENT"] = true;

const mocks = vi.hoisted(() => ({
  me: vi.fn(),
  signIn: vi.fn(),
  signOut: vi.fn(),
  clearOffline: vi.fn(),
  sendLogout: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return {
    ...actual,
    authApi: {
      ...actual.authApi,
      signInEmail: (...args: unknown[]) => mocks.signIn(...args),
      signOut: (...args: unknown[]) => mocks.signOut(...args),
    },
    meApi: {
      ...actual.meApi,
      get: (signal?: AbortSignal) => mocks.me(signal),
    },
  };
});

vi.mock("./offline", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./offline")>()),
  clearOfflineData: () => mocks.clearOffline(),
}));
vi.mock("./inkBridge", () => ({
  sendLogout: (...args: unknown[]) => mocks.sendLogout(...args),
}));
vi.mock("./router", () => ({
  navigate: (...args: unknown[]) => mocks.navigate(...args),
}));

import { ApiError } from "./api";
import { AuthProvider, useAuth } from "./auth";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMe(id: string): Me {
  return { id, name: id, email: `${id}@example.com`, role: "learner" } as Me;
}

let container: HTMLDivElement;
let root: Root;
let latest: ReturnType<typeof useAuth>;

function Probe() {
  latest = useAuth();
  return <div data-testid="profile">{latest.me?.id ?? "none"}</div>;
}

async function mount() {
  await act(async () => {
    root.render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useRealTimers();
  window.localStorage.clear();
  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    value: true,
  });
  mocks.clearOffline.mockResolvedValue(undefined);
  mocks.signIn.mockResolvedValue(undefined);
  mocks.signOut.mockResolvedValue(undefined);
  mocks.me.mockResolvedValue(makeMe("account-a"));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe("session verification authority", () => {
  it("does not reuse or accept a pre-sign-in /api/me response", async () => {
    const stale = deferred<Me>();
    const current = deferred<Me>();
    mocks.me
      .mockReset()
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(current.promise);
    await mount();

    let signIn!: Promise<void>;
    await act(async () => {
      signIn = latest.signIn("b@example.com", "password");
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mocks.me).toHaveBeenCalledTimes(2);

    await act(async () => {
      current.resolve(makeMe("account-b"));
      await signIn;
    });
    expect(latest.me?.id).toBe("account-b");

    await act(async () => {
      stale.resolve(makeMe("account-a"));
      await Promise.resolve();
    });
    expect(latest.me?.id).toBe("account-b");
  });

  it("starts a fresh verification after an operation 401 and fences its stale acknowledgement", async () => {
    const stale = deferred<Me>();
    const fresh = deferred<Me>();
    mocks.me
      .mockResolvedValueOnce(makeMe("account-a"))
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(fresh.promise);
    await mount();
    expect(latest.me?.id).toBe("account-a");

    let verification!: Promise<unknown>;
    await act(async () => {
      verification = latest.verifySession();
    });
    await act(async () => {
      latest.revalidateLostSession();
      await Promise.resolve();
    });
    expect(mocks.me).toHaveBeenCalledTimes(3);

    await act(async () => {
      stale.reject(new ApiError(401, "Unauthorized"));
      await Promise.resolve();
      await Promise.resolve();
    });
    await expect(verification).resolves.toEqual({ kind: "inconclusive" });
    expect(latest.me?.id).toBe("account-a");
    expect(latest.verifyingIdentity).toBe(true);

    await act(async () => {
      fresh.resolve(makeMe("account-a"));
      await verification;
    });
    expect(latest.me?.id).toBe("account-a");
    expect(latest.verifyingIdentity).toBe(false);
  });

  it("reports transient verification as inconclusive without replacing the last profile", async () => {
    mocks.me
      .mockResolvedValueOnce(makeMe("account-a"))
      .mockRejectedValueOnce(new ApiError(503, "Unavailable"));
    await mount();

    let result: unknown;
    await act(async () => {
      result = await latest.verifySession();
    });

    expect(result).toEqual({ kind: "inconclusive" });
    expect(latest.me?.id).toBe("account-a");
  });

  it("does not navigate after sign-in until /api/me confirms the identity", async () => {
    mocks.me
      .mockResolvedValueOnce(makeMe("account-a"))
      .mockRejectedValueOnce(new ApiError(503, "Unavailable"));
    await mount();

    await expect(
      act(async () => latest.signIn("b@example.com", "password")),
    ).rejects.toThrow("Could not verify your session.");
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it("returns confirmed only after /api/me succeeds", async () => {
    const confirmed = makeMe("account-b");
    mocks.me
      .mockResolvedValueOnce(makeMe("account-a"))
      .mockResolvedValueOnce(confirmed);
    await mount();

    let result: unknown;
    await act(async () => {
      result = await latest.verifySession();
    });

    expect(result).toEqual({ kind: "confirmed", me: confirmed });
    expect(latest.me?.id).toBe("account-b");
  });

  it("returns revoked only after an authoritative /api/me 401", async () => {
    mocks.me
      .mockResolvedValueOnce(makeMe("account-a"))
      .mockRejectedValueOnce(new ApiError(401, "Unauthorized"));
    await mount();

    let result: unknown;
    await act(async () => {
      result = await latest.verifySession();
    });

    expect(result).toEqual({ kind: "revoked" });
    expect(latest.me).toBeNull();
    expect(mocks.clearOffline).toHaveBeenCalled();
  });

  it("bounds a stalled /api/me request and aborts its fetch", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    mocks.me.mockImplementation((requestSignal?: AbortSignal) => {
      signal = requestSignal;
      return new Promise((_resolve, reject) => {
        requestSignal?.addEventListener(
          "abort",
          () => reject(new ApiError(0, "Request aborted")),
          { once: true },
        );
      });
    });
    await mount();

    let settled = false;
    let verification!: Promise<unknown>;
    await act(async () => {
      verification = latest.verifySession().then((result) => {
        settled = true;
        return result;
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });

    expect(settled).toBe(true);
    expect(signal?.aborted).toBe(true);
    await verification;
  });
});
