import { useEffect, useState } from "react";
import type { RunDetail } from "@lemma/contracts";
import { isCancelable, isTerminal, runsApi } from "./api";
import { formatDate } from "./format";
import { Card, ErrorBox, RunStatusBadge, Spinner } from "./ui";

interface Props {
  runId: string;
  onUpdate?: (run: RunDetail) => void;
  compact?: boolean;
}

const POLL_INTERVAL_MS = 1500;

/** Fetches a run and polls while non-terminal; supports cancel. */
export function RunPanel({ runId, onUpdate, compact }: Props) {
  const [run, setRun] = useState<RunDetail | null>(null);
  const [error, setError] = useState("");
  const [cancelling, setCancelling] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;

    async function fetchRun() {
      try {
        const detail = await runsApi.detail(runId);
        if (cancelled) return;
        setRun(detail);
        onUpdate?.(detail);
        if (isTerminal(detail.status)) return;
        timer = window.setTimeout(fetchRun, POLL_INTERVAL_MS);
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "Failed to load run");
      }
    }

    void fetchRun();
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [runId, onUpdate]);

  async function cancel() {
    if (!run || cancelling) return;
    setCancelling(true);
    setError("");
    try {
      const updated = await runsApi.cancel(run.id);
      setRun(updated);
      onUpdate?.(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Cancel failed");
    } finally {
      setCancelling(false);
    }
  }

  if (error && !run) return <ErrorBox message={error} />;

  return (
    <Card
      title={compact ? `Run ${shortId(runId)}` : "Diagnostic run"}
      actions={run && <RunStatusBadge status={run.status} />}
    >
      <ErrorBox message={error} />
      {!run ? (
        <Spinner label="Loading run…" />
      ) : (
        <div className="stack">
          <dl className="kv">
            <div>
              <dt>Run ID</dt>
              <dd className="mono">{run.id}</dd>
            </div>
            <div>
              <dt>Created</dt>
              <dd>{formatDate(run.createdAt)}</dd>
            </div>
            {run.startedAt && (
              <div>
                <dt>Started</dt>
                <dd>{formatDate(run.startedAt)}</dd>
              </div>
            )}
            {run.completedAt && (
              <div>
                <dt>Completed</dt>
                <dd>{formatDate(run.completedAt)}</dd>
              </div>
            )}
            <div>
              <dt>Route</dt>
              <dd>
                {run.providerName ?? "—"} / {run.modelName ?? "—"}
              </dd>
            </div>
          </dl>
          {isCancelable(run.status) && (
            <button className="danger" onClick={cancel} disabled={cancelling}>
              {cancelling ? "Cancelling…" : "Cancel run"}
            </button>
          )}
          {compact && !isTerminal(run.status) && (
            <Spinner label="Waiting for result…" />
          )}
          {isTerminal(run.status) && <ResultBody run={run} />}
        </div>
      )}
    </Card>
  );
}

function shortId(id: string): string {
  return id.length > 12 ? `${id.slice(0, 12)}…` : id;
}

function ResultBody({ run }: { run: RunDetail }) {
  if (run.status === "failed") {
    return (
      <p className="error">
        {run.errorCode
          ? `Diagnostic failed: ${run.errorCode}`
          : "The diagnostic run failed."}
      </p>
    );
  }
  if (run.status === "cancelled") {
    return (
      <p className="muted">This run was cancelled before producing a result.</p>
    );
  }
  if (run.result?.text) {
    return (
      <div className="stack">
        <pre className="result mono" data-testid="run-result">
          {run.result.text}
        </pre>
        {run.usage &&
          (run.usage.inputTokens !== null ||
            run.usage.outputTokens !== null) && (
            <p className="muted small">{usageLine(run)}</p>
          )}
      </div>
    );
  }
  return <Spinner label="Waiting for result…" />;
}

function usageLine(run: RunDetail): string {
  const u = run.usage;
  if (!u) return "";
  const tokens: string[] = [];
  if (u.inputTokens !== null) tokens.push(`${u.inputTokens} in`);
  if (u.outputTokens !== null) tokens.push(`${u.outputTokens} out`);
  const cost = u.costUsd !== null ? ` · $${u.costUsd.toFixed(4)}` : "";
  const label = tokens.length ? tokens.join(" / ") : "usage";
  return `${label}${cost}`;
}
