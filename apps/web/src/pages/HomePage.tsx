import { useEffect, useState } from "react";
import { useAuth } from "../auth";
import { listDownloads, type OfflineEntry } from "../offline";
import { navigate } from "../router";
import { Card } from "../ui";

export function HomePage() {
  const { me, offline } = useAuth();
  const [downloads, setDownloads] = useState<OfflineEntry[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (!me) return;
    listDownloads(me.id)
      .then((entries) => {
        if (!cancelled) setDownloads(entries);
      })
      .catch(() => {
        if (!cancelled) setDownloads([]);
      });
    return () => {
      cancelled = true;
    };
  }, [me]);

  if (!me) return null;

  return (
    <div className="stack">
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
