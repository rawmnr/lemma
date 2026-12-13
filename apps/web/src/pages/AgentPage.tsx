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
 * R2b/R6b: the unresolved logical submission of one conversation — the message,
 * its stable idempotency key, and the operation identity of its newest attempt.
 */
interface UnresolvedSubmission {
  question: string;
  key: string;
  /** Monotonic operation identity: only the newest attempt may apply results. */
  op: number;
}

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

  // R6: every asynchronous result is scoped to the route's conversation id;
  // stale responses from another conversation are ignored.
  const routeIdRef = useRef<string | null>(conversationId);
  routeIdRef.current = conversationId;
  // R6: drafts are scoped per conversation identity.
  const draftsRef = useRef<Map<string, string>>(new Map());
  // R2b: one unresolved submission per conversation, kept across navigation so
  // an accepted-but-lost response replays as the same run instead of creating a
  // second one. Consumed on acceptance or when the learner edits the message.
  const submissionsRef = useRef<Map<string, UnresolvedSubmission>>(new Map());
  // R6b: monotonic operation identity for submission effects.
  const submissionOpRef = useRef(0);
  // R6c: in-flight admissions, per conversation, each owned by the operation
  // identity that started it. A conversation is admitting while its own entry
  // exists, so a slow admission elsewhere can neither block nor unblock it, and
  // a completion releases only the entry it owns.
  const [admissions, setAdmissions] = useState<ReadonlyMap<string, number>>(
    new Map(),
  );

  const activeConversation = conversations.find((c) => c.id === conversationId);
  // R6c: THIS conversation's own turn is being admitted.
  const admitting = conversationId !== null && admissions.has(conversationId);

  const refreshConversations = useCallback(async () => {
    const list = await askApi.globalConversations();
    setConversations(list);
    return list;
  }, []);

  const refreshDetail = useCallback(async (id: string) => {
    const value = await askApi.conversationDetail(id);
    if (routeIdRef.current !== id) return; // R6: stale response
    setDetail(value);
  }, []);

  // R6: switching the route conversation resets all route-scoped state and
  // restores that conversation's own draft. R2b: the unresolved submission of
  // the conversation being left is deliberately kept, so returning and
  // retrying reuses its idempotency key.
  useEffect(() => {
    setDetail(null);
    setPendingRunId(null);
    setError("");
    setPollFailures(0);
    setQuestion(
      conversationId ? (draftsRef.current.get(conversationId) ?? "") : "",
    );
  }, [conversationId]);

  useEffect(() => {
    let cancelled = false;
    onboardingApi
      .get()
      .then((s) => {
        if (!cancelled) setState(s);
      })
      .catch(() => undefined);
    refreshConversations().catch((err: unknown) => {
      if (!cancelled)
        setLoadError(
          err instanceof Error ? err.message : "Failed to load conversations",
        );
    });
    return () => {
      cancelled = true;
    };
  }, [refreshConversations]);

  // Open conversation: load its committed turns (scoped to the route id).
  useEffect(() => {
    if (!conversationId) return;
    let cancelled = false;
    askApi
      .conversationDetail(conversationId)
      .then((value) => {
        if (!cancelled && routeIdRef.current === conversationId)
          setDetail(value);
      })
      .catch((err: unknown) => {
        if (!cancelled && routeIdRef.current === conversationId)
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
          // R6: ignore results that landed after the route conversation changed.
          if (cancelled || routeIdRef.current !== conversationId) return;
          if (!isTerminal(run.status)) {
            setPollTick((t) => t + 1);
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
          if (!cancelled && routeIdRef.current === conversationId)
            setPollFailures((f) => f + 1);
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

  // R5: deliberate recovery from an inconsistent onboarding conversation —
  // a fresh conversation, the old one preserved.
  async function restartOnboarding() {
    setBusy(true);
    setError("");
    try {
      const result = await onboardingApi.restart();
      setState(result.state);
      await refreshConversations();
      navigate(`/agent/${result.conversation.id}`);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to restart onboarding",
      );
    } finally {
      setBusy(false);
    }
  }

  function changeQuestion(value: string) {
    if (conversationId) {
      draftsRef.current.set(conversationId, value);
      // R2b: editing the message starts a new logical submission.
      const unresolved = submissionsRef.current.get(conversationId);
      if (unresolved !== undefined && unresolved.question !== value)
        submissionsRef.current.delete(conversationId);
    }
    setQuestion(value);
  }

  async function submitTurn() {
    const trimmed = question.trim();
    const conversation = conversationId;
    if (
      conversation === null ||
      !activeConversation ||
      trimmed.length === 0 ||
      busy ||
      admitting
    )
      return;
    const intent = activeConversation.intent;
    if (intent !== "onboarding" && intent !== "learning") return;
    // R2b: retain one stable logical submission identity per conversation and
    // message across retries. The key is reused only while the same message is
    // retried in the same conversation — including after navigating away and
    // back — so an accepted-but-lost response replays as the original run
    // instead of creating another turn. A new message gets a fresh key.
    const unresolved = submissionsRef.current.get(conversation);
    const key =
      unresolved !== undefined && unresolved.question === trimmed
        ? unresolved.key
        : crypto.randomUUID();
    // R6b: this attempt owns an operation identity. Only while it is still the
    // newest attempt for this conversation may it touch the conversation's
    // submission identity at all.
    const op = (submissionOpRef.current += 1);
    submissionsRef.current.set(conversation, { question: trimmed, key, op });
    // R6b: the attempt supersedes any earlier one as soon as another attempt
    // or an edit of the message starts a new logical submission.
    const ownsSubmission = () =>
      submissionsRef.current.get(conversation)?.op === op;
    // R6b: view state (draft on screen, pending run, errors, poll state)
    // belongs to the conversation the route currently shows.
    const isVisible = () => routeIdRef.current === conversation;
    setAdmissions((prev) => new Map(prev).set(conversation, op));
    setError("");
    try {
      const turn = await askApi.submitGlobalTurn({
        idempotencyKey: key,
        conversationId: conversation,
        intent,
        question: trimmed,
      });
      if (!ownsSubmission()) return;
      // Accepted: the identity is consumed and the submitted draft is cleared
      // for ITS OWN conversation, even if the learner has navigated away.
      submissionsRef.current.delete(conversation);
      draftsRef.current.set(conversation, "");
      if (!isVisible()) return;
      setQuestion("");
      setPendingRunId(turn.id);
      setPollFailures(0);
      await refreshDetail(conversation);
      await refreshConversations();
    } catch (err) {
      if (!ownsSubmission() || !isVisible()) return;
      // R2b: on an ambiguous failure the message AND the key are kept, so
      // pressing Send again retries the same logical submission.
      setError(
        err instanceof Error
          ? err.message
          : "Failed to send. The message is kept — press Send to retry.",
      );
    } finally {
      // R6c: release only this attempt's own admission entry. Another
      // conversation's admission, or a newer attempt for this one, is untouched.
      setAdmissions((prev) => {
        if (prev.get(conversation) !== op) return prev;
        const next = new Map(prev);
        next.delete(conversation);
        return next;
      });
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

      {state !== null &&
        (state.status === "skipped" || state.status === "completed") && (
          <Card title="Onboarding">
            <p className="muted small" data-testid="onboarding-reopen-note">
              You {state.status === "skipped" ? "skipped" : "completed"}{" "}
              onboarding. You can reopen it any time — you will never be asked
              automatically.
            </p>
            <div className="actions">
              <button
                className="secondary"
                onClick={() => void startOnboarding()}
                disabled={busy}
                data-testid="onboarding-reopen"
              >
                Reopen onboarding
              </button>
            </div>
          </Card>
        )}

      {conversationId && (
        <Card
          title={
            activeConversation
              ? `${INTENT_LABELS[activeConversation.intent ?? ""] ?? ""} conversation`
              : "Conversation"
          }
        >
          <ErrorBox message={error} />
          {activeConversation?.state === "inconsistent" &&
            activeConversation.intent === "onboarding" && (
              <div className="actions">
                <p
                  className="muted small"
                  data-testid="onboarding-inconsistent"
                >
                  This conversation can no longer be continued, but its history
                  is preserved below.
                </p>
                <button
                  className="secondary"
                  onClick={() => void restartOnboarding()}
                  disabled={busy}
                  data-testid="onboarding-restart"
                >
                  Start a fresh onboarding conversation
                </button>
              </div>
            )}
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
              onChange={(e) => changeQuestion(e.target.value)}
              rows={3}
              disabled={busy || admitting}
            />
            <button
              onClick={() => void submitTurn()}
              disabled={busy || admitting || question.trim().length === 0}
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
