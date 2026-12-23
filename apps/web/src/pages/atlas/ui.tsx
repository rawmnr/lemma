import {
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type {
  GraphSkill,
  MasteryProjection,
  MasteryState,
} from "@lemma/contracts";
import { ApiError } from "../../api";
import {
  getRouteVisit,
  type AtlasContext,
  type AtlasSection,
} from "../../router";
import { AtlasRefresh, type PagedCollection } from "./data";

export const DEPTHS: Record<GraphSkill["depth"], string> = {
  foundational: "Foundational",
  intermediate: "Intermediate",
  advanced: "Advanced",
};

export const MASTERY_LABELS: Record<MasteryState, string> = {
  acquired: "Acquired",
  partial: "Partial",
  not_acquired: "Not acquired",
  unknown: "Unknown",
};
export function MasteryCircle({ state }: { state: MasteryState }) {
  return (
    <svg
      className="atlas-mastery-circle"
      viewBox="0 0 24 24"
      width="24"
      height="24"
      aria-hidden="true"
      focusable="false"
    >
      <circle
        cx="12"
        cy="12"
        r="9"
        fill={state === "acquired" ? "currentColor" : "none"}
        stroke="currentColor"
        strokeWidth="1.75"
        strokeDasharray={state === "unknown" ? "0 3.5" : undefined}
        strokeLinecap="round"
      />
      {state === "partial" && (
        <path d="M12 3a9 9 0 0 0 0 18Z" fill="currentColor" />
      )}
    </svg>
  );
}

export function MasteryMark({
  state,
  provenance,
  leading = true,
}: Pick<MasteryProjection, "state" | "provenance"> & { leading?: boolean }) {
  return (
    <span className="atlas-mastery">
      {leading && <MasteryCircle state={state} />}
      <span className="atlas-mastery-copy">
        <span className="atlas-mastery-label">{MASTERY_LABELS[state]}</span>
        {provenance && (
          <span className="atlas-provenance">{` · ${provenance}`}</span>
        )}
      </span>
    </span>
  );
}

export function atlasLink(
  section: AtlasSection,
  id: string,
  context: { [K in keyof AtlasContext]?: string | undefined } = {},
) {
  const query = new URLSearchParams();
  if (context.concept) query.set("concept", context.concept);
  if (context.domain) query.set("domain", context.domain);
  return `#/atlas/${section}/${encodeURIComponent(id)}${query.size ? `?${query}` : ""}`;
}

export type Crumb = { href: string; label: string };

export function Breadcrumbs({
  trail,
  current,
}: {
  trail: Crumb[];
  current: string;
}) {
  return (
    <nav className="atlas-crumbs" aria-label="Breadcrumb">
      <ol className="list">
        {[{ href: "#/atlas", label: "Atlas" }, ...trail].map(
          ({ href, label }) => (
            <li key={href}>
              <a href={href}>{label}</a>
            </li>
          ),
        )}
        <li aria-current="page">{current}</li>
      </ol>
    </nav>
  );
}

export function AtlasIntro({
  kind,
  title,
  children,
}: {
  kind: string;
  title: string;
  children?: ReactNode;
}) {
  const page = useContext(AtlasRefresh);
  return (
    <div className="intro">
      <div className="atlas-mastnote">
        <p className="kicker">{kind}</p>
        {page && (
          <button
            type="button"
            className="atlas-text-action"
            aria-disabled={page.pending}
            aria-busy={page.pending || undefined}
            onClick={() => {
              if (!page.pending) page.refresh();
            }}
          >
            Refresh page
          </button>
        )}
      </div>
      <h1 className="editorial-title">{title}</h1>
      {children}
    </div>
  );
}

export function AtlasRow({
  href,
  title,
  marker,
  children,
}: {
  href: string;
  title: string;
  marker?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <li>
      <a className="row-link editorial-row atlas-row" href={href}>
        {marker}
        <span className="row-main">
          <strong>{title}</strong>
          {children && <small>{children}</small>}
        </span>
        <span aria-hidden="true">›</span>
      </a>
    </li>
  );
}

export function focusAtlasHeading(id: string, scroll = true) {
  const heading = document.getElementById(id);
  heading?.focus({ preventScroll: true });
  if (scroll) heading?.scrollIntoView({ block: "start" });
}

export function SectionReturn() {
  return (
    <button
      type="button"
      className="atlas-text-action atlas-section-return"
      onClick={() => focusAtlasHeading("atlas-sections")}
    >
      Back to sections
    </button>
  );
}

function failure(label: string, error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 401)
      return `Sign-in could not be verified for ${label}.`;
    if (error.status === 403 || error.status === 404)
      return `Not available: ${label}.`;
    if (error.status === 0) return `Could not connect to load ${label}.`;
  }
  return `Could not load ${label}.`;
}

export function ReadStatus({
  read,
  label,
}: {
  read: {
    value?: unknown;
    pending: boolean;
    error?: unknown;
    quiet?: boolean | undefined;
    refresh: () => void;
    retry?: () => void;
  };
  label: string;
}) {
  if (read.pending && !read.quiet)
    return (
      <p className="atlas-status" role="status">
        {read.value === undefined ? "Loading" : "Refreshing"} {label}…
      </p>
    );
  if (!read.error) return null;
  return (
    <div className="notice" role="status">
      <p>
        {failure(label, read.error)}
        {read.value !== undefined && " Showing the last loaded data (stale)."}
      </p>
      <button
        type="button"
        className="secondary"
        onClick={() => (read.retry ?? read.refresh)()}
      >
        Retry {label}
      </button>
    </div>
  );
}

export function CollectionTitle({
  id,
  title,
  label,
  page,
}: {
  id: string;
  title: string;
  label: string;
  page: PagedCollection<unknown>;
}) {
  const [restoreHere] = useState(
    () => window.history.state?.atlasSection === id,
  );
  const restored = useRef(false);
  const { pending } = page;
  useEffect(() => {
    if (!restoreHere || pending || restored.current) return;
    const visit = getRouteVisit();
    // Traversal can reset focus and scroll while the new detail mounts. Use
    // the first settled collection layout, without replaying old cursors.
    const frame = window.requestAnimationFrame(() => {
      restored.current = true;
      if (
        getRouteVisit() === visit &&
        document.activeElement === document.body
      ) {
        focusAtlasHeading(id);
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [id, pending, restoreHere]);

  return (
    <>
      <h2 id={id} tabIndex={-1}>
        {title}
      </h2>
      {page.pending && (page.continuing || !page.items || page.refreshing) && (
        <p className="atlas-status" role="status">
          {page.continuing
            ? "Loading more"
            : page.refreshing
              ? "Refreshing"
              : "Loading"}{" "}
          {label}…
        </p>
      )}
      {page.error !== undefined && (
        <div className="notice" role="status">
          <p>
            {page.failedContinuation
              ? `Could not load more ${label}. Showing the pages already loaded.`
              : `${failure(label, page.error)}${page.items ? " Showing the last loaded data (stale)." : ""}`}
          </p>
          {!page.failedContinuation && (
            <button type="button" className="secondary" onClick={page.retry}>
              Retry {label}
            </button>
          )}
        </div>
      )}
      {!page.pending && page.error === undefined && page.nextAfter !== null && (
        <p className="atlas-status">More {label} available.</p>
      )}
    </>
  );
}

export function CollectionStatus({
  page,
  label,
  empty,
}: {
  page: PagedCollection<unknown>;
  label: string;
  empty: ReactNode;
}) {
  const control = useRef<HTMLButtonElement>(null);
  const hasMore =
    page.nextAfter !== null &&
    (page.error === undefined || page.failedContinuation);
  // Preserve focus through continuation. When the control disappears, keep
  // focus at the footer if there's a way back to sections there.
  const attach = useCallback((button: HTMLButtonElement | null) => {
    const prior = control.current;
    if (!button && prior && document.activeElement === prior) {
      const back = prior.parentElement?.nextElementSibling;
      if (
        back instanceof HTMLButtonElement &&
        back.matches(".atlas-section-return")
      )
        back.focus();
      else prior.closest("section")?.querySelector("h2")?.focus();
    }
    control.current = button;
  }, []);

  return (
    <>
      {!page.pending &&
        page.error === undefined &&
        page.items?.length === 0 && <p className="atlas-status">{empty}</p>}
      {hasMore && (
        <div className="controls">
          <button
            ref={attach}
            className="secondary"
            type="button"
            aria-disabled={page.pending}
            onClick={() => {
              if (page.pending) return;
              if (page.failedContinuation) page.retry();
              else page.more();
            }}
          >
            {page.failedContinuation ? "Retry" : "Load more"} {label}
          </button>
        </div>
      )}
    </>
  );
}
