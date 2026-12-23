import { useCallback, useEffect, useState } from "react";
import type { PublishedDocument } from "@lemma/contracts";
import { ApiError, documentsApi } from "../api";
import { useAuth } from "../auth";
import {
  collectRendererAssetUrls,
  downloadLesson,
  readCachedLesson,
  saveLastOpenedLesson,
  verifyDownloaded,
} from "../offline";
import { formatDate, shortId } from "../format";
import { navigate } from "../router";
import { DocumentView } from "../DocumentView";
import { ErrorBox, Spinner } from "../ui";

type DocumentState =
  | { id: string; status: "loading" }
  | {
      id: string;
      status: "ready";
      epoch: number;
      document: PublishedDocument;
      offline: boolean;
    }
  | { id: string; status: "error"; message: string };

export function DocumentPage({ id }: { id: string }) {
  const {
    me,
    offline: sessionOffline,
    identityConfirmed,
    sessionEpoch,
    isCurrentSession,
    canMutateSession,
  } = useAuth();
  const [result, setResult] = useState<DocumentState>({
    id,
    status: "loading",
  });
  const [downloaded, setDownloaded] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState("");
  const [online, setOnline] = useState(
    () => typeof navigator === "undefined" || navigator.onLine,
  );
  const canReadOffline = !online && Boolean(me?.id);
  const canReadDocument = identityConfirmed || canReadOffline;
  const current =
    result.id === id &&
    canReadDocument &&
    (result.status !== "ready" || result.epoch === sessionEpoch)
      ? result
      : { id, status: "loading" as const };
  const offline = sessionOffline || !online;

  useEffect(() => {
    const onOnline = () => setOnline(true);
    const onOffline = () => setOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const epoch = sessionEpoch;
    const currentRequest = () => !cancelled && isCurrentSession(epoch);
    setResult({ id, status: "loading" });
    setDownloaded(false);
    setDownloading(false);
    setDownloadError("");
    const userId = me?.id;
    // Connectivity events disable actions on the existing Reader. Only a
    // new lesson or session should replace it with the cache-loading view.
    const isCurrentlyOffline = !navigator.onLine && Boolean(userId);
    const loadFromCache = async () => {
      if (!userId) return false;
      const cached = await readCachedLesson(userId, id);
      if (!currentRequest()) return true;
      if (cached) {
        setResult({
          id,
          status: "ready",
          epoch,
          document: cached,
          offline: true,
        });
        return true;
      }
      return false;
    };

    if (!identityConfirmed && !isCurrentlyOffline) {
      setResult({
        id,
        status: "error",
        message: "Confirm your session before loading this lesson.",
      });
      return () => {
        cancelled = true;
      };
    }
    if (isCurrentlyOffline) {
      void loadFromCache()
        .then((hit) => {
          if (!hit && currentRequest()) {
            setResult({
              id,
              status: "error",
              message:
                "Offline and this lesson was not downloaded. Connect once to download it for offline reading.",
            });
          }
        })
        .catch((err: unknown) => {
          if (currentRequest()) {
            setResult({
              id,
              status: "error",
              message:
                err instanceof Error
                  ? err.message
                  : "Failed to read downloaded lesson.",
            });
          }
        });
    } else if (!canMutateSession(epoch)) {
      setResult({
        id,
        status: "error",
        message: "Confirm your session before loading this lesson.",
      });
    } else {
      documentsApi
        .get(id)
        .then((document) => {
          if (currentRequest())
            setResult({ id, status: "ready", epoch, document, offline: false });
        })
        .catch((err: unknown) => {
          if (!currentRequest()) return;
          if (err instanceof ApiError && err.status === 0 && userId) {
            void loadFromCache()
              .then((hit) => {
                if (!hit && currentRequest()) {
                  setResult({
                    id,
                    status: "error",
                    message:
                      "Offline and this lesson was not downloaded. Connect once to download it for offline reading.",
                  });
                }
              })
              .catch((cacheErr: unknown) => {
                if (currentRequest()) {
                  setResult({
                    id,
                    status: "error",
                    message:
                      cacheErr instanceof Error
                        ? cacheErr.message
                        : "Failed to read downloaded lesson.",
                  });
                }
              });
            return;
          }
          setResult({
            id,
            status: "error",
            message:
              err instanceof Error ? err.message : "Failed to load lesson",
          });
        });
    }
    if (userId && (identityConfirmed || isCurrentlyOffline)) {
      verifyDownloaded(userId, id)
        .then((value) => {
          if (currentRequest()) setDownloaded(value);
        })
        .catch((err: unknown) => {
          if (currentRequest()) {
            setDownloadError(
              err instanceof Error
                ? err.message
                : "Failed to verify offline download status.",
            );
          }
        });
    }
    return () => {
      cancelled = true;
    };
  }, [
    canMutateSession,
    id,
    identityConfirmed,
    isCurrentSession,
    me?.id,
    sessionEpoch,
  ]);

  useEffect(() => {
    if (
      !me?.id ||
      current.status !== "ready" ||
      !isCurrentSession(current.epoch)
    )
      return;
    try {
      saveLastOpenedLesson({
        userId: me.id,
        docId: current.document.id,
        title: current.document.ast.title,
        revisionId: current.document.revisionId,
        openedAt: new Date().toISOString(),
      });
    } catch (err) {
      console.error("Failed to record last opened lesson", err);
    }
  }, [me?.id, isCurrentSession, current]);

  const download = useCallback(async () => {
    if (!me || downloading || offline || !canMutateSession(sessionEpoch))
      return;
    setDownloading(true);
    setDownloadError("");
    try {
      const document = await documentsApi.get(id);
      if (!isCurrentSession(sessionEpoch) || !canMutateSession(sessionEpoch))
        return;
      await downloadLesson(
        me.id,
        document.id,
        document.ast.title,
        document.revisionId,
        collectRendererAssetUrls(),
      );
      if (isCurrentSession(sessionEpoch)) setDownloaded(true);
    } catch (err) {
      if (isCurrentSession(sessionEpoch)) {
        setDownloadError(
          err instanceof Error ? err.message : "Failed to download lesson",
        );
      }
    } finally {
      if (isCurrentSession(sessionEpoch)) setDownloading(false);
    }
  }, [
    canMutateSession,
    id,
    isCurrentSession,
    me,
    downloading,
    offline,
    sessionEpoch,
  ]);

  return (
    <div className="stack">
      <div className="actions document-topbar">
        <button className="secondary" onClick={() => navigate("/documents")}>
          Back to library
        </button>
        <button
          className="secondary"
          onClick={() => void download()}
          disabled={
            !me || downloading || offline || !canMutateSession(sessionEpoch)
          }
        >
          {downloaded
            ? "Downloaded for offline"
            : downloading
              ? "Downloading…"
              : "Download for offline"}
        </button>
      </div>
      <ErrorBox message={downloadError} />
      {offline && (
        <p className="offline-banner" role="status">
          Offline mode — downloaded lessons remain readable; connect to
          revalidate access.
        </p>
      )}
      <div className="card reader-card">
        {current.status === "error" && <ErrorBox message={current.message} />}
        {current.status === "loading" && <Spinner label="Loading lesson…" />}
        {current.status === "ready" && (
          <>
            {current.offline && (
              <p className="offline-banner" role="status">
                Offline — showing the downloaded copy of this lesson.
              </p>
            )}
            <DocumentView
              ast={current.document.ast}
              revisionId={current.document.revisionId}
              documentId={current.document.id}
              offline={offline}
              byline={`AI-generated lesson · published ${formatDate(current.document.publishedAt)} · revision ${shortId(current.document.revisionId)}`}
            />
          </>
        )}
      </div>
    </div>
  );
}
