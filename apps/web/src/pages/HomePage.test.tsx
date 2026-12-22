// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as ApiModule from "../api";
import type * as OfflineModule from "../offline";
import type * as RouterModule from "../router";
import {
  purgeMemorySWR,
  readMemorySWR,
  writeMemorySWR,
} from "../cache/queryCache";

(globalThis as Record<string, unknown>)["IS_REACT_ACT_ENVIRONMENT"] = true;

const state = vi.hoisted(() => ({
  epoch: 17,
  identityConfirmed: false,
  verifyingIdentity: true,
  routeVisit: 1,
  isCurrentSession: vi.fn(),
  canMutateSession: vi.fn(),
  verifySession: vi.fn(),
  revalidateLostSession: vi.fn(),
  getOnboarding: vi.fn(),
  skipOnboarding: vi.fn(),
  globalConversations: vi.fn(),
  listDomains: vi.fn(),
  listDownloads: vi.fn(),
  readLastOpenedLesson: vi.fn(),
}));

vi.mock("../auth", () => ({
  useAuth: () => ({
    me: { id: "account-a" },
    workspaceOffline: false,
    sessionEpoch: state.epoch,
    identityConfirmed: state.identityConfirmed,
    verifyingIdentity: state.verifyingIdentity,
    isCurrentSession: state.isCurrentSession,
    canMutateSession: state.canMutateSession,
    verifySession: state.verifySession,
    revalidateLostSession: state.revalidateLostSession,
  }),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return {
    ...actual,
    askApi: {
      ...actual.askApi,
      globalConversations: () => state.globalConversations(),
    },
    graphApi: {
      ...actual.graphApi,
      listDomains: () => state.listDomains(),
    },
    onboardingApi: {
      ...actual.onboardingApi,
      get: () => state.getOnboarding(),
      skip: () => state.skipOnboarding(),
    },
  };
});

vi.mock("../offline", async (importOriginal) => {
  const actual = await importOriginal<typeof OfflineModule>();
  return {
    ...actual,
    listDownloads: () => state.listDownloads(),
    readLastOpenedLesson: () => state.readLastOpenedLesson(),
  };
});

vi.mock("../learningSession", () => ({
  NewLearningComposer: () => null,
}));

vi.mock("../router", async (importOriginal) => {
  const actual = await importOriginal<typeof RouterModule>();
  return {
    ...actual,
    getRouteVisit: () => state.routeVisit,
  };
});

import { ApiError } from "../api";
import { HomePage } from "./HomePage";

let container: HTMLDivElement;
let root: Root;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const onboardingState = { status: "not_started", conversationId: null };
const skippedState = { status: "skipped", conversationId: null };

beforeEach(() => {
  state.epoch = 17;
  state.identityConfirmed = false;
  state.verifyingIdentity = true;
  state.routeVisit = 1;
  state.isCurrentSession
    .mockReset()
    .mockImplementation((epoch) => epoch === state.epoch);
  state.canMutateSession
    .mockReset()
    .mockImplementation(
      (epoch) =>
        epoch === state.epoch &&
        state.identityConfirmed &&
        !state.verifyingIdentity,
    );
  state.verifySession.mockReset();
  state.revalidateLostSession.mockReset();
  state.getOnboarding.mockReset().mockResolvedValue(onboardingState);
  state.skipOnboarding.mockReset().mockResolvedValue(skippedState);
  state.globalConversations.mockReset().mockResolvedValue([]);
  state.listDomains
    .mockReset()
    .mockResolvedValue({ domains: [], nextAfter: null });
  state.listDownloads.mockReset().mockResolvedValue([]);
  state.readLastOpenedLesson.mockReset().mockResolvedValue(null);
  purgeMemorySWR(state.epoch);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  purgeMemorySWR(state.epoch);
});

describe("Home authenticated reads", () => {
  it("waits for confirmed identity to dispatch and fences an in-flight response", async () => {
    const onboarding = deferred<typeof onboardingState>();
    const conversations = deferred<never[]>();
    const domains = deferred<{ domains: never[]; nextAfter: null }>();
    state.getOnboarding.mockReturnValue(onboarding.promise);
    state.globalConversations.mockReturnValue(conversations.promise);
    state.listDomains.mockReturnValue(domains.promise);

    await act(async () => {
      root.render(<HomePage />);
      await Promise.resolve();
    });

    expect(state.getOnboarding).not.toHaveBeenCalled();
    expect(state.globalConversations).not.toHaveBeenCalled();
    expect(state.listDomains).not.toHaveBeenCalled();
    expect(state.listDownloads).toHaveBeenCalledTimes(1);
    expect(state.readLastOpenedLesson).toHaveBeenCalledTimes(1);

    state.identityConfirmed = true;
    state.verifyingIdentity = false;
    await act(async () => {
      root.render(<HomePage />);
      await Promise.resolve();
    });
    expect(state.getOnboarding).toHaveBeenCalledTimes(1);
    expect(state.globalConversations).toHaveBeenCalledTimes(1);
    expect(state.listDomains).toHaveBeenCalledTimes(1);
    expect(state.listDownloads).toHaveBeenCalledTimes(1);
    expect(state.readLastOpenedLesson).toHaveBeenCalledTimes(1);

    // The auth hook's live fence can change before React runs effect cleanup.
    state.identityConfirmed = false;
    await act(async () => {
      onboarding.resolve(onboardingState);
      conversations.resolve([]);
      domains.resolve({ domains: [], nextAfter: null });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(readMemorySWR(state.epoch, "home:onboarding")).toBeUndefined();
    expect(
      readMemorySWR(state.epoch, "home:global-conversations"),
    ).toBeUndefined();
    expect(readMemorySWR(state.epoch, "home:domains:first-3")).toBeUndefined();
  });

  it("retries authenticated reads after same-account verification completes", async () => {
    const delayedRead = deferred<typeof onboardingState>();
    const confirmedRead = deferred<typeof onboardingState>();
    state.identityConfirmed = true;
    state.verifyingIdentity = false;
    state.getOnboarding
      .mockReturnValueOnce(delayedRead.promise)
      .mockReturnValueOnce(confirmedRead.promise);

    await act(async () => {
      root.render(<HomePage />);
      await Promise.resolve();
    });
    expect(state.getOnboarding).toHaveBeenCalledTimes(1);

    state.verifyingIdentity = true;
    await act(async () => {
      root.render(<HomePage />);
      await Promise.resolve();
    });
    await act(async () => {
      delayedRead.resolve(onboardingState);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(readMemorySWR(state.epoch, "home:onboarding")).toBeUndefined();
    expect(state.getOnboarding).toHaveBeenCalledTimes(1);

    state.verifyingIdentity = false;
    await act(async () => {
      root.render(<HomePage />);
      await Promise.resolve();
    });
    expect(state.getOnboarding).toHaveBeenCalledTimes(2);

    await act(async () => {
      confirmedRead.resolve(skippedState);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(readMemorySWR(state.epoch, "home:onboarding")).toEqual(skippedState);
    expect(container.textContent).not.toContain("Getting to know you");
  });

  it("does not retry a completed Home 401 after same-account verification", async () => {
    state.identityConfirmed = true;
    state.verifyingIdentity = false;
    state.getOnboarding.mockRejectedValue(new ApiError(401, "Unauthorized"));
    state.verifySession.mockImplementation(() => {
      state.verifyingIdentity = true;
      return Promise.resolve({ kind: "confirmed" });
    });

    await act(async () => {
      root.render(<HomePage />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(state.getOnboarding).toHaveBeenCalledTimes(1);
    expect(state.verifySession).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Could not load onboarding.");

    await act(async () => {
      root.render(<HomePage />);
      await Promise.resolve();
    });
    state.verifyingIdentity = false;
    await act(async () => {
      root.render(<HomePage />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(state.getOnboarding).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Could not load onboarding.");
  });

  it("keeps Skip onboarding newer than a delayed cache revalidation", async () => {
    const oldRead = deferred<typeof onboardingState>();
    state.identityConfirmed = true;
    state.verifyingIdentity = false;
    state.getOnboarding.mockReturnValue(oldRead.promise);
    writeMemorySWR(state.epoch, "home:onboarding", onboardingState);

    await act(async () => {
      root.render(<HomePage />);
      await Promise.resolve();
    });

    expect(container.textContent).toContain("Skip onboarding");
    expect(container.textContent).not.toContain("Refreshing onboarding");

    await act(async () => {
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent?.includes("Skip onboarding"))
        ?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(readMemorySWR(state.epoch, "home:onboarding")).toEqual(skippedState);
    expect(container.textContent).not.toContain("Getting to know you");

    await act(async () => {
      oldRead.resolve(onboardingState);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(readMemorySWR(state.epoch, "home:onboarding")).toEqual(skippedState);
    expect(container.textContent).not.toContain("Getting to know you");
  });

  it("retains cached onboarding data when revalidation fails", async () => {
    state.identityConfirmed = true;
    state.verifyingIdentity = false;
    state.getOnboarding.mockRejectedValue(new Error("temporary failure"));
    writeMemorySWR(state.epoch, "home:onboarding", onboardingState);

    await act(async () => {
      root.render(<HomePage />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain("Could not load onboarding.");
    expect(container.textContent).toContain("Showing the last loaded data.");
    expect(container.textContent).toContain("Skip onboarding");
    expect(readMemorySWR(state.epoch, "home:onboarding")).toEqual(
      onboardingState,
    );
  });
});
