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
  type RunStatus,
  type TutorConversation,
  type TutorConversationDetail,
} from "@lemma/contracts";
import { ApiError, askApi, isTerminal, onboardingApi } from "./api";
import { useAuth } from "./auth";
import { Composer, MAX_MESSAGE_LENGTH } from "./Composer";
import { formatDate } from "./format";
import { getRouteVisit, navigate } from "./router";
import { ErrorBox } from "./ui";

type Origin = "home" | "agent";
type Intent = "learning" | "onboarding";
type SendMode = "send" | "retry" | "replace";

interface Submission {
  question: string;
  key: string;
  failure?: "rejected" | "unconfirmed" | undefined;
  error?: string | undefined;
}
interface Attempt {
  visit: number;
  stopped: boolean;
}
interface Creation {
  draft: string;
  phase: "ready" | "creating" | "createRejected" | "createUnconfirmed";
  submission?: Submission | undefined;
  attempt?: Attempt | undefined;
  error?: string | undefined;
}
type Entry = Creation | { conversationId: string };
const EMPTY: Creation = { draft: "", phase: "ready" };
const REQUEST_DEADLINE_MS = 30_000;

interface RunObservation {
  runId: string;
  status: RunStatus;
  errorCode: string | null;
}
interface ConversationWork {
  draft: string;
  draftAuthored?: boolean | undefined;
  submission?: Submission | undefined;
  admitting: boolean;
  receipts: Map<string, RunObservation & { question: string }>;
  activeRunId?: string | undefined;
  observed?: RunObservation | undefined;
  state?: TutorConversation["state"] | undefined;
}

export interface TurnWorkspace {
  isLive(): boolean;
  canMutate(): boolean;
  onUnauthorized(): void;
  get(id: string): ConversationWork | undefined;
  subscribe(listener: () => void): () => void;
  snapshot(): number;
  historyVersion(): number;
  created(): void;
  attach(id: string, creation: Creation): boolean;
  edit(id: string, draft: string): void;
  abandon(id: string): void;
  reconcile(detail: TutorConversationDetail): void;
  observe(id: string, run: RunObservation): void;
  admit(
    id: string,
    intent: Intent,
    question: string,
    mode?: SendMode,
  ): Promise<boolean>;
}

/** One transient admission authority per authenticated workspace. */
function createTurnWorkspace({
  isLive = () => true,
  canMutate = () => navigator.onLine,
  onUnauthorized = () => undefined,
  onAdmitted,
}: {
  isLive?: () => boolean;
  canMutate?: () => boolean;
  onUnauthorized?: () => void;
  onAdmitted?: (id: string) => void;
} = {}): TurnWorkspace {
  const conversations = new Map<string, ConversationWork>();
  const listeners = new Set<() => void>();
  let version = 0;
  let historyVersion = 0;
  function changed() {
    version++;
    for (const listener of listeners) listener();
  }
  function entry(id: string) {
    let value = conversations.get(id);
    if (!value) {
      value = { draft: "", admitting: false, receipts: new Map() };
      conversations.set(id, value);
    }
    return value;
  }
  return {
    isLive,
    canMutate,
    onUnauthorized,
    get: (id: string) => conversations.get(id),
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    snapshot: () => version,
    historyVersion: () => historyVersion,
    created() {
      historyVersion++;
      changed();
    },
    attach(id: string, creation: Creation) {
      const work = entry(id);
      // A learner-selected recovery conversation may already be in use,
      // including one whose draft the learner deliberately cleared.
      if (work.draft || work.draftAuthored || work.submission || work.admitting)
        return false;
      work.draft = creation.draft;
      work.submission = creation.submission;
      return true;
    },
    edit(id: string, draft: string) {
      const work = entry(id);
      if (work.admitting) return;
      work.draft = draft;
      work.draftAuthored = true;
      changed();
    },
    abandon(id: string) {
      const work = entry(id);
      if (work.admitting || work.submission?.failure !== "unconfirmed") return;
      work.submission = undefined;
      changed();
    },
    reconcile({ conversation, turns }: TutorConversationDetail) {
      const work = entry(conversation.id);
      work.state = conversation.state;
      let activeRunId: string | undefined;
      for (const turn of turns) {
        const status = isTerminal(turn.status)
          ? turn.status
          : work.observed?.runId === turn.runId
            ? work.observed.status
            : (work.receipts.get(turn.runId)?.status ?? turn.status);
        if (!isTerminal(status)) activeRunId = turn.runId;
        if (isTerminal(turn.status) || !isTerminal(status))
          work.receipts.delete(turn.runId);
        if (work.activeRunId === turn.runId) work.activeRunId = undefined;
      }
      // A receipt absent from the detail may have committed after that read.
      work.activeRunId ??= activeRunId;
      changed();
    },
    observe(id: string, run: RunObservation) {
      const work = entry(id);
      work.observed = run;
      if (work.activeRunId === run.runId && isTerminal(run.status))
        work.activeRunId = undefined;
      const receipt = work.receipts.get(run.runId);
      if (receipt) Object.assign(receipt, run);
      changed();
    },
    async admit(
      id: string,
      intent: Intent,
      question: string,
      mode: SendMode = "send",
    ) {
      if (!canMutate()) return false;
      const work = entry(id);
      if (work.admitting || work.state === "inconsistent") return false;
      const previous = work.submission;
      const retrying = mode === "retry";
      if (
        (retrying && previous?.question !== question) ||
        (work.activeRunId &&
          !(retrying && previous?.failure === "unconfirmed")) ||
        (mode === "send" &&
          previous?.failure === "unconfirmed" &&
          previous.question !== question)
      )
        return false;
      if (!question || question.length > MAX_MESSAGE_LENGTH) return false;
      const submission: Submission = {
        question,
        key:
          mode !== "replace" && previous?.question === question
            ? previous.key
            : crypto.randomUUID(),
      };
      work.submission = submission;
      work.admitting = true;
      changed();
      try {
        const result = globalConversationTurnSchema.safeParse(
          await askApi.submitGlobalTurn(
            {
              conversationId: id,
              intent,
              question,
              idempotencyKey: submission.key,
            },
            AbortSignal.timeout(REQUEST_DEADLINE_MS),
          ),
        );
        if (
          !result.success ||
          result.data.conversationId !== id ||
          result.data.intent !== intent ||
          result.data.question !== question ||
          result.data.attachments.length !== 0
        )
          throw new Error("The admission response could not be verified.");
        if (!isLive()) return false;
        const turn = result.data;
        work.submission = undefined;
        if (work.draft.trim() === question) work.draft = "";
        work.draftAuthored = undefined;
        work.receipts.set(turn.id, {
          runId: turn.id,
          question,
          status: turn.status,
          errorCode: turn.errorCode ?? null,
        });
        if (!isTerminal(turn.status)) work.activeRunId = turn.id;
        else if (work.activeRunId === turn.id) work.activeRunId = undefined;
        if (!work.draft) onAdmitted?.(id);
        return true;
      } catch (error) {
        if (!isLive()) return false;
        submission.failure = admitRejected(error) ? "rejected" : "unconfirmed";
        if (error instanceof ApiError && error.status === 401) onUnauthorized();
        else
          submission.error = error instanceof Error ? error.message : undefined;
        return false;
      } finally {
        work.admitting = false;
        if (isLive()) changed();
      }
    },
  };
}

interface LearningSession {
  turns: TurnWorkspace;
  atlas: AtlasConversationController;
  paused: boolean;
  records: Record<Origin, Entry>;
  edit: (origin: Origin, draft: string) => void;
  send: (origin: Origin, retry: boolean) => Promise<void>;
  stop: (origin: Origin) => void;
  resolveCreation: (origin: Origin, conversation?: TutorConversation) => void;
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

/**
 * The Atlas action a learner explicitly activates. Each CTA carries a plain
 * display prompt (the visible entity label) AND the real entity id: the
 * creation request sends the typed subject `{ kind, id }`, so the server
 * verifies existence and ownership from its own graph tables — the label is
 * never treated as an anchor or an authorization.
 */
export type AtlasConversationTarget =
  | { kind: "index" }
  | {
      kind: "domain" | "concept" | "skill";
      label: string;
      id: string;
    };

type AtlasPreCreation = {
  phase: "creating" | "createRejected" | "createUnconfirmed";
  target: AtlasConversationTarget;
  prompt: string;
  visit: number;
  error?: string | undefined;
  conflict?: string;
};

/**
 * Route-owned Atlas conversation operation. One authenticated operation is
 * latched in the session store so the same creation stays pending across
 * Atlas visits and an ambiguous lost create is never retried implicitly.
 * A confirmed creation clears the latch and hands the conversation to the
 * existing Agent composer; only creation in flight or unresolved is shown.
 */
export type AtlasConversationOperation = AtlasPreCreation;

/** Session-scoped store that owns the Atlas create-only conversation action. */
export interface AtlasConversationController {
  get(): AtlasConversationOperation | undefined;
  subscribe(listener: () => void): () => void;
  /**
   * Synchronously latch and start creating a conversation carrying the plain
   * display prompt. Latched while any operation is pending; never duplicates.
   */
  activate(target: AtlasConversationTarget, prompt: string): void;
  /** Retry a definitively rejected creation with the same prompt. */
  retryCreate(): void;
  /**
   * Explicit reconciliation of an unconfirmed creation: attach the original
   * draft to a verified conversation, or (`undefined`) discard the operation
   * with the disclosed possibility that the empty conversation still exists.
   */
  resolveAmbiguity(conversation?: TutorConversation): void;
  /** Clear a rejected or unconfirmed operation without sending. */
  dismiss(): void;
}

export type CreateConversationOutcome =
  | { ok: true; conversation: TutorConversation }
  | {
      ok: false;
      rejected: boolean;
      /** A 401 is surfaced so the caller can revalidate only if it still owns
       * the attempt; it must never revalidate a new owner's session. */
      unauthorized?: boolean | undefined;
      error?: string | undefined;
    };

/**
 * Create-only boundary shared by the Home/Agent first send and the Atlas
 * action. POSTs the learning conversation with the same deadline, verifies
 * the response schema, and classifies a definitive no-commit rejection versus
 * an unproven (unconfirmed) outcome. The caller still owns the synchronous
 * latch, the visit/session fences, and the decision to revalidate a 401.
 */
export async function createLearningConversation(
  target?: AtlasConversationTarget,
): Promise<CreateConversationOutcome> {
  try {
    const conversation = activeLearningConversation(
      await onboardingApi.startLearningConversation(
        target && target.kind !== "index"
          ? { subject: { kind: target.kind, id: target.id } }
          : undefined,
        AbortSignal.timeout(REQUEST_DEADLINE_MS),
      ),
    );
    if (!conversation)
      return {
        ok: false,
        rejected: false,
        error: "The creation response could not be verified.",
      };
    return { ok: true, conversation };
  } catch (error) {
    const rejected = createRejected(error);
    return {
      ok: false,
      rejected,
      unauthorized: error instanceof ApiError && error.status === 401,
      error: rejected && error instanceof Error ? error.message : undefined,
    };
  }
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
    canMutateSession,
    verifyingIdentity,
    revalidateLostSession,
    workspaceOffline: offline,
  } = useAuth();
  const ref = useRef<Record<Origin, Entry>>({ home: EMPTY, agent: EMPTY });
  const online = useRef(!offline);
  online.current = !offline;
  const [records, setRecords] = useState(ref.current);
  const isLive = useCallback(
    () => isCurrentSession(sessionEpoch),
    [isCurrentSession, sessionEpoch],
  );
  function update(origin: Origin, record: Entry) {
    ref.current = { ...ref.current, [origin]: record };
    setRecords(ref.current);
  }
  const [turns] = useState(() =>
    createTurnWorkspace({
      isLive,
      canMutate: () => online.current && canMutateSession(sessionEpoch),
      onUnauthorized: revalidateLostSession,
      onAdmitted(id) {
        for (const origin of ["home", "agent"] as const) {
          const record = ref.current[origin];
          if ("conversationId" in record && record.conversationId === id)
            update(origin, EMPTY);
        }
      },
    }),
  );

  const [atlas] = useState<AtlasConversationController>(() => {
    let operation: AtlasConversationOperation | undefined;
    const listeners = new Set<() => void>();
    function set(next: AtlasConversationOperation | undefined) {
      operation = next;
      for (const listener of listeners) listener();
    }
    async function runCreate(staged: AtlasPreCreation, prompt: string) {
      const outcome = await createLearningConversation(staged.target);
      if (operation !== staged || !isLive()) return;
      if (!outcome.ok) {
        if (outcome.unauthorized) revalidateLostSession();
        set({
          ...staged,
          phase: outcome.rejected ? "createRejected" : "createUnconfirmed",
          error: outcome.error,
        });
        return;
      }
      const creation: Creation = { draft: prompt, phase: "ready" };
      const attached = turns.attach(outcome.conversation.id, creation);
      turns.created();
      if (operation !== staged) return;
      if (!attached) {
        set({
          ...staged,
          phase: "createUnconfirmed",
          conflict:
            "That conversation already has a draft or pending send. Choose another or start a new one.",
        });
        return;
      }
      set(undefined);
      if (isLive() && getRouteVisit() === staged.visit)
        navigate(`/agent/${encodeURIComponent(outcome.conversation.id)}`);
    }
    return {
      get: () => operation,
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      activate(target, prompt) {
        if (operation || !turns.canMutate()) return;
        const staged: AtlasPreCreation = {
          phase: "creating",
          target,
          prompt,
          visit: getRouteVisit(),
        };
        set(staged);
        void runCreate(staged, prompt);
      },
      retryCreate() {
        const op = operation;
        if (!op || op.phase !== "createRejected" || !turns.canMutate()) return;
        const staged: AtlasPreCreation = {
          ...op,
          phase: "creating",
          visit: getRouteVisit(),
        };
        set(staged);
        void runCreate(staged, op.prompt);
      },
      resolveAmbiguity(conversation) {
        const op = operation;
        if (!op || op.phase !== "createUnconfirmed") return;
        if (!conversation) {
          if (!turns.canMutate()) return;
          set(undefined);
          return;
        }
        if (!turns.canMutate()) return;
        const creation: Creation = { draft: op.prompt, phase: "ready" };
        const attached = turns.attach(conversation.id, creation);
        turns.created();
        if (!attached) {
          set({
            ...op,
            conflict:
              "That conversation already has a draft or pending send. Choose another or start a new one.",
          });
          return;
        }
        set(undefined);
        navigate(`/agent/${encodeURIComponent(conversation.id)}`);
      },
      dismiss() {
        const op = operation;
        if (!op || op.phase === "creating") return;
        set(undefined);
      },
    };
  });

  async function send(origin: Origin, retry: boolean) {
    if (!turns.canMutate()) return;
    const record = ref.current[origin];
    const visit = getRouteVisit();
    async function admit(id: string, question: string, mode: SendMode) {
      if (
        (await turns.admit(id, "learning", question, mode)) &&
        isLive() &&
        getRouteVisit() === visit &&
        !turns.get(id)?.draft
      )
        navigate(`/agent/${encodeURIComponent(id)}`);
    }

    if ("conversationId" in record) {
      const work = turns.get(record.conversationId);
      const question = retry ? work?.submission?.question : work?.draft.trim();
      if (question)
        await admit(record.conversationId, question, retry ? "retry" : "send");
      return;
    }
    const question = record.draft.trim();
    if (
      record.attempt ||
      record.phase === "createUnconfirmed" ||
      !question ||
      question.length > MAX_MESSAGE_LENGTH
    )
      return;

    const attempt: Attempt = { visit, stopped: false };
    const submission =
      record.submission?.question === question
        ? record.submission
        : { question, key: crypto.randomUUID() };
    const creating: Creation = {
      ...record,
      attempt,
      submission,
      phase: "creating",
    };
    update(origin, creating);
    const ownsAttempt = () => {
      const current = ref.current[origin];
      return (
        isLive() &&
        !("conversationId" in current) &&
        current.attempt === attempt
      );
    };

    const outcome = await createLearningConversation();
    if (!outcome.ok) {
      if (!ownsAttempt()) return;
      if (outcome.unauthorized) revalidateLostSession();
      update(origin, {
        draft: record.draft,
        submission,
        phase: outcome.rejected ? "createRejected" : "createUnconfirmed",
        error: outcome.error,
      });
      return;
    }
    if (!ownsAttempt()) return;
    // Transfer the frozen identity even if stage two must wait for another Send.
    const created = outcome.conversation;
    const attached = turns.attach(created.id, creating);
    update(
      origin,
      attached
        ? { conversationId: created.id }
        : {
            draft: record.draft,
            phase: "ready",
            error:
              "That conversation already has a draft or pending send. Your draft is kept here.",
          },
    );
    turns.created();
    if (attached && !attempt.stopped && getRouteVisit() === attempt.visit)
      await admit(created.id, question, "send");
  }

  return (
    <Context.Provider
      value={{
        records,
        send,
        turns,
        atlas,
        paused: offline || verifyingIdentity,
        edit(origin, draft) {
          const record = ref.current[origin];
          if ("conversationId" in record)
            turns.edit(record.conversationId, draft);
          else if (!record.attempt) update(origin, { ...record, draft });
        },
        stop(origin) {
          const record = ref.current[origin];
          if (
            "conversationId" in record ||
            !record.attempt ||
            record.attempt.stopped
          )
            return;
          record.attempt.stopped = true;
          update(origin, { ...record });
        },
        resolveCreation(origin, conversation) {
          const record = ref.current[origin];
          if (
            !isLive() ||
            "conversationId" in record ||
            record.phase !== "createUnconfirmed"
          )
            return;
          if (!conversation) {
            update(origin, { ...record, phase: "ready", error: undefined });
          } else if (turns.attach(conversation.id, record)) {
            update(origin, { conversationId: conversation.id });
          } else {
            update(origin, {
              ...record,
              error:
                "That conversation already has a draft or pending send. Open it separately or choose another.",
            });
          }
        },
      }}
    >
      {children}
    </Context.Provider>
  );
}

export function useAgentTurnWorkspace() {
  const session = useContext(Context);
  // Standalone Agent rendering still owns exactly one workspace.
  const [workspace] = useState(() => session?.turns ?? createTurnWorkspace());
  useSyncExternalStore(workspace.subscribe, workspace.snapshot);
  return { workspace, paused: session?.paused ?? false };
}

const noopSubscribe = () => () => {};
const noopSnapshot = () => undefined;

/** The route-owned Atlas conversation operation plus the current pause state. */
export function useAtlasConversationAction() {
  const session = useContext(Context);
  const controller = session?.atlas;
  const operation = useSyncExternalStore(
    controller?.subscribe ?? noopSubscribe,
    controller?.get ?? noopSnapshot,
  );
  return { controller, operation, paused: session?.paused ?? false };
}

export function ReconcileCreation({
  choose,
  conflict,
}: {
  choose: (value?: TutorConversation) => void;
  conflict?: string | undefined;
}) {
  const {
    workspaceOffline: offline,
    verifyingIdentity,
    sessionEpoch,
    isCurrentSession,
    verifySession,
  } = useAuth();
  const [choices, setChoices] = useState<TutorConversation[]>();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (offline || verifyingIdentity) return;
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
          verifySession();
        setError("Could not check your learning conversations.");
      });
    return () => {
      live = false;
    };
  }, [
    offline,
    retry,
    sessionEpoch,
    isCurrentSession,
    verifySession,
    verifyingIdentity,
  ]);

  return (
    <div className="first-send-recovery">
      <p role="alert">
        Conversation creation is unconfirmed. Nothing has been sent.
      </p>
      <ErrorBox message={error || conflict || ""} />
      {choices === undefined && !error && !verifyingIdentity && (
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
  const { workspace } = useAgentTurnWorkspace();
  if (!session) return null;
  const record = session.records[origin];
  const id = "conversationId" in record ? record.conversationId : undefined;
  const creation = "conversationId" in record ? undefined : record;
  const work = id ? workspace.get(id) : undefined;
  const draft = creation?.draft ?? work?.draft ?? "";
  const submission = work?.submission;
  const failure = submission?.failure;
  const edited = draft.trim() !== submission?.question;
  const retry = !!failure && !edited;
  return (
    <div>
      <Composer
        value={draft}
        onChange={(value) => session.edit(origin, value)}
        onSend={() => void session.send(origin, retry)}
        disabled={!!creation?.attempt || !!work?.admitting}
        sendDisabled={
          session.paused ||
          creation?.phase === "createUnconfirmed" ||
          work?.state === "inconsistent" ||
          (!!work?.activeRunId && !(retry && failure === "unconfirmed")) ||
          (failure === "unconfirmed" && edited)
        }
        action={retry ? "Retry send" : "Send"}
        testId={origin === "home" ? "home-send" : "turn-submit"}
      />
      {creation?.phase === "creating" && (
        <div className="first-send-recovery actions">
          <p role="status">
            {creation.attempt?.stopped
              ? "Send stopped. Checking whether the conversation was created…"
              : "Creating a conversation…"}
          </p>
          {!creation.attempt?.stopped && (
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
      {work?.admitting && <p role="status">Sending your message…</p>}
      {creation?.error && creation.phase === "ready" && (
        <ErrorBox message={creation.error} />
      )}
      {creation?.phase === "createRejected" && (
        <ErrorBox
          message={`Conversation creation rejected. Your draft is kept. ${creation.error ?? ""}`}
        />
      )}
      {creation?.phase === "createUnconfirmed" && (
        <ReconcileCreation
          choose={(value) => session.resolveCreation(origin, value)}
          conflict={creation.error}
        />
      )}
      {id && !work?.admitting && (
        <p>
          {work?.activeRunId
            ? "A turn is in progress. You can "
            : failure
              ? "You can "
              : "Conversation ready. You can "}
          <a href={`#/agent/${encodeURIComponent(id)}`}>
            open the conversation
          </a>
          .
        </p>
      )}
      {failure && (
        <div className="first-send-recovery">
          <p role="alert">
            {failure === "unconfirmed"
              ? "Message admission is unconfirmed. Retry sends the same message to the same conversation."
              : `The message was not admitted. ${submission.error ?? ""}`}
          </p>
          {edited && failure === "unconfirmed" && (
            <>
              <blockquote>{submission?.question}</blockquote>
              <p>
                Leaving the previous send unresolved may leave its original
                message in the conversation.
              </p>
              <div className="actions">
                <button
                  type="button"
                  onClick={() => void session.send(origin, true)}
                  disabled={session.paused}
                >
                  Retry original message
                </button>
                <button
                  type="button"
                  className="secondary"
                  onClick={() => {
                    if (id) workspace.abandon(id);
                  }}
                  disabled={session.paused}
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
