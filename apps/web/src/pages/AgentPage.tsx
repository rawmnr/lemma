import { memo, useCallback, useEffect, useRef, useState } from "react";
import { TurnActions } from "./agent/TurnActions";
import type {
  OnboardingState,
  RunStatus,
  TutorConversation,
  TutorConversationDetail,
  TurnUsage,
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
import { AnswerRenderer } from "../rendering/answerRendering";
import { NewLearningComposer, useAgentTurnWorkspace } from "../learningSession";
import { atlasLink } from "./atlas/ui";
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
  startedAt: string | null;
  completedAt: string | null;
  usage: TurnUsage | null;
}

/**
 * F1 Agent surface: a new conversation is a centered shared composer
 * (NewLearningComposer); an active conversation leads with a single
 * chronological transcript whose statuses and actions sit with the matching
 * learner message, plus a collapsible conversation history that releases all
 * width when closed. Optional onboarding stays available and every existing
 * onboard action is preserved. Admission and drafts belong to the shared
 * conversation workspace; navigation effects belong to a route visit.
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
  const { workspace, paused } = useAgentTurnWorkspace();
  const work = conversationId ? workspace.get(conversationId) : undefined;
  const question = work?.draft ?? "";
  const unresolved = work?.submission;
  const admitting = !!work?.admitting;
  const observed = work?.observed;
  const historyVersion = workspace.historyVersion();
  const [pollFailures, setPollFailures] = useState(0);
  const [pollTick, setPollTick] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [historyOpen, setHistoryOpen] = useState(false);
  const [detailRetry, setDetailRetry] = useState(0);
  const [listRetry, setListRetry] = useState(0);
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

  const detailVersion = useRef(0);

  // R6 + route visit: a detail read applies view state only while still on the
  // conversation and the route visit that started it.
  const refreshDetail = useCallback(
    async (id: string) => {
      const visit = getRouteVisit();
      const version = ++detailVersion.current;
      const value = await askApi.conversationDetail(id);
      if (
        !workspace.isLive() ||
        routeIdRef.current !== id ||
        getRouteVisit() !== visit ||
        detailVersion.current !== version
      )
        return false;
      workspace.reconcile(value);
      setDetail(value);
      return true;
    },
    [workspace],
  );

  useEffect(() => {
    setDetail(null);
    setError("");
    setPollFailures(0);
    setAbandonConfirm(null);
    setStatusError(undefined);
    if (!conversationId) return;
    const visit = getRouteVisit();
    void refreshDetail(conversationId).catch((err: unknown) => {
      if (workspace.isLive() && getRouteVisit() === visit)
        setError(
          err instanceof Error ? err.message : "Failed to load conversation",
        );
    });
    return () => {
      detailVersion.current++;
    };
  }, [conversationId, detailRetry, refreshDetail, workspace]);

  useEffect(() => {
    let cancelled = false;
    void onboardingApi
      .get()
      .then((value) => {
        if (!cancelled && workspace.isLive()) setState(value);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [workspace]);

  useEffect(() => {
    let cancelled = false;
    setLoadError("");
    void askApi
      .globalConversations()
      .then((list) => {
        if (!cancelled && workspace.isLive()) setConversations(list);
      })
      .catch((err: unknown) => {
        if (!cancelled && workspace.isLive())
          setLoadError(
            err instanceof Error ? err.message : "Failed to load conversations",
          );
      });
    return () => {
      cancelled = true;
    };
  }, [historyVersion, listRetry, workspace]);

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

  // Receipts are scoped to this conversation, not the visit that sent them.
  // Detail acknowledges receipts by run ID and remains the only answer source.
  const turns: DisplayTurn[] = [];
  for (const t of detail?.turns ?? []) {
    const receipt = work?.receipts.get(t.runId);
    const latest = isTerminal(t.status)
      ? t
      : receipt && isTerminal(receipt.status)
        ? receipt
        : observed?.runId === t.runId
          ? observed
          : (receipt ?? t);
    turns.push({
      key: t.runId,
      runId: t.runId,
      question: t.question,
      answer: t.status === "succeeded" ? (t.answer?.text ?? null) : null,
      status: latest.status,
      errorCode: latest.errorCode,
      startedAt: t.startedAt ?? null,
      completedAt: t.completedAt,
      usage: t.usage ?? null,
    });
  }
  let terminalReceipt: string | undefined;
  for (const receipt of work?.receipts.values() ?? []) {
    if (
      detail &&
      isTerminal(receipt.status) &&
      receipt.runId !== observed?.runId
    )
      terminalReceipt = receipt.runId;
    if (!turns.some((turn) => turn.runId === receipt.runId))
      turns.push({
        ...receipt,
        key: receipt.runId,
        answer: null,
        startedAt: null,
        completedAt: null,
        usage: null,
      });
  }

  // A replay can already be terminal, so polling won't reconcile its receipt.
  useEffect(() => {
    const runId = terminalReceipt;
    if (!conversationId || !runId) return;
    const visit = getRouteVisit();
    void refreshDetail(conversationId).catch(() => {
      if (workspace.isLive() && getRouteVisit() === visit)
        setStatusError({ runId, action: "detail" });
    });
  }, [conversationId, terminalReceipt, refreshDetail, workspace]);

  // Bounded polling of the in-flight turn until it reaches a terminal state.
  const watchId = work?.activeRunId ?? null;
  useEffect(() => {
    setPollFailures(0);
  }, [watchId]);
  useEffect(() => {
    if (!conversationId || !watchId || paused) return;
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
            !workspace.isLive() ||
            cancellationAtRead !== cancellationVersion.current ||
            routeIdRef.current !== conversationId ||
            getRouteVisit() !== visit
          )
            return;
          setPollFailures(0);
          workspace.observe(conversationId, {
            runId: watchId,
            status: run.status,
            errorCode: run.errorCode ?? null,
          });
          if (!isTerminal(run.status)) {
            setPollTick((t) => t + 1);
          } else if (conversationId) {
            void refreshDetail(conversationId).catch(() => {
              if (workspace.isLive() && getRouteVisit() === visit)
                setStatusError({ runId: watchId, action: "detail" });
            });
          }
        })
        .catch((failure: unknown) => {
          if (
            cancelled ||
            !workspace.isLive() ||
            routeIdRef.current !== conversationId ||
            getRouteVisit() !== visit
          )
            return;
          if (failure instanceof ApiError && failure.status === 401)
            workspace.onUnauthorized();
          setPollFailures((f) => f + 1);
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
    workspace,
    paused,
  ]);

  async function changeOnboarding(
    action: "start" | "skip" | "complete" | "restart",
  ) {
    if (onboardingLatch.current || !workspace.canMutate()) return;
    onboardingLatch.current = true;
    const visit = getRouteVisit();
    const visible = () => workspace.isLive() && getRouteVisit() === visit;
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
      if (err instanceof ApiError && err.status === 401)
        workspace.onUnauthorized();
      else
        setError(
          err instanceof Error ? err.message : `Failed to ${action} onboarding`,
        );
    } finally {
      onboardingLatch.current = false;
      setBusy(false);
    }
  }

  const activeIntent = detail?.conversation.intent ?? null;
  const canContinue = detail?.conversation.state === "active";
  const retrying =
    unresolved?.failure !== undefined &&
    unresolved.question === question.trim();
  const canSend =
    canContinue &&
    !paused &&
    (!work?.activeRunId || (retrying && unresolved?.failure === "unconfirmed"));
  const canResend =
    canContinue && !paused && !admitting && !unresolved && !work?.activeRunId;

  function admitTurn(
    text: string,
    mode: "send" | "retry" | "replace" = "send",
  ) {
    if (
      !conversationId ||
      !canContinue ||
      busy ||
      (activeIntent !== "learning" && activeIntent !== "onboarding")
    )
      return;
    void workspace.admit(conversationId, activeIntent, text, mode);
  }

  function submitTurn() {
    if (!canSend || !workspace.canMutate() || admitting) return;
    const trimmed = question.trim();
    if (
      unresolved?.failure === "unconfirmed" &&
      unresolved.question !== trimmed
    )
      setAbandonConfirm(trimmed);
    else admitTurn(trimmed, retrying ? "retry" : "send");
  }

  // Confirm cancellation through the existing runs API, only for a known run;
  // the server reports the resulting state, which the poll/refresh surfaces.
  async function cancelTurn(runId: string) {
    if (
      !conversationId ||
      cancelLatch.current === runId ||
      !workspace.canMutate()
    )
      return;
    const visit = getRouteVisit();
    const visible = () =>
      workspace.isLive() &&
      getRouteVisit() === visit &&
      routeIdRef.current === conversationId;
    cancelLatch.current = runId;
    setStatusError(undefined);
    try {
      const run = await runsApi.cancel(runId);
      if (!visible()) return;
      workspace.observe(conversationId, {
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
        workspace.onUnauthorized();
      setStatusError({ runId, action: "cancel" });
    } finally {
      if (cancelLatch.current === runId) cancelLatch.current = null;
    }
  }

  const onboardingOpen =
    state !== null &&
    state.status !== "completed" &&
    state.status !== "skipped";

  // P2.0-F (#57): a global conversation shows its generated title, with the
  // "Learning conversation" fallback; block conversations keep their labels.
  const title = conversationId
    ? detail?.conversation.kind === "global"
      ? (detail.conversation.title ?? "Learning conversation")
      : activeIntent
        ? `${INTENT_LABELS[activeIntent] ?? ""} conversation`
        : "Conversation"
    : "Agent";

  const subject = detail?.conversation.subject ?? null;
  const subjectLabel =
    subject === null
      ? null
      : subject.kind === "domain"
        ? "Domain"
        : subject.kind === "concept"
          ? "Concept"
          : "Skill";
  const subjectSection =
    subject === null
      ? null
      : subject.kind === "domain"
        ? "domains"
        : subject.kind === "concept"
          ? "concepts"
          : "skills";
  const subjectHref =
    subject !== null && subjectSection !== null
      ? atlasLink(subjectSection, subject.id)
      : null;

  return (
    <div className="agent editorial-page" data-testid="agent">
      <div className="agent-head">
        {conversationId && (
          <span className="agent-title-line">
            <h1 className="editorial-title">{title}</h1>
            {subject !== null &&
              subjectLabel !== null &&
              subjectHref !== null && (
                <a
                  className="agent-subject-badge"
                  href={subjectHref}
                  title="Open the linked Atlas entity"
                >
                  {subjectLabel}
                </a>
              )}
          </span>
        )}
        <div className="agent-actions">
          {conversationId && (
            <a className="agent-new-link" href="#/agent">
              New conversation
            </a>
          )}
          <button
            className="agent-history-toggle"
            onClick={() => setHistoryOpen((open) => !open)}
            aria-expanded={historyOpen}
            data-testid="history-toggle"
          >
            <span aria-hidden="true">{historyOpen ? "▾" : "▸"} </span>
            Conversation history
          </button>
        </div>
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
                        <span className="row-title">
                          {conv.title ?? "Learning conversation"}
                        </span>
                        <span className="muted small">
                          Updated {formatDate(conv.updatedAt)}
                          {conv.state === "inconsistent"
                            ? " · inconsistent"
                            : ""}
                        </span>
                      </span>
                    </a>
                    {conv.subject && (
                      <a
                        className="agent-subject-badge"
                        href={atlasLink(
                          conv.subject.kind === "domain"
                            ? "domains"
                            : conv.subject.kind === "concept"
                              ? "concepts"
                              : "skills",
                          conv.subject.id,
                        )}
                        title="Open the linked Atlas entity"
                      >
                        {conv.subject.kind === "domain"
                          ? "Domain"
                          : conv.subject.kind === "concept"
                            ? "Concept"
                            : "Skill"}
                      </a>
                    )}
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
                    disabled={busy || paused}
                    data-testid="onboarding-start"
                  >
                    {state.status === "active"
                      ? "Resume onboarding"
                      : "Start onboarding"}
                  </button>
                  <button
                    className="secondary"
                    onClick={() => void changeOnboarding("skip")}
                    disabled={busy || paused}
                    data-testid="onboarding-skip"
                  >
                    Skip for now
                  </button>
                  {state.status === "active" && (
                    <button
                      className="secondary"
                      onClick={() => void changeOnboarding("complete")}
                      disabled={busy || paused}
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
              {!detail && error && (
                <button
                  className="secondary"
                  onClick={() => setDetailRetry((n) => n + 1)}
                >
                  Retry conversation
                </button>
              )}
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
                      disabled={busy || paused}
                      data-testid="onboarding-restart"
                    >
                      Start a fresh onboarding conversation
                    </button>
                  </div>
                )}
              {!detail && turns.length === 0 ? (
                !error && <EmptyState message="Loading conversation…" />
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
                          onResend={admitTurn}
                          cancelDisabled={paused}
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
                              disabled={
                                paused && statusError.action === "cancel"
                              }
                              onClick={() => {
                                if (statusError.action === "cancel")
                                  void cancelTurn(t.runId);
                                else
                                  void refreshDetail(conversationId)
                                    .then((applied) => {
                                      if (applied) setStatusError(undefined);
                                    })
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
                  {unresolved && (admitting || unresolved.failure) && (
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
                              message={`${unresolved.failure === "rejected" ? "The message was not admitted." : "Message admission is unconfirmed."} ${unresolved.error ?? ""}`}
                            />
                            {unresolved.question !== question.trim() && (
                              <button
                                className="secondary"
                                disabled={
                                  busy ||
                                  paused ||
                                  !canContinue ||
                                  (!!work?.activeRunId &&
                                    unresolved.failure !== "unconfirmed")
                                }
                                onClick={() =>
                                  admitTurn(unresolved.question, "retry")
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
                          disabled={paused || admitting || !!work?.activeRunId}
                          onClick={() => {
                            admitTurn(abandonConfirm, "replace");
                            if (workspace.canMutate()) setAbandonConfirm(null);
                          }}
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
                    onChange={(value) => workspace.edit(conversationId, value)}
                    onSend={submitTurn}
                    disabled={busy || admitting}
                    sendDisabled={!canSend}
                    label="Your message"
                    action={retrying && !admitting ? "Retry send" : "Send"}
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
                    disabled={busy || paused}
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

/**
 * A succeeded turn's answer plus its discreet action bar (#86, #87). The answer
 * ref lets the copy action read the rendered DOM (displayed text, not the
 * Markdown/LaTeX source) without touching the live selection. Turn metadata
 * (startedAt, completedAt, usage) feeds the stats line in the action bar.
 */
const TurnAnswer = memo(function TurnAnswer({
  text,
  startedAt,
  completedAt,
  usage,
}: {
  text: string;
  startedAt: string | null;
  completedAt: string | null;
  usage: TurnUsage | null;
}) {
  const answerRef = useRef<HTMLDivElement>(null);
  return (
    <div className="turn-answer-wrapper">
      <div className="turn-answer" data-testid="turn-answer" ref={answerRef}>
        <AnswerRenderer text={text} />
      </div>
      <TurnActions
        answerRef={answerRef}
        startedAt={startedAt}
        completedAt={completedAt}
        usage={usage}
      />
    </div>
  );
});

function TurnStatus({
  turn,
  canResend,
  onCancel,
  onResend,
  cancelDisabled,
}: {
  turn: DisplayTurn;
  canResend: boolean;
  cancelDisabled: boolean;
  onCancel: (runId: string) => void;
  onResend: (question: string) => void;
}) {
  if (turn.status === "succeeded") {
    // Answers render only from the authoritative committed turn.
    return turn.answer ? (
      <TurnAnswer
        text={turn.answer}
        startedAt={turn.startedAt}
        completedAt={turn.completedAt}
        usage={turn.usage}
      />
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
          disabled={cancelDisabled}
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
