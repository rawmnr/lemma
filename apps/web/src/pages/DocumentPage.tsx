import { useEffect, useState } from "react";
import type { PublishedDocument } from "@lemma/contracts";
import { documentsApi } from "../api";
import { formatDate, shortId } from "../format";
import { navigate } from "../router";
import { DocumentView } from "../DocumentView";
import { Card, ErrorBox, Spinner } from "../ui";

export function DocumentPage({ id }: { id: string }) {
  const [doc, setDoc] = useState<PublishedDocument | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    documentsApi
      .get(id)
      .then((next) => {
        if (!cancelled) setDoc(next);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "Failed to load lesson");
      });
    return () => {
      cancelled = true;
    };
  }, [id]);

  return (
    <div className="stack">
      <Card>
        {error && <ErrorBox message={error} />}
        {!doc && !error && <Spinner label="Loading lesson…" />}
        {doc && (
          <DocumentView
            ast={doc.ast}
            revisionId={doc.revisionId}
            byline={`AI-generated lesson · published ${formatDate(doc.publishedAt)} · revision ${shortId(doc.revisionId)}`}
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
