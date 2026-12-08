import { useCallback, useEffect, useState } from "react";

import type {
  AskInteraction,
  DocumentAst,
  RunDetail,
  RunStatus,
  TutorConversation,
  TutorConversationDetail,
} from "@lemma/contracts";

import { askApi, isTerminal, runsApi, runStatusLabel } from "./api";

import { formatDate, shortId } from "./format";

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
  // committed Ask. Cleared after successful admission, so a deliberately
  // repeated identical question starts a new turn.
  const [draft, setDraft] = useState<{ key: string; question: string } | null>(
    null,
  );
  const [history, setHistory] = useState<AskInteraction[]>([]);
  const [conversations, setConversations] = useState<TutorConversation[]>([]);
  const [activeConversationId, setActiveConversationId] = useState<
    string | null
  >(null);
  const [detail, setDetail] = useState<TutorConversationDetail | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [pending, setPending] = useState<RunDetail | null>(null);
  const [pollFailures, setPollFailures] = useState(0);
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);

  const refreshHistory = useCallback(async () => {
    const [interactions, convs] = await Promise.all([
      askApi.interactions(documentId, revisionId, block.id),
      askApi.conversations(documentId, revisionId, block.id),
    ]);
    setHistory(interactions);
    setConversations(convs);
  }, [documentId, revisionId, block.id]);

  const refreshDetail = useCallback(async () => {
    if (!activeConversationId) return;
    setDetail(await askApi.conversationDetail(activeConversationId));
  }, [activeConversationId]);

  // Load this anchor's standalone history and conversations on mount.
  useEffect(() => {
    let cancelled = false;
    setHistory([]);
    setConversations([]);
    setDetail(null);
    setActiveConversationId(null);
    setPending(null);
    setPendingId(null);
    setOpenId(null);
    setPollFailures(0);
    setError("");
    Promise.all([
      askApi.interactions(documentId, revisionId, block.id),
      askApi.conversations(documentId, revisionId, block.id),
    ])
      .then(([interactions, convs]) => {
        if (cancelled) return;
        setHistory(interactions);
        setConversations(convs);
        // Recover an active conversation turn: resume the most recent
        // conversation that still has a queued/running turn.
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

  // Load the active conversation's committed turns (resume after reopen).
  useEffect(() => {
    if (!activeConversationId) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    askApi
      .conversationDetail(activeConversationId)
      .then((value) => {
        if (!cancelled) setDetail(value);
      })
      .catch((err: unknown) => {
        if (!cancelled)
          setError(
            err instanceof Error ? err.message : "Failed to load conversation",
          );
      });
    return () => {
      cancelled = true;
    };
  }, [activeConversationId, anchorKey]);

  // Bounded polling with recovery: watch the in-flight submission, else any
  // active turn of the open conversation (recovered on reopen). Transient
  // failures retry up to MAX_CONSECUTIVE_POLL_ERRORS times, then pause with
  // a visible error and a manual retry.
  const activeTurn = detail?.turns.find((turn) =>
    ACTIVE_STATUSES.includes(turn.status),
  );
  const watchId = pendingId ?? activeTurn?.runId ?? null;
  const watchTerminal =
    (pendingId === null || (pending !== null && isTerminal(pending.status))) &&
    (activeTurn === undefined || isTerminal(activeTurn.status));
  useEffect(() => {
    if (!watchId || watchTerminal) return;
    if (pollFailures >= MAX_CONSECUTIVE_POLL_ERRORS) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      runsApi
        .detail(watchId)
        .then((runDetail) => {
          if (cancelled) return;
          setPollFailures(0);
          if (pendingId === watchId) setPending(runDetail);
          if (isTerminal(runDetail.status)) {
            void refreshDetail().catch(() => undefined);
            void refreshHistory().catch(() => undefined);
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
  }, [
    watchId,
    watchTerminal,
    pollFailures,
    pending,
    activeTurn,
    pendingId,
    anchorKey,
    refreshDetail,
    refreshHistory,
  ]);

  const conversationBusy = activeTurn !== undefined;
  const pendingActive = pending !== null && !isTerminal(pending.status);

  async function startNewConversation() {
    if (submitting || offline) return;
    setSubmitting(true);
    setError("");
    try {
      const conversation = await askApi.startConversation({
        documentId,
        revisionId,
        blockId: block.id,
      });
      setActiveConversationId(conversation.id);
      await refreshHistory();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to start conversation",
      );
    } finally {
      setSubmitting(false);
    }
  }

  async function submit() {
    const trimmed = question.trim();
    if (!trimmed || submitting || pendingActive || conversationBusy || offline)
      return;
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
        ...(activeConversationId === null
          ? {}
          : { conversationId: activeConversationId }),
      });
      // The admission response is authoritative: the turn is committed (or
      // the same logical submission was replayed). Clear the draft key so a
      // deliberately repeated identical question creates a new turn, and the
      // run continues durably even if the panel closes.
      setDraft(null);
      setQuestion("");
      setPendingId(interaction.id);
      setPending(toRunDetailView(interaction));
      setOpenId(interaction.id);
      setPollFailures(0);
      void refreshHistory().catch(() => undefined);
      void refreshDetail().catch(() => undefined);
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
        <label htmlFor="ask-question">
          {activeConversationId ? "Follow-up question" : "Your question"}
        </label>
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
            pendingActive ||
            conversationBusy ||
            offline
          }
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
      <div className="ask-conversations">
        <div className="ask-conversations-head">
          <h3>Conversations</h3>
          <button
            className="secondary small"
            data-testid="ask-new-conversation"
            onClick={() => void startNewConversation()}
            disabled={submitting || offline}
          >
            New conversation
          </button>
        </div>
        {conversations.length > 0 && (
          <ul>
            {conversations.map((conversation) => (
              <li key={conversation.id}>
                <button
                  className="secondary ask-history-item"
                  data-testid={`ask-conversation-${conversation.id === activeConversationId ? "open" : "item"}`}
                  onClick={() =>
                    setActiveConversationId(
                      activeConversationId === conversation.id
                        ? null
                        : conversation.id,
                    )
                  }
                >
                  Conversation {shortId(conversation.id)} ·{" "}
                  {formatDate(conversation.createdAt)}
                </button>
              </li>
            ))}
          </ul>
        )}
        {detail && (
          <div
            className="ask-conversation-turns"
            data-testid="ask-conversation"
          >
            {detail.turns.map((turn, index) => (
              <div className="ask-turn" data-testid="ask-turn" key={turn.runId}>
                <p
                  className="ask-question-full"
                  data-testid="ask-turn-question"
                >
                  {index + 1}. {turn.question}
                </p>
                {turn.answer ? (
                  <div
                    className="ask-answer-body"
                    data-testid="ask-turn-answer"
                  >
                    <TextWithMath text={turn.answer.text} />
                  </div>
                ) : turn.status === "failed" ? (
                  <p className="error">Failed: {turn.errorCode}</p>
                ) : ACTIVE_STATUSES.includes(turn.status) ? (
                  <Spinner
                    label={`Answering… ${runStatusLabel(turn.status)}`}
                  />
                ) : (
                  <p className="muted">{runStatusLabel(turn.status)}</p>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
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
