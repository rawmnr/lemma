import { useCallback, useEffect, useState } from "react";

import type {
  AskInteraction,
  DocumentAst,
  RunDetail,
  RunStatus,
} from "@lemma/contracts";

import { askApi, isTerminal, runsApi, runStatusLabel } from "./api";

import { formatDate } from "./format";

import { TextWithMath } from "./DocumentView";

import { ErrorBox, Spinner } from "./ui";

type Block = DocumentAst["blocks"][number];

const POLL_INTERVAL_MS = 1500;
const MAX_CONSECUTIVE_POLL_ERRORS = 3;
const PREVIEW_MAX = 280;

const ACTIVE_STATUSES: readonly RunStatus[] = [
  "queued",
  "running",
  "cancellation_requested",
];

/** Short plain-text excerpt of a semantic block for the context preview. */
export function blockExcerpt(block: Block): string {
  const raw =
    block.type === "heading"
      ? block.text
      : block.type === "paragraph"
        ? block.text
        : block.type === "equation"
          ? `$${block.latex}$`
          : block.type === "code"
            ? block.code
            : block.type === "example"
              ? `${block.title} — ${block.text}`
              : block.prompt;
  const flat = raw.replace(/\s+/g, " ").trim();
  return flat.length > PREVIEW_MAX
    ? `${flat.slice(0, PREVIEW_MAX - 1)}…`
    : flat;
}

/** Adapts a persisted interaction to the run-detail view used while polling. */
function toRunDetailView(interaction: AskInteraction): RunDetail {
  return {
    id: interaction.id,
    status: interaction.status,
    runType: "contextual_ask",
    createdAt: interaction.createdAt,
    providerName: null,
    modelName: null,
    startedAt: null,
    completedAt: interaction.completedAt,
    result: interaction.answer,
    errorCode: interaction.errorCode,
    usage: null,
  };
}

export function AskPanel({
  documentId,
  revisionId,
  block,
  offline,
  onClose,
}: {
  documentId: string;
  revisionId: string;
  block: Block;
  offline?: boolean;
  onClose: () => void;
}) {
  // The panel is keyed by the full anchor (document/revision/block) in the
  // parent, so every state below belongs to exactly one semantic anchor.
  const anchorKey = `${documentId}/${revisionId}/${block.id}`;
  const [question, setQuestion] = useState("");
  // Stable idempotency key for the current logical submission: reused across
  // retries of the same question, so a lost response can never duplicate a
  // committed Ask (the server replays the original run for the same key).
  const [draft, setDraft] = useState<{ key: string; question: string } | null>(
    null,
  );
  const [history, setHistory] = useState<AskInteraction[]>([]);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [pending, setPending] = useState<RunDetail | null>(null);
  const [pollFailures, setPollFailures] = useState(0);
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);

  const refreshHistory = useCallback(async () => {
    const interactions = await askApi.interactions(
      documentId,
      revisionId,
      block.id,
    );
    setHistory(interactions);
  }, [documentId, revisionId, block.id]);

  // Load this anchor's history on mount; recover an active interaction so a
  // reopen resumes polling a run that is still queued/running in the
  // background (submitted runs are durable server-side and are never
  // cancelled by closing or reopening the panel).
  useEffect(() => {
    let cancelled = false;
    setHistory([]);
    setPending(null);
    setPendingId(null);
    setOpenId(null);
    setPollFailures(0);
    setError("");
    askApi
      .interactions(documentId, revisionId, block.id)
      .then((interactions) => {
        if (cancelled) return;
        setHistory(interactions);
        const active = interactions.find((item) =>
          ACTIVE_STATUSES.includes(item.status),
        );
        if (active) {
          setPendingId(active.id);
          setPending(toRunDetailView(active));
          setOpenId(active.id);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled)
          setError(err instanceof Error ? err.message : "Failed to load asks");
      });
    return () => {
      cancelled = true;
    };
  }, [anchorKey, documentId, revisionId, block.id]);

  // Bounded polling with recovery: transient failures are retried up to
  // MAX_CONSECUTIVE_POLL_ERRORS times, then polling pauses with a visible
  // error and a manual retry instead of silently stopping.
  useEffect(() => {
    if (!pendingId) return;
    if (pending && isTerminal(pending.status)) return;
    if (pollFailures >= MAX_CONSECUTIVE_POLL_ERRORS) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      runsApi
        .detail(pendingId)
        .then((detail) => {
          if (cancelled) return;
          setPollFailures(0);
          setPending(detail);
          if (isTerminal(detail.status)) {
            refreshHistory().catch(() => undefined);
          }
        })
        .catch(() => {
          if (!cancelled) setPollFailures((failures) => failures + 1);
        });
    }, POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [pendingId, pending, pollFailures, anchorKey, refreshHistory]);

  const pendingActive = pending !== null && !isTerminal(pending.status);

  async function submit() {
    const trimmed = question.trim();
    if (!trimmed || submitting || pendingActive || offline) return;
    const key =
      draft && draft.question === trimmed ? draft.key : crypto.randomUUID();
    setDraft({ key, question: trimmed });
    setSubmitting(true);
    setError("");
    try {
      const interaction = await askApi.submit({
        idempotencyKey: key,
        documentId,
        revisionId,
        blockId: block.id,
        question: trimmed,
      });
      // The admission response is authoritative: the ask is committed (or the
      // same logical submission was replayed), so clear the draft and watch
      // the returned run. The run continues durably even if the panel closes.
      setQuestion("");
      setPendingId(interaction.id);
      setPending(toRunDetailView(interaction));
      setOpenId(interaction.id);
      setPollFailures(0);
      void refreshHistory().catch(() => undefined);
    } catch (err) {
      setError(
        `${err instanceof Error ? err.message : "Failed to submit question"}. ` +
          "The question is kept — press Ask again to retry the same submission.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <aside
      className="ask-panel"
      aria-label="Ask about the selected block"
      data-testid="ask-panel"
      data-block-id={block.id}
      data-anchor={anchorKey}
    >
      <div className="ask-panel-head">
        <h2>Ask about this block</h2>
        <button className="secondary" onClick={onClose}>
          Close
        </button>
      </div>
      <blockquote className="ask-preview" data-testid="ask-preview">
        {blockExcerpt(block)}
      </blockquote>
      {offline && (
        <p className="muted small" data-testid="ask-offline-note">
          Ask needs a connection — this increment does not queue questions
          offline.
        </p>
      )}
      <div className="ask-form">
        <label htmlFor="ask-question">Your question</label>
        <textarea
          id="ask-question"
          rows={3}
          value={question}
          onChange={(event) => setQuestion(event.target.value)}
          placeholder="Ask about the selected passage…"
        />
        <button
          onClick={() => void submit()}
          disabled={!question.trim() || submitting || pendingActive || offline}
          data-testid="ask-submit"
        >
          {submitting ? "Submitting…" : "Ask"}
        </button>
      </div>
      <ErrorBox message={error} />
      {pollFailures > 0 && (
        <div data-testid="ask-poll-status">
          {pollFailures >= MAX_CONSECUTIVE_POLL_ERRORS ? (
            <>
              <p className="error" role="alert">
                Lost connection to the server while waiting for the answer.
              </p>
              <button
                className="secondary"
                data-testid="ask-poll-retry"
                onClick={() => setPollFailures(0)}
              >
                Retry
              </button>
            </>
          ) : (
            <p className="muted small">Connection issue — retrying…</p>
          )}
        </div>
      )}
      {pending && (
        <div className="ask-answer" data-testid="ask-answer">
          <p className="muted small">
            {isTerminal(pending.status)
              ? `Answer · ${runStatusLabel(pending.status)}`
              : `Asking… ${runStatusLabel(pending.status)}`}
          </p>
          {pending.status === "succeeded" && pending.result ? (
            <div className="ask-answer-body" data-testid="ask-answer-text">
              <TextWithMath text={pending.result.text} />
            </div>
          ) : pending.status === "failed" ? (
            <p className="error">The answer failed: {pending.errorCode}</p>
          ) : pending.status === "cancelled" ? (
            <p className="muted">This ask was cancelled.</p>
          ) : (
            <Spinner label="Waiting for the answer…" />
          )}
        </div>
      )}
      {history.length > 0 && (
        <div className="ask-history">
          <h3>Previous asks on this block</h3>
          <ul>
            {history.map((item) => (
              <li key={item.id}>
                <button
                  className="secondary ask-history-item"
                  data-testid={`ask-history-${item.id === openId ? "open" : "item"}`}
                  onClick={() => setOpenId(openId === item.id ? null : item.id)}
                >
                  {item.question.length > 60
                    ? `${item.question.slice(0, 59)}…`
                    : item.question}
                  {" — "}
                  {runStatusLabel(item.status)}
                </button>
                {openId === item.id && (
                  <div className="ask-history-body">
                    <p className="muted small">
                      Asked {formatDate(item.createdAt)}
                      {item.completedAt
                        ? ` · ${runStatusLabel(item.status)} ${formatDate(item.completedAt)}`
                        : ""}
                    </p>
                    <p className="ask-question-full">{item.question}</p>
                    {item.answer ? (
                      <div
                        className="ask-answer-body"
                        data-testid="ask-history-answer"
                      >
                        <TextWithMath text={item.answer.text} />
                      </div>
                    ) : item.status === "failed" ? (
                      <p className="error">Failed: {item.errorCode}</p>
                    ) : (
                      <p className="muted">{runStatusLabel(item.status)}</p>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </aside>
  );
}
