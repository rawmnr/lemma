import { useCallback, useEffect, useState } from "react";
import type { DocumentSummary, RunSummary } from "@lemma/contracts";
import { documentsApi, runsApi } from "../api";
import { useAuth } from "../auth";
import { listDownloads, type OfflineEntry } from "../offline";
import { formatDate, plural, shortId } from "../format";
import { navigate } from "../router";
import { Card, EmptyState, ErrorBox, RunStatusBadge, Spinner } from "../ui";

/** Cap on how many recent lesson runs are listed for reopening a draft. */
const MAX_DRAFT_RUNS = 10;

export function LibraryPage() {
  const { me, offline } = useAuth();
  const [prompt, setPrompt] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const [documents, setDocuments] = useState<DocumentSummary[] | null>(null);
  const [documentsError, setDocumentsError] = useState("");
  const [runs, setRuns] = useState<RunSummary[] | null>(null);
  const [runsError, setRunsError] = useState("");
  const [downloads, setDownloads] = useState<OfflineEntry[] | null>(null);
  const [downloadsError, setDownloadsError] = useState("");

  const loadLibrary = useCallback(async () => {
    try {
      setDocuments(await documentsApi.list());
      setDocumentsError("");
    } catch (err) {
      setDocumentsError(
        err instanceof Error ? err.message : "Failed to load library",
      );
    }
  }, []);

  const loadRuns = useCallback(async () => {
    try {
      setRuns(await runsApi.list({ type: "document_generation" }));
      setRunsError("");
    } catch (err) {
      setRunsError(
        err instanceof Error ? err.message : "Failed to load draft runs",
      );
    }
  }, []);

  useEffect(() => {
    void loadLibrary();
    void loadRuns();
    if (me) {
      setDownloadsError("");
      listDownloads(me.id)
        .then(setDownloads)
        .catch((err: unknown) => {
          setDownloads([]);
          setDownloadsError(
            err instanceof Error ? err.message : "Failed to load downloads",
          );
        });
    }
  }, [loadLibrary, loadRuns, me]);

  async function generate() {
    if (submitting) return;
    const trimmed = prompt.trim();
    if (!trimmed) {
      setSubmitError("Enter a learning prompt first.");
      return;
    }
    setSubmitting(true);
    setSubmitError("");
    try {
      const created = await runsApi.submitDocumentGeneration(
        crypto.randomUUID(),
        trimmed,
      );
      navigate(`/documents/drafts/${created.id}`);
    } catch (err) {
      setSubmitError(
        err instanceof Error ? err.message : "Failed to start lesson",
      );
    } finally {
      setSubmitting(false);
    }
  }

  const downloadedIds = new Set((downloads ?? []).map((entry) => entry.docId));

  return (
    <div className="stack">
      <Card title="New lesson">
        <p className="lede">
          Describe a learning goal and Lemma will draft a lesson with a
          configured writing model. Publishing adds the lesson to your private
          library.
        </p>
        <label htmlFor="learning-prompt">Learning prompt</label>
        <textarea
          id="learning-prompt"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder="e.g. Explain the product rule for derivatives, with worked examples and an exercise."
        />
        <div className="actions">
          <button onClick={generate} disabled={submitting || offline}>
            {submitting ? "Starting…" : "Generate lesson"}
          </button>
        </div>
        {offline && (
          <p className="muted small">
            Offline — lesson generation needs a connection.
          </p>
        )}
        <ErrorBox message={submitError} />
      </Card>

      <Card
        title="Library"
        actions={
          <span className="muted small">
            {documents ? plural(documents.length, "lesson") : ""}
          </span>
        }
      >
        <ErrorBox message={documentsError} />
        {documents === null && !documentsError ? (
          <Spinner label="Loading library…" />
        ) : documents === null || documents.length === 0 ? (
          <EmptyState message="No published lessons yet — publish a draft above." />
        ) : (
          <ul className="list">
            {documents.map((doc) => (
              <li key={doc.id}>
                <button
                  className="row-link"
                  onClick={() => navigate(`/documents/${doc.id}`)}
                >
                  <span className="row-main">
                    <span>{doc.title}</span>
                    <span className="muted small">
                      Published {formatDate(doc.publishedAt)}
                    </span>
                  </span>
                  {downloadedIds.has(doc.id) && (
                    <span className="badge">Offline</span>
                  )}
                </button>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card
        title="Downloaded for offline"
        actions={
          <span className="muted small">
            {downloads ? plural(downloads.length, "lesson") : ""}
          </span>
        }
      >
        <p className="muted small">
          Lessons stored on this device for offline reading. Cleared on sign out
          or account switch.
        </p>
        <ErrorBox message={downloadsError} />
        {downloads === null ? (
          <Spinner label="Checking downloads…" />
        ) : downloads.length === 0 ? (
          <EmptyState message="No downloads yet — open a lesson and choose “Download for offline”." />
        ) : (
          <ul className="list">
            {downloads.map((entry) => (
              <li key={entry.docId}>
                <button
                  className="row-link"
                  onClick={() => navigate(`/documents/${entry.docId}`)}
                >
                  <span className="row-main">
                    <span>{entry.title}</span>
                    <span className="muted small">
                      Downloaded {formatDate(entry.downloadedAt)}
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card
        title="Draft runs"
        actions={
          <span className="muted small">
            {runs
              ? plural(Math.min(runs.length, MAX_DRAFT_RUNS), "recent run")
              : ""}
          </span>
        }
      >
        <p className="muted small">
          Recent lesson runs. Reopen a finished run to review, publish or
          discard its draft after a reload.
        </p>
        <ErrorBox message={runsError} />
        {runs === null && !runsError ? (
          <Spinner label="Loading draft runs…" />
        ) : runs === null || runs.length === 0 ? (
          <EmptyState message="Nothing here yet — generate a lesson above." />
        ) : (
          <ul className="list">
            {runs.slice(0, MAX_DRAFT_RUNS).map((run) => (
              <li key={run.id}>
                <button
                  className="row-link"
                  onClick={() => navigate(`/documents/drafts/${run.id}`)}
                >
                  <span className="mono">{shortId(run.id)}</span>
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
