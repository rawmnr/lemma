import type { ReactNode } from "react";
import { runStatusKind, runStatusLabel } from "./api";
import type { RunStatus } from "./types";

export function Breadcrumb({
  parent,
  current,
}: {
  parent: { href: string; label: string };
  current: string;
}) {
  return (
    <nav className="editorial-breadcrumb" aria-label="Breadcrumb">
      <a href={parent.href}>{parent.label}</a>
      <span aria-hidden="true"> / </span>
      <span aria-current="page">{current}</span>
    </nav>
  );
}

export function Card({
  title,
  children,
  actions,
}: {
  title?: string;
  children: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <section className="card">
      {(title || actions) && (
        <div className="card-head">
          {title && <h2>{title}</h2>}
          {actions}
        </div>
      )}
      {children}
    </section>
  );
}

export function RunStatusBadge({ status }: { status: RunStatus }) {
  return (
    <span className={`badge badge-${runStatusKind(status)}`}>
      {runStatusLabel(status)}
    </span>
  );
}

export function ErrorBox({ message }: { message: string }) {
  if (!message) return null;
  return (
    <p className="error" role="alert">
      {message}
    </p>
  );
}

export function Spinner({ label }: { label: string }) {
  return (
    <p className="muted">
      <span className="spinner" aria-hidden="true" /> {label}
    </p>
  );
}

export function EmptyState({ message }: { message: string }) {
  return <p className="muted empty">{message}</p>;
}
