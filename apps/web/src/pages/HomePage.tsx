import { useEffect, useState } from "react";
import type { OnboardingState } from "@lemma/contracts";
import { useAuth } from "../auth";
import { onboardingApi } from "../api";
import {
  listDownloads,
  readLastOpenedLesson,
  type LastOpenedLesson,
  type OfflineEntry,
} from "../offline";
import { navigate } from "../router";
import { Card, ErrorBox } from "../ui";

export function HomePage() {
  const { me, offline } = useAuth();
  const [downloads, setDownloads] = useState<OfflineEntry[] | null>(null);
  const [downloadsError, setDownloadsError] = useState("");
  const [lastLesson, setLastLesson] = useState<LastOpenedLesson | null>(null);
  const [onboarding, setOnboarding] = useState<OnboardingState | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (!me) return;
    setDownloadsError("");
    try {
      setLastLesson(readLastOpenedLesson(me.id));
    } catch (err) {
      setLastLesson(null);
      setDownloadsError(
        err instanceof Error ? err.message : "Failed to read recent lesson",
      );
    }
    listDownloads(me.id)
      .then((entries) => {
        if (!cancelled) setDownloads(entries);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setDownloads([]);
          setDownloadsError(
            err instanceof Error ? err.message : "Failed to list downloads",
          );
        }
      });
    onboardingApi
      .get()
      .then((state) => {
        if (!cancelled) setOnboarding(state);
      })
      .catch(() => {
        if (!cancelled) setOnboarding(null);
      });
    return () => {
      cancelled = true;
    };
  }, [me]);

  if (!me) return null;

  // Onboarding is only offered while it is not finished; returning learners
  // (completed/skipped) are never prompted again.
  const showOnboarding =
    onboarding !== null &&
    onboarding.status !== "completed" &&
    onboarding.status !== "skipped";

  const canResumeOffline =
    !offline ||
    (lastLesson !== null &&
      downloads !== null &&
      downloads.some((entry) => entry.docId === lastLesson.docId));

  return (
    <div className="stack">
      {showOnboarding && (
        <Card title="Welcome to LEMMA">
          <p className="lede">
            {onboarding!.status === "active"
              ? "Your onboarding conversation is in progress — pick up where you left off, or start learning right away."
              : "A short, optional conversation helps LEMMA learn about you. You can skip it and start exploring immediately."}
          </p>
          <div className="actions">
            <button
              onClick={() => navigate("/agent")}
              data-testid="home-onboarding"
            >
              {onboarding!.status === "active"
                ? "Resume onboarding"
                : "Get started"}
            </button>
            <button className="secondary" onClick={() => navigate("/agent")}>
              Start learning
            </button>
          </div>
        </Card>
      )}
      {lastLesson && canResumeOffline && (
        <Card title="Continue reading">
          <p className="lede">{lastLesson.title}</p>
          <p className="muted small">
            Last opened {lastLesson.openedAt.slice(0, 10)} · revision{" "}
            {lastLesson.revisionId.slice(0, 8)}
          </p>
          <div className="actions">
            <button onClick={() => navigate(`/documents/${lastLesson.docId}`)}>
              Resume reading
            </button>
            <button
              className="secondary"
              onClick={() => navigate("/documents")}
            >
              Open library
            </button>
          </div>
        </Card>
      )}
      <Card title={`Welcome, ${me.name}`}>
        <p className="lede">
          A quiet place to learn, think, and return to what matters. Run a
          diagnostic to check your current understanding.
        </p>
        <div className="actions">
          <button onClick={() => navigate("/diagnose")} disabled={offline}>
            New diagnostic
          </button>
          <button className="secondary" onClick={() => navigate("/history")}>
            Run history
          </button>
        </div>
      </Card>

      <Card
        title="Downloaded lessons"
        actions={
          <span className="muted small">
            {downloads ? `${downloads.length} offline` : ""}
          </span>
        }
      >
        <ErrorBox message={downloadsError} />
        {offline && (
          <p className="offline-banner" role="status">
            Offline mode — only downloaded lessons are available.
          </p>
        )}
        {downloads === null ? (
          <p className="muted">Checking downloads…</p>
        ) : downloads.length === 0 ? (
          <p className="muted">
            Nothing downloaded yet — open a lesson in the library and choose
            “Download for offline”.
          </p>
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
                      Downloaded {entry.downloadedAt.slice(0, 10)} · revision{" "}
                      {entry.revisionId.slice(0, 8)}
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card title="Profile">
        <dl className="kv">
          <div>
            <dt>Name</dt>
            <dd>{me.name}</dd>
          </div>
          <div>
            <dt>Email</dt>
            <dd>{me.email}</dd>
          </div>
          <div>
            <dt>Role</dt>
            <dd>{me.role}</dd>
          </div>
        </dl>
      </Card>
    </div>
  );
}
