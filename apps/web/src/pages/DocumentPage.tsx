import { useCallback, useEffect, useState } from "react";
import type { PublishedDocument } from "@lemma/contracts";
import { ApiError, documentsApi } from "../api";
import { useAuth } from "../auth";
import {
  collectRendererAssetUrls,
  downloadLesson,
  readCachedLesson,
  verifyDownloaded,
} from "../offline";
import { formatDate, shortId } from "../format";
import { navigate } from "../router";
import { DocumentView } from "../DocumentView";
import { Card, ErrorBox, Spinner } from "../ui";

type DocumentState =
  | { id: string; status: "loading" }
  | {
      id: string;
      status: "ready";
      document: PublishedDocument;
      offline: boolean;
    }
  | { id: string; status: "error"; message: string };

export function DocumentPage({ id }: { id: string }) {
  const { me, offline: sessionOffline } = useAuth();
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
  const current =
    result.id === id ? result : { id, status: "loading" as const };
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
    setResult({ id, status: "loading" });
    const userId = me?.id;
    documentsApi
      .get(id)
      .then((document) => {
        if (!cancelled)
          setResult({ id, status: "ready", document, offline: false });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 0 && userId) {
          // Network unreachable: fall back to the explicitly downloaded copy.
          readCachedLesson(userId, id).then((cached) => {
            if (cancelled) return;
            if (cached) {
              setResult({
                id,
                status: "ready",
                document: cached,
                offline: true,
              });
            } else {
              setResult({
                id,
                status: "error",
                message:
                  "Offline and this lesson was not downloaded. Connect once to download it for offline reading.",
              });
            }
          });
          return;
        }
        setResult({
          id,
          status: "error",
          message: err instanceof Error ? err.message : "Failed to load lesson",
        });
      });
    if (userId) {
      verifyDownloaded(userId, id)
        .then((value) => {
          if (!cancelled) setDownloaded(value);
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
    };
  }, [id, me?.id]);

  const download = useCallback(async () => {
    if (!me || downloading || offline) return;
    setDownloading(true);
    setDownloadError("");
    try {
      const document = await documentsApi.get(id);
      await downloadLesson(
        me.id,
        document.id,
        document.ast.title,
        document.revisionId,
        collectRendererAssetUrls(),
      );
      setDownloaded(true);
    } catch (err) {
      setDownloadError(
        err instanceof Error ? err.message : "Failed to download lesson",
      );
    } finally {
      setDownloading(false);
    }
  }, [me, downloading, offline, id]);

  return (
    <div className="stack">
      {offline && (
        <p className="offline-banner" role="status">
          Offline mode — downloaded lessons remain readable; connect to
          revalidate access.
        </p>
      )}
      <Card>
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
      </Card>
      <div className="actions">
        <button className="secondary" onClick={() => navigate("/documents")}>
          Back to library
        </button>
        <button
          className="secondary"
          onClick={() => void download()}
          disabled={!me || downloading || offline}
        >
          {downloaded
            ? "Downloaded for offline"
            : downloading
              ? "Downloading…"
              : "Download for offline"}
        </button>
      </div>
      <ErrorBox message={downloadError} />
    </div>
  );
}
