import { useCallback, useEffect, useState } from "react";

import type { AskInteraction, DocumentAst, RunDetail } from "@lemma/contracts";

import { askApi, isTerminal, runsApi, runStatusLabel } from "./api";

import { formatDate } from "./format";

import { TextWithMath } from "./DocumentView";

import { ErrorBox, Spinner } from "./ui";

type Block = DocumentAst["blocks"][number];

const POLL_INTERVAL_MS = 1500;
const PREVIEW_MAX = 280;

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

export function AskPanel({
  documentId,
  revisionId,
  block,
  onClose,
}: {
  documentId: string;
  revisionId: string;
  block: Block;
  onClose: () => void;
}) {
  const [question, setQuestion] = useState("");
  const [history, setHistory] = useState<AskInteraction[]>([]);
  const [pending, setPending] = useState<RunDetail | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const refreshHistory = useCallback(async () => {
    const interactions = await askApi.interactions(documentId, block.id);
    setHistory(interactions);
    return interactions;
  }, [documentId, block.id]);

  // Reopen previous interactions for this block.
  useEffect(() => {
    let cancelled = false;
    askApi
      .interactions(documentId, block.id)
      .then((interactions) => {
        if (!cancelled) setHistory(interactions);
      })
      .catch((err: unknown) => {
        if (!cancelled)
          setError(err instanceof Error ? err.message : "Failed to load asks");
      });
    return () => {
      cancelled = true;
    };
  }, [documentId, block.id]);

  // Poll the in-flight run until it reaches a terminal state.
  useEffect(() => {
    if (!pending || isTerminal(pending.status)) {
      if (pending && isTerminal(pending.status)) {
        void refreshHistory().catch(() => undefined);
      }
      return;
    }
    const timer = window.setTimeout(() => {
      runsApi
        .detail(pending.id)
        .then((detail) => setPending(detail))
        .catch(() => undefined);
    }, POLL_INTERVAL_MS);
    return () => window.clearTimeout(timer);
  }, [pending, refreshHistory]);

  async function submit() {
    const trimmed = question.trim();
    if (!trimmed || submitting || (pending && !isTerminal(pending.status)))
      return;
    setSubmitting(true);
    setError("");
    try {
      const interaction = await askApi.submit({
        idempotencyKey: crypto.randomUUID(),
        documentId,
        revisionId,
        blockId: block.id,
        question: trimmed,
      });
      setQuestion("");
      setOpenId(interaction.id);
      setPending(await runsApi.detail(interaction.id));
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to submit question",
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
          disabled={
            !question.trim() ||
            submitting ||
            (pending !== null && !isTerminal(pending.status))
          }
          data-testid="ask-submit"
        >
          {submitting ? "Submitting…" : "Ask"}
        </button>
      </div>
      <ErrorBox message={error} />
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
