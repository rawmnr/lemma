import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  OnboardingState,
  RunStatus,
  TutorConversation,
  TutorConversationDetail,
} from "@lemma/contracts";
import {
  ApiError,
  askApi,
  isCancelable,
  isTerminal,
  onboardingApi,
  runsApi,
} from "../api";
import { formatDate } from "../format";
import { getRouteVisit, navigate, useRoute } from "../router";
import { Card, EmptyState, ErrorBox } from "../ui";
import { Composer } from "../Composer";
import {
  NewLearningComposer,
  useAdmittedFirstTurn,
  useAgentTurnWorkspace,
} from "../learningSession";
import "../agent.css";

const POLL_INTERVAL_MS = 1500;
const MAX_CONSECUTIVE_POLL_ERRORS = 3;

const INTENT_LABELS: Record<string, string> = {
  onboarding: "Onboarding",
  learning: "Learning",
};

/** One transcript row: a committed turn or a provisional just-admitted turn. */
interface DisplayTurn {
  key: string;
  runId: string;
  question: string;
  answer: string | null;
  status: RunStatus;
  errorCode: string | null;
}

/**
 * F1 Agent surface: a new conversation is a centered shared composer
 * (NewLearningComposer); an active conversation leads with a single
 * chronological transcript whose statuses and actions sit with the matching
 * learner message, plus a collapsible conversation history that releases all
 * width when closed. Optional onboarding stays available and every existing
 * onboard action is preserved. Submission identity, drafts and admission
 * fencing are unchanged from E and keyed per conversation, surviving route
 * changes; only view state is fenced by the current route visit.
 */
export function AgentPage({
  conversationId,
}: {
  conversationId: string | null;
}) {
  const [state, setState] = useState<OnboardingState | null>(null);
  const [conversations, setConversations] = useState<TutorConversation[]>();
  const [loadedDetail, setDetail] = useState<TutorConversationDetail | null>(
    null,
  );
  const detail =
    loadedDetail?.conversation.id === conversationId ? loadedDetail : null;
  const { workspace, isLive, onUnauthorized } = useAgentTurnWorkspace();
  const question = conversationId
    ? (workspace.drafts.get(conversationId) ?? "")
    : "";
  const unresolved = conversationId
    ? workspace.submissions.get(conversationId)
    : undefined;
  const admitting =
    conversationId !== null && workspace.admitting.has(conversationId);
  /** The just-admitted turn, shown immediately until detail carries it. */
  const [pendingTurn, setPendingTurn] = useState<{
    runId: string;
    question: string;
  } | null>(null);
  const [pollFailures, setPollFailures] = useState(0);
  const [pollTick, setPollTick] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [historyOpen, setHistoryOpen] = useState(false);
  const [detailRetry, setDetailRetry] = useState(0);
  const [listRetry, setListRetry] = useState(0);
  const [observed, setObserved] = useState<{
    runId: string;
    status: RunStatus;
    errorCode: string | null;
  }>();
  const [statusError, setStatusError] = useState<{
    runId: string;
    action: "cancel" | "detail";
  }>();
  const cancelLatch = useRef<string | null>(null);
  const cancellationVersion = useRef(0);
  const onboardingLatch = useRef(false);
  const newConversationLayout = useRef<HTMLDivElement>(null);
  /** Frozen edited question awaiting explicit abandon of an ambiguous send. */
  const [abandonConfirm, setAbandonConfirm] = useState<string | null>(null);

  // R6: every asynchronous result is scoped to the route's conversation id;
  // stale responses from another conversation are ignored.
  const routeIdRef = useRef<string | null>(conversationId);
  routeIdRef.current = conversationId;

  const refreshConversations = useCallback(async () => {
    const list = await askApi.globalConversations();
    setConversations(list);
    return list;
  }, []);

  // R6 + route visit: a detail read applies view state only while still on the
  // conversation and the route visit that started it.
  const refreshDetail = useCallback(
    async (id: string) => {
      const visit = getRouteVisit();
      const value = await askApi.conversationDetail(id);
      if (
        isLive?.() === false ||
        routeIdRef.current !== id ||
        getRouteVisit() !== visit
      )
        return;
      setDetail(value);
    },
    [isLive],
  );

  // R6: switching the route conversation resets all route-scoped view state and
  // restores that conversation's own draft. R2b: the unresolved submission of
  // the conversation being left is deliberately kept, so returning and
  // retrying reuses its idempotency key.
  useEffect(() => {
    setDetail(null);
    setPendingTurn(null);
    setError("");
    setPollFailures(0);
    setAbandonConfirm(null);
    setObserved(undefined);
    setStatusError(undefined);
    if (!conversationId) return;
    let cancelled = false;
    const visit = getRouteVisit();
    askApi
      .conversationDetail(conversationId)
      .then((value) => {
        if (
          !cancelled &&
          routeIdRef.current === conversationId &&
          getRouteVisit() === visit
        )
          setDetail(value);
      })
      .catch((err: unknown) => {
        if (
          !cancelled &&
          routeIdRef.current === conversationId &&
          getRouteVisit() === visit
        )
          setError(
            err instanceof Error ? err.message : "Failed to load conversation",
          );
      });
    return () => {
      cancelled = true;
    };
  }, [conversationId, detailRetry, isLive]);

  useEffect(() => {
    let cancelled = false;
    setLoadError("");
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
  }, [refreshConversations, listRetry]);

  useEffect(() => {
    const layout = newConversationLayout.current;
    const viewport = window.visualViewport;
    if (!layout || !viewport) return;
    const resize = () => {
      layout.style.setProperty("--agent-viewport", `${viewport.height}px`);
    };
    resize();
    viewport.addEventListener("resize", resize);
    return () => viewport.removeEventListener("resize", resize);
  }, [conversationId]);

  // The just-admitted first turn (from a NewLearningComposer send) is shown
  // immediately while the authoritative detail loads; never its model answer.
  const admittedFirstTurn = useAdmittedFirstTurn(conversationId);

  const turns = useMemo<DisplayTurn[]>(() => {
    const out: DisplayTurn[] = [];
    const seen = new Set<string>();
    for (const t of detail?.turns ?? []) {
      const latest =
        observed?.runId === t.runId && !isTerminal(t.status) ? observed : t;
      out.push({
        key: t.runId,
        runId: t.runId,
        question: t.question,
        answer: t.status === "succeeded" ? (t.answer?.text ?? null) : null,
        status: latest.status,
        errorCode: latest.errorCode,
      });
      seen.add(t.runId);
    }
    if (admittedFirstTurn && !seen.has(admittedFirstTurn.id)) {
      const latest =
        observed?.runId === admittedFirstTurn.id ? observed : admittedFirstTurn;
      out.push({
        key: admittedFirstTurn.id,
        runId: admittedFirstTurn.id,
        question: admittedFirstTurn.question,
        answer: null,
        status: latest.status,
        errorCode: latest.errorCode,
      });
      seen.add(admittedFirstTurn.id);
    }
    if (pendingTurn && !seen.has(pendingTurn.runId)) {
      const latest =
        observed?.runId === pendingTurn.runId ? observed : undefined;
      out.push({
        key: pendingTurn.runId,
        runId: pendingTurn.runId,
        question: pendingTurn.question,
        answer: null,
        status: latest?.status ?? "queued",
        errorCode: latest?.errorCode ?? null,
      });
    }
    return out;
  }, [detail, admittedFirstTurn, pendingTurn, observed]);

  // Bounded polling of the in-flight turn until it reaches a terminal state.
  const watchId =
    turns.find((t) => t.runId && !isTerminal(t.status))?.runId ?? null;
  useEffect(() => {
    if (!watchId) return;
    if (pollFailures >= MAX_CONSECUTIVE_POLL_ERRORS) return;
    let cancelled = false;
    const visit = getRouteVisit();
    const cancellationAtRead = cancellationVersion.current;
    const timer = window.setTimeout(() => {
      runsApi
        .detail(watchId)
        .then((run) => {
          // R6: ignore results that landed after the route conversation changed.
          if (
            cancelled ||
            isLive?.() === false ||
            cancellationAtRead !== cancellationVersion.current ||
            routeIdRef.current !== conversationId ||
            getRouteVisit() !== visit
          )
            return;
          setPollFailures(0);
          setObserved({
            runId: watchId,
            status: run.status,
            errorCode: run.errorCode ?? null,
          });
          if (!isTerminal(run.status)) {
            setPollTick((t) => t + 1);
          } else if (conversationId) {
            void refreshDetail(conversationId).catch(() => {
              if (isLive?.() !== false && getRouteVisit() === visit)
                setStatusError({ runId: watchId, action: "detail" });
            });
          }
        })
        .catch((failure: unknown) => {
          if (
            cancelled ||
            isLive?.() === false ||
            routeIdRef.current !== conversationId ||
            getRouteVisit() !== visit
          )
            return;
          if (failure instanceof ApiError && failure.status === 401)
            onUnauthorized?.();
          else setPollFailures((f) => f + 1);
        });
    }, POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    watchId,
    pollFailures,
    pollTick,
    conversationId,
    refreshDetail,
    isLive,
    onUnauthorized,
  ]);

  async function changeOnboarding(
    action: "start" | "skip" | "complete" | "restart",
  ) {
    if (onboardingLatch.current || isLive?.() === false) return;
    onboardingLatch.current = true;
    const visit = getRouteVisit();
    const visible = () => isLive?.() !== false && getRouteVisit() === visit;
    setBusy(true);
    setError("");
    try {
      if (action === "start" || action === "restart") {
        const result = await onboardingApi[action]();
        if (!visible()) return;
        setState(result.state);
        setListRetry((n) => n + 1);
        navigate(`/agent/${encodeURIComponent(result.conversation.id)}`);
      } else {
        const result = await onboardingApi[action]();
        if (visible()) setState(result);
      }
    } catch (err) {
      if (!visible()) return;
      if (err instanceof ApiError && err.status === 401) onUnauthorized?.();
      else
        setError(
          err instanceof Error ? err.message : `Failed to ${action} onboarding`,
        );
    } finally {
      onboardingLatch.current = false;
      setBusy(false);
    }
  }

  function changeQuestion(value: string) {
    // The unresolved submission is NOT dropped on an edit: a retry of the
    // original question still replays it, and an edited send first requires an
    // explicit abandon warning before it takes a new idempotency key.
    if (conversationId && !workspace.admitting.has(conversationId)) {
      workspace.drafts.set(conversationId, value);
      workspace.changed();
    }
  }

  // R6b/R2b: the admission itself. Owned per-conversation records (draft,
  // submission identity, admission) update even when the route has moved on;
  // view state applies only while the route still shows this conversation on
  // the same route visit that started the attempt.
  async function admitTurn(
    conversation: string,
    trimmed: string,
    key?: string,
  ) {
    const intent = detail?.conversation.intent;
    if (
      isLive?.() === false ||
      !navigator.onLine ||
      workspace.admitting.has(conversation) ||
      detail?.conversation.state !== "active" ||
      (intent !== "onboarding" && intent !== "learning")
    )
      return;
    const submission = {
      question: trimmed,
      key: key ?? crypto.randomUUID(),
      error: undefined as string | undefined,
    };
    workspace.admitting.add(conversation);
    workspace.submissions.set(conversation, submission);
    workspace.changed();
    const visit = getRouteVisit();
    const isVisible = () =>
      routeIdRef.current === conversation && getRouteVisit() === visit;
    try {
      const turn = await askApi.submitGlobalTurn(
        {
          idempotencyKey: submission.key,
          conversationId: conversation,
          intent,
          question: trimmed,
        },
        AbortSignal.timeout(30_000),
      );
      if (
        !turn.id ||
        turn.conversationId !== conversation ||
        turn.intent !== intent ||
        turn.question !== trimmed
      )
        throw new Error("The admission response could not be verified.");
      if (isLive?.() === false) return;
      workspace.submissions.delete(conversation);
      if (workspace.drafts.get(conversation)?.trim() === trimmed)
        workspace.drafts.delete(conversation);
      if (!isVisible()) return;
      setPendingTurn({ runId: turn.id, question: trimmed });
      setPollFailures(0);
      void refreshDetail(conversation).catch(() => {
        if (isLive?.() !== false && isVisible())
          setStatusError({ runId: turn.id, action: "detail" });
      });
    } catch (err) {
      if (isLive?.() === false) return;
      if (err instanceof ApiError && err.status === 401) onUnauthorized?.();
      else
        submission.error =
          err instanceof Error
            ? err.message
            : "The server did not confirm the message.";
    } finally {
      workspace.admitting.delete(conversation);
      if (isLive?.() !== false) workspace.changed();
    }
  }

  async function submitTurn() {
    const conversation = conversationId;
    const trimmed = question.trim();
    if (conversation === null || trimmed.length === 0 || busy || admitting)
      return;
    const intent = detail?.conversation.intent;
    if (intent !== "onboarding" && intent !== "learning") return;
    if (unresolved !== undefined && unresolved.question !== trimmed) {
      // An intentional edit of an ambiguous submission needs an explicit
      // abandon before it becomes a new logical submission.
      setAbandonConfirm(trimmed);
      return;
    }
    const key =
      unresolved !== undefined && unresolved.question === trimmed
        ? unresolved.key
        : undefined;
    await admitTurn(conversation, trimmed, key);
  }

  async function confirmAbandon() {
    const conversation = conversationId;
    if (
      conversation === null ||
      abandonConfirm === null ||
      workspace.admitting.has(conversation)
    )
      return;
    const q = abandonConfirm;
    setAbandonConfirm(null);
    // Explicit abandon: the original may already have been admitted; drop its
    // identity so the edited message takes a fresh key.
    await admitTurn(conversation, q);
  }

  // Explicit resend after a confirmed terminal failure or cancellation is a
  // new submission in the same conversation, only if its state permits it.
  async function resendTurn(questionText: string) {
    const conversation = conversationId;
    if (conversation === null || busy || admitting || unresolved) return;
    if (detail?.conversation.state === "inconsistent") return;
    const intent = detail?.conversation.intent;
    if (intent !== "onboarding" && intent !== "learning") return;
    await admitTurn(conversation, questionText);
  }

  // Confirm cancellation through the existing runs API, only for a known run;
  // the server reports the resulting state, which the poll/refresh surfaces.
  async function cancelTurn(runId: string) {
    if (
      !conversationId ||
      cancelLatch.current === runId ||
      isLive?.() === false
    )
      return;
    const visit = getRouteVisit();
    const visible = () =>
      isLive?.() !== false &&
      getRouteVisit() === visit &&
      routeIdRef.current === conversationId;
    cancelLatch.current = runId;
    setStatusError(undefined);
    try {
      const run = await runsApi.cancel(runId);
      if (!visible()) return;
      setObserved({
        runId,
        status: run.status,
        errorCode: run.errorCode ?? null,
      });
      cancellationVersion.current++;
      setPollTick((t) => t + 1);
      await refreshDetail(conversationId).catch(() => {
        if (visible()) setStatusError({ runId, action: "detail" });
      });
    } catch (failure) {
      if (!visible()) return;
      if (failure instanceof ApiError && failure.status === 401)
        onUnauthorized?.();
      else setStatusError({ runId, action: "cancel" });
    } finally {
      if (cancelLatch.current === runId) cancelLatch.current = null;
    }
  }

  const onboardingOpen =
    state !== null &&
    state.status !== "completed" &&
    state.status !== "skipped";

  const activeIntent = detail?.conversation.intent ?? null;
  const canContinue = detail?.conversation.state === "active";
  const title = conversationId
    ? activeIntent
      ? `${INTENT_LABELS[activeIntent] ?? ""} conversation`
      : "Conversation"
    : "Agent";
  const canResend = canContinue && !admitting && !unresolved && !watchId;

  return (
    <div className="agent editorial-page" data-testid="agent">
      <div className="agent-head">
        {conversationId ? (
          <h1 className="editorial-title">{title}</h1>
        ) : (
          <span>Agent</span>
        )}
        <button
          className="agent-history-toggle"
          onClick={() => setHistoryOpen((open) => !open)}
          aria-expanded={historyOpen}
          data-testid="history-toggle"
        >
          <span aria-hidden="true">{historyOpen ? "▾" : "▸"} </span>Conversation
          history
        </button>
      </div>

      <div className="agent-body">
        {historyOpen && (
          <aside className="agent-history" data-testid="conversation-history">
            <ErrorBox message={loadError} />
            {loadError && (
              <button
                className="secondary"
                onClick={() => setListRetry((n) => n + 1)}
              >
                Retry conversations
              </button>
            )}
            {!conversations ? (
              !loadError && <p role="status">Loading conversations…</p>
            ) : conversations.length === 0 ? (
              <EmptyState message="No conversations yet — start onboarding or send a message." />
            ) : (
              <ul className="list">
                {conversations.map((conv) => (
                  <li key={conv.id}>
                    <a
                      className="row-link editorial-row"
                      href={`#/agent/${encodeURIComponent(conv.id)}`}
                      aria-current={
                        conv.id === conversationId ? "page" : undefined
                      }
                      data-testid={`conversation-${conv.intent}`}
                    >
                      <span className="row-main">
                        <span>
                          {INTENT_LABELS[conv.intent ?? ""] ?? conv.intent}{" "}
                          conversation
                        </span>
                        <span className="muted small">
                          Updated {formatDate(conv.updatedAt)}
                          {conv.state === "inconsistent"
                            ? " · inconsistent"
                            : ""}
                        </span>
                      </span>
                    </a>
                  </li>
                ))}
              </ul>
            )}
          </aside>
        )}

        <div className="agent-main">
          {!conversationId && (
            <div
              ref={newConversationLayout}
              className="agent-new"
              data-testid="agent-new"
            >
              <h1 className="editorial-title">
                What would you like to understand?
              </h1>
              <NewLearningComposer origin="agent" />
            </div>
          )}
          {!conversationId && <ErrorBox message={error} />}
          {onboardingOpen &&
            state !== null &&
            (!conversationId || state.conversationId === conversationId) && (
              <Card
                title="Getting to know you"
                actions={
                  <span className="muted small" data-testid="onboarding-status">
                    {state.status === "active" ? "In progress" : "Not started"}
                  </span>
                }
              >
                <p className="lede">
                  A short, optional conversation about your background,
                  interests and how you like to learn. You can skip it and start
                  exploring right away, and come back to it any time.
                </p>
                <div className="actions">
                  <button
                    onClick={() => void changeOnboarding("start")}
                    disabled={busy}
                    data-testid="onboarding-start"
                  >
                    {state.status === "active"
                      ? "Resume onboarding"
                      : "Start onboarding"}
                  </button>
                  <button
                    className="secondary"
                    onClick={() => void changeOnboarding("skip")}
                    disabled={busy}
                    data-testid="onboarding-skip"
                  >
                    Skip for now
                  </button>
                  {state.status === "active" && (
                    <button
                      className="secondary"
                      onClick={() => void changeOnboarding("complete")}
                      disabled={busy}
                      data-testid="onboarding-complete"
                    >
                      Done for now
                    </button>
                  )}
                </div>
              </Card>
            )}

          {conversationId && (
            <div className="agent-active" data-testid="agent-active">
              <ErrorBox message={error} />
              {detail?.conversation.state === "inconsistent" &&
                detail.conversation.intent === "onboarding" && (
                  <div className="actions">
                    <p
                      className="muted small"
                      data-testid="onboarding-inconsistent"
                    >
                      This conversation can no longer be continued, but its
                      history is preserved below.
                    </p>
                    <button
                      className="secondary"
                      onClick={() => void changeOnboarding("restart")}
                      disabled={busy}
                      data-testid="onboarding-restart"
                    >
                      Start a fresh onboarding conversation
                    </button>
                  </div>
                )}
              {!detail && turns.length === 0 ? (
                error ? (
                  <button
                    className="secondary"
                    onClick={() => setDetailRetry((n) => n + 1)}
                  >
                    Retry conversation
                  </button>
                ) : (
                  <EmptyState message="Loading conversation…" />
                )
              ) : (
                <div
                  className="agent-transcript"
                  data-testid="conversation-turns"
                >
                  {turns.length === 0 ? (
                    <EmptyState message="Say hello — ask about anything you want to learn." />
                  ) : (
                    turns.map((t) => (
                      <div
                        key={t.key}
                        className="turn"
                        data-testid={
                          !isTerminal(t.status) ? "turn-pending" : undefined
                        }
                      >
                        <p
                          className="turn-question"
                          data-testid="turn-question"
                          id={`turn-${t.runId}`}
                        >
                          {t.question}
                        </p>
                        <TurnStatus
                          turn={t}
                          canResend={canResend}
                          onCancel={cancelTurn}
                          onResend={resendTurn}
                        />
                        {watchId === t.runId &&
                          pollFailures >= MAX_CONSECUTIVE_POLL_ERRORS && (
                            <div
                              className="turn-status"
                              role="group"
                              aria-labelledby={`turn-${t.runId}`}
                            >
                              <p
                                className="error"
                                role="alert"
                                data-testid="poll-error"
                              >
                                Lost contact while waiting for the answer.
                              </p>
                              <button
                                className="secondary"
                                onClick={() => setPollFailures(0)}
                              >
                                Retry status
                              </button>
                            </div>
                          )}
                        {statusError?.runId === t.runId && (
                          <div
                            className="turn-status"
                            role="group"
                            aria-labelledby={`turn-${t.runId}`}
                          >
                            <ErrorBox
                              message={
                                statusError.action === "cancel"
                                  ? "Cancellation was not confirmed."
                                  : "Could not reload the turn."
                              }
                            />
                            <button
                              className="secondary"
                              onClick={() => {
                                if (statusError.action === "cancel")
                                  void cancelTurn(t.runId);
                                else
                                  void refreshDetail(conversationId)
                                    .then(() => setStatusError(undefined))
                                    .catch(() => undefined);
                              }}
                            >
                              {statusError.action === "cancel"
                                ? "Retry cancel"
                                : "Reload turn"}
                            </button>
                          </div>
                        )}
                      </div>
                    ))
                  )}
                </div>
              )}
              {detail && (
                <>
                  {unresolved && (
                    <div className="turn" data-testid="local-submission">
                      <p className="turn-question" id="local-question">
                        {unresolved.question}
                      </p>
                      <div
                        className="turn-status"
                        role="group"
                        aria-labelledby="local-question"
                      >
                        {admitting ? (
                          <p role="status">Sending…</p>
                        ) : (
                          <>
                            <ErrorBox
                              message={`Message admission is unconfirmed. ${unresolved.error ?? ""}`}
                            />
                            {unresolved.question !== question.trim() && (
                              <button
                                className="secondary"
                                disabled={busy}
                                onClick={() =>
                                  void admitTurn(
                                    conversationId,
                                    unresolved.question,
                                    unresolved.key,
                                  )
                                }
                              >
                                Retry original message
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    </div>
                  )}
                  {abandonConfirm !== null && (
                    <div
                      className="abandon"
                      data-testid="abandon-warning"
                      role="alert"
                    >
                      <p className="muted small">
                        Your previous message may already have been sent.
                        Sending the edited message starts a new turn.
                      </p>
                      <div className="actions">
                        <button
                          data-testid="abandon-confirm"
                          onClick={() => void confirmAbandon()}
                        >
                          Send new turn
                        </button>
                        <button
                          className="secondary"
                          data-testid="abandon-cancel"
                          onClick={() => setAbandonConfirm(null)}
                        >
                          Keep editing
                        </button>
                      </div>
                    </div>
                  )}
                  <Composer
                    value={question}
                    onChange={changeQuestion}
                    onSend={() => void submitTurn()}
                    disabled={busy || admitting}
                    sendDisabled={!canContinue}
                    label="Your message"
                    action={
                      unresolved?.question === question.trim() && !admitting
                        ? "Retry send"
                        : "Send"
                    }
                  />
                </>
              )}
            </div>
          )}

          {!conversationId &&
            state !== null &&
            (state.status === "skipped" || state.status === "completed") && (
              <Card title="Onboarding">
                <p className="muted small" data-testid="onboarding-reopen-note">
                  You {state.status === "skipped" ? "skipped" : "completed"}{" "}
                  onboarding. You can reopen it any time — you will never be
                  asked automatically.
                </p>
                <div className="actions">
                  <button
                    className="secondary"
                    onClick={() => void changeOnboarding("start")}
                    disabled={busy}
                    data-testid="onboarding-reopen"
                  >
                    Reopen onboarding
                  </button>
                </div>
              </Card>
            )}
        </div>
      </div>
    </div>
  );
}

function TurnStatus({
  turn,
  canResend,
  onCancel,
  onResend,
}: {
  turn: DisplayTurn;
  canResend: boolean;
  onCancel: (runId: string) => void;
  onResend: (question: string) => void;
}) {
  if (turn.status === "succeeded") {
    // Answers render only from the authoritative committed turn.
    return turn.answer ? (
      <p className="turn-answer" data-testid="turn-answer">
        {turn.answer}
      </p>
    ) : (
      <div
        className="turn-status"
        role="status"
        aria-labelledby={`turn-${turn.runId}`}
      >
        <p>Reply saved. Loading the committed message…</p>
      </div>
    );
  }
  if (turn.status === "failed") {
    return (
      <div
        className="turn-status"
        role="group"
        aria-labelledby={`turn-${turn.runId}`}
        data-testid="turn-status"
      >
        <p className="muted small">
          Failed ·{" "}
          {turn.errorCode ??
            "The learning model was unavailable. No reply was saved."}
        </p>
        {canResend && (
          <button
            className="small"
            onClick={() => onResend(turn.question)}
            data-testid="turn-resend"
          >
            Send again
          </button>
        )}
      </div>
    );
  }
  if (turn.status === "cancelled") {
    return (
      <div
        className="turn-status"
        role="group"
        aria-labelledby={`turn-${turn.runId}`}
        data-testid="turn-status"
      >
        <p className="muted small">Cancelled · No reply was saved</p>
        {canResend && (
          <button
            className="small"
            onClick={() => onResend(turn.question)}
            data-testid="turn-resend"
          >
            Send again
          </button>
        )}
      </div>
    );
  }
  if (turn.status === "cancellation_requested") {
    return (
      <div
        className="turn-status"
        role="group"
        aria-labelledby={`turn-${turn.runId}`}
        data-testid="turn-status"
      >
        <p className="muted small">
          Cancellation requested · Waiting for the run to stop
        </p>
      </div>
    );
  }
  // queued / running
  return (
    <div
      className="turn-status"
      role="group"
      aria-labelledby={`turn-${turn.runId}`}
      data-testid="turn-status"
    >
      <p className="muted small">
        {turn.status === "queued" ? "Queued" : "Running"} ·{" "}
        {turn.status === "queued" ? "Waiting to run" : "Preparing the answer"}
      </p>
      {isCancelable(turn.status) && turn.runId && (
        <button
          className="small"
          onClick={() => onCancel(turn.runId)}
          data-testid="turn-cancel"
        >
          Cancel turn
        </button>
      )}
    </div>
  );
}

export function AgentRoutePage() {
  const { segments } = useRoute();
  return <AgentPage conversationId={segments[1] ?? null} />;
}
