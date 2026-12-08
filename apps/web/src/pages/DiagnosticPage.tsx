import { useCallback, useEffect, useState } from "react";
import type { RunDetail, RunSummary } from "@lemma/contracts";
import { runsApi } from "../api";
import { formatDate, plural } from "../format";
import { navigate } from "../router";
import { RunPanel } from "../RunPanel";
import { Card, EmptyState, ErrorBox, RunStatusBadge } from "../ui";

export function DiagnosticPage() {
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const [loadError, setLoadError] = useState("");

  const loadHistory = useCallback(async () => {
    try {
      const data = await runsApi.list({ type: "diagnostic" });
      setRuns(data);
      setLoadError("");
    } catch (err) {
      setLoadError(
        err instanceof Error ? err.message : "Failed to load history",
      );
    }
  }, []);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  async function submit() {
    if (submitting) return;
    setSubmitting(true);
    setSubmitError("");
    try {
      const idempotencyKey = crypto.randomUUID();
      const created = await runsApi.submit(idempotencyKey);
      setActiveId(created.id);
      setRuns((prev) => [created, ...prev]);
    } catch (err) {
      setSubmitError(
        err instanceof Error ? err.message : "Failed to start run",
      );
    } finally {
      setSubmitting(false);
    }
  }

  const onRunUpdate = useCallback((run: RunDetail) => {
    setRuns((prev) => prev.map((r) => (r.id === run.id ? run : r)));
  }, []);

  return (
    <div className="stack">
      <Card
        title="New diagnostic"
        actions={
          <button onClick={submit} disabled={submitting}>
            {submitting ? "Starting…" : "Run diagnostic"}
          </button>
        }
      >
        <p className="lede">
          Starts a fresh diagnostic with a client-generated idempotency key. The
          workspace tracks the run until it reaches a final state.
        </p>
        <ErrorBox message={submitError} />
      </Card>

      {activeId && <RunPanel runId={activeId} compact onUpdate={onRunUpdate} />}

      <Card
        title="Run history"
        actions={
          <span className="muted small">{plural(runs.length, "run")}</span>
        }
      >
        <ErrorBox message={loadError} />
        {runs.length === 0 && !loadError ? (
          <EmptyState message="Nothing here yet — start your first diagnostic above." />
        ) : (
          <ul className="list">
            {runs.map((run) => (
              <li key={run.id}>
                <button
                  className="row-link"
                  onClick={() => navigate(`/runs/${run.id}`)}
                >
                  <span className="mono">{run.id}</span>
                  <span className="muted small">
                    {formatDate(run.createdAt)}
                  </span>
                  <span className="muted small">
                    {run.providerName ?? "—"} / {run.modelName ?? "—"}
                  </span>
                  <RunStatusBadge status={run.status} />
                </button>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
