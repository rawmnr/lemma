import { useEffect, useState } from "react";
import type {
  MemoryDocument,
  MemoryDocumentKind,
  MemoryRevisionMeta,
} from "@lemma/contracts";
import { memoryApi } from "../api";
import { formatDate } from "../format";
import { Card, EmptyState, ErrorBox } from "../ui";

/**
 * P2.0-E minimal personal-memory view: USER.md and SOUL.md are inspectable and
 * editable by the learner (full-document replacement under optimistic
 * concurrency with a stable idempotency key), with the revision history
 * inspectable. The agent's own USER.md updates arrive through the same
 * versioned document and show up here as agent-origin revisions.
 */
export function MemoryPage() {
  const [kind, setKind] = useState<MemoryDocumentKind>("user");
  const [doc, setDoc] = useState<MemoryDocument | null>(null);
  const [revisions, setRevisions] = useState<MemoryRevisionMeta[]>([]);
  const [draft, setDraft] = useState("");
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setDoc(null);
    setDraft("");
    setDirty(false);
    setError("");
    Promise.all([memoryApi.get(kind), memoryApi.revisions(kind)])
      .then(([d, page]) => {
        if (cancelled) return;
        setDoc(d);
        setDraft(d.content);
        setRevisions(page.revisions);
      })
      .catch((err: unknown) => {
        if (!cancelled)
          setError(
            err instanceof Error ? err.message : "Failed to load memory",
          );
      });
    return () => {
      cancelled = true;
    };
  }, [kind]);

  async function save() {
    if (!doc || saving || !dirty) return;
    setSaving(true);
    setError("");
    try {
      const result = await memoryApi.update(kind, {
        content: draft,
        expectedRevision: doc.revision,
        idempotencyKey: crypto.randomUUID(),
      });
      const [d, page] = await Promise.all([
        memoryApi.get(kind),
        memoryApi.revisions(kind),
      ]);
      setDoc(d);
      setDraft(d.content);
      setDirty(false);
      setRevisions(page.revisions);
      void result;
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Failed to save — the document may have changed; reload to retry.",
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="stack">
      <Card title="Personal memory">
        <div className="actions">
          <button
            className={kind === "user" ? "" : "secondary"}
            onClick={() => setKind("user")}
            data-testid="memory-tab-user"
          >
            USER.md
          </button>
          <button
            className={kind === "soul" ? "" : "secondary"}
            onClick={() => setKind("soul")}
            data-testid="memory-tab-soul"
          >
            SOUL.md
          </button>
        </div>
        <p className="muted small" data-testid="memory-meta">
          {doc
            ? `${doc.name} · revision ${doc.revision}` +
              (doc.isDefault ? " · default" : "") +
              (doc.origin ? ` · last origin ${doc.origin}` : "")
            : "…"}
        </p>
        <ErrorBox message={error} />
        <textarea
          aria-label={`${kind === "user" ? "USER.md" : "SOUL.md"} content`}
          data-testid="memory-editor"
          rows={16}
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            setDirty(true);
          }}
        />
        <div className="actions">
          <button
            onClick={() => void save()}
            disabled={!dirty || saving || !doc}
            data-testid="memory-save"
          >
            {saving ? "Saving…" : "Save"}
          </button>
        </div>
      </Card>

      <Card title="Revision history">
        {revisions.length === 0 ? (
          <EmptyState message="No revisions yet." />
        ) : (
          <ul className="list" data-testid="memory-revisions">
            {revisions.map((revision) => (
              <li key={revision.revision}>
                <span className="row-main">
                  <span>Revision {revision.revision}</span>
                  <span className="muted small">
                    {revision.origin ?? "—"}
                    {revision.rationale
                      ? ` · ${revision.rationale}`
                      : ""} · {formatDate(revision.createdAt)}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
