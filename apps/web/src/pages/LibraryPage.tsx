import { useCallback, useEffect, useState } from "react";
import type { DocumentSummary, RunSummary } from "@lemma/contracts";
import { documentsApi, runsApi } from "../api";
import { useAuth } from "../auth";
import { listDownloads, type OfflineEntry } from "../offline";
import { formatDate, shortId } from "../format";
import { getRouteVisit, navigate } from "../router";
import { EmptyState, ErrorBox, RunStatusBadge, Spinner } from "../ui";

/** Cap on how many recent lesson runs are listed for reopening a draft. */
const MAX_DRAFT_RUNS = 10;

/**
 * P2.0-F Library: the entry into immersive reading. Published lessons,
 * this device's downloads and resumable drafts are distinct sections with
 * full-row links into the preserved reader/draft routes; Generate lesson
 * keeps the existing `POST /api/runs/document-generation` submission and
 * stays explicitly unavailable offline. Loading, empty-success and failed
 * collections stay distinct: a failed request names the collection and
 * offers retry, never an empty list.
 */
export function LibraryPage() {
  const {
    me,
    workspaceOffline: offline,
    isCurrentSession,
    sessionEpoch,
  } = useAuth();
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

  const loadDownloads = useCallback(async () => {
    if (!me) return;
    setDownloadsError("");
    try {
      setDownloads(await listDownloads(me.id));
    } catch (err) {
      setDownloadsError(
        err instanceof Error ? err.message : "Failed to load downloads",
      );
    }
  }, [me]);

  useEffect(() => {
    if (!offline) {
      void loadLibrary();
      void loadRuns();
    }
    void loadDownloads();
  }, [offline, loadLibrary, loadRuns, loadDownloads]);

  async function generate() {
    if (offline || !navigator.onLine || submitting) return;
    const trimmed = prompt.trim();
    if (!trimmed) {
      setSubmitError("Enter a learning prompt first.");
      return;
    }
    setSubmitting(true);
    setSubmitError("");
    const visit = getRouteVisit();
    try {
      const created = await runsApi.submitDocumentGeneration(
        crypto.randomUUID(),
        trimmed,
      );
      if (isCurrentSession(sessionEpoch) && getRouteVisit() === visit) {
        navigate(`/documents/drafts/${encodeURIComponent(created.id)}`);
      }
    } catch (err) {
      setSubmitError(
        err instanceof Error ? err.message : "Failed to start lesson",
      );
    } finally {
      setSubmitting(false);
    }
  }

  const downloadedIds = new Set((downloads ?? []).map((entry) => entry.docId));
  const drafts = (runs ?? []).slice(0, MAX_DRAFT_RUNS);

  return (
    <div className="editorial-page">
      <div className="intro">
        <div className="kicker">Personal materials</div>
        <h1 className="editorial-title">Library</h1>
        <p className="lede">
          Open a published lesson, return to a download, or make a new draft.
        </p>
      </div>

      {offline && (
        <p className="notice" role="status">
          Offline — published lessons, drafts, and generation need a connection.
          Downloaded lessons are available below.
        </p>
      )}
      {!offline && (
        <section className="editorial-section">
          <h2>Published lessons</h2>
          <ErrorBox message={documentsError} />
          {documents === null && !documentsError && (
            <Spinner label="Loading published lessons…" />
          )}
          {documents === null && documentsError && (
            <div className="controls">
              <button onClick={() => void loadLibrary()}>
                Retry loading lessons
              </button>
            </div>
          )}
          {documents !== null && documents.length === 0 && !documentsError && (
            <EmptyState message="No published lessons yet — generate a draft below." />
          )}
          {documents !== null &&
            documents.length > 0 &&
            documents.map((doc) => (
              <a
                key={doc.id}
                className="row-link editorial-row"
                href={`#/documents/${doc.id}`}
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
              </a>
            ))}
        </section>
      )}

      <section className="editorial-section">
        <h2>Downloaded on this device</h2>
        <p className="muted small">
          Lessons stored here for offline reading; cleared on sign out or
          account switch.
        </p>
        <ErrorBox message={downloadsError} />
        {downloads === null && !downloadsError && (
          <Spinner label="Checking downloads…" />
        )}
        {downloads === null && downloadsError && (
          <div className="controls">
            <button onClick={() => void loadDownloads()}>
              Retry loading downloads
            </button>
          </div>
        )}
        {downloads !== null && downloads.length === 0 && !downloadsError && (
          <EmptyState message="Nothing downloaded yet — open a lesson and choose “Download for offline”." />
        )}
        {downloads !== null &&
          downloads.length > 0 &&
          downloads.map((entry) => (
            <a
              key={entry.docId}
              className="row-link editorial-row"
              href={`#/documents/${entry.docId}`}
            >
              <span className="row-main">
                <span>{entry.title}</span>
                <span className="muted small">
                  Downloaded {formatDate(entry.downloadedAt)} · Available
                  offline
                </span>
              </span>
            </a>
          ))}
      </section>

      {!offline && (
        <section className="editorial-section">
          <h2>Drafts</h2>
          <ErrorBox message={runsError} />
          {runs === null && !runsError && (
            <Spinner label="Loading draft runs…" />
          )}
          {runs === null && runsError && (
            <div className="controls">
              <button onClick={() => void loadRuns()}>
                Retry loading drafts
              </button>
            </div>
          )}
          {runs !== null && runs.length === 0 && !runsError && (
            <EmptyState message="Nothing here yet — generate a lesson below." />
          )}
          {runs !== null &&
            drafts.map((run) => (
              <a
                key={run.id}
                className="row-link editorial-row"
                href={`#/documents/drafts/${run.id}`}
              >
                <span className="row-main">
                  <span className="mono">{shortId(run.id)}</span>
                  <span className="muted small">
                    {formatDate(run.createdAt)} · {run.providerName ?? "—"} /{" "}
                    {run.modelName ?? "—"}
                  </span>
                </span>
                <RunStatusBadge status={run.status} />
              </a>
            ))}
        </section>
      )}

      {!offline && (
        <section className="editorial-section">
          <h2>New lesson</h2>
          <p className="muted small">
            Describe a learning goal and Lemma will draft a lesson with a
            configured writing model. Publishing adds the lesson to your private
            library.
          </p>
          <label htmlFor="learning-prompt">Learning prompt</label>
          <textarea
            id="learning-prompt"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="Describe the lesson you want to create"
          />
          <div className="controls">
            <button
              className="primary"
              onClick={generate}
              disabled={submitting || offline}
            >
              {submitting ? "Starting…" : "Generate lesson"}
            </button>
          </div>
          <ErrorBox message={submitError} />
        </section>
      )}
    </div>
  );
}
