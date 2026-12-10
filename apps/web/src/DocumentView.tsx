import {
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  type TouchEvent,
} from "react";
import type { DocumentAst } from "@lemma/contracts";
import katex from "katex";
import katexCss from "katex/dist/katex.min.css?inline";
import {
  BOOX_VIEWPORT,
  measureLayout,
  type ReaderLayout,
} from "./readerLayout";
import { scheduleMeasurement } from "./measureSchedule";

import { AskPanel, blockExcerpt } from "./AskPanel";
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
  sendRestore,
  sendCommitted,
  sendOutboxStash,
  sendSynced,
  requestOutbox,
  inkScopeToken,
} from "./inkBridge";
import { inkAnnotationPayloadSchema } from "@lemma/contracts";
import {
  applyPageSnapshot,
  committedEmitSeq,
  exportOutbox,
  importOutbox,
  inkSyncSummary,
  stopInkSync,
  pageKeyOf,
  restoreChunks,
  restorePageInk,
  retryInkSync,
  syncInk,
  type InkSyncSummary,
  type NativeAnnotation,
} from "./annotationSync";

type Block = DocumentAst["blocks"][number];

function MathExpression({
  source,
  display = false,
}: {
  source: string;
  display?: boolean;
}) {
  try {
    const html = katex.renderToString(source, {
      displayMode: display,
      throwOnError: false,
      errorColor: "var(--muted)",
      trust: false,
      strict: "error",
      output: "htmlAndMathml",
    });
    return (
      <span
        className={display ? "math-display" : "math-inline"}
        dangerouslySetInnerHTML={{ __html: html }}
      />
    );
  } catch {
    return <span className="math-error">{source}</span>;
  }
}

export function TextWithMath({ text }: { text: string }) {
  // Display math $$...$$ is extracted first (it may span line breaks); inline
  // $...$ is then resolved within the remaining plain-text segments. Anything
  // malformed stays literal text and MathExpression falls back safely.
  const segments = text.split(/(\$\$[\s\S]+?\$\$)/g);
  return (
    <>
      {segments.map((segment, index) =>
        segment.length > 4 &&
        segment.startsWith("$$") &&
        segment.endsWith("$$") ? (
          <MathExpression key={index} source={segment.slice(2, -2)} display />
        ) : (
          <InlineTextWithMath key={index} text={segment} />
        ),
      )}
    </>
  );
}

function InlineTextWithMath({ text }: { text: string }) {
  const parts = text.split(/(?<!\\)\$([^$\n]+)(?<!\\)\$/g);
  return (
    <>
      {parts.map((part, index) =>
        index % 2 === 1 ? (
          <MathExpression key={index} source={part} />
        ) : (
          <Fragment key={index}>{part.replace(/\\\$/g, "$")}</Fragment>
        ),
      )}
    </>
  );
}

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
  const [confirmClear, setConfirmClear] = useState(false);
  // Annotation synchronization status (P1.2-D1): local/syncing/synced/failed
  // counts plus an explicit retry. Network work never runs on the ink path.
  const [inkSync, setInkSync] = useState<InkSyncSummary | null>(null);
  // Restore bookkeeping: a page is only marked restored after a successful
  // fetch, a failed restore stays pending for the next reconnect or retry, and
  // every async continuation is fenced by the authenticated reading scope.
  const syncGeneration = useRef(0);
  const restoredPages = useRef(new Set<string>());
  const restoringPages = useRef(new Set<string>());
  const pendingRestore = useRef<{
    documentId: string;
    revisionId: string;
    layoutId: string;
    pageId: string;
  } | null>(null);
  const retryRestore = useRef<(() => void) | null>(null);
  // Restore transfers awaiting native acceptance: a page is only "restored" once
  // the shell confirms it applied the whole transfer.
  const restoreTransfers = useRef(
    new Map<string, { key: string; pageId: string }>(),
  );
  const stashedOutbox = useRef(false);
  const swipeStartRef = useRef<{ x: number; y: number; time: number } | null>(
    null,
  );
  const suppressClickUntilRef = useRef(0);
  const blocksById = useMemo(
    () => new Map(ast.blocks.map((block) => [block.id, block])),
    [ast.blocks],
  );
  // A different document or revision is a different reading anchor: drop any
  // stale selection so Ask state can never leak across anchors.
  useEffect(() => {
    setSelectedBlockId(null);
  }, [documentId, revisionId]);
  const page = layout && position.layoutId === layout.id ? position.page : 0;
  const readingKey = layout ? `lemma-reading:${layout.id}` : "";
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
    if (!layout || position.layoutId !== layout.id) return;
    try {
      window.localStorage.setItem(readingKey, String(page));
    } catch {
      /* Keep the current position in memory. */
    }
  }, [layout, page, position.layoutId, readingKey]);

  const current = layout?.pages[page];
  const visible = current ? items.slice(current.start, current.end) : [];
  const askEnabled = documentId !== undefined;
  const shellInk = inkBridgeAvailable() && askEnabled && !!me?.id;

  // Announce the reading scope (account + immutable document identity) to the
  // native ink overlay so it can key local persistence, and send `leave` only
  // when leaving the document view or switching anchor (not on page flips).
  useEffect(() => {
    if (!shellInk || !documentId || !revisionId) return;
    sendHello(me?.id ?? null, documentId, revisionId);
    return () => sendLeave();
  }, [shellInk, documentId, revisionId, me?.id]);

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
      try {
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
      } catch {
        /* geometry not measurable yet; the next scroll/resize retries */
      }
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

  // Annotation synchronization (Android shell only). Native remains the local
  // capture source: it emits the page's annotation snapshots, this effect
  // enqueues them in the durable account-scoped outbox and syncs them without
  // blocking capture. Acknowledged ink is restored to native once per page
  // identity, and only for that exact document/revision/layout/page.
  useEffect(() => {
    const accountId = me?.id;
    if (!shellInk || !accountId || !layout || !documentId || !revisionId)
      return;
    const layoutToken = inkScopeToken(layout.id, 128);
    if (!layoutToken) return;
    const generation = (syncGeneration.current += 1);
    const live = () => syncGeneration.current === generation;
    const refresh = () => {
      if (live()) setInkSync(inkSyncSummary(accountId));
    };
    refresh();
    restoredPages.current = new Set();
    pendingRestore.current = null;

    const restoreFor = async (pageToken: string) => {
      const scope = {
        documentId,
        revisionId,
        layoutId: layoutToken,
        pageId: pageToken,
      };
      const key = pageKeyOf(scope);
      if (restoredPages.current.has(key) || restoringPages.current.has(key)) {
        return;
      }
      restoringPages.current.add(key);
      try {
        // The session fence reaches into the storage mutation: a restore that
        // completes after an account or origin switch writes nothing.
        const restored = await restorePageInk(accountId, scope, {}, live);
        if (!live()) return;
        refresh();
        if (restored.error) {
          // Not restored: keep it pending so a reconnect or an explicit retry
          // can try again, and never pretend the page is complete.
          pendingRestore.current = scope;
          setInkNote(`Ink restore pending: ${restored.error}`);
          return;
        }
        pendingRestore.current = null;
        const chunks = restoreChunks(restored.annotations);
        const transfer = `${key}#${Date.now().toString(36)}`;
        restoreTransfers.current.set(transfer, { key, pageId: pageToken });
        for (const chunk of chunks) {
          const position = chunks.indexOf(chunk);
          try {
            sendRestore({
              ...scope,
              ...chunk,
              transfer,
              index: position + 1,
              of: chunks.length,
              last: position === chunks.length - 1,
            });
          } catch (error) {
            restoreTransfers.current.delete(transfer);
            setInkNote(
              error instanceof Error
                ? error.message
                : "Restored ink could not be handed to the reader.",
            );
            return;
          }
        }
      } finally {
        restoringPages.current.delete(key);
      }
    };
    retryRestore.current = () => {
      const pending = pendingRestore.current;
      if (pending) void restoreFor(pending.pageId);
    };

    const unsubscribe = onInkOut((message) => {
      if (message.type === "restored") {
        const scope = {
          documentId: message.documentId,
          revisionId: message.revisionId,
          layoutId: message.layoutId,
          pageId: message.pageId,
        };
        const entry = restoreTransfers.current.get(message.transfer);
        if (!live() || !entry || pageKeyOf(scope) !== entry.key) return;
        restoreTransfers.current.delete(message.transfer);
        if (!message.accepted) {
          // Native refused (dirty page, conflicting ink): both states stay, the
          // page is not complete, and an explicit retry can reconcile it later.
          pendingRestore.current = scope;
          setInkNote(
            message.reason
              ? `Ink restore pending: ${message.reason}`
              : "The reader did not accept the restored ink.",
          );
          return;
        }
        restoredPages.current.add(entry.key);
        setInkNote(null);
        refresh();
        return;
      }
      if (message.type === "outbox") {
        if (!live() || stashedOutbox.current === false) return;
        try {
          const added = importOutbox(accountId, message.json);
          if (added > 0)
            setInkNote("Recovered unsent ink operations from the device.");
        } catch {
          /* unreadable queue: nothing is overwritten */
        }
        refresh();
        return;
      }
      if (message.type === "annotations") {
        if (
          message.documentId !== documentId ||
          message.revisionId !== revisionId
        ) {
          return;
        }
        const scope = {
          documentId: message.documentId,
          revisionId: message.revisionId,
          layoutId: message.layoutId,
          pageId: message.pageId,
        };
        const annotations: NativeAnnotation[] = [];
        let complete = message.complete;
        for (const entry of message.annotations) {
          const parsed = inkAnnotationPayloadSchema.safeParse(entry.payload);
          if (parsed.success)
            annotations.push({ id: entry.id, payload: parsed.data });
          else complete = false;
        }
        if (complete !== message.complete) {
          setInkNote(
            "Some ink could not be read back from the reader; nothing was deleted.",
          );
        }
        if (!live()) return;
        try {
          applyPageSnapshot(accountId, scope, annotations, {
            complete,
            emitSeq: message.emitSeq,
          });
        } catch (error) {
          // Never acknowledge a snapshot this device could not record.
          setInkNote(
            error instanceof Error
              ? error.message
              : "Ink could not be queued on this device.",
          );
          return;
        }
        refresh();
        if (complete && message.emitSeq > 0) {
          try {
            // A local handoff only: it says "queued on this device", never
            // "committed on the server".
            sendSynced({
              ...scope,
              accountId,
              emitSeq: message.emitSeq,
            });
            sendOutboxStash({ accountId, json: exportOutbox(accountId) });
          } catch {
            /* bridge closed mid-navigation: the outbox already holds the ink */
          }
        }
        void syncInk(accountId).then((result) => {
          if (!live()) return;
          refresh();
          if (result.failed) {
            setInkNote("Ink is saved on this device but not yet synchronized.");
            return;
          }
          try {
            sendOutboxStash({ accountId, json: exportOutbox(accountId) });
            // Only a proven, fully converged page is committed. A stale, rejected or
            // stopped drain, a missing acknowledgement or an incomplete snapshot
            // reports nothing, so the shell keeps its copy.
            const committed = committedEmitSeq(accountId, scope, {}, {
              acceptedEmitSeq: complete ? message.emitSeq : 0,
            });
            if (committed > 0)
              sendCommitted({ ...scope, accountId, emitSeq: committed });
          } catch {
            /* bridge closed: the next page open recomputes the same watermark */
          }
        });
        return;
      }
      if (message.type === "pageAccepted") {
        const pageToken = inkScopeToken(message.page, 128);
        if (pageToken) void restoreFor(pageToken);
        return;
      }
    });

    // Ask the shell for the mirrored outbox: browser storage may have been wiped
    // by a server switch, and those operations are still the only copy.
    if (!stashedOutbox.current) {
      stashedOutbox.current = true;
      try {
        requestOutbox(accountId);
      } catch {
        /* no bridge: nothing to recover */
      }
    }
    const onOnline = () => retryRestore.current?.();
    window.addEventListener("online", onOnline);
    return () => {
      unsubscribe();
      window.removeEventListener("online", onOnline);
      syncGeneration.current += 1;
      restoredPages.current = new Set();
      restoreTransfers.current.clear();
      stashedOutbox.current = false;
      // A stale synchronization or restore must not continue into the next
      // account/origin/page generation.
      if (accountId) stopInkSync(accountId);
    };
  }, [shellInk, me?.id, layout, documentId, revisionId]);

  // Pending work is retried whenever the connection returns or the reader
  // mounts, whether or not the outbox looks empty at that instant.
  useEffect(() => {
    const accountId = me?.id;
    if (!shellInk || !accountId) return;
    const refresh = () => setInkSync(inkSyncSummary(accountId));
    const retry = () => {
      void syncInk(accountId).then(() => refresh());
    };
    window.addEventListener("online", retry);
    retry();
    return () => window.removeEventListener("online", retry);
  }, [shellInk, me?.id]);

  // Native selection results: exactly one block opens the existing Ask panel;
  // several are an explicit ambiguity the learner resolves; zero is a note.
  useEffect(() => {
    if (!shellInk) return;
    return onInkOut((message) => {
      if (message.type === "selection") {
        const valid = new Set(ast.blocks.map((block) => block.id));
        const resolution = resolveSelection(message.blocks, valid);
        if (resolution.kind === "single") {
          setInkCandidates(null);
          setInkNote(null);
          setSelectedBlockId(resolution.blockId);
        } else if (resolution.kind === "ambiguous") {
          setInkCandidates(resolution.blockIds);
          setInkNote(null);
        } else {
          setInkCandidates(null);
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
      }
    });
  }, [shellInk, ast]);

  // Stale ink results and pending Clear confirmation must never survive a page or anchor switch.
  useEffect(() => {
    setInkCandidates(null);
    setInkNote(null);
    setConfirmClear(false);
  }, [documentId, revisionId, page]);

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
  }, [layout, page, selectedBlockId, inkCandidates]);

  // While the Ask panel or ambiguity chooser is open, tell the native overlay to
  // hide itself so ink never covers it and pen taps reach the dialog (strokes are
  // stored page-normalized and reappear on close).
  const overlayDialogOpen =
    !!selectedBlockId || (inkCandidates !== null && inkCandidates.length > 0);
  useEffect(() => {
    if (shellInk) sendPanel(overlayDialogOpen);
  }, [shellInk, overlayDialogOpen]);
  const selectedBlock = selectedBlockId
    ? (ast.blocks.find((block) => block.id === selectedBlockId) ?? null)
    : null;

  const hasScrollableXAncestor = (target: EventTarget | null): boolean => {
    let node = target instanceof HTMLElement ? target : null;
    while (node && node !== articleRef.current) {
      if (node.scrollWidth > node.clientWidth + 2) return true;
      node = node.parentElement;
    }
    return false;
  };

  const onPageTouchStart = (event: TouchEvent<HTMLElement>) => {
    if (
      !layout ||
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
    if (hasScrollableXAncestor(event.target)) {
      swipeStartRef.current = null;
      return;
    }
    swipeStartRef.current = {
      x: touch.clientX,
      y: touch.clientY,
      time: Date.now(),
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
    if (dx < 0 && page < layout.pages.length - 1) {
      suppressClickUntilRef.current = Date.now() + 350;
      setPosition({ layoutId: layout.id, page: page + 1 });
    } else if (dx > 0 && page > 0) {
      suppressClickUntilRef.current = Date.now() + 350;
      setPosition({ layoutId: layout.id, page: page - 1 });
    }
  };

  return (
    <>
      <style>{katexCss}</style>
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
        <span aria-live="polite">
          Page {layout ? page + 1 : "–"} of {layout?.pages.length ?? "–"}
        </span>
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
        {shellInk && inkSync && (inkSync.pending > 0 || inkSync.failed > 0) && (
          <span className="ink-sync" role="status">
            {inkSync.failed > 0
              ? `Ink sync failed (${inkSync.failed})`
              : `Ink pending (${inkSync.pending})`}
            <button
              className="secondary"
              onClick={() => {
                if (!me?.id) return;
                const accountId = me.id;
                // An explicit retry covers both directions: pending writes and a
                // restore that never reached this page.
                retryRestore.current?.();
                void retryInkSync(accountId).then(() =>
                  setInkSync(inkSyncSummary(accountId)),
                );
              }}
            >
              Retry ink sync
            </button>
          </span>
        )}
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
                }}
              >
                {block ? blockExcerpt(block) : id}
              </button>
            );
          })}
          <button className="secondary" onClick={() => setInkCandidates(null)}>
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
            data-geometry={id ? JSON.stringify(current?.blocks[id]) : undefined}
            onClick={
              id && askEnabled
                ? () => {
                    if (Date.now() < suppressClickUntilRef.current) return;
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
      {askEnabled && selectedBlock && (
        <AskPanel
          key={`${documentId}/${revisionId}/${selectedBlock.id}`}
          documentId={documentId}
          revisionId={revisionId}
          block={selectedBlock}
          {...(offline === undefined ? {} : { offline })}
          onClose={() => setSelectedBlockId(null)}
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
