import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type TouchEvent,
} from "react";
import type { DocumentAst } from "@lemma/contracts";
import { MathExpression, TextWithMath } from "./rendering/answerRendering";
import {
  BOOX_VIEWPORT,
  mapBlockIdsToPages,
  mapHeadingsToPages,
  measureLayout,
  type ReaderLayout,
} from "./readerLayout";
import { scheduleMeasurement } from "./measureSchedule";

import { AskPanel, blockExcerpt } from "./AskPanel";
import { askApi } from "./api";
import { useAuth } from "./auth";
import {
  inkBridgeAvailable,
  onInkOut,
  resolveSelection,
  sendClear,
  sendHello,
  sendPanel,
  sendLeave,
  sendPage,
  sendSelectionMode,
  sendSyncRetry,
  type SelectionSnapshotMsg,
} from "./inkBridge";
import { startInkSyncTransport } from "./inkSyncTransport";
import { renderSelectionCrop, type CropResult } from "./selectionCrop";
import { fencePageKey, sanitizePageKeyComponent } from "./attachmentPrep";

/** Experimental remote annotation sync (P1.2-D1 v2), disabled by default. */
const INK_SYNC_ENABLED = import.meta.env["VITE_INK_SYNC"] === "true";

type Block = DocumentAst["blocks"][number];

type ExerciseAction = "hint" | "evaluate";

type AskMarkers = {
  scope: string;
  status: "loading" | "ready" | "error";
  ids: ReadonlySet<string>;
};

function BlockView({ block }: { block: Block }) {
  switch (block.type) {
    case "heading":
      return block.level === 2 ? <h2>{block.text}</h2> : <h3>{block.text}</h3>;
    case "paragraph":
      return (
        <p>
          <TextWithMath text={block.text} />
        </p>
      );
    case "equation":
      return (
        <div className="block-equation">
          <MathExpression source={block.latex} display />
        </div>
      );
    case "code":
      return (
        <div className="block-code">
          {block.language && (
            <span className="block-code-lang">{block.language}</span>
          )}
          <pre>
            <code>{block.code}</code>
          </pre>
        </div>
      );
    case "example":
      return (
        <section className="block-example">
          <h4>{block.title}</h4>
          <p>
            <TextWithMath text={block.text} />
          </p>
        </section>
      );
    case "exercise":
      return (
        <section className="block-exercise">
          <h4>Exercise</h4>
          <p>
            <TextWithMath text={block.prompt} />
          </p>
        </section>
      );
  }
}

function Reader({
  ast,
  revisionId,
  byline,
  documentId,
  offline,
}: {
  ast: DocumentAst;
  revisionId: string;
  byline?: string;
  documentId?: string;
  offline?: boolean;
}) {
  const flow = useRef<HTMLDivElement>(null);
  const [measurement, setMeasurement] = useState<{
    ast: DocumentAst;
    revisionId: string;
    byline?: string;
    layout: ReaderLayout;
  } | null>(null);
  const layout =
    measurement?.ast === ast &&
    measurement.revisionId === revisionId &&
    measurement.byline === byline
      ? measurement.layout
      : null;
  const [position, setPosition] = useState({ layoutId: "", page: 0 });
  const [navigationOpen, setNavigationOpen] = useState(false);
  const [jumpPage, setJumpPage] = useState("1");
  const [askOnly, setAskOnly] = useState(false);
  const [askMarkers, setAskMarkers] = useState<AskMarkers | null>(null);
  const [exerciseAction, setExerciseAction] = useState<{
    anchor: string;
    action: ExerciseAction;
  } | null>(null);
  const navigationTriggerRef = useRef<HTMLButtonElement>(null);
  const navigationCloseRef = useRef<HTMLButtonElement>(null);
  // Semantic block selection for contextual Ask. Selection is a pure visual
  // state: it never touches the measure flow, pagination, layout id or block
  // geometry.
  const [selectedBlockId, setSelectedBlockId] = useState<string | null>(null);
  const { me } = useAuth();
  const articleRef = useRef<HTMLElement | null>(null);
  // Ink-driven Ask state (Android shell only; every bridge call is a no-op
  // in a desktop browser because window.lemmaInk does not exist there).
  const [inkCandidates, setInkCandidates] = useState<string[] | null>(null);
  const [inkNote, setInkNote] = useState<string | null>(null);
  // P1.2-D2: the immutable snapshot of the selected strokes, fenced to the
  // current document/revision (cleared on any anchor or page change).
  const [inkSnapshot, setInkSnapshot] = useState<SelectionSnapshotMsg | null>(
    null,
  );
  // P1.2-D2 review fix: an ambiguous (multi-block) selection keeps its snapshot
  // pending until the learner explicitly confirms the primary anchor block.
  const [pendingInkSnapshot, setPendingInkSnapshot] =
    useState<SelectionSnapshotMsg | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  // P1.2-D2 explicit multi-stroke selection mode (native marquee selection).
  const [selectMode, setSelectMode] = useState(false);
  const [syncStatus, setSyncStatus] = useState<{
    state: string;
    message: string | null;
  } | null>(null);
  const swipeStartRef = useRef<{
    x: number;
    y: number;
    time: number;
    scrollPositions: Array<{
      element: HTMLElement;
      left: number;
      max: number;
    }>;
  } | null>(null);
  const suppressClickUntilRef = useRef(0);
  const blocksById = useMemo(
    () => new Map(ast.blocks.map((block) => [block.id, block])),
    [ast.blocks],
  );
  // A different document or revision is a different reading anchor: drop any
  // stale selection so Ask state can never leak across anchors.
  useEffect(() => {
    setSelectedBlockId(null);
    setInkSnapshot(null);
    setExerciseAction(null);
  }, [documentId, revisionId, me?.id]);
  const markerScope = JSON.stringify([me?.id, documentId, revisionId]);
  const markerScopeRef = useRef(markerScope);
  useLayoutEffect(() => {
    markerScopeRef.current = markerScope;
  }, [markerScope]);
  const currentMarkers = askMarkers?.scope === markerScope ? askMarkers : null;
  const page = layout && position.layoutId === layout.id ? position.page : 0;
  const readingKey = layout ? `lemma-reading:${layout.id}` : "";
  const askEnabled = documentId !== undefined;
  const startExerciseAction = (blockId: string, action: ExerciseAction) => {
    setExerciseAction({
      anchor: `${documentId}/${revisionId}/${blockId}`,
      action,
    });
    setSelectedBlockId(blockId);
  };
  const items = [
    ...(byline
      ? [
          {
            id: null,
            key: "byline",
            heading: false,
            element: <p className="muted small">{byline}</p>,
          },
        ]
      : []),
    { id: null, key: "title", heading: true, element: <h1>{ast.title}</h1> },
    ...(ast.summary
      ? [
          {
            id: null,
            key: "summary",
            heading: false,
            element: <p className="lede">{ast.summary}</p>,
          },
        ]
      : []),
    ...ast.blocks.map((block) => ({
      id: block.id,
      key: block.id,
      heading: block.type === "heading",
      element: <BlockView block={block} />,
    })),
  ];

  useEffect(() => {
    if (!documentId) return;
    setAskMarkers((previous) => ({
      scope: markerScope,
      status: "loading",
      ids: previous?.scope === markerScope ? previous.ids : new Set<string>(),
    }));
    if (offline) return;
    let cancelled = false;
    void askApi
      .markedBlockIds(documentId, revisionId)
      .then((ids) => {
        if (cancelled) return;
        setAskMarkers((previous) => {
          const existing =
            previous?.scope === markerScope ? previous.ids : new Set<string>();
          return {
            scope: markerScope,
            status: "ready",
            ids: new Set([...existing, ...ids]),
          };
        });
      })
      .catch(() => {
        if (cancelled) return;
        setAskMarkers((previous) => ({
          scope: markerScope,
          status: "error",
          ids:
            previous?.scope === markerScope ? previous.ids : new Set<string>(),
        }));
      });
    return () => {
      cancelled = true;
    };
  }, [documentId, revisionId, markerScope, offline]);

  const onQuestionAdmitted = (id: string) => {
    if (markerScopeRef.current !== markerScope) return;
    setAskMarkers((previous) => {
      const sameScope = previous?.scope === markerScope;
      const ids = sameScope ? previous.ids : new Set<string>();
      return {
        scope: markerScope,
        status: sameScope ? previous.status : "loading",
        ids: ids.has(id) ? ids : new Set([...ids, id]),
      };
    });
  };

  useEffect(() => {
    // E-ink WebViews may never issue a BeginFrame (no vsync); the scheduler
    // falls back to a timer so pagination never stalls on a missing frame.
    return scheduleMeasurement(() => {
      if (flow.current) {
        setMeasurement({
          ast,
          revisionId,
          ...(byline === undefined ? {} : { byline }),
          layout: measureLayout(flow.current, revisionId, BOOX_VIEWPORT),
        });
      }
    });
  }, [ast, byline, revisionId]);

  useEffect(() => {
    if (!layout) return;
    const resolvedKey = `lemma-reading:${layout.id}`;
    const previousKey = `lemma-reading:${layout.baseId}`;
    try {
      const saved = window.localStorage.getItem(resolvedKey);
      const previous =
        saved === null ? window.localStorage.getItem(previousKey) : null;
      const stored = saved ?? previous;
      const value = stored === null ? 0 : Number(stored);
      const restored =
        Number.isSafeInteger(value) && value >= 0
          ? Math.min(value, Math.max(0, layout.pages.length - 1))
          : 0;
      setPosition({ layoutId: layout.id, page: restored });
      if (saved === null && previous !== null && restored === value) {
        window.localStorage.setItem(resolvedKey, String(restored));
        window.localStorage.removeItem(previousKey);
      }
    } catch {
      setPosition({ layoutId: layout.id, page: 0 });
    }
  }, [layout]);

  useEffect(() => {
    setJumpPage(String(page + 1));
  }, [page]);

  useEffect(() => {
    if (!layout || position.layoutId !== layout.id) return;
    try {
      window.localStorage.setItem(readingKey, String(page));
    } catch {
      /* Keep the current position in memory. */
    }
  }, [layout, page, position.layoutId, readingKey]);

  const current = layout?.pages[page];
  const visible = current ? items.slice(current.start, current.end) : [];
  const exercises = askEnabled
    ? visible.flatMap(({ id }) => {
        const block = id ? blocksById.get(id) : undefined;
        return block?.type === "exercise" ? [block] : [];
      })
    : [];
  const shellInk = inkBridgeAvailable() && askEnabled && !!me?.id;
  const headingPages = layout
    ? mapHeadingsToPages(
        ast.blocks.flatMap((block) =>
          block.type === "heading" ? [{ id: block.id, text: block.text }] : [],
        ),
        layout,
      )
    : [];
  const askPages = new Set(
    layout && currentMarkers
      ? mapBlockIdsToPages([...currentMarkers.ids], layout)
      : [],
  );

  // Announce the reading scope (account + immutable document identity) to the
  // native ink overlay so it can key local persistence, and send `leave` only
  // when leaving the document view or switching anchor (not on page flips).
  useEffect(() => {
    if (!shellInk || !documentId || !revisionId) return;
    sendHello(me?.id ?? null, documentId, revisionId, INK_SYNC_ENABLED);
    return () => sendLeave();
  }, [shellInk, documentId, revisionId, me?.id]);

  // Stateless relay for native-owned sync requests (P1.2-D1 v2). Holds no
  // durable state; cancelled on unmount/navigation.
  useEffect(() => {
    if (!shellInk || !INK_SYNC_ENABLED) return;
    return startInkSyncTransport();
  }, [shellInk]);

  // Report page geometry (CSS px, viewport-relative so scroll is included)
  // and the page-normalized block boxes whenever the page, layout, scroll or article
  // size changes. Block boxes are measured directly against the visible page element
  // so the ink frame and the block frame are the SAME reference (the layout's hidden
  // measure flow would be a different frame and offset the selection matching).
  useEffect(() => {
    if (!shellInk || !layout || !current || !documentId || !revisionId) return;
    let raf = 0;
    let lastKey = "";
    const send = () => {
      const el = articleRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      lastKey = `${rect.left.toFixed(1)},${rect.top.toFixed(1)},${rect.width.toFixed(1)},${rect.height.toFixed(1)}`;
      const clamp01 = (value: number) => Math.min(1, Math.max(0, value));
      const blocks = Array.from(
        el.querySelectorAll<HTMLElement>("[data-block-id]"),
      )
        .map((node) => {
          const id = node.getAttribute("data-block-id") ?? "";
          const r = node.getBoundingClientRect();
          const block = blocksById.get(id);
          return {
            id,
            text: block ? blockExcerpt(block) : "",
            box: [
              clamp01((r.left - rect.left) / rect.width),
              clamp01((r.top - rect.top) / rect.height),
              clamp01((r.right - rect.left) / rect.width),
              clamp01((r.bottom - rect.top) / rect.height),
            ] as [number, number, number, number],
          };
        })
        .filter((b) => b.id && b.box[2] > b.box[0] && b.box[3] > b.box[1]);
      sendPage({
        layoutId: layout.id,
        pageId: current.id,
        viewportW: document.documentElement.clientWidth,
        viewportH: document.documentElement.clientHeight,
        pageRect: [rect.left, rect.top, rect.right, rect.bottom],
        scrollX: window.scrollX,
        scrollY: window.scrollY,
        blocks,
      });
    };
    send();
    // Re-send whenever the page rect actually moves: scroll (capture phase also catches
    // nested scrollers), resize, article resize — plus a timer poll, because e-ink
    // WebViews may never issue a BeginFrame, so rAF alone can stall on the BOOX.
    const sendIfMoved = () => {
      if (document.hidden) return;
      const el = articleRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const key = `${rect.left.toFixed(1)},${rect.top.toFixed(1)},${rect.width.toFixed(1)},${rect.height.toFixed(1)}`;
      if (key === lastKey) return;
      lastKey = key;
      send();
    };
    const queued = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(sendIfMoved);
      sendIfMoved();
    };
    window.addEventListener("scroll", queued, { passive: true, capture: true });
    window.addEventListener("resize", queued);
    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(queued) : null;
    if (observer && articleRef.current) observer.observe(articleRef.current);
    const timer = window.setInterval(sendIfMoved, 300);
    return () => {
      cancelAnimationFrame(raf);
      window.clearInterval(timer);
      window.removeEventListener("scroll", queued, { capture: true });
      window.removeEventListener("resize", queued);
      observer?.disconnect();
    };
  }, [shellInk, layout, current, blocksById, documentId, revisionId]);

  // Native selection results: exactly one block opens the existing Ask panel;
  // several are an explicit ambiguity the learner resolves; zero is a note.
  // P1.2-D2 review fix: a selection event may carry the immutable stroke
  // snapshot; it is accepted only when its FULL PageKey (document, revision,
  // layout, page) matches the currently displayed page — a late event from
  // another page/layout of the same revision is rejected. An ambiguous
  // primary anchor keeps the snapshot pending until the learner explicitly
  // confirms a block; only then is the attachment attached.
  // Compare PageKey components in the same sanitized form the native shell
  // reports back in selection snapshots (slashes in the web layout id become
  // dashes natively).
  const layoutId = layout ? sanitizePageKeyComponent(layout.id) : undefined;
  const pageId = current ? sanitizePageKeyComponent(current.id) : undefined;
  useEffect(() => {
    if (!shellInk) return;
    return onInkOut((message) => {
      if (message.type === "selection") {
        // P1.2-D2 review fix: a snapshot-bearing event whose FULL PageKey
        // does not match the active page is stale — discard the ENTIRE
        // envelope. A delayed invalid event must not change the selected
        // block, clear the live attachment or open ambiguous candidates.
        // Bare legacy selection events (no snapshot) are processed as before.
        if (
          message.snapshot &&
          !fencePageKey(message.snapshot.pageKey, {
            documentId,
            revisionId,
            layoutId,
            pageId,
          })
        ) {
          return;
        }
        const snapshot = message.snapshot ?? null;
        const valid = new Set(ast.blocks.map((block) => block.id));
        const resolution = resolveSelection(message.blocks, valid);
        if (resolution.kind === "single") {
          setInkCandidates(null);
          setInkNote(null);
          setPendingInkSnapshot(null);
          setInkSnapshot(
            snapshot && snapshot.blocks.includes(resolution.blockId)
              ? snapshot
              : null,
          );
          setSelectedBlockId(resolution.blockId);
        } else if (resolution.kind === "ambiguous") {
          setInkCandidates(resolution.blockIds);
          setInkNote(null);
          setInkSnapshot(null);
          setPendingInkSnapshot(snapshot);
        } else {
          setInkCandidates(null);
          setInkSnapshot(null);
          setPendingInkSnapshot(null);
          setInkNote("No text block matched that ink selection.");
        }
      } else if (message.type === "inkState") {
        if (!message.enabled) {
          setInkNote(
            `Ink paused${message.reason ? `: ${message.reason}` : ""}`,
          );
        } else {
          setInkNote((prev) => (prev?.startsWith("Ink paused") ? null : prev));
        }
      } else if (message.type === "error") {
        setInkNote(message.message);
      } else if (message.type === "syncStatus") {
        setSyncStatus({ state: message.state, message: message.message });
        if (message.state === "conflict" || message.state === "error") {
          setInkNote(
            message.message ?? "Annotation synchronization needs attention.",
          );
        }
      }
    });
  }, [shellInk, ast, documentId, revisionId, layoutId, pageId]);

  // Stale ink results, snapshots (attached or pending confirmation) and
  // pending Clear confirmation must never survive a page, layout or anchor
  // switch — this also invalidates any in-flight crop preparation upstream.
  useEffect(() => {
    setSelectedBlockId(null);
    setExerciseAction(null);
    setInkCandidates(null);
    setInkNote(null);
    setInkSnapshot(null);
    setPendingInkSnapshot(null);
    setConfirmClear(false);
    // Selection mode is page-scoped: leaving the page/anchor turns it off
    // natively too (the marquee set is cleared on suspend).
    setSelectMode((prev) => {
      if (prev) sendSelectionMode(false);
      return false;
    });
  }, [documentId, revisionId, layoutId, page]);

  // Auto-reset the Clear ink confirmation after 4 seconds so an accidental first tap fades away.
  useEffect(() => {
    if (!confirmClear) return;
    const timer = window.setTimeout(() => setConfirmClear(false), 4000);
    return () => window.clearTimeout(timer);
  }, [confirmClear]);

  // Hardware keyboard & BOOX page-turner shortcuts (when not typing in a field).
  useEffect(() => {
    if (!layout) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (navigationOpen) {
        if (event.key === "Escape") {
          setNavigationOpen(false);
          navigationTriggerRef.current?.focus();
        }
        return;
      }
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        if (event.key === "Escape" && (selectedBlockId || inkCandidates)) {
          setSelectedBlockId(null);
          setInkCandidates(null);
        }
        return;
      }
      if (event.key === "Escape") {
        setSelectedBlockId(null);
        setInkCandidates(null);
      } else if (
        (event.key === "ArrowLeft" || event.key === "PageUp") &&
        page > 0
      ) {
        event.preventDefault();
        setPosition({ layoutId: layout.id, page: page - 1 });
      } else if (
        (event.key === "ArrowRight" || event.key === "PageDown") &&
        page < layout.pages.length - 1
      ) {
        event.preventDefault();
        setPosition({ layoutId: layout.id, page: page + 1 });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [layout, page, selectedBlockId, inkCandidates, navigationOpen]);

  // While the Ask panel or ambiguity chooser is open, tell the native overlay to
  // hide itself so ink never covers it and pen taps reach the dialog (strokes are
  // stored page-normalized and reappear on close).
  const overlayDialogOpen =
    navigationOpen ||
    !!selectedBlockId ||
    (inkCandidates !== null && inkCandidates.length > 0);
  useEffect(() => {
    if (shellInk) sendPanel(overlayDialogOpen);
  }, [shellInk, overlayDialogOpen]);
  useEffect(() => {
    if (navigationOpen) navigationCloseRef.current?.focus();
  }, [navigationOpen]);
  const selectedBlock = selectedBlockId
    ? (ast.blocks.find((block) => block.id === selectedBlockId) ?? null)
    : null;
  const activeExerciseAction =
    selectedBlock &&
    exerciseAction?.anchor === `${documentId}/${revisionId}/${selectedBlock.id}`
      ? exerciseAction.action
      : null;

  // P1.2-D2: renders the deterministic crop for a selection snapshot from the
  // frozen page element (the visible article), never a live screenshot.
  // Review fix: the crop is fenced to the FULL current PageKey — a snapshot
  // from another page or layout of the same revision is never rasterized
  // over the page the learner is looking at.
  const renderSelectionCropCallback = useCallback(
    async (snapshot: SelectionSnapshotMsg): Promise<CropResult | null> => {
      const el = articleRef.current;
      if (!el || !documentId || !revisionId) {
        throw new Error("The active page is not ready for attachment crop.");
      }
      if (
        !fencePageKey(snapshot.pageKey, {
          documentId,
          revisionId,
          layoutId,
          pageId,
        })
      ) {
        throw new Error("Selection belongs to another page or layout.");
      }
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        throw new Error("Visible page bounds are empty.");
      }
      return await renderSelectionCrop({
        article: el,
        pageRect: {
          left: rect.left,
          top: rect.top,
          width: rect.width,
          height: rect.height,
        },
        blockIds: snapshot.blocks.filter((id) => blocksById.has(id)),
        strokes: snapshot.strokes,
      });
    },
    [blocksById, documentId, revisionId, layoutId, pageId],
  );

  const horizontalScrollPositions = (target: EventTarget | null) => {
    const positions: Array<{
      element: HTMLElement;
      left: number;
      max: number;
    }> = [];
    let node = target instanceof HTMLElement ? target : null;
    const paperScroller = articleRef.current?.parentElement;
    while (node) {
      if (node.scrollWidth > node.clientWidth + 2) {
        positions.push({
          element: node,
          left: node.scrollLeft,
          max: node.scrollWidth - node.clientWidth,
        });
      }
      if (node === paperScroller) break;
      node = node.parentElement;
    }
    return positions;
  };

  const onPageTouchStart = (event: TouchEvent<HTMLElement>) => {
    if (
      !layout ||
      navigationOpen ||
      selectedBlockId ||
      (inkCandidates && inkCandidates.length > 0)
    ) {
      swipeStartRef.current = null;
      return;
    }
    if (event.touches.length !== 1) {
      swipeStartRef.current = null;
      return;
    }
    const touch = event.touches[0] as
      ((typeof event.touches)[number] & { touchType?: string }) | undefined;
    if (!touch || touch.touchType === "stylus") {
      swipeStartRef.current = null;
      return;
    }
    swipeStartRef.current = {
      x: touch.clientX,
      y: touch.clientY,
      time: Date.now(),
      scrollPositions: horizontalScrollPositions(event.target),
    };
  };

  const onPageTouchMove = (event: TouchEvent<HTMLElement>) => {
    if (event.touches.length > 1) swipeStartRef.current = null;
  };

  const onPageTouchEnd = (event: TouchEvent<HTMLElement>) => {
    const start = swipeStartRef.current;
    swipeStartRef.current = null;
    if (!start || !layout) return;
    if (window.getSelection()?.toString()) return;
    const touch = event.changedTouches[0];
    if (!touch) return;
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    const dt = Date.now() - start.time;
    if (dt > 700 || Math.abs(dx) < 60 || Math.abs(dx) <= Math.abs(dy) * 1.5) {
      return;
    }
    const canPan = start.scrollPositions.some(({ left, max }) =>
      dx < 0 ? left < max - 2 : left > 2,
    );
    const didPan = start.scrollPositions.some(
      ({ element, left }) => Math.abs(element.scrollLeft - left) > 1,
    );
    if (canPan || didPan) return;
    if (dx < 0 && page < layout.pages.length - 1) {
      suppressClickUntilRef.current = Date.now() + 350;
      setPosition({ layoutId: layout.id, page: page + 1 });
    } else if (dx > 0 && page > 0) {
      suppressClickUntilRef.current = Date.now() + 350;
      setPosition({ layoutId: layout.id, page: page - 1 });
    }
  };

  const totalPages = layout?.pages.length ?? 0;
  const jumpValue = Number(jumpPage);
  const jumpValid =
    Number.isSafeInteger(jumpValue) &&
    jumpValue >= 1 &&
    jumpValue <= totalPages;
  const visiblePages = Array.from(
    { length: totalPages },
    (_, index) => index + 1,
  ).filter((pageNumber) => !askOnly || askPages.has(pageNumber));
  const closeNavigation = () => {
    setNavigationOpen(false);
    navigationTriggerRef.current?.focus();
  };
  const jumpToPage = (pageNumber: number) => {
    if (!layout || pageNumber < 1 || pageNumber > layout.pages.length) return;
    setPosition({ layoutId: layout.id, page: pageNumber - 1 });
    closeNavigation();
  };

  return (
    <>
      <nav
        className="reader-controls"
        aria-label="Page navigation"
        aria-busy={!layout}
      >
        <button
          className="secondary"
          onClick={() =>
            layout &&
            setPosition({ layoutId: layout.id, page: Math.max(0, page - 1) })
          }
          disabled={!layout || page === 0}
        >
          Previous page
        </button>
        <button
          ref={navigationTriggerRef}
          className="secondary reader-page-indicator"
          type="button"
          aria-haspopup="dialog"
          aria-expanded={navigationOpen}
          onClick={() => setNavigationOpen(true)}
        >
          <span aria-live="polite">
            Page {layout ? page + 1 : "–"} of {layout?.pages.length ?? "–"}
          </span>
        </button>
        <button
          className="secondary"
          onClick={() =>
            layout &&
            setPosition({
              layoutId: layout.id,
              page: Math.min(layout.pages.length - 1, page + 1),
            })
          }
          disabled={!layout || page >= layout.pages.length - 1}
        >
          Next page
        </button>
        {shellInk &&
          (confirmClear ? (
            <div className="ink-clear-group">
              <button
                className="danger"
                onClick={() => {
                  sendClear();
                  setConfirmClear(false);
                }}
              >
                Confirm clear
              </button>
              <button
                className="secondary"
                onClick={() => setConfirmClear(false)}
              >
                Cancel
              </button>
            </div>
          ) : (
            <button className="secondary" onClick={() => setConfirmClear(true)}>
              Clear ink
            </button>
          ))}
        {shellInk && (
          <button
            className="secondary"
            data-testid="ink-select-mode"
            aria-pressed={selectMode}
            onClick={() => {
              const next = !selectMode;
              setSelectMode(next);
              sendSelectionMode(next);
              if (!next) {
                setInkSnapshot(null);
                setPendingInkSnapshot(null);
                setInkCandidates(null);
              }
            }}
          >
            {selectMode ? "Done selecting" : "Select ink"}
          </button>
        )}
        {shellInk && selectMode && (
          <span className="muted small" role="status">
            Draw a loop around the ink you want to ask about.
          </span>
        )}
        {shellInk && INK_SYNC_ENABLED && syncStatus && (
          <span className="ink-sync-status" aria-live="polite">
            Sync: {syncStatus.state}
            {(syncStatus.state === "conflict" ||
              syncStatus.state === "error") && (
              <button className="secondary" onClick={() => sendSyncRetry()}>
                Retry sync
              </button>
            )}
          </span>
        )}
      </nav>
      <div className="reader-measure" aria-hidden="true" inert>
        <div className="reader-flow document" ref={flow}>
          {items.map(({ id, element, heading, key }) => (
            <div
              className="reader-page-block"
              data-block-id={id ?? undefined}
              data-layout-item={key}
              data-heading={heading || undefined}
              key={key}
            >
              {element}
            </div>
          ))}
        </div>
      </div>
      {inkCandidates && inkCandidates.length > 0 && (
        <div
          className="ink-candidates"
          role="dialog"
          aria-label="Ink selection matched multiple blocks"
        >
          <span>
            Ink matched {inkCandidates.length} blocks — choose one to ask about.
          </span>
          {inkCandidates.map((id) => {
            const block = ast.blocks.find((candidate) => candidate.id === id);
            return (
              <button
                key={id}
                className="secondary"
                onClick={() => {
                  setSelectedBlockId(id);
                  setInkCandidates(null);
                  // Explicit confirmation of the ambiguous primary anchor:
                  // only now is the pending snapshot attached, and only if it
                  // covers the chosen block.
                  setInkSnapshot(
                    pendingInkSnapshot && pendingInkSnapshot.blocks.includes(id)
                      ? pendingInkSnapshot
                      : null,
                  );
                  setPendingInkSnapshot(null);
                }}
              >
                {block ? blockExcerpt(block) : id}
              </button>
            );
          })}
          <button
            className="secondary"
            onClick={() => {
              setInkCandidates(null);
              setPendingInkSnapshot(null);
            }}
          >
            Dismiss
          </button>
        </div>
      )}
      {inkNote && (
        <div className="ink-note" role="status">
          <span>{inkNote}</span>
          <button className="secondary" onClick={() => setInkNote(null)}>
            Dismiss
          </button>
        </div>
      )}
      {navigationOpen && (
        <aside
          className="reader-navigation"
          role="dialog"
          aria-label="Table of contents"
        >
          <div className="reader-navigation-head">
            <h2>Table of contents</h2>
            <button
              ref={navigationCloseRef}
              className="secondary"
              type="button"
              onClick={closeNavigation}
            >
              Close
            </button>
          </div>
          {layout ? (
            <>
              <progress
                className="reader-progress"
                aria-label="Reading progress"
                max={layout.pages.length}
                value={page + 1}
              />
              <p className="reader-progress-label">
                Page {page + 1} of {layout.pages.length}
              </p>
              <form
                className="reader-page-jump"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (jumpValid) jumpToPage(jumpValue);
                }}
              >
                <label htmlFor="reader-page-number">Page number</label>
                <input
                  id="reader-page-number"
                  type="number"
                  min={1}
                  max={layout.pages.length}
                  value={jumpPage}
                  onChange={(event) => setJumpPage(event.target.value)}
                />
                <button
                  className="secondary"
                  type="submit"
                  disabled={!jumpValid}
                >
                  Go
                </button>
              </form>
              {askEnabled && (
                <>
                  <button
                    className="secondary reader-navigation-filter"
                    type="button"
                    aria-pressed={askOnly}
                    onClick={() => setAskOnly(!askOnly)}
                  >
                    Ask exchanges only
                  </button>
                  <p className="muted small" role="status">
                    {offline
                      ? "Ask index unavailable offline."
                      : currentMarkers?.status === "error"
                        ? "Could not load Ask exchanges."
                        : currentMarkers?.status !== "ready"
                          ? "Loading Ask exchanges…"
                          : askPages.size === 0
                            ? "No Ask exchanges yet."
                            : ""}
                  </p>
                </>
              )}
              <nav aria-label="Table of contents entries">
                <ul className="reader-toc">
                  <li>
                    <button
                      className="secondary"
                      type="button"
                      onClick={() => jumpToPage(1)}
                    >
                      <span>{ast.title}</span>
                      <span className="reader-toc-page">
                        Page 1{askPages.has(1) ? " · Ask" : ""}
                      </span>
                    </button>
                  </li>
                  {headingPages
                    .filter((entry) => entry.page <= totalPages)
                    .map((entry) => (
                      <li key={entry.id}>
                        <button
                          className="secondary"
                          type="button"
                          onClick={() => jumpToPage(entry.page)}
                        >
                          <span>{entry.text}</span>
                          <span className="reader-toc-page">
                            Page {entry.page}
                            {askPages.has(entry.page) ? " · Ask" : ""}
                          </span>
                        </button>
                      </li>
                    ))}
                </ul>
              </nav>
              <section aria-label="Page index">
                <h3>Pages</h3>
                <ul className="reader-toc">
                  {visiblePages.map((pageNumber) => (
                    <li key={pageNumber}>
                      <button
                        className="secondary"
                        type="button"
                        aria-current={
                          pageNumber === page + 1 ? "page" : undefined
                        }
                        onClick={() => jumpToPage(pageNumber)}
                      >
                        Page {pageNumber}
                        {askPages.has(pageNumber) ? " · Ask" : ""}
                      </button>
                    </li>
                  ))}
                  {visiblePages.length === 0 &&
                    !offline &&
                    currentMarkers?.status === "ready" && (
                      <li className="muted small">No matching pages.</li>
                    )}
                </ul>
              </section>
            </>
          ) : (
            <p role="status">Measuring pages…</p>
          )}
        </aside>
      )}
      <div className="reader-paper-scroll">
        <article
          ref={articleRef}
          className={`document reader-page${current?.oversized ? " is-oversized" : ""}`}
          data-layout-id={layout?.id}
          data-page-id={current?.id}
          aria-label={`Page ${page + 1} of ${layout?.pages.length ?? "…"}`}
          onTouchStart={onPageTouchStart}
          onTouchMove={onPageTouchMove}
          onTouchEnd={onPageTouchEnd}
          onTouchCancel={() => {
            swipeStartRef.current = null;
          }}
        >
          {visible.map(({ id, element, key }) => (
            <div
              className={
                id && askEnabled
                  ? `reader-page-block is-selectable${selectedBlockId === id ? " is-selected" : ""}`
                  : "reader-page-block"
              }
              data-block-id={id ?? undefined}
              data-layout-item={key}
              data-geometry={
                id ? JSON.stringify(current?.blocks[id]) : undefined
              }
              onClick={
                id && askEnabled
                  ? () => {
                      if (Date.now() < suppressClickUntilRef.current) return;
                      setExerciseAction(null);
                      setSelectedBlockId(selectedBlockId === id ? null : id);
                    }
                  : undefined
              }
              key={key}
            >
              {element}
            </div>
          ))}
        </article>
      </div>
      {exercises.map((block, index) => {
        const excerpt = blockExcerpt(block);
        const label =
          exercises.length > 1 ? `Exercice ${index + 1} : ${excerpt}` : null;
        return (
          <div
            key={block.id}
            className="exercise-actions"
            role="group"
            aria-label={label ?? `Exercise: ${excerpt}`}
          >
            {label && <p className="exercise-actions-label small">{label}</p>}
            <button
              type="button"
              className="secondary"
              disabled={!!selectedBlock}
              onClick={() => startExerciseAction(block.id, "hint")}
            >
              Demander un indice
            </button>
            <button
              type="button"
              className="secondary"
              disabled={!!selectedBlock}
              onClick={() => startExerciseAction(block.id, "evaluate")}
            >
              Soumettre ma résolution
            </button>
          </div>
        );
      })}
      {askEnabled && selectedBlock && (
        <AskPanel
          key={`${me?.id}/${documentId}/${revisionId}/${selectedBlock.id}`}
          documentId={documentId}
          revisionId={revisionId}
          block={selectedBlock}
          {...(activeExerciseAction
            ? { initialExerciseAction: activeExerciseAction }
            : {})}
          onQuestionAdmitted={onQuestionAdmitted}
          {...(offline === undefined ? {} : { offline })}
          inkSnapshot={
            inkSnapshot &&
            fencePageKey(inkSnapshot.pageKey, {
              documentId,
              revisionId,
              layoutId,
              pageId,
            }) &&
            inkSnapshot.blocks.includes(selectedBlock.id)
              ? inkSnapshot
              : null
          }
          renderCrop={renderSelectionCropCallback}
          onClose={() => {
            setSelectedBlockId(null);
            setInkSnapshot(null);
            setExerciseAction(null);
          }}
        />
      )}
    </>
  );
}

export function DocumentView({
  ast,
  byline,
  revisionId,
  documentId,
  offline,
}: {
  ast: DocumentAst;
  byline?: string;
  revisionId?: string;
  documentId?: string;
  offline?: boolean;
}) {
  if (revisionId)
    return (
      <Reader
        ast={ast}
        revisionId={revisionId}
        {...(byline === undefined ? {} : { byline })}
        {...(documentId === undefined ? {} : { documentId })}
        {...(offline === undefined ? {} : { offline })}
      />
    );
  return (
    <article className="document">
      {byline && <p className="muted small">{byline}</p>}
      <h1>{ast.title}</h1>
      {ast.summary && <p className="lede">{ast.summary}</p>}
      {ast.blocks.map((block) => (
        <div data-block-id={block.id} key={block.id}>
          <BlockView block={block} />
        </div>
      ))}
    </article>
  );
}
