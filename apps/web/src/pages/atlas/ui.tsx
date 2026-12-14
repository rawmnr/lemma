import type { ReactNode } from "react";
import type {
  GraphSkill,
  MasteryProjection,
  MasteryState,
} from "@lemma/contracts";
import { ApiError } from "../../api";
import type { AtlasContext, AtlasSection } from "../../router";
import type { PagedCollection } from "./data";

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
const GLYPHS: Record<MasteryState, string> = {
  acquired: "●",
  partial: "◐",
  not_acquired: "○",
  unknown: "◌",
};
const PROVENANCE = {
  inferred: "inferred",
  declared: "declared",
  demonstrated: "demonstrated",
} as const;

export function MasteryMark({
  state,
  provenance,
}: Pick<MasteryProjection, "state" | "provenance">) {
  return (
    <span className="atlas-mastery">
      <span aria-hidden="true">{GLYPHS[state]}</span>
      {MASTERY_LABELS[state]}
      {provenance && ` · ${PROVENANCE[provenance]}`}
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
  return (
    <div className="intro">
      <p className="kicker">{kind}</p>
      <h1 className="editorial-title">{title}</h1>
      {children}
    </div>
  );
}

export function AtlasRow({
  href,
  title,
  children,
}: {
  href: string;
  title: string;
  children?: ReactNode;
}) {
  return (
    <li>
      <a className="row-link editorial-row atlas-row" href={href}>
        <span className="row-main">
          <strong>{title}</strong>
          {children && <small>{children}</small>}
        </span>
        <span aria-hidden="true">›</span>
      </a>
    </li>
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
    refresh: () => void;
  };
  label: string;
}) {
  if (read.pending)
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
      <button type="button" className="secondary" onClick={read.refresh}>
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
  return (
    <div className="atlas-collection-heading">
      <h2 id={id}>{title}</h2>
      {page.items !== undefined &&
        !page.pending &&
        page.error === undefined && (
          <button
            type="button"
            className="atlas-text-action"
            aria-label={`Refresh ${label}`}
            onClick={page.refresh}
          >
            Refresh
          </button>
        )}
    </div>
  );
}

export function CollectionStatus({
  page,
  label,
  empty,
}: {
  page: PagedCollection<unknown>;
  label: string;
  empty: string;
}) {
  return (
    <>
      {page.pending && (
        <p className="atlas-status" role="status">
          {page.continuing
            ? "Loading more"
            : page.items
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
          <button type="button" className="secondary" onClick={page.retry}>
            Retry {label}
          </button>
        </div>
      )}
      {!page.pending &&
        page.error === undefined &&
        page.items?.length === 0 && <p className="atlas-status">{empty}</p>}
      {page.items &&
        page.error === undefined &&
        !page.pending &&
        page.nextAfter !== null && (
          <div className="controls">
            <button className="secondary" type="button" onClick={page.more}>
              Load more {label}
            </button>
          </div>
        )}
    </>
  );
}
