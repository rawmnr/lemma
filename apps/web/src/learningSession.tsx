import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  globalConversationTurnSchema,
  tutorConversationSchema,
  tutorConversationListSchema,
  type GlobalConversationTurn,
  type TutorConversation,
} from "@lemma/contracts";
import { ApiError, askApi, onboardingApi } from "./api";
import { useAuth } from "./auth";
import { Composer, MAX_MESSAGE_LENGTH } from "./Composer";
import { formatDate } from "./format";
import { getRouteVisit, navigate } from "./router";
import { ErrorBox } from "./ui";

type Origin = "home" | "agent";
type Phase =
  | "ready"
  | "creating"
  | "admitting"
  | "createRejected"
  | "createUnconfirmed"
  | "admitRejected"
  | "admitUnconfirmed";
interface Submission {
  draft: string;
  question: string;
  key: string;
}
interface Attempt {
  visit: number;
  stopped: boolean;
}
interface FirstSend {
  draft: string;
  phase: Phase;
  conversationId?: string | undefined;
  submission?: Submission | undefined;
  attempt?: Attempt | undefined;
  error?: string | undefined;
}
const EMPTY: FirstSend = { draft: "", phase: "ready" };
const REQUEST_DEADLINE_MS = 30_000;

interface ActiveSubmission {
  question: string;
  key: string;
  error?: string | undefined;
}
interface TurnWorkspace {
  drafts: Map<string, string>;
  submissions: Map<string, ActiveSubmission>;
  admitting: Set<string>;
  subscribe(listener: () => void): () => void;
  snapshot(): number;
  changed(): void;
}
function createTurnWorkspace(): TurnWorkspace {
  const listeners = new Set<() => void>();
  let version = 0;
  return {
    drafts: new Map(),
    submissions: new Map(),
    admitting: new Set(),
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    snapshot: () => version,
    changed() {
      version++;
      for (const listener of listeners) listener();
    },
  };
}
interface LearningSession {
  turns: TurnWorkspace;
  isLive: () => boolean;
  onUnauthorized: () => void;
  records: Record<Origin, FirstSend>;
  handoff: GlobalConversationTurn | undefined;
  edit: (origin: Origin, draft: string) => void;
  send: (origin: Origin, retry: boolean) => Promise<void>;
  stop: (origin: Origin) => void;
  resolveCreation: (origin: Origin, conversation?: TutorConversation) => void;
  abandonAdmission: (origin: Origin) => void;
}
const Context = createContext<LearningSession | null>(null);

function activeLearningConversation(
  value: unknown,
): TutorConversation | undefined {
  const parsed = tutorConversationSchema.safeParse(value);
  if (
    parsed.success &&
    parsed.data.kind === "global" &&
    parsed.data.intent === "learning" &&
    parsed.data.state === "active"
  )
    return parsed.data;
}

// Creation lacks a replay key. Only the API's pre-handler origin rejection
// proves no insert; an arbitrary proxy or application error does not.
function createRejected(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.status === 403 &&
    (error.code === "ORIGIN_REQUIRED" || error.code === "ORIGIN_NOT_TRUSTED")
  );
}
function admitRejected(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    ((error.status === 400 && error.code === "VALIDATION_ERROR") ||
      createRejected(error) ||
      (error.status === 404 && error.code === "CONVERSATION_NOT_FOUND"))
  );
}

export function LearningSessionProvider({
  children,
  sessionEpoch,
}: {
  children: ReactNode;
  sessionEpoch: number;
}) {
  const {
    isCurrentSession,
    revalidateLostSession,
    workspaceOffline: offline,
  } = useAuth();
  const ref = useRef<Record<Origin, FirstSend>>({ home: EMPTY, agent: EMPTY });
  const online = useRef(!offline);
  online.current = !offline;
  const [records, setRecords] = useState(ref.current);
  const [handoff, setHandoff] = useState<GlobalConversationTurn>();
  const [turns] = useState(createTurnWorkspace);
  const isLive = useCallback(
    () => isCurrentSession(sessionEpoch),
    [isCurrentSession, sessionEpoch],
  );

  function update(origin: Origin, patch: Partial<FirstSend>) {
    ref.current = {
      ...ref.current,
      [origin]: { ...ref.current[origin], ...patch },
    };
    setRecords(ref.current);
  }

  async function send(origin: Origin, retry: boolean) {
    const record = ref.current[origin];
    if (
      !isLive() ||
      !online.current ||
      !navigator.onLine ||
      record.attempt ||
      record.phase === "createUnconfirmed"
    )
      return;
    const question = record.draft.trim();
    if (
      !retry &&
      (record.phase === "admitUnconfirmed" ||
        !question ||
        question.length > MAX_MESSAGE_LENGTH)
    )
      return;
    const submission = retry
      ? record.submission
      : record.submission?.question === question
        ? { ...record.submission, draft: record.draft }
        : { draft: record.draft, question, key: crypto.randomUUID() };
    if (!submission) return;

    const attempt: Attempt = { visit: getRouteVisit(), stopped: false };
    let conversationId = record.conversationId;
    let phase: Phase = conversationId ? "admitting" : "creating";
    update(origin, { attempt, submission, phase, error: undefined });
    const ownsAttempt = () =>
      isLive() && ref.current[origin].attempt === attempt;
    const stillHere = () => getRouteVisit() === attempt.visit;

    try {
      if (!conversationId) {
        const created = activeLearningConversation(
          await onboardingApi.startLearningConversation(
            AbortSignal.timeout(REQUEST_DEADLINE_MS),
          ),
        );
        if (!created)
          throw new Error("The creation response could not be verified.");
        if (!ownsAttempt()) return;
        conversationId = created.id;
        // Remember the confirmed ID even if the learner stopped or left.
        update(origin, { conversationId });
        if (
          attempt.stopped ||
          !stillHere() ||
          !online.current ||
          !navigator.onLine
        ) {
          update(origin, { phase: "ready", attempt: undefined });
          return;
        }
        phase = "admitting";
        update(origin, { phase });
      }

      const result = globalConversationTurnSchema.safeParse(
        await askApi.submitGlobalTurn(
          {
            conversationId,
            intent: "learning",
            question: submission.question,
            idempotencyKey: submission.key,
          },
          AbortSignal.timeout(REQUEST_DEADLINE_MS),
        ),
      );
      if (
        !result.success ||
        result.data.conversationId !== conversationId ||
        result.data.intent !== "learning" ||
        result.data.question !== submission.question ||
        result.data.attachments.length !== 0
      ) {
        throw new Error("The admission response could not be verified.");
      }
      if (!ownsAttempt()) return;
      const newerDraft = ref.current[origin].draft !== submission.draft;
      update(origin, {
        attempt: undefined,
        phase: "ready",
        submission: undefined,
        conversationId: newerDraft ? conversationId : undefined,
        ...(newerDraft ? {} : { draft: "" }),
      });
      if (stillHere() && !newerDraft) {
        // Only the authorized detail read supplies answers.
        setHandoff({ ...result.data, answer: null });
        navigate(`/agent/${encodeURIComponent(conversationId)}`);
      }
    } catch (error) {
      if (!ownsAttempt()) return;
      if (error instanceof ApiError && error.status === 401) {
        revalidateLostSession();
        return;
      }
      update(origin, {
        attempt: undefined,
        phase:
          phase === "creating"
            ? createRejected(error)
              ? "createRejected"
              : "createUnconfirmed"
            : admitRejected(error)
              ? "admitRejected"
              : "admitUnconfirmed",
        error: error instanceof Error ? error.message : undefined,
      });
    }
  }

  return (
    <Context.Provider
      value={{
        records,
        handoff,
        send,
        turns,
        isLive,
        onUnauthorized: revalidateLostSession,
        edit(origin, draft) {
          if (!ref.current[origin].attempt) update(origin, { draft });
        },
        stop(origin) {
          const record = ref.current[origin];
          if (
            record.phase !== "creating" ||
            !record.attempt ||
            record.attempt.stopped
          )
            return;
          record.attempt.stopped = true;
          update(origin, {});
        },
        resolveCreation(origin, conversation) {
          if (!isLive() || ref.current[origin].phase !== "createUnconfirmed")
            return;
          update(origin, {
            phase: "ready",
            conversationId: conversation?.id,
            error: undefined,
          });
        },
        abandonAdmission(origin) {
          if (ref.current[origin].phase !== "admitUnconfirmed") return;
          update(origin, {
            phase: "ready",
            submission: undefined,
            error: undefined,
          });
        },
      }}
    >
      {children}
    </Context.Provider>
  );
}

export function useAgentTurnWorkspace() {
  const session = useContext(Context);
  const [workspace] = useState(() => session?.turns ?? createTurnWorkspace());
  useSyncExternalStore(workspace.subscribe, workspace.snapshot);
  return {
    workspace,
    isLive: session?.isLive,
    onUnauthorized: session?.onUnauthorized,
  };
}

export function useAdmittedFirstTurn(
  conversationId: string | null,
): GlobalConversationTurn | undefined {
  const turn = useContext(Context)?.handoff;
  return turn?.conversationId === conversationId ? turn : undefined;
}

function ReconcileCreation({
  choose,
}: {
  choose: (value?: TutorConversation) => void;
}) {
  const {
    workspaceOffline: offline,
    sessionEpoch,
    isCurrentSession,
    revalidateLostSession,
  } = useAuth();
  const [choices, setChoices] = useState<TutorConversation[]>();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (offline) return;
    let live = true;
    const visit = getRouteVisit();
    const current = () =>
      live && getRouteVisit() === visit && isCurrentSession(sessionEpoch);
    void askApi
      .globalConversations(AbortSignal.timeout(REQUEST_DEADLINE_MS))
      .then((items) => {
        if (!current()) return;
        const result = tutorConversationListSchema.safeParse(items);
        if (!result.success) throw new Error("Invalid conversation list");
        setChoices(
          result.data.filter(
            (conversation) =>
              conversation.kind === "global" &&
              conversation.intent === "learning" &&
              conversation.state === "active",
          ),
        );
      })
      .catch((failure: unknown) => {
        if (!current()) return;
        if (failure instanceof ApiError && failure.status === 401)
          revalidateLostSession();
        else setError("Could not check your learning conversations.");
      });
    return () => {
      live = false;
    };
  }, [offline, retry, sessionEpoch, isCurrentSession, revalidateLostSession]);

  return (
    <div className="first-send-recovery">
      <p role="alert">
        Conversation creation is unconfirmed. Nothing has been sent.
      </p>
      <ErrorBox message={error} />
      {choices === undefined && !error && (
        <p role="status">Checking your learning conversations…</p>
      )}
      {error && (
        <button
          className="secondary"
          type="button"
          onClick={() => {
            setError("");
            setRetry(retry + 1);
          }}
        >
          Retry conversation list
        </button>
      )}
      {choices?.length === 0 && (
        <p>No continuable learning conversations were found.</p>
      )}
      {choices && choices.length > 0 && (
        <>
          <p>
            Choose an existing conversation to use. This does not send your
            message.
          </p>
          <ul className="list">
            {choices.map((conversation) => (
              <li key={conversation.id}>
                <button
                  type="button"
                  className="row-link"
                  onClick={() => choose(conversation)}
                >
                  <span className="row-main">
                    <strong>Learning conversation</strong>
                    <span>Updated {formatDate(conversation.updatedAt)}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      <p>
        The unconfirmed empty conversation may still exist if you start another.
      </p>
      <button type="button" className="secondary" onClick={() => choose()}>
        Use a new conversation instead
      </button>
    </div>
  );
}

export function NewLearningComposer({ origin }: { origin: Origin }) {
  const session = useContext(Context);
  if (!session) return null;
  const record = session.records[origin];
  const { phase, submission, error, attempt } = record;
  const retryOffer = phase === "admitRejected" || phase === "admitUnconfirmed";
  const edited = record.draft.trim() !== submission?.question;
  return (
    <div>
      <Composer
        value={record.draft}
        onChange={(value) => session.edit(origin, value)}
        onSend={() => {
          void session.send(origin, retryOffer && !edited);
        }}
        disabled={attempt !== undefined}
        sendDisabled={
          phase === "createUnconfirmed" ||
          (phase === "admitUnconfirmed" && edited)
        }
        action={retryOffer && !edited ? "Retry send" : "Send"}
        testId={origin === "home" ? "home-send" : "turn-submit"}
      />
      {phase === "creating" && (
        <div className="first-send-recovery actions">
          <p role="status">
            {attempt?.stopped
              ? "Send stopped. Checking whether the conversation was created…"
              : "Creating a conversation…"}
          </p>
          {!attempt?.stopped && (
            <button
              type="button"
              className="secondary"
              onClick={() => session.stop(origin)}
            >
              Cancel
            </button>
          )}
        </div>
      )}
      {phase === "admitting" && <p role="status">Sending your message…</p>}
      {phase === "createRejected" && (
        <ErrorBox
          message={`Conversation creation rejected. Your draft is kept. ${error ?? ""}`}
        />
      )}
      {phase === "createUnconfirmed" && (
        <ReconcileCreation
          choose={(value) => session.resolveCreation(origin, value)}
        />
      )}
      {record.conversationId && phase === "ready" && (
        <p role="status">
          Conversation ready. Send when you’re ready, or{" "}
          <a href={`#/agent/${encodeURIComponent(record.conversationId)}`}>
            open the conversation
          </a>
          .
        </p>
      )}
      {retryOffer && (
        <div className="first-send-recovery">
          <p role="alert">
            {phase === "admitUnconfirmed"
              ? "Message admission is unconfirmed. Retry sends the same message to the same conversation."
              : `The message was not admitted. ${error ?? ""}`}
          </p>
          {edited && phase === "admitUnconfirmed" && (
            <>
              <blockquote>{submission?.question}</blockquote>
              <p>
                Leaving the previous send unresolved may leave its original
                message in the conversation.
              </p>
              <div className="actions">
                <button
                  type="button"
                  onClick={() => {
                    void session.send(origin, true);
                  }}
                >
                  Retry original message
                </button>
                <button
                  type="button"
                  className="secondary"
                  onClick={() => session.abandonAdmission(origin)}
                >
                  Abandon previous send
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
