import { Fragment, useEffect, useRef, useState } from "react";
import type { DocumentAst } from "@lemma/contracts";
import katex from "katex";
import katexCss from "katex/dist/katex.min.css?inline";
import {
  BOOX_VIEWPORT,
  layoutId,
  measureLayout,
  type ReaderLayout,
} from "./readerLayout";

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

function TextWithMath({ text }: { text: string }) {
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
}: {
  ast: DocumentAst;
  revisionId: string;
  byline?: string;
}) {
  const flow = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<ReaderLayout | null>(null);
  const [page, setPage] = useState(0);
  const readingKey = `lemma-reading:${layoutId(revisionId, BOOX_VIEWPORT)}`;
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
    let cancelled = false;
    void document.fonts.ready.then(() => {
      if (cancelled) return;
      frame = requestAnimationFrame(() => {
        if (!cancelled && flow.current)
          setLayout(measureLayout(flow.current, revisionId, BOOX_VIEWPORT));
      });
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
    };
  }, [ast, revisionId]);

  useEffect(() => {
    setLayout(null);
    setPage(0);
    try {
      const saved = Number(window.localStorage.getItem(readingKey));
      if (Number.isSafeInteger(saved) && saved >= 0) setPage(saved);
    } catch {
      /* Reading does not depend on browser storage. */
    }
  }, [readingKey]);

  useEffect(() => {
    if (!layout) return;
    try {
      window.localStorage.setItem(readingKey, String(page));
    } catch {
      /* Keep the current position in memory. */
    }
  }, [layout, page, readingKey]);

  useEffect(() => {
    if (layout && page >= layout.pages.length)
      setPage(Math.max(0, layout.pages.length - 1));
  }, [layout, page]);

  const current = layout?.pages[page];
  const visible = current ? items.slice(current.start, current.end) : [];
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
          onClick={() => setPage((value) => Math.max(0, value - 1))}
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
            setPage((value) =>
              Math.min(layout ? layout.pages.length - 1 : value, value + 1),
            )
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
              data-block-id={id ?? undefined}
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
        {visible.map(({ id, element }, index) => (
          <div
            className="reader-page-block"
            data-block-id={id ?? undefined}
            data-geometry={id ? JSON.stringify(current?.blocks[id]) : undefined}
            key={id ?? `heading-${index}`}
          >
            {element}
          </div>
        ))}
      </article>
    </>
  );
}

export function DocumentView({
  ast,
  byline,
  revisionId,
}: {
  ast: DocumentAst;
  byline?: string;
  revisionId?: string;
}) {
  if (revisionId)
    return (
      <Reader
        ast={ast}
        revisionId={revisionId}
        {...(byline === undefined ? {} : { byline })}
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
