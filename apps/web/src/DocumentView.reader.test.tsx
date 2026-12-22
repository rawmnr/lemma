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
    ],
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
  return { ...actual, measureLayout: () => mocks.layout };
});

import { DocumentView } from "./DocumentView";

(globalThis as Record<string, unknown>)["IS_REACT_ACT_ENVIRONMENT"] = true;

const ast: DocumentAst = {
  version: 1,
  title: "Énergie",
  summary: "Une leçon.",
  blocks: [{ id: exerciseId, type: "exercise", prompt: "Calculer la force." }],
};

const mounted: Array<{ root: Root; container: HTMLElement }> = [];
const scrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  "scrollIntoView",
);

async function renderReader(): Promise<HTMLElement> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  await act(async () => {
    root.render(
      <DocumentView
        ast={ast}
        revisionId={revisionId}
        documentId={documentId}
      />,
    );
    await Promise.resolve();
  });
  return container;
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
      initial: "Voici mon raisonnement :",
    },
  ])(
    "opens an editable $label draft without submitting",
    async ({ label, initial }) => {
      const container = await renderReader();
      const action = [
        ...container.querySelectorAll<HTMLButtonElement>(
          ".reader-page .exercise-actions button",
        ),
      ].find((button) => button.textContent?.trim() === label);
      expect(action).toBeDefined();
      act(() => action?.click());

      const textarea =
        container.querySelector<HTMLTextAreaElement>("#ask-question");
      expect(textarea?.value).toContain(initial);
      expect(mocks.submit).not.toHaveBeenCalled();
      if (!textarea) throw new Error("Ask draft input was not rendered");

      const setValue = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )?.set;
      setValue?.call(textarea, `${initial} modifié par l’apprenant`);
      await act(async () => {
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
        await Promise.resolve();
      });
      expect(textarea.value).toContain("modifié par l’apprenant");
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
      expect(mocks.submit).toHaveBeenCalledWith(
        expect.objectContaining({
          question: expect.stringContaining("modifié par l’apprenant"),
        }),
      );
    },
  );
});
