import { useCallback, useEffect, useRef, useState } from "react";

import type {
  AskAttachment,
  AskInteraction,
  DocumentAst,
  RunDetail,
  RunStatus,
  SttStatus,
  TutorConversation,
  TutorConversationDetail,
} from "@lemma/contracts";
import { codePointLength } from "@lemma/contracts";

import {
  ApiError,
  askApi,
  isTerminal,
  runsApi,
  runStatusLabel,
  sttApi,
} from "./api";

import { Fence } from "./fence";
import { formatDate, shortId } from "./format";

import { VoiceRecorderError, type Recording, type VoiceRecorder } from "./stt";
import { createVoiceRecorder } from "./voice";

import type { SelectionSnapshotMsg } from "./inkBridge";
import type { CropResult } from "./selectionCrop";
import { signSnapshot } from "./snapshotSign";
import {
  canSubmit,
  prepReducer,
  readyAttachment,
  selectionScope,
  type PrepState,
} from "./attachmentPrep";

import { AnswerRenderer } from "./rendering/answerRendering";

import { ErrorBox, Spinner } from "./ui";

type Block = DocumentAst["blocks"][number];

const POLL_INTERVAL_MS = 1500;
const MAX_CONSECUTIVE_POLL_ERRORS = 3;
const MAX_ASK_QUESTION_LENGTH = 4_000;
const PREVIEW_MAX = 280;

const ACTIVE_STATUSES: readonly RunStatus[] = [
  "queued",
  "running",
  "cancellation_requested",
];

/** UI states of the push-to-talk control (idle/starting/recording/transcribing). */
type VoiceUiState = "idle" | "starting" | "recording" | "transcribing";

function limitQuestionText(value: string, maximum: number): string {
  if (codePointLength(value) <= maximum) return value;
  return [...value].slice(0, maximum).join("");
}

function availableAnswerLength(other: string): number {
  const otherLength = codePointLength(other.trim());
  return Math.max(
    0,
    MAX_ASK_QUESTION_LENGTH - otherLength - (otherLength > 0 ? 2 : 0),
  );
}

function composeExerciseQuestion(instructions: string, answer: string): string {
  return [instructions.trim(), answer.trim()].filter(Boolean).join("\n\n");
}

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
  inkSnapshot,
  renderCrop,
  initialExerciseAction,
  onQuestionAdmitted,
  onClose,
}: {
  documentId: string;
  revisionId: string;
  block: Block;
  offline?: boolean;
  /** P1.2-D2: immutable snapshot of the natively selected strokes (shell only). */
  inkSnapshot?: SelectionSnapshotMsg | null;
  /** P1.2-D2: renders the deterministic visual crop for a snapshot. */
  renderCrop?: (snapshot: SelectionSnapshotMsg) => Promise<CropResult | null>;
  initialExerciseAction?: "hint" | "evaluate";
  onQuestionAdmitted?: (blockId: string) => void;
  onClose: () => void;
}) {
  // The panel is keyed by the full anchor (document/revision/block) in the
  // parent, so every state below belongs to exactly one semantic anchor.
  const answerEndRef = useRef<HTMLDivElement | null>(null);
  const previousTurnCountRef = useRef(0);
  const anchorKey = `${documentId}/${revisionId}/${block.id}`;
  const [question, setQuestion] = useState("");
  const [exerciseAction, setExerciseAction] = useState<"hint" | "evaluate">(
    initialExerciseAction ?? "hint",
  );
  const [exerciseInstructions, setExerciseInstructions] = useState<
    Record<"hint" | "evaluate", string>
  >({
    hint: "Donne-moi un indice pour commencer sans révéler la solution.",
    evaluate:
      "Évalue ma démarche avec un retour structuré sur ce qui est juste, les erreurs éventuelles et les pistes d’amélioration, sans remplacer mon raisonnement par la solution.",
  });
  // P1.2-D2 review fix — atomic attachment preparation: the handwriting
  // attachment is a lifecycle (none → preparing → ready | failed) bound to the
  // exact selection scope (full PageKey + stroke ids). Vectors, signature and
  // visual crop must ALL be ready before anything is submitted; a failure is
  // shown with explicit retry/removal and never silently degrades into a
  // text-only request while handwriting is displayed as attached. Removal is
  // sticky per selection — switching conversations never silently reattaches
  // removed handwriting.
  const [prep, setPrep] = useState<PrepState>({ status: "none" });
  const [inkRemoved, setInkRemoved] = useState(false);
  const [prepRetry, setPrepRetry] = useState(0);
  const inkScope = inkSnapshot ? selectionScope(inkSnapshot) : null;
  // Stable idempotency key for the current logical submission, scoped to the
  // full conversation identity (anchor + conversation, standalone otherwise):
  // reused across retries of the same question AND same attachments so a lost
  // response can never duplicate a committed Ask. Cleared after successful
  // admission, so a deliberately repeated identical submission starts a new
  // turn.
  const [draft, setDraft] = useState<{
    scope: string;
    key: string;
    question: string;
    attachments: string;
  } | null>(null);
  const [history, setHistory] = useState<AskInteraction[]>([]);
  const [conversations, setConversations] = useState<TutorConversation[]>([]);
  const [activeConversationId, setActiveConversationId] = useState<
    string | null
  >(null);
  const [detail, setDetail] = useState<TutorConversationDetail | null>(null);
  // In-flight submission, tagged with the conversation it belongs to (null =
  // standalone ask). Kept when switching conversations — the run continues
  // durably in the background — but only polled while its conversation is open.
  const [pendingTurn, setPendingTurn] = useState<{
    conversationId: string | null;
    run: RunDetail;
  } | null>(null);
  const [pollFailures, setPollFailures] = useState(0);
  const [pollTick, setPollTick] = useState(0);
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  // Push-to-talk dictation. `voiceState` drives the mic control; the raw
  // transcription is kept separately from the (editable) question so the
  // learner can always see and correct what the provider heard. A
  // transcription never submits by itself. Every voice operation gets a
  // unique token from a shared Fence (./fence); async completions whose token
  // is no longer live are stale and discarded — including cancel/restart within
  // the same conversation.
  const [voiceState, setVoiceState] = useState<VoiceUiState>("idle");
  const [voiceError, setVoiceError] = useState("");
  const [sttStatus, setSttStatus] = useState<SttStatus | null>(null);
  const [rawTranscription, setRawTranscription] = useState<string | null>(null);
  const recorderRef = useRef<VoiceRecorder | null>(null);
  const voiceAbortRef = useRef<AbortController | null>(null);
  const voiceFenceRef = useRef(new Fence());
  // Scope (anchor + conversation) a voice request belongs to; responses that
  // arrive for any other scope are stale and discarded.
  const voiceScopeRef = useRef("");
  const voiceScope = () =>
    `${anchorRef.current}#${conversationRef.current ?? "standalone"}`;
  // Mirrors of the latest anchor/conversation so asynchronous responses that
  // arrive after a switch are rejected instead of overwriting newer state.
  const anchorRef = useRef(anchorKey);
  const conversationRef = useRef<string | null>(null);
  anchorRef.current = anchorKey;
  conversationRef.current = activeConversationId;

  const refreshHistory = useCallback(async () => {
    if (anchorRef.current !== anchorKey) return;
    const [interactions, convs] = await Promise.all([
      askApi.interactions(documentId, revisionId, block.id),
      askApi.conversations(documentId, revisionId, block.id),
    ]);
    if (anchorRef.current !== anchorKey) return;
    setHistory(interactions);
    setConversations(convs);
  }, [documentId, revisionId, block.id, anchorKey]);

  const refreshDetail = useCallback(
    async (conversationId?: string) => {
      const id = conversationId ?? conversationRef.current;
      if (!id) return;
      const value = await askApi.conversationDetail(id);
      // Reject stale responses: only the currently open conversation's detail
      // may be rendered.
      if (conversationRef.current !== id || anchorRef.current !== anchorKey)
        return;
      setDetail(value);
    },
    [anchorKey],
  );

  // Load this anchor's standalone history and conversations on mount.
  useEffect(() => {
    let cancelled = false;
    setHistory([]);
    setConversations([]);
    setDetail(null);
    setActiveConversationId(null);
    setPendingTurn(null);
    setOpenId(null);
    setPollFailures(0);
    setPollTick(0);
    setError("");
    Promise.all([
      askApi.interactions(documentId, revisionId, block.id),
      askApi.conversations(documentId, revisionId, block.id),
    ])
      .then(async ([interactions, convs]) => {
        if (cancelled) return;
        setHistory(interactions);
        setConversations(convs);
        // Recover an active standalone ask.
        const active = interactions.find((item) =>
          ACTIVE_STATUSES.includes(item.status),
        );
        if (active) {
          setPendingTurn({
            conversationId: null,
            run: toRunDetailView(active),
          });
          setOpenId(active.id);
          return;
        }
        // Recover an active conversation turn: open the newest conversation
        // and resume it if it still has a queued/running turn.
        const newest = convs[0];
        if (!newest) return;
        const detailValue = await askApi.conversationDetail(newest.id);
        if (cancelled) return;
        if (
          detailValue.turns.some((turn) =>
            ACTIVE_STATUSES.includes(turn.status),
          )
        ) {
          setActiveConversationId(newest.id);
          setDetail(detailValue);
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
        if (!cancelled && conversationRef.current === activeConversationId)
          setDetail(value);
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

  // Bounded polling with recovery: watch the in-flight submission of the open
  // conversation, else any active turn of the open conversation (recovered on
  // reopen). Every poll reschedules until the watched run reaches a terminal
  // status; transient failures retry up to MAX_CONSECUTIVE_POLL_ERRORS times,
  // then pause with a visible error and a manual retry.
  const activeTurn = detail?.turns.find((turn) =>
    ACTIVE_STATUSES.includes(turn.status),
  );
  const pendingId =
    pendingTurn !== null && pendingTurn.conversationId === activeConversationId
      ? pendingTurn.run.id
      : null;
  const watchId = pendingId ?? activeTurn?.runId ?? null;
  const watchTerminal =
    (pendingId === null ||
      (pendingTurn !== null && isTerminal(pendingTurn.run.status))) &&
    (activeTurn === undefined || isTerminal(activeTurn.status));
  useEffect(() => {
    if (!watchId || watchTerminal) return;
    if (pollFailures >= MAX_CONSECUTIVE_POLL_ERRORS) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      runsApi
        .detail(watchId)
        .then((runDetail) => {
          if (cancelled || anchorRef.current !== anchorKey) return;
          setPollFailures(0);
          // Always reschedule: the tick changes the effect deps even when the
          // status is still nonterminal, so polling continues until terminal.
          setPollTick((tick) => tick + 1);
          if (pendingId === watchId)
            setPendingTurn((current) =>
              current === null || current.run.id !== watchId
                ? current
                : { ...current, run: runDetail },
            );
          if (activeConversationId) {
            void refreshDetail(activeConversationId).catch((err: unknown) => {
              if (!cancelled && anchorRef.current === anchorKey) {
                setError(
                  err instanceof Error
                    ? err.message
                    : "Failed to refresh conversation",
                );
              }
            });
          }
          if (isTerminal(runDetail.status)) {
            void refreshHistory().catch((err: unknown) => {
              if (!cancelled && anchorRef.current === anchorKey) {
                setError(
                  err instanceof Error
                    ? err.message
                    : "Failed to refresh history",
                );
              }
            });
          }
        })
        .catch(() => {
          if (!cancelled && anchorRef.current === anchorKey)
            setPollFailures((failures) => failures + 1);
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
    pendingTurn,
    activeTurn,
    pendingId,
    activeConversationId,
    anchorKey,
    refreshDetail,
    refreshHistory,
  ]);

  // Speech-to-text availability for this panel (missing configuration is an
  // explicit, visible state rather than a first-use failure).
  useEffect(() => {
    if (offline) {
      setSttStatus(null);
      return;
    }
    let cancelled = false;
    sttApi
      .status()
      .then((status) => {
        if (!cancelled) setSttStatus(status);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setSttStatus(null);
          setVoiceError(
            err instanceof Error
              ? `Speech-to-text status check failed: ${err.message}`
              : "Speech-to-text status check failed.",
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [anchorKey, offline]);

  // Switching conversation or anchor (or unmounting) invalidates any
  // in-flight recording or transcription: a stale result must never land in
  // the wrong conversation. The operation token is bumped so even a
  // same-scope late response is fenced out.
  useEffect(() => {
    voiceFenceRef.current.begin();
    voiceScopeRef.current = "";
    voiceAbortRef.current?.abort();
    voiceAbortRef.current = null;
    recorderRef.current?.cancel();
    recorderRef.current = null;
    setVoiceState("idle");
    setVoiceError("");
    setRawTranscription(null);
    return () => {
      voiceFenceRef.current.begin();
      voiceAbortRef.current?.abort();
      recorderRef.current?.cancel();
    };
  }, [anchorKey, activeConversationId]);

  // Removal belongs to the selection, not to the conversation: reset it only
  // when the selection itself changes.
  useEffect(() => {
    setInkRemoved(false);
  }, [inkScope]);

  // Atomic preparation of the handwriting attachment for the exact current
  // selection scope. Any anchor/selection/scope change (or a page/layout
  // switch, which nulls the snapshot upstream) restarts the lifecycle; a
  // cancelled run can never complete into a newer scope (prepReducer drops
  // stale events).
  useEffect(() => {
    if (!inkSnapshot || inkRemoved || !inkScope) {
      setPrep((prev) => prepReducer(prev, { type: "reset" }));
      return;
    }
    const scope = inkScope;
    let cancelled = false;
    setPrep((prev) => prepReducer(prev, { type: "begin", scope }));
    Promise.all([
      renderCrop ? renderCrop(inkSnapshot) : Promise.resolve(null),
      signSnapshot(inkSnapshot),
    ])
      .then(([cropResult, signed]) => {
        if (cancelled) return;
        if (!cropResult) {
          setPrep((prev) =>
            prepReducer(prev, {
              type: "failed",
              scope,
              error:
                "The visual preview could not be rendered for this selection.",
            }),
          );
          return;
        }
        setPrep((prev) =>
          prepReducer(prev, {
            type: "succeeded",
            scope,
            snapshot: signed,
            crop: cropResult,
          }),
        );
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setPrep((prev) =>
          prepReducer(prev, {
            type: "failed",
            scope,
            error:
              error instanceof Error
                ? `Attachment preparation failed: ${error.message}`
                : "Attachment preparation failed.",
          }),
        );
      });
    return () => {
      cancelled = true;
    };
  }, [anchorKey, inkSnapshot, inkScope, inkRemoved, renderCrop, prepRetry]);

  function voiceErrorMessage(err: unknown): string {
    if (err instanceof VoiceRecorderError) return err.message;
    if (err instanceof ApiError) {
      if (err.status === 0)
        return "You appear to be offline — transcription needs a connection.";
      if (err.status === 401)
        return "Your session expired — sign in again to dictate.";
      if (err.status === 503)
        return "Speech-to-text is not configured on this server.";
      if (err.status === 504)
        return "Transcription timed out — try a shorter recording.";
      if (err.status === 413)
        return "The recording is too large to transcribe.";
      if (err.status === 400)
        return "The recording could not be used — try again.";
      if (err.status === 502)
        return "The transcription provider failed — try again.";
      if (err.status === 429)
        return "Too many transcription requests right now — try again shortly.";
      if (err.status === 408)
        return "The upload took too long — try a shorter recording.";
      return err.message;
    }
    return err instanceof Error ? err.message : "Transcription failed.";
  }

  async function startVoice() {
    if (voiceState !== "idle") return; // double-start guard
    if (offline) {
      setVoiceError(
        "You appear to be offline — transcription needs a connection.",
      );
      return;
    }
    // Unique identity for this whole voice operation; the scope is captured
    // BEFORE capture begins so a late result can be fenced by token + scope.
    const op = voiceFenceRef.current.begin();
    const scope = voiceScope();
    voiceScopeRef.current = scope;
    setVoiceError("");
    // Native capture inside the Android shell, browser MediaRecorder elsewhere.
    const recorder = createVoiceRecorder();
    recorderRef.current = recorder;
    setVoiceState("starting");
    try {
      // Resolves once the microphone is live and recording.
      await recorder.start();
    } catch (err) {
      if (!voiceFenceRef.current.isLive(op)) return; // cancelled/switched meanwhile
      recorderRef.current = null;
      setVoiceState("idle");
      if (err instanceof VoiceRecorderError && err.code === "cancelled") return;
      setVoiceError(voiceErrorMessage(err));
      return;
    }
    if (!voiceFenceRef.current.isLive(op)) return;
    if (voiceScope() !== scope) return;
    setVoiceState("recording");
    let recording: Recording;
    try {
      // Resolves on manual stop AND on auto-stop at the recording cap — both
      // finalize through the same transcription path below.
      recording = await recorder.resultPromise;
    } catch (err) {
      if (!voiceFenceRef.current.isLive(op)) return;
      recorderRef.current = null;
      setVoiceState("idle");
      if (err instanceof VoiceRecorderError && err.code === "cancelled") return;
      setVoiceError(voiceErrorMessage(err));
      return;
    }
    if (!voiceFenceRef.current.isLive(op)) return;
    if (voiceScope() !== scope) return; // scope changed while capture ended
    recorderRef.current = null;
    await transcribeRecording(recording, op, scope);
  }

  async function transcribeRecording(
    recording: Recording,
    op: string,
    scope: string,
  ) {
    setVoiceState("transcribing");
    const controller = new AbortController();
    voiceAbortRef.current = controller;
    try {
      const result = await sttApi.transcribe(
        { documentId, revisionId, blockId: block.id },
        recording.blob,
        controller.signal,
      );
      // Stale guard: switching anchor/conversation (or a newer voice
      // operation in the same scope) discards the result instead of
      // inserting text into the wrong context.
      if (!voiceFenceRef.current.isLive(op) || voiceScopeRef.current !== scope)
        return;
      if (voiceScope() !== scope) return;
      // The transcription only fills the editable input; it never submits.
      // Existing typed text is preserved when nothing was recognized.
      if (result.text.trim() !== "")
        setQuestion(
          limitQuestionText(
            result.text,
            block.type === "exercise"
              ? availableAnswerLength(exerciseInstructions[exerciseAction])
              : MAX_ASK_QUESTION_LENGTH,
          ),
        );
      setRawTranscription(result.text);
    } catch (err) {
      if (!voiceFenceRef.current.isLive(op) || controller.signal.aborted)
        return;
      if (voiceScopeRef.current !== scope) return;
      // Failure preserves whatever the learner already typed.
      setVoiceError(voiceErrorMessage(err));
    } finally {
      if (voiceAbortRef.current === controller) voiceAbortRef.current = null;
      if (voiceFenceRef.current.isLive(op) && voiceScopeRef.current === scope)
        setVoiceState("idle");
    }
  }

  function stopVoice() {
    // Manual stop; the start() promise resolves and transcribes normally.
    recorderRef.current?.requestStop();
  }

  function cancelVoice() {
    voiceFenceRef.current.begin(); // fence any in-flight capture/transcription
    voiceScopeRef.current = "";
    voiceAbortRef.current?.abort();
    voiceAbortRef.current = null;
    recorderRef.current?.cancel();
    recorderRef.current = null;
    setVoiceState("idle");
    setVoiceError("");
  }

  // The attachments of the current submission: original ink snapshot + derived
  // crop (only when preparation reached ready for the exact current
  // selection) and the raw STT transcription. Nothing is ever submitted
  // hidden — the chips below show exactly what will be sent.
  const inkDisplayed = !!inkSnapshot && !inkRemoved;
  // Single effective attachment-ready state, derived SYNCHRONOUSLY in this
  // render (never via passive effects): handwriting currently displayed and
  // not removed + prep ready + prep scope equal to the current selection
  // scope. Preview, submit gating and payload assembly all use this one
  // value, so a removed, replaced or page-invalidated selection can never
  // submit the stale ready payload — even in the render before the prep
  // effect resets state.
  const readyPrep = readyAttachment(prep, inkDisplayed, inkScope);
  const attachments: AskAttachment[] = [];
  if (readyPrep) {
    attachments.push({ kind: "ink", snapshot: readyPrep.snapshot });
    attachments.push({
      kind: "image",
      mime: "image/png",
      dataBase64: readyPrep.crop.dataBase64,
      width: readyPrep.crop.width,
      height: readyPrep.crop.height,
      sha256: readyPrep.crop.sha256,
    });
  }
  if (rawTranscription !== null) {
    attachments.push({ kind: "transcription", text: rawTranscription });
  }
  const attachmentKey = attachments
    .map((attachment) =>
      attachment.kind === "ink"
        ? `ink:${attachment.snapshot.signature}`
        : attachment.kind === "image"
          ? `image:${attachment.sha256}`
          : `transcription:${attachment.text.length}:${attachment.text.slice(0, 64)}`,
    )
    .join("|");
  // Handwritten-only submission is an explicit action, and while handwriting
  // is displayed as attached the turn is submittable ONLY once its vectors,
  // signature and crop are all ready for the exact current selection scope
  // (atomic preparation, synchronous effective state).
  const submittedQuestion =
    block.type === "exercise"
      ? composeExerciseQuestion(exerciseInstructions[exerciseAction], question)
      : question;
  const canSubmitNow = canSubmit(
    prep,
    inkDisplayed,
    inkScope,
    submittedQuestion,
  );

  const conversationBusy = activeTurn !== undefined;
  const conversationInconsistent =
    detail?.conversation.state === "inconsistent";
  // Only the open conversation's own in-flight submission blocks the form;
  // another conversation's turn keeps running in the background.
  const pendingActive =
    pendingTurn !== null &&
    pendingTurn.conversationId === activeConversationId &&
    !isTerminal(pendingTurn.run.status);

  async function startNewConversation() {
    if (submitting || offline || voiceState !== "idle") return;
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
    const trimmed = submittedQuestion.trim();
    if (
      !canSubmitNow ||
      submitting ||
      voiceState !== "idle" ||
      pendingActive ||
      conversationBusy ||
      conversationInconsistent ||
      offline
    )
      return;
    // The idempotency key is scoped to the full conversation identity, so the
    // same question text in another conversation never replays this turn; the
    // attachment fingerprint is part of the logical payload, so changed
    // attachment content never replays under the same key either.
    const scope = `${anchorKey}#${activeConversationId ?? "standalone"}`;
    const key =
      draft &&
      draft.scope === scope &&
      draft.question === trimmed &&
      draft.attachments === attachmentKey
        ? draft.key
        : crypto.randomUUID();
    setDraft({ scope, key, question: trimmed, attachments: attachmentKey });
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
        ...(attachments.length === 0 ? {} : { attachments }),
      });
      onQuestionAdmitted?.(block.id);
      // The admission response is authoritative: the turn is committed (or
      // the same logical submission was replayed). Clear the draft key so a
      // deliberately repeated identical question creates a new turn, and the
      // run continues durably even if the panel closes or switches away.
      setDraft(null);
      setQuestion("");
      setRawTranscription(null);
      setPendingTurn({
        conversationId: activeConversationId,
        run: toRunDetailView(interaction),
      });
      setOpenId(interaction.id);
      setPollFailures(0);
      void refreshHistory().catch((err: unknown) => {
        setError(
          err instanceof Error ? err.message : "Failed to refresh history",
        );
      });
      void refreshDetail(activeConversationId ?? undefined).catch(
        (err: unknown) => {
          setError(
            err instanceof Error
              ? err.message
              : "Failed to refresh conversation",
          );
        },
      );
    } catch (err) {
      setError(
        `${err instanceof Error ? err.message : "Failed to submit question"}. ` +
          "The question is kept — press Ask again to retry the same submission.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  // Scroll newly arrived answers or conversation turns into view inside the panel.
  useEffect(() => {
    const turnCount = detail?.turns.length ?? 0;
    const hasNewTurn = turnCount > previousTurnCountRef.current;
    previousTurnCountRef.current = turnCount;
    if (
      hasNewTurn ||
      pendingTurn?.run.status === "succeeded" ||
      pendingTurn?.run.status === "failed"
    ) {
      answerEndRef.current?.scrollIntoView({ block: "nearest" });
    }
  }, [detail?.turns.length, pendingTurn?.run.status]);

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
      {block.type === "exercise" && (
        <div className="ask-exercise-actions" aria-label="Exercise mode">
          <button
            className="secondary"
            aria-pressed={exerciseAction === "hint"}
            data-testid="ask-exercise-mode-hint"
            disabled={voiceState !== "idle" || submitting}
            onClick={() => {
              setExerciseAction("hint");
              setQuestion((current) =>
                limitQuestionText(
                  current,
                  availableAnswerLength(exerciseInstructions.hint),
                ),
              );
            }}
          >
            Demander un indice
          </button>
          <button
            className="secondary"
            aria-pressed={exerciseAction === "evaluate"}
            data-testid="ask-exercise-mode-evaluate"
            disabled={voiceState !== "idle" || submitting}
            onClick={() => {
              setExerciseAction("evaluate");
              setQuestion((current) =>
                limitQuestionText(
                  current,
                  availableAnswerLength(exerciseInstructions.evaluate),
                ),
              );
            }}
          >
            Soumettre ma résolution
          </button>
        </div>
      )}
      {offline && (
        <p className="muted small" data-testid="ask-offline-note">
          Ask needs a connection — this increment does not queue questions
          offline.
        </p>
      )}
      <div className="ask-form">
        {block.type === "exercise" && (
          <>
            <label htmlFor="ask-exercise-instructions">
              Exercise instructions
            </label>
            <textarea
              id="ask-exercise-instructions"
              rows={2}
              value={exerciseInstructions[exerciseAction]}
              onChange={(event) => {
                const value = limitQuestionText(
                  event.target.value,
                  availableAnswerLength(question),
                );
                setExerciseInstructions((current) => ({
                  ...current,
                  [exerciseAction]: value,
                }));
              }}
            />
          </>
        )}
        <label htmlFor="ask-question">
          {block.type === "exercise"
            ? "Your question"
            : activeConversationId
              ? "Follow-up question"
              : "Your question"}
        </label>
        <textarea
          id="ask-question"
          rows={3}
          value={question}
          onChange={(event) =>
            setQuestion(
              limitQuestionText(
                event.target.value,
                block.type === "exercise"
                  ? availableAnswerLength(exerciseInstructions[exerciseAction])
                  : MAX_ASK_QUESTION_LENGTH,
              ),
            )
          }
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              !event.shiftKey &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault();
              if (question.trim()) void submit();
            }
          }}
          placeholder="Ask about the selected passage…"
        />
        <div className="ask-voice">
          {voiceState === "recording" ? (
            <>
              <button data-testid="ask-voice-stop" onClick={stopVoice}>
                Stop
              </button>
              <button
                className="secondary"
                data-testid="ask-voice-cancel"
                onClick={cancelVoice}
              >
                Cancel
              </button>
              <span className="muted small" data-testid="ask-voice-recording">
                Recording…
              </span>
            </>
          ) : (
            <button
              className="secondary"
              data-testid="ask-voice-toggle"
              onClick={() => void startVoice()}
              disabled={
                voiceState !== "idle" ||
                offline === true ||
                sttStatus?.configured === false
              }
            >
              {voiceState === "starting"
                ? "Requesting microphone…"
                : voiceState === "transcribing"
                  ? "Transcribing…"
                  : "Dictate"}
            </button>
          )}
          {voiceState === "transcribing" && (
            <button
              className="secondary"
              data-testid="ask-voice-cancel"
              onClick={cancelVoice}
            >
              Cancel
            </button>
          )}
          {sttStatus?.configured === false && (
            <span className="muted small" data-testid="ask-voice-unavailable">
              Speech-to-text is not configured on this server.
            </span>
          )}
          {sttStatus?.configured === true && sttStatus.providerName && (
            <span className="muted small" data-testid="ask-voice-provider">
              Dictation is transcribed by {sttStatus.providerName}.
            </span>
          )}
        </div>
        {voiceError && (
          <p className="error" role="alert" data-testid="ask-voice-error">
            {voiceError}
          </p>
        )}
        {rawTranscription !== null && (
          <div data-testid="ask-transcription-note">
            <p className="muted small">
              {rawTranscription.trim() === ""
                ? "No speech was recognized — try again."
                : question === rawTranscription
                  ? "Transcribed — review and edit before asking. Nothing is submitted until you press Ask."
                  : "Edited from the original transcription."}
            </p>
            {rawTranscription.trim() !== "" &&
              question !== rawTranscription && (
                <p className="muted small" data-testid="ask-transcription-raw">
                  Original transcription: {rawTranscription}
                </p>
              )}
          </div>
        )}
        {inkSnapshot && (
          <div className="ask-attachments" data-testid="ask-attachments">
            <div className="ask-attachment" data-testid="ask-ink-attachment">
              <span className="muted small">
                Handwriting attached: {inkSnapshot.strokes.length}{" "}
                {inkSnapshot.strokes.length === 1 ? "stroke" : "strokes"} on{" "}
                {inkSnapshot.blocks.length}{" "}
                {inkSnapshot.blocks.length === 1 ? "block" : "blocks"}
                {inkRemoved ? " — removed from this question" : ""}
              </span>
              {!inkRemoved &&
                prep.status === "preparing" &&
                prep.scope === inkScope && (
                  <span className="muted small" data-testid="ask-ink-preparing">
                    Preparing attachment…
                  </span>
                )}
              {readyPrep !== null && (
                <img
                  className="ask-crop-preview"
                  src={`data:image/png;base64,${readyPrep.crop.dataBase64}`}
                  alt="Crop of the selected passage with your handwriting"
                  data-testid="ask-crop-preview"
                />
              )}
              {!inkRemoved &&
                prep.status === "failed" &&
                prep.scope === inkScope && (
                  <span
                    className="muted small"
                    role="alert"
                    data-testid="ask-ink-failed"
                  >
                    {prep.error}{" "}
                    <button
                      className="secondary small"
                      data-testid="ask-retry-prep"
                      onClick={() => setPrepRetry((n) => n + 1)}
                    >
                      Retry
                    </button>
                  </span>
                )}
              {inkRemoved ? (
                <button
                  className="secondary small"
                  data-testid="ask-reattach-ink"
                  onClick={() => setInkRemoved(false)}
                >
                  Reattach handwriting
                </button>
              ) : (
                <button
                  className="secondary small"
                  data-testid="ask-remove-ink"
                  onClick={() => setInkRemoved(true)}
                >
                  Remove attachment
                </button>
              )}
            </div>
            <p className="muted small">
              Removing the attachment never erases your ink on the page.
            </p>
          </div>
        )}
        <button
          onClick={() => void submit()}
          disabled={
            !canSubmitNow ||
            submitting ||
            voiceState !== "idle" ||
            pendingActive ||
            conversationBusy ||
            conversationInconsistent ||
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
      {conversationInconsistent && (
        <p className="muted small" data-testid="ask-conversation-inconsistent">
          This conversation can no longer be continued — start a new one.
        </p>
      )}
      {pendingTurn && (
        <div className="ask-answer" data-testid="ask-answer">
          <p className="muted small">
            {isTerminal(pendingTurn.run.status)
              ? `Answer · ${runStatusLabel(pendingTurn.run.status)}`
              : `Asking… ${runStatusLabel(pendingTurn.run.status)}`}
          </p>
          {pendingTurn.run.status === "succeeded" && pendingTurn.run.result ? (
            <div className="ask-answer-body" data-testid="ask-answer-text">
              <AnswerRenderer text={pendingTurn.run.result.text} />
            </div>
          ) : pendingTurn.run.status === "failed" ? (
            <p className="error">
              The answer failed: {pendingTurn.run.errorCode}
            </p>
          ) : pendingTurn.run.status === "cancelled" ? (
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
            disabled={submitting || offline || voiceState !== "idle"}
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
                  disabled={submitting || voiceState !== "idle"}
                  onClick={() => {
                    if (submitting || voiceState !== "idle") return;
                    setActiveConversationId(
                      activeConversationId === conversation.id
                        ? null
                        : conversation.id,
                    );
                  }}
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
                {(turn.attachments ?? []).length > 0 && (
                  <p className="muted small" data-testid="ask-turn-attachments">
                    Attached:{" "}
                    {(turn.attachments ?? [])
                      .map((attachment) => attachment.kind)
                      .join(", ")}
                  </p>
                )}
                {turn.answer ? (
                  <div
                    className="ask-answer-body"
                    data-testid="ask-turn-answer"
                  >
                    <AnswerRenderer text={turn.answer.text} />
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
                    {(item.attachments ?? []).length > 0 && (
                      <p
                        className="muted small"
                        data-testid="ask-history-attachments"
                      >
                        Attached:{" "}
                        {(item.attachments ?? [])
                          .map((attachment) => attachment.kind)
                          .join(", ")}
                      </p>
                    )}
                    {item.answer ? (
                      <div
                        className="ask-answer-body"
                        data-testid="ask-history-answer"
                      >
                        <AnswerRenderer text={item.answer.text} />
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
      <div ref={answerEndRef} />
    </aside>
  );
}
