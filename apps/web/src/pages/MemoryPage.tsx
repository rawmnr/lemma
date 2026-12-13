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
  /** Baseline document: the revision the learner has seen and the draft is
   * based on. Single source of truth for both `dirty` (derived as
   * `draft !== doc.content`) and the `expectedRevision` of the next save. It
   * never advances to a revision whose content the learner has not seen. */
  doc: MemoryDocument | null;
  revisions: MemoryRevisionMeta[];
  draft: string;
  saving: boolean;
  error: string;
  /** Divergence between the learner's baseline and the server; set instead of
   * silently adopting a revision with unseen content. */
  conflict: string;
  /** Monotonic per-document token: async load results are applied only when
   * the token still matches, so stale responses never overwrite newer state. */
  token: number;
  /** Idempotency key of the in-flight (or last failed) save of the current
   * draft content; a retry of the same content reuses it, and it identifies
   * which submission a landing save result belongs to. */
  saveKey: string | null;
  savedContent: string | null;
}

const emptySlice = (): DocSlice => ({
  doc: null,
  revisions: [],
  draft: "",
  saving: false,
  error: "",
  conflict: "",
  token: 0,
  saveKey: null,
  savedContent: null,
});

/** Derived, never stored: the draft differs from the baseline content. */
const isDirty = (slice: DocSlice) =>
  slice.doc !== null && slice.draft !== slice.doc.content;

/** A slice holds work that a reload must not throw away. */
const hasUnsavedWork = (slice: DocSlice) =>
  slice.saving || slice.saveKey !== null || isDirty(slice);

/**
 * P2.0-E minimal personal-memory view: USER.md and SOUL.md are inspectable and
 * editable by the learner (full-document replacement under optimistic
 * concurrency with a stable idempotency key), with the revision history
 * inspectable. The agent's own USER.md updates arrive through the same
 * versioned document and show up here as agent-origin revisions.
 *
 * R4 integrity: every piece of state (loaded document, revisions, draft,
 * submission identity, async results) is scoped to its document kind in its
 * own slice. Tab switches and mid-save edits can never mix documents, never
 * overwrite a newer draft, and a reload never discards unsaved work or binds a
 * dirty draft to a revision the learner has not seen.
 */
export function MemoryPage({
  initialKind = "user",
}: {
  initialKind?: MemoryDocumentKind;
}) {
  const [kind, setKind] = useState<MemoryDocumentKind>(initialKind);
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

  // Load one document kind. The load refreshes server state but never wipes
  // unsaved work: a slice holding a dirty draft, an in-flight save or an
  // unresolved submission identity keeps its draft, baseline and key, and only
  // its revision history is refreshed. A server revision other than the
  // slice's baseline is reported as a conflict rather than adopted.
  useEffect(() => {
    const k = kind;
    const token = tokensRef.current[k] + 1;
    tokensRef.current[k] = token;
    updateSlice(k, { token });
    let cancelled = false;
    Promise.all([memoryApi.get(k), memoryApi.revisions(k)])
      .then(([d, page]) => {
        if (cancelled) return;
        setSlices((prev) => {
          const current = prev[k];
          if (current.token !== token) return prev; // stale load
          if (!hasUnsavedWork(current)) {
            return {
              ...prev,
              [k]: {
                ...current,
                doc: d,
                draft: d.content,
                revisions: page.revisions,
                error: "",
                conflict: "",
              },
            };
          }
          const baseline = current.doc;
          return {
            ...prev,
            [k]: {
              ...current,
              revisions: page.revisions,
              conflict:
                baseline && d.revision !== baseline.revision
                  ? `${d.name} changed on the server (revision ${d.revision}) while your edits are based on revision ${baseline.revision}; your draft was kept.`
                  : current.conflict,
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
    updateSlice(k, { draft: value });
  }

  async function save() {
    const k = kindRef.current;
    const slice = slices[k];
    const baseline = slice.doc;
    if (!baseline || slice.saving || !isDirty(slice)) return;
    // R4: reuse the submission identity while the draft content is unchanged,
    // so a retry after an ambiguous failure replays instead of duplicating.
    const key =
      slice.saveKey !== null && slice.savedContent === slice.draft
        ? slice.saveKey
        : crypto.randomUUID();
    const content = slice.draft;
    const expectedRevision = baseline.revision;
    updateSlice(k, {
      saving: true,
      error: "",
      saveKey: key,
      savedContent: content,
    });
    try {
      const result = await memoryApi.update(k, {
        content,
        expectedRevision,
        idempotencyKey: key,
      });
      const ownRevision = result.revision;
      const page = await memoryApi.revisions(k);
      setSlices((prev) => {
        const current = prev[k];
        // Nothing reset this submission (a reload would have cleared the key),
        // so the learner's own result is authoritative even after tab
        // switches or a late response.
        if (current.saveKey !== key) return prev;
        const newest = page.revisions.reduce(
          (max, revision) => Math.max(max, revision.revision),
          ownRevision,
        );
        return {
          ...prev,
          [k]: {
            ...current,
            // The revision of the learner's own save is the only revision
            // whose content the learner has seen; it becomes the baseline.
            doc: {
              ...(current.doc ?? baseline),
              revision: ownRevision,
              content,
              isDefault: ownRevision === 0 ? baseline.isDefault : false,
              origin: "learner",
            },
            revisions: page.revisions,
            // The draft is kept as it stands: edits made during the save stay
            // dirty on top of the learner's own revision.
            saving: false,
            saveKey: null,
            savedContent: null,
            error: "",
            conflict:
              newest > ownRevision
                ? `${baseline.name} changed on the server (revision ${newest}) after your save to revision ${ownRevision}; your content was kept.`
                : "",
          },
        };
      });
    } catch (err) {
      setSlices((prev) => {
        const current = prev[k];
        if (current.saveKey !== key) return prev;
        return {
          ...prev,
          [k]: {
            ...current,
            saving: false,
            // The draft, its baseline and the submission identity are
            // preserved (and `dirty` stays derived), so a retry of the same
            // content reuses the key — and a 409 surfaces as-is.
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
  const dirty = isDirty(slice);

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
        {slice.conflict ? (
          <p className="error" role="alert" data-testid="memory-conflict">
            {slice.conflict}
          </p>
        ) : null}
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
            disabled={!dirty || slice.saving || !slice.doc}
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
