// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PublishedDocument } from "@lemma/contracts";

(globalThis as Record<string, unknown>)["IS_REACT_ACT_ENVIRONMENT"] = true;

const state = vi.hoisted(() => ({
  epoch: 1,
  identityConfirmed: false,
  getDocument: vi.fn(),
}));

vi.mock("../auth", () => {
  const isCurrentSession = (epoch: number) => epoch === state.epoch;
  const canMutateSession = (epoch: number) =>
    isCurrentSession(epoch) && state.identityConfirmed;
  return {
    useAuth: () => ({
      me: { id: "account-a" },
      offline: false,
      identityConfirmed: state.identityConfirmed,
      sessionEpoch: state.epoch,
      isCurrentSession,
      canMutateSession,
    }),
  };
});

vi.mock("../api", () => ({
  ApiError: class extends Error {
    constructor(
      readonly status: number,
      message: string,
    ) {
      super(message);
    }
  },
  documentsApi: {
    get: (id: string) => state.getDocument(id),
  },
}));

vi.mock("../offline", () => ({
  collectRendererAssetUrls: () => [],
  downloadLesson: vi.fn(),
  readCachedLesson: vi.fn().mockResolvedValue(null),
  saveLastOpenedLesson: vi.fn(),
  verifyDownloaded: vi.fn().mockResolvedValue(false),
}));

vi.mock("../DocumentView", () => ({
  DocumentView: ({ ast }: { ast: { title: string } }) => (
    <div data-testid="document-view">{ast.title}</div>
  ),
}));

import { DocumentPage } from "./DocumentPage";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}

const lesson: PublishedDocument = {
  id: "doc-1",
  revisionId: "revision-1",
  publishedAt: "2026-12-20T00:00:00.000Z",
  ast: {
    version: 1,
    title: "Private lesson",
    summary: "Summary",
    blocks: [],
  },
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  state.epoch = 1;
  state.identityConfirmed = false;
  state.getDocument.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("DocumentPage session fencing", () => {
  it("waits for identity confirmation and drops a late read from an old epoch", async () => {
    const late = deferred<PublishedDocument>();
    state.getDocument.mockReturnValueOnce(late.promise);

    await act(async () => {
      root.render(<DocumentPage id="doc-1" />);
      await Promise.resolve();
    });
    expect(state.getDocument).not.toHaveBeenCalled();

    state.identityConfirmed = true;
    await act(async () => {
      root.render(<DocumentPage id="doc-1" />);
      await Promise.resolve();
    });
    expect(state.getDocument).toHaveBeenCalledTimes(1);

    state.identityConfirmed = false;
    state.epoch += 1;
    await act(async () => {
      root.render(<DocumentPage id="doc-1" />);
      await Promise.resolve();
    });
    await act(async () => {
      late.resolve(lesson);
      await Promise.resolve();
    });

    expect(container.textContent).not.toContain("Private lesson");
  });
});
