import { useEffect, useState } from "react";
import {
  masteryCorrectionInputSchema,
  MAX_MASTERY_RATIONALE_LENGTH,
  type MasteryCorrectionInput,
  type MasteryState,
} from "@lemma/contracts";
import { ApiError, masteryApi } from "../../api";
import { useAuth } from "../../auth";
import { formatDate } from "../../format";
import { useCorrectionJournal } from "./correctionSession";
import {
  ATLAS_PAGE_SIZE,
  useAtlasPage,
  useAtlasRead,
  useAtlasScope,
} from "./data";
import {
  CollectionStatus,
  CollectionTitle,
  focusAtlasHeading,
  MASTERY_LABELS,
  MasteryMark,
  ReadStatus,
  SectionReturn,
} from "./ui";

const CORRECTION_STATES: MasteryState[] = [
  "not_acquired",
  "partial",
  "acquired",
];
const SOURCE_LABELS = {
  agent_inference: "Agent inference",
  learner_declaration: "Learner declaration",
  tutor_question: "Tutor observation",
} as const;

export function SkillMastery({ id }: { id: string }) {
  const { journal, operation } = useCorrectionJournal(id);
  const { verifyingIdentity, isCurrentSession, sessionEpoch } = useAuth();
  const scope = useAtlasScope();
  const projection = useAtlasRead(
    async () => {
      const value = await masteryApi.get(id);
      if (value.skillId !== id) throw new Error("Unexpected mastery response");
      return value;
    },
    true,
    `atlas:mastery:${id}`,
  );
  const observations = useAtlasPage(
    async (after) => {
      const limit = after === null ? 5 : ATLAS_PAGE_SIZE;
      const { observations: items, nextAfter } = await masteryApi.observations(
        id,
        { after, limit },
      );
      if (items.length > limit || items.some((item) => item.skillId !== id))
        throw new Error("Unexpected observation page");
      return { items, nextAfter };
    },
    (observation) => observation.id,
    `atlas:observations:${id}`,
  );
  const [note, setNote] = useState("");
  const [message, setMessage] = useState("");
  const [minimumRevision, setMinimumRevision] = useState(0);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<MasteryState | "">("");
  // The revision the open editor's choice is based on, frozen when the form
  // opens. A coordinated Refresh page can re-read the projection while the
  // editor is open: the draft must never silently rebase onto the new
  // revision. Save/Withdrawal always send this frozen value, so even a
  // stale act receives STALE_REVISION instead of applying blind.
  const [expectedRevision, setExpectedRevision] = useState<number | null>(null);
  const [withdrawing, setWithdrawing] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  // Set only after a validated mutation receipt; the success message is
  // released by the authoritative re-read, never by the receipt alone.
  const [confirmation, setConfirmation] = useState<{
    revision: number;
    withdrawal: boolean;
  } | null>(null);

  const mastery =
    projection.value?.skillId === id ? projection.value : undefined;
  const ready =
    mastery !== undefined &&
    mastery.revision >= minimumRevision &&
    !projection.pending &&
    projection.error === undefined &&
    !verifyingIdentity;

  const supportingId = mastery?.supportingObservationId ?? null;
  const supporting = supportingId
    ? observations.items?.find(
        (item) =>
          item.id === supportingId &&
          (item.fromState !== item.toState ||
            item.fromProvenance !== item.toProvenance),
      )
    : undefined;
  const supportingLoaded =
    supportingId !== null &&
    (observations.items?.some((item) => item.id === supportingId) ?? false);

  async function send(payload: MasteryCorrectionInput) {
    if (!scope.canStart()) return;
    const prior = journal.operations.get(id);
    if (prior && (prior.pending || prior.payload !== payload)) return;
    journal.set(id, { payload, pending: true });
    setMessage("");
    try {
      const receipt = await masteryApi.correct(id, payload);
      if (
        receipt.mastery.skillId !== id ||
        receipt.mastery.revision <= payload.expectedRevision ||
        receipt.mastery.state !== payload.estimate ||
        (receipt.observation &&
          (receipt.observation.skillId !== id ||
            receipt.observation.provenance !== "declared" ||
            receipt.observation.proposedEstimate !== payload.estimate ||
            receipt.observation.seq !== receipt.mastery.revision))
      ) {
        throw new Error("Unexpected correction receipt");
      }
      if (!isCurrentSession(sessionEpoch)) return;
      if (!scope.canStart()) {
        // A later visit may have read before this write committed. Resolve
        // only through explicit same-key replay and current reads there.
        journal.set(id, { payload, pending: false });
        return;
      }
      setMinimumRevision(receipt.mastery.revision);
      setConfirmation({
        revision: receipt.mastery.revision,
        withdrawal: payload.estimate === "unknown",
      });
      // Only the authoritative re-read confirms the operation; the receipt
      // is not a current estimate.
      projection.refresh();
      observations.refresh();
      journal.set(id);
    } catch (error) {
      if (!isCurrentSession(sessionEpoch)) return;
      if (!scope.isLive()) {
        journal.set(id, { payload, pending: false });
        return;
      }
      if (
        error instanceof ApiError &&
        error.status === 409 &&
        error.code === "STALE_REVISION"
      ) {
        setMinimumRevision(payload.expectedRevision + 1);
        setMessage(
          "The estimate changed. Review the refreshed estimate, then choose again. Your previous choice was not applied.",
        );
        projection.refresh();
        journal.set(id);
      } else if (
        error instanceof ApiError &&
        (error.status === 400 ||
          error.status === 422 ||
          (error.status === 403 && !prior) ||
          (error.status === 404 && !prior) ||
          error.code === "OPERATION_CONFLICT")
      ) {
        journal.set(id);
        setMessage("The server did not accept this correction.");
      } else {
        // Network loss or the 15-second request deadline: the server may
        // have recorded the correction, so the operation stays unresolved
        // with its frozen key/body for an explicit same-payload retry. A
        // deadline abort is never misclassified as a definitive rejection.
        journal.set(id, { payload, pending: false });
        scope.onError(error);
      }
    }
  }

  // The authoritative estimate changed while the form was open: the selected
  // draft was based on the old revision, so it is discarded and the learner
  // must choose again against the refreshed projection.
  useEffect(() => {
    if (
      !editing ||
      expectedRevision === null ||
      !mastery ||
      mastery.revision === expectedRevision
    )
      return;
    setDraft("");
    setWithdrawing(false);
    setExpectedRevision(mastery.revision);
    setMessage(
      "The estimate changed while you were editing. Review it, then choose again.",
    );
  }, [editing, expectedRevision, mastery]);

  // Success is confirmed by the authoritative re-read, never the receipt.
  useEffect(() => {
    if (!confirmation) return;
    if (!isCurrentSession(sessionEpoch) || !scope.canStart()) {
      setConfirmation(null);
      return;
    }
    if (projection.error !== undefined) {
      setMessage(
        "The correction was accepted, but the current estimate could not be re-read.",
      );
      setConfirmation(null);
      return;
    }
    if (
      !projection.pending &&
      mastery &&
      mastery.revision >= confirmation.revision
    ) {
      setMessage(
        confirmation.withdrawal
          ? "Estimate withdrawn. Evidence remains in the history."
          : "Correction recorded.",
      );
      setConfirmation(null);
    }
  }, [
    confirmation,
    projection.pending,
    projection.error,
    mastery,
    isCurrentSession,
    sessionEpoch,
    scope,
  ]);

  function closeEditor() {
    setEditing(false);
    setNote("");
    setWithdrawing(false);
    focusAtlasHeading("atlas-correction-heading", false);
  }

  function dispatch(estimate: MasteryState) {
    if (
      !ready ||
      !mastery ||
      expectedRevision !== mastery.revision ||
      journal.operations.has(id)
    )
      return;
    const parsed = masteryCorrectionInputSchema.safeParse({
      estimate,
      ...(note.trim() ? { note } : {}),
      expectedRevision,
      idempotencyKey: crypto.randomUUID(),
    });
    if (!parsed.success) {
      setMessage("The note contains unsupported text or is too long.");
      return;
    }
    closeEditor();
    void send(parsed.data);
  }

  function openEditor() {
    if (!ready || !mastery) return;
    setDraft("");
    setMessage("");
    setExpectedRevision(mastery.revision);
    setEditing(true);
  }

  return (
    <>
      <section
        className="editorial-section"
        aria-labelledby="atlas-estimate-heading"
      >
        <h2 id="atlas-estimate-heading" tabIndex={-1}>
          Current estimate
        </h2>
        <ReadStatus read={projection} label="current estimate" />
        {mastery && (
          <>
            <p className="atlas-current-estimate" data-testid="mastery-state">
              <MasteryMark
                state={mastery.state}
                provenance={mastery.provenance}
              />
            </p>
            {mastery.state === "unknown" && (
              <p className="atlas-status">
                No current estimate. This is not a judgment of the skill.
              </p>
            )}
            {mastery.lastDemonstratedAt && (
              <p className="atlas-status">
                Last independent demonstration:{" "}
                {formatDate(mastery.lastDemonstratedAt)}
              </p>
            )}
            {supporting?.rationale && (
              <div className="atlas-supporting">
                <p className="atlas-status">Supporting observation</p>
                <p
                  className="atlas-rationale"
                  data-testid="supporting-rationale"
                >
                  {supporting.rationale}
                </p>
              </div>
            )}
            {mastery.supportingObservationId != null &&
              !supportingLoaded &&
              observations.nextAfter !== null && (
                <div className="controls">
                  <button
                    type="button"
                    className="atlas-text-action"
                    data-testid="reveal-supporting"
                    disabled={observations.pending}
                    onClick={() => {
                      setHistoryOpen(true);
                      if (observations.error === undefined) observations.more();
                      focusAtlasHeading("atlas-evidence-heading");
                    }}
                  >
                    Find supporting evidence
                  </button>
                </div>
              )}
          </>
        )}
      </section>

      <section
        className="editorial-section"
        aria-labelledby="atlas-correction-heading"
      >
        <h2 id="atlas-correction-heading" tabIndex={-1}>
          My estimate
        </h2>
        {!editing && (
          <div className="controls">
            <button
              type="button"
              className="secondary"
              data-testid="correction-edit"
              disabled={!ready || operation !== undefined}
              onClick={openEditor}
            >
              Edit estimate
            </button>
          </div>
        )}
        {editing && (
          <div className="atlas-correction-editor">
            {withdrawing ? (
              <p className="atlas-status" data-testid="withdrawal-confirmation">
                Withdrawal returns the estimate to unknown. Your evidence stays
                in the history.
              </p>
            ) : (
              <select
                aria-label="Estimate"
                value={draft}
                onChange={(event) =>
                  setDraft(event.target.value as MasteryState | "")
                }
                autoFocus
              >
                <option value="">Choose an estimate…</option>
                {CORRECTION_STATES.map((state) => (
                  <option key={state} value={state}>
                    {MASTERY_LABELS[state]}
                  </option>
                ))}
              </select>
            )}
            <textarea
              aria-label="Correction note"
              placeholder="Optional note"
              rows={2}
              maxLength={2 * MAX_MASTERY_RATIONALE_LENGTH}
              value={note}
              disabled={operation !== undefined}
              onChange={(event) => setNote(event.target.value)}
            />
            <div className="controls">
              <button
                type="button"
                className="primary"
                data-testid={
                  withdrawing
                    ? "correction-confirm-withdraw"
                    : "correction-save"
                }
                disabled={
                  (!withdrawing && draft === "") ||
                  !ready ||
                  expectedRevision !== mastery?.revision
                }
                onClick={() => {
                  if (withdrawing) dispatch("unknown");
                  else if (draft) dispatch(draft);
                }}
              >
                {withdrawing ? "Confirm withdrawal" : "Save"}
              </button>
              <button
                type="button"
                data-testid={
                  withdrawing
                    ? "correction-withdraw-cancel"
                    : "correction-cancel"
                }
                onClick={() =>
                  withdrawing ? setWithdrawing(false) : closeEditor()
                }
              >
                Cancel
              </button>
              {mastery && mastery.state !== "unknown" && !withdrawing && (
                <button
                  type="button"
                  className="atlas-text-action"
                  data-testid="correction-withdraw"
                  disabled={!ready || expectedRevision !== mastery.revision}
                  onClick={() => setWithdrawing(true)}
                >
                  Withdraw estimate
                </button>
              )}
            </div>
          </div>
        )}
        {operation?.pending && (
          <p className="atlas-status" role="status">
            {operation.payload.estimate === "unknown"
              ? "Withdrawing estimate…"
              : "Saving correction…"}
          </p>
        )}
        {operation && !operation.pending && (
          <div
            className="notice"
            role="status"
            data-testid="correction-ambiguous"
          >
            <p>
              Could not confirm the correction. Retry sends the same{" "}
              {operation.payload.estimate === "unknown"
                ? "withdrawal"
                : `“${MASTERY_LABELS[operation.payload.estimate]}” correction`}{" "}
              without recording it twice.
            </p>
            <button
              type="button"
              className="secondary"
              disabled={verifyingIdentity}
              onClick={() => void send(operation.payload)}
              data-testid="correction-retry"
            >
              Retry correction
            </button>
          </div>
        )}
        {message && (
          <p className="atlas-status" role="status">
            {message}
          </p>
        )}
      </section>

      <section
        className="editorial-section"
        aria-labelledby="atlas-evidence-heading"
      >
        <CollectionTitle
          id="atlas-evidence-heading"
          title="Evidence history"
          label="observations"
          page={observations}
        />
        <div className="controls">
          <button
            type="button"
            className="atlas-text-action"
            aria-expanded={historyOpen}
            aria-controls="atlas-evidence-list"
            data-testid="observation-history-toggle"
            onClick={() => setHistoryOpen(!historyOpen)}
          >
            {historyOpen ? "Hide" : "Show"} observation history
          </button>
        </div>
        <div id="atlas-evidence-list" hidden={!historyOpen}>
          {historyOpen && (
            <>
              {observations.items && observations.items.length > 0 && (
                <ol
                  className="list atlas-history"
                  data-testid="observation-history"
                >
                  {observations.items.map((item) => {
                    const changed = item.fromState !== item.toState;
                    const provenanceChanged =
                      item.fromProvenance !== item.toProvenance;
                    const withdrawal =
                      item.fromState !== "unknown" &&
                      item.toState === "unknown";
                    return (
                      <li key={item.id}>
                        <p className="atlas-observation-meta">
                          <strong>
                            {withdrawal
                              ? "Estimate withdrawn"
                              : SOURCE_LABELS[item.source.kind]}
                          </strong>
                          {` · ${formatDate(item.createdAt)}`}
                          {item.autonomy && ` · ${item.autonomy}`}
                          {item.outcome && ` · ${item.outcome}`}
                        </p>
                        {item.rationale != null &&
                          supporting?.id !== item.id && (
                            <p className="atlas-rationale">{item.rationale}</p>
                          )}
                        {supporting?.id === item.id &&
                          item.rationale != null && (
                            <p className="atlas-status">
                              Supports the current estimate. Rationale shown
                              above.
                            </p>
                          )}
                        {(changed || provenanceChanged) && (
                          <p className="atlas-observation-meta">
                            {changed ? (
                              <>
                                {"Estimate changed: "}
                                <MasteryMark
                                  leading={false}
                                  state={item.fromState}
                                  provenance={item.fromProvenance}
                                />
                                {" → "}
                              </>
                            ) : (
                              "Provenance updated: "
                            )}
                            <MasteryMark
                              leading={false}
                              state={item.toState}
                              provenance={item.toProvenance}
                            />
                          </p>
                        )}
                      </li>
                    );
                  })}
                </ol>
              )}
              <CollectionStatus
                page={observations}
                label="observations"
                empty="No observations recorded for this skill yet."
              />
              {(observations.items?.length ?? 0) > 10 && <SectionReturn />}
            </>
          )}
        </div>
      </section>
    </>
  );
}
