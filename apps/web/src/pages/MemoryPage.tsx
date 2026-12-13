import { useEffect, useRef, useState } from "react";
import type {
  MemoryDocument,
  MemoryDocumentKind,
  MemoryRevisionMeta,
} from "@lemma/contracts";
import { memoryApi } from "../api";
import { formatDate } from "../format";
import { Card, EmptyState, ErrorBox } from "../ui";

interface DocSlice {
  doc: MemoryDocument | null;
  revisions: MemoryRevisionMeta[];
  draft: string;
  dirty: boolean;
  saving: boolean;
  error: string;
  /** Monotonic per-document token: async results are applied only when the
   * token still matches, so stale responses never overwrite newer state. */
  token: number;
  /** Idempotency key of the in-flight (or last failed) save of the current
   * draft content; a retry of the same content reuses it. */
  saveKey: string | null;
  savedContent: string | null;
}

const emptySlice = (): DocSlice => ({
  doc: null,
  revisions: [],
  draft: "",
  dirty: false,
  saving: false,
  error: "",
  token: 0,
  saveKey: null,
  savedContent: null,
});

/**
 * P2.0-E minimal personal-memory view: USER.md and SOUL.md are inspectable and
 * editable by the learner (full-document replacement under optimistic
 * concurrency with a stable idempotency key), with the revision history
 * inspectable. The agent's own USER.md updates arrive through the same
 * versioned document and show up here as agent-origin revisions.
 *
 * R4 integrity: every piece of state (loaded document, revisions, draft,
 * dirty flag, submission identity, async results) is scoped to its document
 * kind in its own slice. Tab switches and mid-save edits can never mix
 * documents, never overwrite a newer draft, and a save response that lands
 * after a reload is dropped in favor of the freshly loaded state.
 */
export function MemoryPage() {
  const [kind, setKind] = useState<MemoryDocumentKind>("user");
  const [slices, setSlices] = useState<Record<MemoryDocumentKind, DocSlice>>({
    user: emptySlice(),
    soul: emptySlice(),
  });
  const kindRef = useRef<MemoryDocumentKind>(kind);
  kindRef.current = kind;
  // Per-document monotonic tokens, readable inside effects without
  // retriggering them.
  const tokensRef = useRef<Record<MemoryDocumentKind, number>>({
    user: 0,
    soul: 0,
  });

  const updateSlice = (
    k: MemoryDocumentKind,
    patch: Partial<DocSlice> | ((slice: DocSlice) => Partial<DocSlice>),
  ) =>
    setSlices((prev) => {
      const current = prev[k];
      const next = typeof patch === "function" ? patch(current) : patch;
      return { ...prev, [k]: { ...current, ...next } };
    });

  // Load one document kind; results are applied only if no newer load/save
  // for that kind superseded them (token check).
  useEffect(() => {
    const k = kind;
    const token = tokensRef.current[k] + 1;
    tokensRef.current[k] = token;
    updateSlice(k, {
      doc: null,
      draft: "",
      dirty: false,
      saving: false,
      error: "",
      token,
      saveKey: null,
      savedContent: null,
    });
    let cancelled = false;
    Promise.all([memoryApi.get(k), memoryApi.revisions(k)])
      .then(([d, page]) => {
        if (cancelled) return;
        setSlices((prev) => {
          const current = prev[k];
          if (current.token !== token) return prev; // stale load
          return {
            ...prev,
            [k]: {
              ...current,
              doc: d,
              draft: d.content,
              revisions: page.revisions,
            },
          };
        });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setSlices((prev) => {
          const current = prev[k];
          if (current.token !== token) return prev;
          return {
            ...prev,
            [k]: {
              ...current,
              error:
                err instanceof Error ? err.message : "Failed to load memory",
            },
          };
        });
      });
    return () => {
      cancelled = true;
    };
  }, [kind]);

  function changeDraft(k: MemoryDocumentKind, value: string) {
    updateSlice(k, (slice) => ({
      draft: value,
      dirty: value !== (slice.doc?.content ?? ""),
    }));
  }

  async function save() {
    const k = kindRef.current;
    const slice = slices[k];
    if (!slice.doc || slice.saving || !slice.dirty) return;
    // R4: reuse the submission identity while the draft content is unchanged,
    // so a retry after an ambiguous failure replays instead of duplicating.
    const key =
      slice.saveKey !== null && slice.savedContent === slice.draft
        ? slice.saveKey
        : crypto.randomUUID();
    const content = slice.draft;
    const expectedRevision = slice.doc.revision;
    const token = slice.token;
    updateSlice(k, {
      saving: true,
      error: "",
      saveKey: key,
      savedContent: content,
    });
    try {
      await memoryApi.update(k, {
        content,
        expectedRevision,
        idempotencyKey: key,
      });
      const [d, page] = await Promise.all([
        memoryApi.get(k),
        memoryApi.revisions(k),
      ]);
      setSlices((prev) => {
        const current = prev[k];
        // A reload (token change) superseded this save: the freshly loaded
        // state wins and this response is dropped.
        if (current.token !== token) return prev;
        const editedDuringSave = current.draft !== content;
        return {
          ...prev,
          [k]: {
            ...current,
            doc: d,
            revisions: page.revisions,
            // R4: never discard edits made during the save; the unsaved draft
            // stays dirty on top of the new revision.
            draft: editedDuringSave ? current.draft : d.content,
            dirty: editedDuringSave ? current.dirty : false,
            saving: false,
            saveKey: null,
            savedContent: null,
          },
        };
      });
    } catch (err) {
      setSlices((prev) => {
        const current = prev[k];
        if (current.token !== token) return prev;
        return {
          ...prev,
          [k]: {
            ...current,
            saving: false,
            // The draft and dirty flag are preserved; the key is kept so a
            // retry of the same content reuses the submission identity.
            error:
              err instanceof Error
                ? err.message
                : "Failed to save — the document may have changed; retry.",
          },
        };
      });
    }
  }

  const slice = slices[kind];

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
          {slice.doc
            ? `${slice.doc.name} · revision ${slice.doc.revision}` +
              (slice.doc.isDefault ? " · default" : "") +
              (slice.doc.origin ? ` · last origin ${slice.doc.origin}` : "")
            : "…"}
        </p>
        <ErrorBox message={slice.error} />
        <textarea
          aria-label={`${kind === "user" ? "USER.md" : "SOUL.md"} content`}
          data-testid="memory-editor"
          rows={16}
          value={slice.draft}
          onChange={(e) => changeDraft(kind, e.target.value)}
        />
        <div className="actions">
          <button
            onClick={() => void save()}
            disabled={!slice.dirty || slice.saving || !slice.doc}
            data-testid="memory-save"
          >
            {slice.saving ? "Saving…" : "Save"}
          </button>
        </div>
      </Card>

      <Card title="Revision history">
        {slice.revisions.length === 0 ? (
          <EmptyState message="No revisions yet." />
        ) : (
          <ul className="list" data-testid="memory-revisions">
            {slice.revisions.map((revision) => (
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
