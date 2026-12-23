import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";
import type { DocumentSummary, RunSummary } from "@lemma/contracts";
import { ApiError, documentsApi, runsApi } from "../api";
import { useAuth } from "../auth";
import { listDownloads, type OfflineEntry } from "../offline";
import { readMemorySWR, writeMemorySWR } from "../cache/queryCache";
import { formatDate, shortId } from "../format";
import { getRouteVisit, navigate } from "../router";
import { EmptyState, ErrorBox, RunStatusBadge, Spinner } from "../ui";

/** Cap on how many recent lesson runs are listed for reopening a draft. */
const MAX_DRAFT_RUNS = 10;
const PUBLISHED_CACHE_KEY = "library:published";
const DRAFTS_CACHE_KEY = "library:runs:type=document_generation";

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
    canMutateSession,
    identityConfirmed,
    verifyingIdentity,
    verifySession,
  } = useAuth();
  const ownerId = me?.id;
  const [prompt, setPrompt] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const [documents, setDocuments] = useState<DocumentSummary[] | null>(() =>
    offline
      ? null
      : (readMemorySWR<DocumentSummary[]>(sessionEpoch, PUBLISHED_CACHE_KEY) ??
        null),
  );
  const [documentsEpoch, setDocumentsEpoch] = useState(sessionEpoch);
  const [documentsError, setDocumentsError] = useState<{
    epoch: number;
    message: string;
  } | null>(null);
  const [runs, setRuns] = useState<RunSummary[] | null>(() =>
    offline
      ? null
      : (readMemorySWR<RunSummary[]>(sessionEpoch, DRAFTS_CACHE_KEY) ?? null),
  );
  const [runsEpoch, setRunsEpoch] = useState(sessionEpoch);
  const [runsError, setRunsError] = useState<{
    epoch: number;
    message: string;
  } | null>(null);
  const [downloads, setDownloads] = useState<OfflineEntry[] | null>(null);
  const [downloadsEpoch, setDownloadsEpoch] = useState(sessionEpoch);
  const [downloadsError, setDownloadsError] = useState<{
    epoch: number;
    message: string;
  } | null>(null);
  const [downloadsRefreshing, setDownloadsRefreshing] = useState(false);
  const visibleDocuments = offline
    ? null
    : documentsEpoch === sessionEpoch
      ? documents
      : (readMemorySWR<DocumentSummary[]>(sessionEpoch, PUBLISHED_CACHE_KEY) ??
        null);
  const visibleRuns = offline
    ? null
    : runsEpoch === sessionEpoch
      ? runs
      : (readMemorySWR<RunSummary[]>(sessionEpoch, DRAFTS_CACHE_KEY) ?? null);
  const visibleDownloads = downloadsEpoch === sessionEpoch ? downloads : null;
  const currentDocumentsError =
    documentsError?.epoch === sessionEpoch ? documentsError.message : "";
  const currentRunsError =
    runsError?.epoch === sessionEpoch ? runsError.message : "";
  const currentDownloadsError =
    downloadsError?.epoch === sessionEpoch ? downloadsError.message : "";
  const requestSequences = useRef({ documents: 0, runs: 0, downloads: 0 });

  const loadLibrary = useCallback(async () => {
    if (offline || !canMutateSession(sessionEpoch)) return;
    const sequence = ++requestSequences.current.documents;
    try {
      const value = await documentsApi.list();
      if (
        sequence !== requestSequences.current.documents ||
        !isCurrentSession(sessionEpoch) ||
        !canMutateSession(sessionEpoch) ||
        offline
      )
        return;
      writeMemorySWR(sessionEpoch, PUBLISHED_CACHE_KEY, value);
      setDocuments(value);
      setDocumentsEpoch(sessionEpoch);
      setDocumentsError(null);
    } catch (err) {
      if (
        sequence !== requestSequences.current.documents ||
        !isCurrentSession(sessionEpoch) ||
        !canMutateSession(sessionEpoch)
      )
        return;
      setDocumentsError({
        epoch: sessionEpoch,
        message: `Could not load published lessons: ${err instanceof Error ? err.message : "request failed"}`,
      });
      if (err instanceof ApiError && err.status === 401) verifySession();
    }
  }, [
    canMutateSession,
    offline,
    isCurrentSession,
    sessionEpoch,
    verifySession,
  ]);

  const loadRuns = useCallback(async () => {
    if (offline || !canMutateSession(sessionEpoch)) return;
    const sequence = ++requestSequences.current.runs;
    try {
      const value = await runsApi.list({ type: "document_generation" });
      if (
        sequence !== requestSequences.current.runs ||
        !isCurrentSession(sessionEpoch) ||
        !canMutateSession(sessionEpoch) ||
        offline
      )
        return;
      writeMemorySWR(sessionEpoch, DRAFTS_CACHE_KEY, value);
      setRuns(value);
      setRunsEpoch(sessionEpoch);
      setRunsError(null);
    } catch (err) {
      if (
        sequence !== requestSequences.current.runs ||
        !isCurrentSession(sessionEpoch) ||
        !canMutateSession(sessionEpoch)
      )
        return;
      setRunsError({
        epoch: sessionEpoch,
        message: `Could not load lesson drafts: ${err instanceof Error ? err.message : "request failed"}`,
      });
      if (err instanceof ApiError && err.status === 401) verifySession();
    }
  }, [
    canMutateSession,
    offline,
    isCurrentSession,
    sessionEpoch,
    verifySession,
  ]);

  const loadDownloads = useCallback(async () => {
    if (!ownerId) return;
    const sequence = ++requestSequences.current.downloads;
    setDownloadsRefreshing(true);
    try {
      const value = await listDownloads(ownerId);
      if (
        sequence !== requestSequences.current.downloads ||
        !isCurrentSession(sessionEpoch)
      )
        return;
      setDownloads(value);
      setDownloadsEpoch(sessionEpoch);
      setDownloadsError(null);
      setDownloadsRefreshing(false);
    } catch (err) {
      if (
        sequence !== requestSequences.current.downloads ||
        !isCurrentSession(sessionEpoch)
      )
        return;
      setDownloadsError({
        epoch: sessionEpoch,
        message: `Could not load downloads: ${err instanceof Error ? err.message : "request failed"}`,
      });
      setDownloadsRefreshing(false);
    }
  }, [ownerId, isCurrentSession, sessionEpoch]);

  const loadInitial = useEffectEvent(() => {
    if (!offline) {
      void loadLibrary();
      void loadRuns();
    }
    void loadDownloads();
  });

  useEffect(() => {
    loadInitial();
    return () => {
      requestSequences.current.documents += 1;
      requestSequences.current.runs += 1;
      requestSequences.current.downloads += 1;
    };
  }, [identityConfirmed, offline, ownerId, sessionEpoch, verifyingIdentity]);

  async function generate() {
    if (
      offline ||
      !navigator.onLine ||
      submitting ||
      !canMutateSession(sessionEpoch)
    )
      return;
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
      if (
        isCurrentSession(sessionEpoch) &&
        canMutateSession(sessionEpoch) &&
        getRouteVisit() === visit
      ) {
        navigate(`/documents/drafts/${encodeURIComponent(created.id)}`);
      }
    } catch (err) {
      if (isCurrentSession(sessionEpoch)) {
        setSubmitError(
          err instanceof Error ? err.message : "Failed to start lesson",
        );
      }
    } finally {
      if (isCurrentSession(sessionEpoch)) setSubmitting(false);
    }
  }

  const downloadedIds = new Set(
    (visibleDownloads ?? []).map((entry) => entry.docId),
  );
  const drafts = (visibleRuns ?? []).slice(0, MAX_DRAFT_RUNS);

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
          <ErrorBox
            message={`${currentDocumentsError}${
              currentDocumentsError && visibleDocuments !== null
                ? " Showing cached lessons."
                : ""
            }`}
          />

          {visibleDocuments === null && !currentDocumentsError && (
            <Spinner label="Loading published lessons…" />
          )}
          {currentDocumentsError && (
            <div className="controls">
              <button onClick={() => void loadLibrary()}>
                Retry loading lessons
              </button>
            </div>
          )}
          {visibleDocuments !== null &&
            visibleDocuments.length === 0 &&
            !currentDocumentsError && (
              <EmptyState message="No published lessons yet — generate a draft below." />
            )}
          {visibleDocuments !== null &&
            visibleDocuments.length > 0 &&
            visibleDocuments.map((doc) => (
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
        <ErrorBox
          message={`${currentDownloadsError}${
            currentDownloadsError && visibleDownloads !== null
              ? " Showing the last loaded downloads."
              : ""
          }`}
        />
        {visibleDownloads !== null && downloadsRefreshing && (
          <p role="status">Refreshing downloads; showing last-loaded data…</p>
        )}
        {visibleDownloads === null && !currentDownloadsError && (
          <Spinner label="Checking downloads…" />
        )}
        {currentDownloadsError && (
          <div className="controls">
            <button onClick={() => void loadDownloads()}>
              Retry loading downloads
            </button>
          </div>
        )}
        {visibleDownloads !== null &&
          visibleDownloads.length === 0 &&
          !currentDownloadsError &&
          !downloadsRefreshing && (
            <EmptyState message="Nothing downloaded yet — open a lesson and choose “Download for offline”." />
          )}
        {visibleDownloads !== null &&
          visibleDownloads.length > 0 &&
          visibleDownloads.map((entry) => (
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
          <ErrorBox
            message={`${currentRunsError}${
              currentRunsError && visibleRuns !== null
                ? " Showing cached drafts."
                : ""
            }`}
          />

          {visibleRuns === null && !currentRunsError && (
            <Spinner label="Loading draft runs…" />
          )}
          {currentRunsError && (
            <div className="controls">
              <button onClick={() => void loadRuns()}>
                Retry loading drafts
              </button>
            </div>
          )}
          {visibleRuns !== null &&
            visibleRuns.length === 0 &&
            !currentRunsError && (
              <EmptyState message="Nothing here yet — generate a lesson below." />
            )}
          {visibleRuns !== null &&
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
              disabled={
                submitting || offline || !canMutateSession(sessionEpoch)
              }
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
