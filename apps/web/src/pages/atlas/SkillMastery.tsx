import { useState } from "react";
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
  MASTERY_LABELS,
  MasteryMark,
  ReadStatus,
} from "./ui";

const CORRECTIONS = ["not_acquired", "partial", "acquired", "unknown"] as const;
const SOURCE_LABELS = {
  agent_inference: "Agent inference",
  learner_declaration: "Learner correction",
  tutor_question: "Tutor observation",
};

export function SkillMastery({ id }: { id: string }) {
  const { journal, operation } = useCorrectionJournal(id);
  const { verifyingIdentity, isCurrentSession, sessionEpoch } = useAuth();
  const scope = useAtlasScope();
  const projection = useAtlasRead(async () => {
    const value = await masteryApi.get(id);
    if (value.skillId !== id) throw new Error("Unexpected mastery response");
    return value;
  });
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
  );
  const [note, setNote] = useState("");
  const [message, setMessage] = useState("");
  const [minimumRevision, setMinimumRevision] = useState(0);
  const mastery =
    projection.value?.skillId === id ? projection.value : undefined;
  const ready =
    mastery !== undefined &&
    mastery.revision >= minimumRevision &&
    !projection.pending &&
    projection.error === undefined &&
    !verifyingIdentity;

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
      projection.refresh();
      observations.refresh();
      journal.set(id);
      setNote("");
      setMessage(
        payload.estimate === "unknown"
          ? "Estimate withdrawn. Evidence remains in the history."
          : "Correction recorded.",
      );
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
        journal.set(id, { payload, pending: false });
        scope.onError(error);
      }
    }
  }

  function choose(estimate: MasteryState) {
    if (!ready || !mastery || journal.operations.has(id)) return;
    const parsed = masteryCorrectionInputSchema.safeParse({
      estimate,
      ...(note.trim() ? { note } : {}),
      expectedRevision: mastery.revision,
      idempotencyKey: crypto.randomUUID(),
    });
    if (!parsed.success) {
      setMessage("The note contains unsupported text or is too long.");
      return;
    }
    void send(parsed.data);
  }

  const supporting = mastery?.supportingObservationId
    ? observations.items?.find(
        (item) =>
          item.id === mastery.supportingObservationId &&
          (item.fromState !== item.toState ||
            item.fromProvenance !== item.toProvenance),
      )
    : undefined;
  return (
    <>
      <section
        className="editorial-section"
        aria-labelledby="atlas-estimate-heading"
      >
        <div className="atlas-collection-heading">
          <h2 id="atlas-estimate-heading">Current estimate</h2>
          {mastery && !projection.pending && projection.error === undefined && (
            <button
              type="button"
              className="atlas-text-action"
              aria-label="Refresh estimate"
              onClick={projection.refresh}
            >
              Refresh
            </button>
          )}
        </div>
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
              <p className="atlas-rationale" data-testid="supporting-rationale">
                {supporting.rationale}
              </p>
            )}
            {!supporting &&
              mastery.supportingObservationId &&
              observations.nextAfter && (
                <p className="atlas-status">
                  Load more history to see the observation supporting this
                  estimate.
                </p>
              )}
          </>
        )}
      </section>
      <section
        className="editorial-section"
        aria-labelledby="atlas-correction-heading"
      >
        <h2 id="atlas-correction-heading">Correct my estimate</h2>
        <p className="atlas-status">
          A correction is your declaration about this skill. Withdrawal returns
          the estimate to unknown; it does not erase any evidence.
        </p>
        <input
          aria-label="Correction note"
          placeholder="Optional note"
          maxLength={2 * MAX_MASTERY_RATIONALE_LENGTH}
          value={operation ? (operation.payload.note ?? "") : note}
          disabled={operation !== undefined}
          onChange={(event) => setNote(event.target.value)}
        />
        <div className="controls">
          {CORRECTIONS.map((state) => (
            <button
              key={state}
              className="secondary"
              type="button"
              disabled={!ready || operation !== undefined}
              onClick={() => choose(state)}
              data-testid={`correct-${state}`}
            >
              {state === "unknown"
                ? "Withdraw my estimate"
                : MASTERY_LABELS[state]}
            </button>
          ))}
        </div>
        {operation?.pending && (
          <p className="atlas-status" role="status">
            Saving correction…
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
        <p className="atlas-status">
          Observations can support the estimate, change it, or leave it
          unchanged.
        </p>
        {observations.items && observations.items.length > 0 && (
          <ol className="list atlas-history" data-testid="observation-history">
            {observations.items.map((item) => (
              <li key={item.id}>
                <strong>{SOURCE_LABELS[item.source.kind]}</strong>
                <p className="atlas-observation-meta">
                  {formatDate(item.createdAt)}
                  {item.autonomy && ` · ${item.autonomy}`}
                  {item.outcome && ` · ${item.outcome}`}
                  {supporting?.id === item.id && " · Supports current estimate"}
                </p>
                {item.rationale && (
                  <p className="atlas-rationale">{item.rationale}</p>
                )}
                <p className="atlas-observation-meta">
                  Estimate after observation:{" "}
                  <MasteryMark
                    state={item.toState}
                    provenance={item.toProvenance}
                  />
                </p>
              </li>
            ))}
          </ol>
        )}
        <CollectionStatus
          page={observations}
          label="observations"
          empty="No observations recorded for this skill yet."
        />
      </section>
    </>
  );
}
