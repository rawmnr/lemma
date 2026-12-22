import { useEffect, useState } from "react";
import type { RunDetail } from "@lemma/contracts";
import { isCancelable, isTerminal, runsApi } from "./api";
import { AnswerRenderer } from "./rendering/answerRendering";
import { formatDate, shortId } from "./format";
import { navigate } from "./router";
import { Card, ErrorBox, RunStatusBadge, Spinner } from "./ui";

interface Props {
  runId: string;
  onUpdate?: (run: RunDetail) => void;
  compact?: boolean;
}

const POLL_INTERVAL_MS = 1500;

export function RunPanel({ runId, onUpdate, compact }: Props) {
  const [run, setRun] = useState<RunDetail | null>(null);
  const [error, setError] = useState("");
  const [cancelling, setCancelling] = useState(false);
  const [retrying, setRetrying] = useState(false);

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

  // P2.0-D4: explicit bounded, idempotent retry of a failed reflection batch.
  async function retry() {
    if (!run || retrying) return;
    setRetrying(true);
    setError("");
    try {
      const updated = await runsApi.retry(run.id, crypto.randomUUID());
      setRun(updated);
      onUpdate?.(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Retry failed");
    } finally {
      setRetrying(false);
    }
  }

  if (error && !run) return <ErrorBox message={error} />;

  return (
    <Card
      title={
        compact
          ? `Run ${shortId(runId)}`
          : run
            ? run.runType === "document_generation"
              ? "Document run"
              : "Diagnostic run"
            : "Run"
      }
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
            {run.reflection && (
              <>
                <div>
                  <dt>Reflection batch</dt>
                  <dd>
                    {run.reflection.sourceRunIds.length} source{" "}
                    {run.reflection.sourceRunIds.length === 1 ? "run" : "runs"}{" "}
                    ({run.reflection.kind})
                  </dd>
                </div>
                {run.reflection.mutationOutcome && (
                  <div>
                    <dt>Mutation outcome</dt>
                    <dd>{run.reflection.mutationOutcome}</dd>
                  </div>
                )}
              </>
            )}
          </dl>
          {isCancelable(run.status) && (
            <button className="danger" onClick={cancel} disabled={cancelling}>
              {cancelling ? "Cancelling…" : "Cancel run"}
            </button>
          )}
          {run.reflection &&
            (run.status === "failed" || run.status === "cancelled") && (
              <button
                className="secondary"
                onClick={retry}
                disabled={retrying}
                data-testid="retry-reflection"
              >
                {retrying ? "Retrying…" : "Retry reflection"}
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

function ResultBody({ run }: { run: RunDetail }) {
  const isDocumentRun = run.runType === "document_generation";
  if (run.status === "failed") {
    return (
      <p className="error">
        {run.errorCode
          ? `${isDocumentRun ? "Document generation failed" : "Diagnostic failed"}: ${run.errorCode}`
          : isDocumentRun
            ? "The document run failed."
            : "The diagnostic run failed."}
      </p>
    );
  }
  if (run.status === "cancelled") {
    return (
      <p className="muted">This run was cancelled before producing a result.</p>
    );
  }
  if (isDocumentRun) {
    return (
      <div className="stack">
        <p className="ok">The lesson draft is ready.</p>
        <p className="muted small">
          Generated by {run.providerName ?? "—"} / {run.modelName ?? "—"} ·{" "}
          {formatDate(run.createdAt)}
        </p>
        <div className="actions">
          <button
            onClick={() => navigate(`/documents/drafts/${run.id}`)}
            data-testid="open-draft"
          >
            Open draft
          </button>
        </div>
      </div>
    );
  }
  if (run.result?.text) {
    return (
      <div className="stack">
        <div className="result" data-testid="run-result">
          <AnswerRenderer text={run.result.text} />
        </div>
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
