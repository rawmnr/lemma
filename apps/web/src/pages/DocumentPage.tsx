import { useEffect, useState } from "react";
import type { PublishedDocument } from "@lemma/contracts";
import { documentsApi } from "../api";
import { formatDate, shortId } from "../format";
import { navigate } from "../router";
import { DocumentView } from "../DocumentView";
import { Card, ErrorBox, Spinner } from "../ui";

type DocumentState =
  | { id: string; status: "loading" }
  | { id: string; status: "ready"; document: PublishedDocument }
  | { id: string; status: "error"; message: string };

export function DocumentPage({ id }: { id: string }) {
  const [result, setResult] = useState<DocumentState>({
    id,
    status: "loading",
  });
  const current =
    result.id === id ? result : { id, status: "loading" as const };

  useEffect(() => {
    let cancelled = false;
    setResult({ id, status: "loading" });
    documentsApi
      .get(id)
      .then((document) => {
        if (!cancelled) setResult({ id, status: "ready", document });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setResult({
          id,
          status: "error",
          message: err instanceof Error ? err.message : "Failed to load lesson",
        });
      });
    return () => {
      cancelled = true;
    };
  }, [id]);

  return (
    <div className="stack">
      <Card>
        {current.status === "error" && <ErrorBox message={current.message} />}
        {current.status === "loading" && <Spinner label="Loading lesson…" />}
        {current.status === "ready" && (
          <DocumentView
            ast={current.document.ast}
            revisionId={current.document.revisionId}
            byline={`AI-generated lesson · published ${formatDate(current.document.publishedAt)} · revision ${shortId(current.document.revisionId)}`}
          />
        )}
      </Card>
      <div className="actions">
        <button className="secondary" onClick={() => navigate("/documents")}>
          Back to library
        </button>
      </div>
    </div>
  );
}
