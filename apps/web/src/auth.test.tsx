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
  clearOfflineData: (...args: unknown[]) => mocks.clearOffline(...args),
}));
vi.mock("./inkBridge", () => ({
  sendLogout: (...args: unknown[]) => mocks.sendLogout(...args),
}));
vi.mock("./router", () => ({
  navigate: (...args: unknown[]) => mocks.navigate(...args),
}));

import { ApiError } from "./api";
import { readMemorySWR, writeMemorySWR } from "./cache/queryCache";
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
  it("purges session memory on account switch even without persisted identity", async () => {
    await mount();
    const oldEpoch = latest.sessionEpoch;
    writeMemorySWR(oldEpoch, "library:published", ["private"]);

    window.localStorage.removeItem("lemma:last-account:v1");
    mocks.me.mockResolvedValueOnce(makeMe("account-b"));
    await act(async () => {
      await latest.verifySession();
    });

    expect(latest.me?.id).toBe("account-b");
    expect(mocks.clearOffline).toHaveBeenCalledWith("account-a");
    expect(mocks.sendLogout).toHaveBeenCalledWith("account-a");
    expect(readMemorySWR(oldEpoch, "library:published")).toBeUndefined();
    expect(writeMemorySWR(oldEpoch, "library:published", ["late"])).toBe(false);
  });

  it("cleans a persisted outgoing account before exposing a confirmed replacement", async () => {
    window.localStorage.setItem(
      "lemma:last-account:v1",
      JSON.stringify(makeMe("account-a")),
    );
    mocks.me.mockRejectedValueOnce(new ApiError(503, "Unavailable"));
    await mount();
    expect(latest.me).toBeNull();

    const oldEpoch = latest.sessionEpoch;
    writeMemorySWR(oldEpoch, "library:published", ["account-a"]);
    const cleanup = deferred<void>();
    const cleanupStarted = deferred<string>();
    mocks.clearOffline.mockImplementationOnce((accountId: string) => {
      cleanupStarted.resolve(accountId);
      return cleanup.promise;
    });
    mocks.me.mockResolvedValueOnce(makeMe("account-b"));

    let verification!: Promise<unknown>;
    await act(async () => {
      verification = latest.verifySession();
      await cleanupStarted.promise;
    });

    expect(mocks.sendLogout).toHaveBeenCalledWith("account-a");
    expect(latest.me).toBeNull();
    expect(latest.sessionEpoch).not.toBe(oldEpoch);
    expect(readMemorySWR(oldEpoch, "library:published")).toBeUndefined();
    expect(writeMemorySWR(oldEpoch, "library:published", ["late"])).toBe(false);

    await act(async () => {
      cleanup.resolve();
      await verification;
    });

    expect(latest.me?.id).toBe("account-b");
    expect(latest.identityConfirmed).toBe(true);
    expect(mocks.clearOffline).toHaveBeenCalledWith("account-a");
  });

  it("observes a cross-tab logout before accepting a successful /api/me response", async () => {
    await mount();
    const oldEpoch = latest.sessionEpoch;
    writeMemorySWR(oldEpoch, "library:published", ["private"]);

    window.localStorage.setItem("lemma:local-logout:v1", "1");
    mocks.me.mockReturnValueOnce(makeMe("account-a"));
    let result: unknown;
    await act(async () => {
      result = await latest.verifySession();
    });

    expect(result).toEqual({ kind: "revoked" });
    expect(latest.me).toBeNull();
    expect(latest.offline).toBe(false);
    expect(latest.sessionEpoch).not.toBe(oldEpoch);
    expect(readMemorySWR(oldEpoch, "library:published")).toBeUndefined();
    expect(writeMemorySWR(oldEpoch, "library:published", ["late"])).toBe(false);
    expect(mocks.clearOffline).not.toHaveBeenCalled();
    expect(mocks.sendLogout).not.toHaveBeenCalled();
    expect(window.localStorage.getItem("lemma:last-account:v1")).toBe(
      JSON.stringify(makeMe("account-a")),
    );

    const delayed = deferred<Me>();
    mocks.me.mockReturnValueOnce(delayed.promise);
    let signIn!: Promise<void>;
    await act(async () => {
      signIn = latest.signIn("b@example.com", "password");
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latest.me).toBeNull();
    expect(readMemorySWR(oldEpoch, "library:published")).toBeUndefined();

    await act(async () => {
      delayed.resolve(makeMe("account-b"));
      await signIn;
    });
    expect(latest.me?.id).toBe("account-b");
    expect(readMemorySWR(oldEpoch, "library:published")).toBeUndefined();
  });

  it("observes a cross-tab logout when /api/me fails offline", async () => {
    await mount();
    const oldEpoch = latest.sessionEpoch;
    writeMemorySWR(oldEpoch, "library:published", ["private"]);

    window.localStorage.setItem("lemma:local-logout:v1", "1");
    mocks.me.mockRejectedValueOnce(new ApiError(0, "Offline"));
    let result: unknown;
    await act(async () => {
      result = await latest.verifySession();
    });

    expect(result).toEqual({ kind: "revoked" });
    expect(latest.me).toBeNull();
    expect(latest.offline).toBe(false);
    expect(latest.sessionEpoch).not.toBe(oldEpoch);
    expect(readMemorySWR(oldEpoch, "library:published")).toBeUndefined();
    expect(writeMemorySWR(oldEpoch, "library:published", ["late"])).toBe(false);
  });

  it("fences a warmed identity through cross-tab logout and delayed sign-in verification", async () => {
    await mount();
    const oldEpoch = latest.sessionEpoch;
    writeMemorySWR(oldEpoch, "library:published", ["private"]);

    const stale = deferred<Me>();
    mocks.me.mockReturnValueOnce(stale.promise);
    let staleVerification!: Promise<unknown>;
    await act(async () => {
      staleVerification = latest.verifySession();
      await Promise.resolve();
    });

    window.localStorage.setItem("lemma:local-logout:v1", "1");
    expect(latest.canMutateSession(oldEpoch)).toBe(false);
    await act(async () => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "lemma:local-logout:v1",
          oldValue: null,
          newValue: "1",
        }),
      );
    });

    const logoutEpoch = latest.sessionEpoch;
    expect(latest.me).toBeNull();
    expect(logoutEpoch).not.toBe(oldEpoch);
    expect(latest.identityConfirmed).toBe(false);
    expect(latest.canMutateSession(logoutEpoch)).toBe(false);
    expect(readMemorySWR(oldEpoch, "library:published")).toBeUndefined();
    expect(writeMemorySWR(oldEpoch, "library:published", ["late"])).toBe(false);
    expect(mocks.clearOffline).not.toHaveBeenCalled();
    expect(mocks.sendLogout).not.toHaveBeenCalled();

    const fresh = deferred<Me>();
    mocks.me.mockReturnValueOnce(fresh.promise);
    window.localStorage.removeItem("lemma:local-logout:v1");
    await act(async () => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "lemma:local-logout:v1",
          oldValue: "1",
          newValue: null,
        }),
      );
      await Promise.resolve();
    });

    expect(mocks.me).toHaveBeenCalledTimes(3);
    expect(latest.me).toBeNull();
    expect(latest.identityConfirmed).toBe(false);
    expect(latest.canMutateSession(latest.sessionEpoch)).toBe(false);

    await act(async () => {
      stale.resolve(makeMe("account-a"));
      await staleVerification;
    });
    expect(latest.me).toBeNull();
    expect(latest.identityConfirmed).toBe(false);
    expect(latest.canMutateSession(latest.sessionEpoch)).toBe(false);
    expect(readMemorySWR(oldEpoch, "library:published")).toBeUndefined();
    expect(writeMemorySWR(oldEpoch, "library:published", ["late again"])).toBe(
      false,
    );

    await act(async () => {
      fresh.resolve(makeMe("account-b"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latest.me?.id).toBe("account-b");
    expect(latest.identityConfirmed).toBe(true);
    expect(latest.canMutateSession(latest.sessionEpoch)).toBe(true);

    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "lemma:local-logout:v1",
        oldValue: null,
        newValue: "1",
      }),
    );
    expect(latest.me?.id).toBe("account-b");
    expect(latest.identityConfirmed).toBe(true);
    expect(mocks.clearOffline).not.toHaveBeenCalled();
    expect(mocks.sendLogout).not.toHaveBeenCalled();
  });

  it("fences a cross-tab account replacement without a logout marker", async () => {
    const stale = deferred<Me>();
    const fresh = deferred<Me>();
    mocks.me
      .mockResolvedValueOnce(makeMe("account-a"))
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(fresh.promise);
    await mount();
    const oldEpoch = latest.sessionEpoch;
    writeMemorySWR(oldEpoch, "library:published", ["account-a"]);

    let staleVerification!: Promise<unknown>;
    await act(async () => {
      staleVerification = latest.verifySession();
      await Promise.resolve();
    });
    window.localStorage.setItem(
      "lemma:last-account:v1",
      JSON.stringify(makeMe("account-b")),
    );
    expect(latest.canMutateSession(oldEpoch)).toBe(false);
    await act(async () => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "lemma:last-account:v1",
          oldValue: JSON.stringify(makeMe("account-a")),
          newValue: JSON.stringify(makeMe("account-b")),
        }),
      );
      await Promise.resolve();
    });

    const switchedEpoch = latest.sessionEpoch;
    expect(switchedEpoch).not.toBe(oldEpoch);
    expect(latest.me).toBeNull();
    expect(latest.identityConfirmed).toBe(false);
    expect(readMemorySWR(oldEpoch, "library:published")).toBeUndefined();
    expect(writeMemorySWR(oldEpoch, "library:published", ["late"])).toBe(false);
    expect(mocks.clearOffline).not.toHaveBeenCalled();
    expect(mocks.sendLogout).not.toHaveBeenCalled();

    await act(async () => {
      stale.resolve(makeMe("account-a"));
      await staleVerification;
    });
    expect(latest.me).toBeNull();

    await act(async () => {
      fresh.resolve(makeMe("account-b"));
      await Promise.resolve();
    });
    expect(latest.me?.id).toBe("account-b");
    expect(latest.identityConfirmed).toBe(true);
  });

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

  it("rotates the cache epoch before restoring a different account offline", async () => {
    await mount();
    const oldEpoch = latest.sessionEpoch;
    writeMemorySWR(oldEpoch, "library:published", ["account-a"]);
    window.localStorage.setItem(
      "lemma:last-account:v1",
      JSON.stringify(makeMe("account-b")),
    );
    mocks.me.mockRejectedValueOnce(new ApiError(0, "Offline"));

    await act(async () => {
      await latest.verifySession();
    });

    expect(latest.me?.id).toBe("account-b");
    expect(latest.offline).toBe(true);
    expect(latest.identityConfirmed).toBe(false);
    expect(mocks.clearOffline).toHaveBeenCalledWith("account-a");
    expect(mocks.sendLogout).toHaveBeenCalledWith("account-a");
    expect(latest.sessionEpoch).not.toBe(oldEpoch);
    expect(readMemorySWR(oldEpoch, "library:published")).toBeUndefined();
    expect(writeMemorySWR(oldEpoch, "library:published", ["late"])).toBe(false);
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
    const epoch = latest.sessionEpoch;

    let verification!: Promise<unknown>;
    await act(async () => {
      verification = latest.verifySession();
    });
    await act(async () => {
      latest.revalidateLostSession();
      await Promise.resolve();
    });
    expect(mocks.me).toHaveBeenCalledTimes(3);
    expect(latest.sessionEpoch).toBe(epoch);
    expect(latest.canMutateSession(epoch)).toBe(false);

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

  it("keeps private dispatch fenced after inconclusive verification until a retry confirms", async () => {
    mocks.me
      .mockResolvedValueOnce(makeMe("account-a"))
      .mockRejectedValueOnce(new ApiError(503, "Unavailable"))
      .mockResolvedValueOnce(makeMe("account-a"));
    await mount();

    const epoch = latest.sessionEpoch;
    expect(latest.identityConfirmed).toBe(true);
    let result: unknown;
    await act(async () => {
      result = await latest.verifySession();
    });

    expect(result).toEqual({ kind: "inconclusive" });
    expect(latest.me?.id).toBe("account-a");
    expect(latest.identityConfirmed).toBe(false);
    expect(latest.canMutateSession(epoch)).toBe(false);

    await act(async () => {
      result = await latest.verifySession();
    });
    expect(result).toEqual({ kind: "confirmed", me: makeMe("account-a") });
    expect(latest.identityConfirmed).toBe(true);
    expect(latest.canMutateSession(epoch)).toBe(true);
  });

  it("keeps offline reader identity available without authorizing private dispatch", async () => {
    window.localStorage.setItem(
      "lemma:last-account:v1",
      JSON.stringify(makeMe("account-a")),
    );
    mocks.me.mockRejectedValue(new ApiError(0, "Offline"));
    await mount();

    expect(latest.me?.id).toBe("account-a");
    expect(latest.offline).toBe(true);
    expect(latest.workspaceOffline).toBe(true);
    expect(latest.identityConfirmed).toBe(false);
    expect(latest.canMutateSession(latest.sessionEpoch)).toBe(false);
  });

  it("shares one verification authority across concurrent consumers", async () => {
    const held = deferred<Me>();
    await mount();
    mocks.me.mockReturnValueOnce(held.promise);

    let first!: Promise<unknown>;
    let second!: Promise<unknown>;
    await act(async () => {
      first = latest.verifySession();
      second = latest.verifySession();
      await Promise.resolve();
    });
    expect(mocks.me).toHaveBeenCalledTimes(2);

    await act(async () => {
      held.resolve(makeMe("account-a"));
      await Promise.all([first, second]);
    });
    await expect(first).resolves.toEqual({
      kind: "confirmed",
      me: makeMe("account-a"),
    });
    await expect(second).resolves.toEqual({
      kind: "confirmed",
      me: makeMe("account-a"),
    });
  });

  it("keeps sign-in verification authoritative when visibility joins its flight", async () => {
    const held = deferred<Me>();
    mocks.me
      .mockResolvedValueOnce(makeMe("account-a"))
      .mockReturnValueOnce(held.promise);
    await mount();

    let signIn!: Promise<void>;
    await act(async () => {
      signIn = latest.signIn("b@example.com", "password");
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mocks.me).toHaveBeenCalledTimes(2);

    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
    });
    expect(mocks.me).toHaveBeenCalledTimes(2);

    await act(async () => {
      held.resolve(makeMe("account-b"));
      await signIn;
    });
    expect(latest.me?.id).toBe("account-b");
    expect(latest.identityConfirmed).toBe(true);
    expect(mocks.navigate).toHaveBeenCalledWith("/");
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

  it("a revocation cleans only the confirmed in-memory account", async () => {
    mocks.me
      .mockResolvedValueOnce(makeMe("account-a"))
      .mockRejectedValueOnce(new ApiError(401, "Unauthorized"));
    await mount();
    window.localStorage.setItem(
      "lemma:last-account:v1",
      JSON.stringify(makeMe("account-b")),
    );

    await act(async () => {
      await latest.verifySession();
    });

    expect(mocks.clearOffline).toHaveBeenCalledWith("account-a");
    expect(mocks.sendLogout).toHaveBeenCalledWith("account-a");
    expect(window.localStorage.getItem("lemma:last-account:v1")).toBe(
      JSON.stringify(makeMe("account-b")),
    );
  });

  it("does not send an ambiguous native logout after a 401 without a current identity", async () => {
    mocks.me.mockRejectedValueOnce(new ApiError(401, "Unauthorized"));

    await mount();

    expect(latest.me).toBeNull();
    expect(mocks.clearOffline).not.toHaveBeenCalled();
    expect(mocks.sendLogout).not.toHaveBeenCalled();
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
    expect(latest.identityConfirmed).toBe(false);
    expect(mocks.clearOffline).toHaveBeenCalled();
  });

  it("targets explicit sign-out cleanup at the outgoing in-memory account", async () => {
    await mount();
    window.localStorage.setItem(
      "lemma:last-account:v1",
      JSON.stringify(makeMe("account-b")),
    );

    await act(async () => {
      await latest.signOut();
    });

    expect(mocks.signOut).not.toHaveBeenCalled();
    expect(window.localStorage.getItem("lemma:local-logout:v1")).toBeNull();
    expect(mocks.clearOffline).toHaveBeenCalledWith("account-a");
    expect(mocks.sendLogout).toHaveBeenCalledWith("account-a");
    expect(window.localStorage.getItem("lemma:last-account:v1")).toBe(
      JSON.stringify(makeMe("account-b")),
    );
    expect(latest.me).toBeNull();
  });

  it("re-verifies identity after a refused sign-out and restores private reads", async () => {
    mocks.signOut.mockRejectedValueOnce(new ApiError(403, "Forbidden"));
    mocks.me.mockResolvedValueOnce(makeMe("account-a"));
    await mount();
    mocks.me.mockResolvedValueOnce(makeMe("account-a"));

    await act(async () => {
      await latest.signOut();
    });

    expect(mocks.me).toHaveBeenCalledTimes(2);
    expect(latest.me?.id).toBe("account-a");
    expect(latest.identityConfirmed).toBe(true);
    expect(latest.canMutateSession(latest.sessionEpoch)).toBe(true);
    expect(latest.sessionError).toContain("Sign-out failed");
    expect(mocks.clearOffline).not.toHaveBeenCalled();
    expect(mocks.sendLogout).not.toHaveBeenCalled();
  });

  it("keeps private dispatch fenced and retryable when refused sign-out recovery is inconclusive", async () => {
    mocks.signOut.mockRejectedValueOnce(new ApiError(403, "Forbidden"));
    mocks.me
      .mockResolvedValueOnce(makeMe("account-a"))
      .mockRejectedValueOnce(new ApiError(503, "Unavailable"))
      .mockResolvedValueOnce(makeMe("account-a"));
    await mount();

    await act(async () => {
      await latest.signOut();
    });

    expect(latest.me?.id).toBe("account-a");
    expect(latest.identityConfirmed).toBe(false);
    expect(latest.canMutateSession(latest.sessionEpoch)).toBe(false);
    expect(latest.sessionError).toContain("Session check failed");

    await act(async () => {
      await latest.verifySession();
    });
    expect(latest.identityConfirmed).toBe(true);
    expect(latest.canMutateSession(latest.sessionEpoch)).toBe(true);
    expect(mocks.clearOffline).not.toHaveBeenCalled();
    expect(mocks.sendLogout).not.toHaveBeenCalled();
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
