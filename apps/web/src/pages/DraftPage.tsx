import { useCallback, useEffect, useState } from "react";
import type { DocumentDraft, RunDetail } from "@lemma/contracts";
import { documentsApi } from "../api";
import { formatDate } from "../format";
import { navigate } from "../router";
import { RunPanel } from "../RunPanel";
import { DocumentView } from "../DocumentView";
import { Card, ErrorBox, Spinner } from "../ui";

export function DraftPage({ runId }: { runId: string }) {
  const [run, setRun] = useState<RunDetail | null>(null);
  const [draft, setDraft] = useState<DocumentDraft | null>(null);
  const [draftError, setDraftError] = useState("");
  const [working, setWorking] = useState<"publish" | "discard" | null>(null);
  const [actionError, setActionError] = useState("");

  const onRunUpdate = useCallback((next: RunDetail) => setRun(next), []);

  useEffect(() => {
    if (!run || run.status !== "succeeded") return;
    let cancelled = false;
    setDraft(null);
    setDraftError("");
    documentsApi
      .draft(runId)
      .then((next) => {
        if (!cancelled) setDraft(next);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setDraftError(
          err instanceof Error ? err.message : "Failed to load draft",
        );
      });
    return () => {
      cancelled = true;
    };
  }, [run, runId]);

  async function publish() {
    if (working) return;
    setWorking("publish");
    setActionError("");
    try {
      const published = await documentsApi.publish(runId);
      setDraft({ status: "published", id: published.id });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Publish failed");
    } finally {
      setWorking(null);
    }
  }

  async function discard() {
    if (working) return;
    setWorking("discard");
    setActionError("");
    try {
      await documentsApi.discard(runId);
      setDraft({ status: "discarded" });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Discard failed");
    } finally {
      setWorking(null);
    }
  }

  return (
    <div className="stack">
      <RunPanel runId={runId} onUpdate={onRunUpdate} />

      {run?.status === "succeeded" && (
        <Card title="Lesson draft">
          {draftError && <ErrorBox message={draftError} />}
          {!draft && !draftError && <Spinner label="Loading draft…" />}
          {draft?.status === "draft" && (
            <div className="stack">
              <DocumentView
                ast={draft.ast}
                byline={`AI-generated · ${run.providerName ?? "—"} / ${run.modelName ?? "—"} · ${formatDate(run.createdAt)}`}
              />
              <ErrorBox message={actionError} />
              <div className="actions">
                <button
                  onClick={publish}
                  disabled={working !== null}
                  data-testid="publish-draft"
                >
                  {working === "publish" ? "Publishing…" : "Publish"}
                </button>
                <button
                  className="danger"
                  onClick={discard}
                  disabled={working !== null}
                  data-testid="discard-draft"
                >
                  {working === "discard" ? "Discarding…" : "Discard draft"}
                </button>
              </div>
            </div>
          )}
          {draft?.status === "published" && (
            <div className="stack">
              <p className="ok">This draft is already published.</p>
              <div className="actions">
                <button onClick={() => navigate(`/documents/${draft.id}`)}>
                  Open lesson
                </button>
              </div>
            </div>
          )}
          {draft?.status === "discarded" && (
            <div className="stack">
              <p className="muted">
                This draft was discarded and can no longer be published.
              </p>
              <div className="actions">
                <button
                  className="secondary"
                  onClick={() => navigate("/documents")}
                >
                  New lesson
                </button>
              </div>
            </div>
          )}
        </Card>
      )}

      <div className="actions">
        <button className="secondary" onClick={() => navigate("/documents")}>
          Back to library
        </button>
      </div>
    </div>
  );
}
