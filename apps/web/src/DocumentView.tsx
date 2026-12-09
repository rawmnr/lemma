import { Fragment, useEffect, useRef, useState } from "react";
import type { DocumentAst } from "@lemma/contracts";
import katex from "katex";
import katexCss from "katex/dist/katex.min.css?inline";
import {
  BOOX_VIEWPORT,
  measureLayout,
  type ReaderLayout,
} from "./readerLayout";

import { AskPanel } from "./AskPanel";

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
    let frame = 0;
    let timer = 0;
    let cancelled = false;
    let measured = false;
    const measure = () => {
      if (cancelled || measured || !flow.current) return;
      measured = true;
      setMeasurement({
        ast,
        revisionId,
        ...(byline === undefined ? {} : { byline }),
        layout: measureLayout(flow.current, revisionId, BOOX_VIEWPORT),
      });
    };
    void document.fonts.ready.then(() => {
      if (cancelled) return;
      // E-ink WebViews may never issue a BeginFrame (no vsync), so a missing
      // animation frame must not stall pagination: measure on the next frame
      // when one arrives, otherwise after a short fallback delay.
      frame = requestAnimationFrame(measure);
      timer = window.setTimeout(measure, 250);
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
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
  const selectedBlock = selectedBlockId
    ? (ast.blocks.find((block) => block.id === selectedBlockId) ?? null)
    : null;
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
      <article
        className={`document reader-page${current?.oversized ? " is-oversized" : ""}`}
        data-layout-id={layout?.id}
        data-page-id={current?.id}
        aria-label={`Page ${page + 1} of ${layout?.pages.length ?? "…"}`}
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
                ? () => setSelectedBlockId(selectedBlockId === id ? null : id)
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
