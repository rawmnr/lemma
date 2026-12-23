// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { DocumentAst } from "@lemma/contracts";
import type * as ApiTypes from "./api";
import type * as ReaderLayoutTypes from "./readerLayout";

const exerciseId = "00000000-0000-4000-8000-000000000101";
const documentId = "00000000-0000-4000-8000-000000000201";
const revisionId = "00000000-0000-4000-8000-000000000301";
const runId = "00000000-0000-4000-8000-000000000401";

const mocks = vi.hoisted(() => ({
  submit: vi.fn(),
  interactions: vi.fn(),
  conversations: vi.fn(),
  markedBlockIds: vi.fn(),
  sttStatus: vi.fn(),
  realMeasureLayout:
    undefined as unknown as typeof ReaderLayoutTypes.measureLayout,
  layout: {
    id: "fixture-layout",
    baseId: "fixture-base",
    pages: [
      {
        id: "fixture-page-1",
        start: 0,
        end: 3,
        oversized: false,
        blocks: { "00000000-0000-4000-8000-000000000101": null },
      },
    ] as ReaderLayoutTypes.ReaderLayout["pages"],
  },
}));

vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiTypes>();
  return {
    ...actual,
    askApi: {
      ...actual.askApi,
      submit: mocks.submit,
      interactions: mocks.interactions,
      conversations: mocks.conversations,
      markedBlockIds: mocks.markedBlockIds,
    },
    sttApi: { ...actual.sttApi, status: mocks.sttStatus },
  };
});

vi.mock("./auth", () => ({ useAuth: () => ({ me: null }) }));
vi.mock("./measureSchedule", () => ({
  scheduleMeasurement: (measure: () => void) => {
    measure();
    return () => {};
  },
}));
vi.mock("./readerLayout", async (importOriginal) => {
  const actual = await importOriginal<typeof ReaderLayoutTypes>();
  mocks.realMeasureLayout = actual.measureLayout;
  return { ...actual, measureLayout: () => mocks.layout };
});

import { DocumentView } from "./DocumentView";

(globalThis as Record<string, unknown>)["IS_REACT_ACT_ENVIRONMENT"] = true;

const boundaryHeadingId = "00000000-0000-4000-8000-000000000102";
const ast: DocumentAst = {
  version: 1,
  title: "Énergie",
  summary: "Une leçon.",
  blocks: [{ id: exerciseId, type: "exercise", prompt: "Calculer la force." }],
};
const boundaryAst: DocumentAst = {
  ...ast,
  blocks: [
    ...ast.blocks,
    { id: boundaryHeadingId, type: "heading", level: 2, text: "Suite" },
  ],
};

const mounted: Array<{ root: Root; container: HTMLElement }> = [];
const scrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  "scrollIntoView",
);

async function renderReader(
  readerAst: DocumentAst = ast,
  offline?: boolean,
  includeAsk = true,
): Promise<HTMLElement> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  await act(async () => {
    root.render(
      <DocumentView
        ast={readerAst}
        revisionId={revisionId}
        {...(includeAsk ? { documentId } : {})}
        {...(offline === undefined ? {} : { offline })}
      />,
    );
    await Promise.resolve();
  });
  return container;
}

function measureAtPageBoundary(flow: HTMLElement) {
  const bounds = (top: number, bottom: number) =>
    ({
      left: 0,
      top,
      right: 676,
      bottom,
      width: 676,
      height: bottom - top,
    }) as DOMRect;
  const rects: Record<string, DOMRect> = {
    title: bounds(0, 40),
    summary: bounds(50, 80),
    [exerciseId]: bounds(100, 840),
    [boundaryHeadingId]: bounds(850, 900),
  };
  Object.defineProperty(flow, "getBoundingClientRect", {
    configurable: true,
    value: () => bounds(0, 962),
  });
  for (const [index, child] of Array.from(flow.children).entries()) {
    const key = child.getAttribute("data-layout-item") ?? String(index);
    Object.defineProperty(child, "getBoundingClientRect", {
      configurable: true,
      value: () => rects[key] ?? bounds(0, 0),
    });
  }
  return mocks.realMeasureLayout(flow, revisionId, {
    id: "boox-go103-v1",
    width: 676,
    height: 962,
    inset: 45,
  });
}

function deferred<T>() {
  let resolvePromise!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve;
  });
  return { promise, resolve: (value: T) => resolvePromise(value) };
}

function pageGeometry(container: HTMLElement) {
  const page = container.querySelector<HTMLElement>(".reader-page");
  if (!page) throw new Error("reader page was not rendered");
  return {
    layoutId: page.getAttribute("data-layout-id"),
    pageId: page.getAttribute("data-page-id"),
    blocks: [...page.querySelectorAll<HTMLElement>("[data-layout-item]")].map(
      (element) => [
        element.getAttribute("data-layout-item"),
        element.getAttribute("data-geometry"),
      ],
    ),
  };
}

beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  });
  window.localStorage.clear();
  mocks.submit.mockReset();
  mocks.submit.mockResolvedValue({
    id: runId,
    documentId,
    revisionId,
    blockId: exerciseId,
    question: "Question envoyée",
    attachments: [],
    status: "succeeded",
    answer: null,
    errorCode: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:00:01.000Z",
  });
  mocks.interactions.mockReset().mockResolvedValue([]);
  mocks.conversations.mockReset().mockResolvedValue([]);
  mocks.layout.id = "fixture-layout";
  mocks.layout.baseId = "fixture-base";
  mocks.layout.pages.splice(0, mocks.layout.pages.length, {
    id: "fixture-page-1",
    start: 0,
    end: 3,
    oversized: false,
    blocks: { [exerciseId]: null },
  });
  mocks.markedBlockIds.mockReset().mockResolvedValue([]);
  mocks.sttStatus.mockReset().mockResolvedValue({ configured: false });
});

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  if (scrollIntoViewDescriptor) {
    Object.defineProperty(
      HTMLElement.prototype,
      "scrollIntoView",
      scrollIntoViewDescriptor,
    );
  } else {
    Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  }
});

describe("reader navigation and exercise actions", () => {
  it("keeps exercise actions outside measured content and preserves measured page identity at a page boundary", async () => {
    const baseline = await renderReader(boundaryAst, undefined, false);
    const baselineRoot = mounted[mounted.length - 1]?.root;
    const initialFlow = baseline.querySelector<HTMLElement>(
      ".reader-measure .reader-flow",
    );
    if (!baselineRoot || !initialFlow) {
      throw new Error("Reader baseline was not mounted");
    }
    const baselineMeasuredLayout = measureAtPageBoundary(initialFlow);
    expect(
      baselineMeasuredLayout.pages.map(({ start, end }) => [start, end]),
    ).toEqual([
      [0, 3],
      [3, 4],
    ]);
    mocks.layout.id = baselineMeasuredLayout.id;
    mocks.layout.baseId = baselineMeasuredLayout.baseId;
    mocks.layout.pages.splice(
      0,
      mocks.layout.pages.length,
      ...baselineMeasuredLayout.pages,
    );
    await act(async () => {
      baselineRoot.render(
        <DocumentView
          key="measured-baseline"
          ast={boundaryAst}
          revisionId={revisionId}
        />,
      );
      await Promise.resolve();
    });
    const baselineFlow = baseline.querySelector<HTMLElement>(
      ".reader-measure .reader-flow",
    );
    if (!baselineFlow) throw new Error("Measured baseline flow is missing");
    const baselineGeometry = pageGeometry(baseline);
    const baselinePosition = window.localStorage.getItem(
      `lemma-reading:${baselineGeometry.layoutId}`,
    );
    expect(baselinePosition).toBe("0");
    const container = await renderReader(boundaryAst);
    const page = container.querySelector<HTMLElement>(".reader-page");
    const measured = container.querySelector<HTMLElement>(
      ".reader-measure .reader-flow",
    );
    const actions = container.querySelector<HTMLElement>(".exercise-actions");
    expect(page?.getAttribute("data-page-id")).toBe(
      baselineMeasuredLayout.pages[0]?.id,
    );
    expect(page?.getAttribute("data-layout-id")).toBe(
      baselineMeasuredLayout.id,
    );
    expect(pageGeometry(container)).toEqual(baselineGeometry);
    expect(measured?.innerHTML).toBe(baselineFlow.innerHTML);
    expect(measured).not.toBeNull();
    if (!measured) throw new Error("Measured Reader flow is missing");
    expect(measureAtPageBoundary(measured)).toEqual(baselineMeasuredLayout);
    expect(actions).not.toBeNull();
    expect(measured?.querySelector(".exercise-actions")).toBeNull();
    expect(page?.querySelector(".exercise-actions")).toBeNull();
    expect(actions?.closest(".reader-page, .reader-measure")).toBeNull();
    expect(
      actions?.previousElementSibling?.classList.contains(
        "reader-paper-scroll",
      ),
    ).toBe(true);
    expect(
      [...(measured?.querySelectorAll<HTMLElement>(".reader-page-block") ?? [])]
        .map((block) => block.getAttribute("data-layout-item"))
        .slice(0, 3),
    ).toEqual(
      [
        ...(page?.querySelectorAll<HTMLElement>(".reader-page-block") ?? []),
      ].map((block) => block.getAttribute("data-layout-item")),
    );

    const before = pageGeometry(container);
    const readingKey = `lemma-reading:${before.layoutId}`;
    const savedPosition = window.localStorage.getItem(readingKey);
    expect(savedPosition).toBe(baselinePosition);
    const action = [
      ...container.querySelectorAll<HTMLButtonElement>(
        ".exercise-actions button",
      ),
    ].find((button) => button.textContent?.trim() === "Demander un indice");
    expect(action).toBeDefined();
    act(() => action?.click());
    expect(container.querySelector('[data-testid="ask-panel"]')).not.toBeNull();
    expect(pageGeometry(container)).toEqual(before);
    expect(window.localStorage.getItem(readingKey)).toBe(savedPosition);
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("adds an admitted Ask block despite a late empty index response without refetching", async () => {
    const initialRead = deferred<string[]>();
    mocks.markedBlockIds.mockReturnValueOnce(initialRead.promise);
    const container = await renderReader();
    expect(mocks.markedBlockIds).toHaveBeenCalledTimes(1);

    const exerciseAction = container.querySelector<HTMLButtonElement>(
      ".exercise-actions button",
    );
    act(() => exerciseAction?.click());
    const submit = container.querySelector<HTMLButtonElement>(
      '[data-testid="ask-submit"]',
    );
    await act(async () => {
      submit?.click();
      await Promise.resolve();
    });
    expect(mocks.submit).toHaveBeenCalledTimes(1);

    const indicator = container.querySelector<HTMLButtonElement>(
      ".reader-page-indicator",
    );
    act(() => indicator?.click());
    const filter = [
      ...container.querySelectorAll<HTMLButtonElement>("button"),
    ].find((button) => button.textContent?.trim() === "Ask exchanges only");
    act(() => filter?.click());
    expect(
      [
        ...container.querySelectorAll<HTMLElement>(
          ".reader-navigation .reader-toc-page",
        ),
      ].map((element) => element.textContent?.trim()),
    ).toContain("Page 1 · Ask");

    await act(async () => {
      initialRead.resolve([]);
      await initialRead.promise;
    });
    expect(
      [
        ...container.querySelectorAll<HTMLElement>(
          ".reader-navigation .reader-toc-page",
        ),
      ].map((element) => element.textContent?.trim()),
    ).toContain("Page 1 · Ask");
    expect(mocks.markedBlockIds).toHaveBeenCalledTimes(1);
  });

  it("distinguishes Ask-index loading, empty, error and offline states", async () => {
    const initialRead = deferred<string[]>();
    mocks.markedBlockIds.mockReturnValueOnce(initialRead.promise);
    const loadingContainer = await renderReader();
    const loadingIndicator = loadingContainer.querySelector<HTMLButtonElement>(
      ".reader-page-indicator",
    );
    act(() => loadingIndicator?.click());
    expect(
      loadingContainer.querySelector('[role="status"]')?.textContent,
    ).toContain("Loading Ask exchanges…");
    await act(async () => {
      initialRead.resolve([]);
      await initialRead.promise;
    });
    expect(
      loadingContainer.querySelector('[role="status"]')?.textContent,
    ).toContain("No Ask exchanges yet.");

    mocks.markedBlockIds.mockRejectedValueOnce(
      new Error("network unavailable"),
    );
    const failedContainer = await renderReader();
    await act(async () => {
      await Promise.resolve();
    });
    const failedIndicator = failedContainer.querySelector<HTMLButtonElement>(
      ".reader-page-indicator",
    );
    act(() => failedIndicator?.click());
    expect(
      failedContainer.querySelector('[role="status"]')?.textContent,
    ).toContain("Could not load Ask exchanges.");

    const callsBeforeOffline = mocks.markedBlockIds.mock.calls.length;
    const offlineContainer = await renderReader(ast, true);
    const offlineIndicator = offlineContainer.querySelector<HTMLButtonElement>(
      ".reader-page-indicator",
    );
    act(() => offlineIndicator?.click());
    expect(
      offlineContainer.querySelector('[role="status"]')?.textContent,
    ).toContain("Ask index unavailable offline.");
    expect(mocks.markedBlockIds).toHaveBeenCalledTimes(callsBeforeOffline);
  });

  it("does not let a late old-scope Ask admission replace current markers", async () => {
    const pendingSubmission = deferred<unknown>();
    mocks.submit.mockReturnValueOnce(pendingSubmission.promise);
    mocks.markedBlockIds
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([exerciseId]);
    const container = await renderReader();
    const action = container.querySelector<HTMLButtonElement>(
      ".exercise-actions button",
    );
    act(() => action?.click());
    const submit = container.querySelector<HTMLButtonElement>(
      '[data-testid="ask-submit"]',
    );
    await act(async () => {
      submit?.click();
      await Promise.resolve();
    });
    expect(mocks.submit).toHaveBeenCalledTimes(1);

    const root = mounted[mounted.length - 1]?.root;
    if (!root) throw new Error("Reader root was not mounted");
    const otherRevision = "00000000-0000-4000-8000-000000000302";
    await act(async () => {
      root.render(
        <DocumentView
          ast={ast}
          revisionId={otherRevision}
          documentId={documentId}
        />,
      );
      await Promise.resolve();
    });

    const indicator = container.querySelector<HTMLButtonElement>(
      ".reader-page-indicator",
    );
    act(() => indicator?.click());
    const filter = [
      ...container.querySelectorAll<HTMLButtonElement>("button"),
    ].find((button) => button.textContent?.trim() === "Ask exchanges only");
    act(() => filter?.click());
    expect(
      [...container.querySelectorAll<HTMLElement>(".reader-toc-page")].map(
        (element) => element.textContent?.trim(),
      ),
    ).toContain("Page 1 · Ask");

    await act(async () => {
      pendingSubmission.resolve({
        id: runId,
        documentId,
        revisionId,
        blockId: exerciseId,
        question: "Question envoyée",
        attachments: [],
        status: "succeeded",
        answer: null,
        errorCode: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        completedAt: "2026-01-01T00:00:01.000Z",
      });
      await pendingSubmission.promise;
    });
    expect(
      [...container.querySelectorAll<HTMLElement>(".reader-toc-page")].map(
        (element) => element.textContent?.trim(),
      ),
    ).toContain("Page 1 · Ask");
  });

  it("does not carry a late Ask index response across a revision change", async () => {
    const oldRead = deferred<string[]>();
    const currentRead = deferred<string[]>();
    mocks.markedBlockIds
      .mockReturnValueOnce(oldRead.promise)
      .mockReturnValueOnce(currentRead.promise);
    const container = await renderReader();
    const root = mounted[mounted.length - 1]?.root;
    if (!root) throw new Error("Reader root was not mounted");
    const otherRevision = "00000000-0000-4000-8000-000000000302";
    await act(async () => {
      root.render(
        <DocumentView
          ast={ast}
          revisionId={otherRevision}
          documentId={documentId}
        />,
      );
      await Promise.resolve();
    });
    expect(mocks.markedBlockIds).toHaveBeenNthCalledWith(
      2,
      documentId,
      otherRevision,
    );

    await act(async () => {
      oldRead.resolve([exerciseId]);
      await oldRead.promise;
    });
    const indicator = container.querySelector<HTMLButtonElement>(
      ".reader-page-indicator",
    );
    act(() => indicator?.click());
    expect(
      [
        ...container.querySelectorAll<HTMLElement>(
          ".reader-navigation .reader-toc-page",
        ),
      ].map((element) => element.textContent?.trim()),
    ).not.toContain("Page 1 · Ask");

    await act(async () => {
      currentRead.resolve([]);
      await currentRead.promise;
    });
    expect(
      [
        ...container.querySelectorAll<HTMLElement>(
          ".reader-navigation .reader-toc-page",
        ),
      ].map((element) => element.textContent?.trim()),
    ).not.toContain("Page 1 · Ask");
  });

  it("keeps layout identity and every visible block geometry unchanged when navigation opens and closes", async () => {
    const container = await renderReader();
    const before = pageGeometry(container);
    const indicator = container.querySelector<HTMLButtonElement>(
      ".reader-page-indicator",
    );
    expect(indicator?.textContent).toBe("Page 1 of 1");

    act(() => indicator?.click());
    expect(
      container.querySelector(
        '[role="dialog"][aria-label="Table of contents"]',
      ),
    ).not.toBeNull();
    expect(pageGeometry(container)).toEqual(before);

    const close = [
      ...container.querySelectorAll<HTMLButtonElement>("button"),
    ].find((button) => button.textContent?.trim() === "Close");
    act(() => close?.click());
    expect(
      container.querySelector(
        '[role="dialog"][aria-label="Table of contents"]',
      ),
    ).toBeNull();
    expect(pageGeometry(container)).toEqual(before);
  });

  it.each([
    {
      label: "Demander un indice",
      initial: "Donne-moi un indice pour commencer sans révéler la solution.",
    },
    {
      label: "Soumettre ma résolution",
      initial: "Évalue ma démarche avec un retour structuré",
    },
  ])(
    "opens an editable $label draft without submitting",
    async ({ label, initial }) => {
      const container = await renderReader();
      const action = [
        ...container.querySelectorAll<HTMLButtonElement>(
          ".exercise-actions button",
        ),
      ].find((button) => button.textContent?.trim() === label);
      expect(action).toBeDefined();
      act(() => action?.click());

      const instructions = container.querySelector<HTMLTextAreaElement>(
        "#ask-exercise-instructions",
      );
      const textarea =
        container.querySelector<HTMLTextAreaElement>("#ask-question");
      expect(instructions?.value).toContain(initial);
      expect(textarea?.value).toBe("");
      expect(mocks.submit).not.toHaveBeenCalled();
      if (!instructions || !textarea)
        throw new Error("Exercise draft fields were not rendered");

      const setValue = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )?.set;
      setValue?.call(instructions, `${initial} modifié par l’apprenant`);
      await act(async () => {
        instructions.dispatchEvent(new Event("input", { bubbles: true }));
        await Promise.resolve();
      });
      setValue?.call(textarea, "Mon raisonnement dicté.");
      await act(async () => {
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
        await Promise.resolve();
      });
      expect(instructions.value).toContain("modifié par l’apprenant");
      expect(textarea.value).toBe("Mon raisonnement dicté.");
      expect(mocks.submit).not.toHaveBeenCalled();

      const submit = container.querySelector<HTMLButtonElement>(
        '[data-testid="ask-submit"]',
      );
      expect(submit?.disabled).toBe(false);
      await act(async () => {
        submit?.click();
        await Promise.resolve();
      });
      expect(mocks.submit).toHaveBeenCalledTimes(1);
      const submitted = mocks.submit.mock.calls[0]?.[0] as
        { question: string } | undefined;
      expect(submitted?.question).toContain("modifié par l’apprenant");
      expect(submitted?.question).toContain("Mon raisonnement dicté.");
    },
  );
});
