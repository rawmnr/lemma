import { useCallback, useEffect, useRef, useState } from "react";
import type {
  OnboardingState,
  TutorConversation,
  TutorConversationDetail,
} from "@lemma/contracts";
import { askApi, isTerminal, onboardingApi, runsApi } from "../api";
import { formatDate } from "../format";
import { navigate, useRoute } from "../router";
import { Card, EmptyState, ErrorBox, RunStatusBadge } from "../ui";

const POLL_INTERVAL_MS = 1500;
const MAX_CONSECUTIVE_POLL_ERRORS = 3;

const INTENT_LABELS: Record<string, string> = {
  onboarding: "Onboarding",
  learning: "Learning",
};

/**
 * P2.0-E Agent surface: the conversational onboarding (start / resume / skip /
 * complete) and global learning conversations. Onboarding is optional and
 * interruptible; its state is explicit and never inferred from USER.md.
 */
export function AgentPage({
  conversationId,
}: {
  conversationId: string | null;
}) {
  const [state, setState] = useState<OnboardingState | null>(null);
  const [conversations, setConversations] = useState<TutorConversation[]>([]);
  const [detail, setDetail] = useState<TutorConversationDetail | null>(null);
  const [question, setQuestion] = useState("");
  const [pendingRunId, setPendingRunId] = useState<string | null>(null);
  const [pollFailures, setPollFailures] = useState(0);
  const [pollTick, setPollTick] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const endRef = useRef<HTMLDivElement | null>(null);

  const activeConversation = conversations.find((c) => c.id === conversationId);

  const refreshConversations = useCallback(async () => {
    const list = await askApi.globalConversations();
    setConversations(list);
    return list;
  }, []);

  const refreshDetail = useCallback(async (id: string) => {
    const value = await askApi.conversationDetail(id);
    setDetail(value);
  }, []);

  useEffect(() => {
    let cancelled = false;
    onboardingApi
      .get()
      .then((s) => {
        if (!cancelled) setState(s);
      })
      .catch(() => undefined);
    refreshConversations()
      .then((list) => {
        if (cancelled) return;
        if (conversationId) {
          if (list.some((c) => c.id === conversationId)) {
            void refreshDetail(conversationId).catch(() => undefined);
          }
        }
      })
      .catch((err: unknown) => {
        if (!cancelled)
          setLoadError(
            err instanceof Error ? err.message : "Failed to load conversations",
          );
      });
    return () => {
      cancelled = true;
    };
  }, [conversationId, refreshConversations, refreshDetail]);

  // Open conversation: load its committed turns.
  useEffect(() => {
    if (!conversationId) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    askApi
      .conversationDetail(conversationId)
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
  }, [conversationId]);

  // Bounded polling of the in-flight turn until it reaches a terminal state.
  const activeTurn = detail?.turns.find((turn) => !isTerminal(turn.status));
  const watchId = pendingRunId ?? activeTurn?.runId ?? null;
  const watchTerminal =
    pendingRunId === null &&
    (activeTurn === undefined || isTerminal(activeTurn.status));
  useEffect(() => {
    if (!watchId || watchTerminal) return;
    if (pollFailures >= MAX_CONSECUTIVE_POLL_ERRORS) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      runsApi
        .detail(watchId)
        .then((run) => {
          if (cancelled || !isTerminal(run.status)) {
            if (!cancelled) setPollTick((t) => t + 1);
            return;
          }
          setPollFailures(0);
          setPollTick((t) => t + 1);
          setPendingRunId(null);
          if (conversationId)
            void refreshDetail(conversationId).catch(() => undefined);
          void refreshConversations().catch(() => undefined);
        })
        .catch(() => {
          if (!cancelled) setPollFailures((f) => f + 1);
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
    pollTick,
    conversationId,
    refreshDetail,
    refreshConversations,
  ]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [detail, pendingRunId]);

  async function startOnboarding() {
    setBusy(true);
    setError("");
    try {
      const result = await onboardingApi.start();
      setState(result.state);
      await refreshConversations();
      navigate(`/agent/${result.conversation.id}`);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to start onboarding",
      );
    } finally {
      setBusy(false);
    }
  }

  async function skipOnboarding() {
    setBusy(true);
    setError("");
    try {
      setState(await onboardingApi.skip());
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to skip onboarding",
      );
    } finally {
      setBusy(false);
    }
  }

  async function completeOnboarding() {
    setBusy(true);
    setError("");
    try {
      setState(await onboardingApi.complete());
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to complete onboarding",
      );
    } finally {
      setBusy(false);
    }
  }

  async function newLearningConversation() {
    setBusy(true);
    setError("");
    try {
      const conv = await onboardingApi.startLearningConversation();
      await refreshConversations();
      navigate(`/agent/${conv.id}`);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to start a conversation",
      );
    } finally {
      setBusy(false);
    }
  }

  async function submitTurn() {
    const trimmed = question.trim();
    if (!conversationId || !activeConversation || trimmed.length === 0 || busy)
      return;
    const intent = activeConversation.intent;
    if (intent !== "onboarding" && intent !== "learning") return;
    // Stable key for a retry of the same logical submission.
    const key = crypto.randomUUID();
    setBusy(true);
    setError("");
    try {
      const turn = await askApi.submitGlobalTurn({
        idempotencyKey: key,
        conversationId,
        intent,
        question: trimmed,
      });
      setQuestion("");
      setPendingRunId(turn.id);
      setPollFailures(0);
      await refreshDetail(conversationId);
      await refreshConversations();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Failed to send. The message is kept — press Send to retry.",
      );
    } finally {
      setBusy(false);
    }
  }

  const onboardingOpen =
    state !== null &&
    state.status !== "completed" &&
    state.status !== "skipped";

  return (
    <div className="stack">
      {onboardingOpen && state !== null && (
        <Card
          title="Getting to know you"
          actions={
            <span className="muted small" data-testid="onboarding-status">
              {state.status === "active" ? "In progress" : "Not started"}
            </span>
          }
        >
          <p className="lede">
            A short, optional conversation about your background, interests and
            how you like to learn. You can skip it and start exploring right
            away, and come back to it any time.
          </p>
          <div className="actions">
            <button
              onClick={() => void startOnboarding()}
              disabled={busy}
              data-testid="onboarding-start"
            >
              {state.status === "active"
                ? "Resume onboarding"
                : "Start onboarding"}
            </button>
            <button
              className="secondary"
              onClick={() => void skipOnboarding()}
              disabled={busy}
              data-testid="onboarding-skip"
            >
              Skip for now
            </button>
            {state.status === "active" && (
              <button
                className="secondary"
                onClick={() => void completeOnboarding()}
                disabled={busy}
                data-testid="onboarding-complete"
              >
                Done for now
              </button>
            )}
          </div>
        </Card>
      )}

      <Card
        title="Conversations"
        actions={
          <button
            onClick={() => void newLearningConversation()}
            disabled={busy}
            data-testid="new-learning-conversation"
          >
            New learning conversation
          </button>
        }
      >
        <ErrorBox message={loadError} />
        {conversations.length === 0 ? (
          <EmptyState message="No conversations yet — start onboarding above or open a new learning conversation." />
        ) : (
          <ul className="list">
            {conversations.map((conv) => (
              <li key={conv.id}>
                <button
                  className="row-link"
                  onClick={() => navigate(`/agent/${conv.id}`)}
                  data-testid={`conversation-${conv.intent}`}
                >
                  <span className="row-main">
                    <span>
                      {INTENT_LABELS[conv.intent ?? ""] ?? conv.intent}{" "}
                      conversation
                    </span>
                    <span className="muted small">
                      {conv.state === "inconsistent"
                        ? "inconsistent"
                        : "active"}{" "}
                      · updated {formatDate(conv.updatedAt)}
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {conversationId && (
        <Card
          title={
            activeConversation
              ? `${INTENT_LABELS[activeConversation.intent ?? ""] ?? ""} conversation`
              : "Conversation"
          }
        >
          <ErrorBox message={error} />
          {pollFailures >= MAX_CONSECUTIVE_POLL_ERRORS && (
            <p className="error" role="alert" data-testid="poll-error">
              Lost contact while waiting for the answer.
            </p>
          )}
          {!detail ? (
            <EmptyState message="Loading conversation…" />
          ) : (
            <div className="conversation" data-testid="conversation-turns">
              {detail.turns.length === 0 && !pendingRunId && (
                <EmptyState message="Say hello — ask about anything you want to learn." />
              )}
              {detail.turns.map((turn) => (
                <div key={turn.runId} className="turn">
                  <p className="turn-question" data-testid="turn-question">
                    {turn.question}
                  </p>
                  {turn.answer ? (
                    <p className="turn-answer" data-testid="turn-answer">
                      {turn.answer.text}
                    </p>
                  ) : (
                    <p className="muted small">
                      <RunStatusBadge status={turn.status} />
                      {turn.errorCode ? ` · ${turn.errorCode}` : ""}
                    </p>
                  )}
                </div>
              ))}
              {pendingRunId && (
                <p className="muted" data-testid="turn-pending">
                  Thinking…
                </p>
              )}
              <div ref={endRef} />
            </div>
          )}
          <div className="actions">
            <textarea
              aria-label="Your message"
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              rows={3}
              disabled={busy}
            />
            <button
              onClick={() => void submitTurn()}
              disabled={busy || question.trim().length === 0}
              data-testid="turn-submit"
            >
              Send
            </button>
          </div>
        </Card>
      )}
    </div>
  );
}

export function AgentRoutePage() {
  const { segments } = useRoute();
  return <AgentPage conversationId={segments[1] ?? null} />;
}
