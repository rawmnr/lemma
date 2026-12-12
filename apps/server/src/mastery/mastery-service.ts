import type { z } from "zod";
import {
  MASTERY_POLICY_VERSION,
  masteryBatchResultSchema,
  masteryCorrectionInputSchema,
  masteryDeclarationInputSchema,
  masteryDemonstratedInputSchema,
  masteryInferredInputSchema,
  masteryMutationResultSchema,
  masteryObservationPageSchema,
  masteryProjectionMatchSchema,
  MAX_MASTERY_BATCH_SIZE,
  MAX_MASTERY_PAGE_SIZE,
  type MasteryBatchResult,
  type MasteryMutationResult,
  type MasteryObservation,
  type MasteryObservationPage,
  type MasteryProjection,
  type MasteryProjectionMatch,
  type MasteryProvenance,
  type MasteryState,
} from "@lemma/contracts";
import {
  withPrincipal,
  type DbExecutor,
  type Principal,
} from "../db/principal.js";
import { ApiError, firstZodIssueMessage } from "../http/errors.js";
import { runMutation, runMutationTx } from "../graph/graph-service.js";
import { findSkill } from "../graph/store.js";
import {
  decodeHistoryCursor,
  findExistingSourceObservation,
  findMastery,
  findMasteryBatch,
  findRunStatus,
  findTutorQuestion,
  insertObservation,
  listObservationPage,
  loadObservations,
  nextObservationSeq,
  upsertMastery,
  type MasteryRepo,
  type MasteryRow,
} from "./store.js";
import {
  defaultEstimate,
  evaluateObservation,
  type MasteryEstimate,
  type PolicyObservation,
} from "./policy.js";

/**
 * Business operations of the evidence and mastery engine. Every operation is
 * a typed, transport-free function over (repo, principal, input), exactly
 * like the graph service: the same functions serve the minimal HTTP surface
 * today and the future owner-scoped agent tools (P2.0-D) without
 * duplicating domain logic. The owner identity always comes from the
 * trusted principal, never from request data.
 *
 * Trust boundary: `recordInferredEstimate` and
 * `recordDemonstratedObservation` are internal trusted operations — no
 * public HTTP route calls them, and both require a stable idempotency key
 * (P2.0-A §11.8) so an agent-originated mutation never depends on the
 * caller remembering to mint one. Demonstrated provenance additionally
 * requires a committed, learner-authored source resolved from
 * authoritative storage (a tutor question inside a succeeded turn) whose
 * question text is non-empty — a handwritten-only turn is not qualified
 * demonstrated evidence in this increment; the client labels nothing.
 * Over HTTP a learner may only declare or correct their own mastery, and
 * the server assigns declared provenance.
 *
 * Mutation protocol (identical to every graph mutation, via the shared
 * runMutation): account row FOR SHARE (disabled owners refused) → the
 * owner-wide graph advisory lock → claim-or-replay on graph_operations →
 * apply → settle in the same transaction. The observation, the projection
 * update and the idempotency result therefore commit together or not at
 * all, and concurrent submissions of one owner serialize into a consistent
 * per-skill sequence order. A replay returns the original recorded result
 * without reapplying a transition against newer state.
 */

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DEFAULT_HISTORY_LIMIT = 25;

function requireUuid(id: string, what: string): string {
  if (!UUID_RE.test(id)) {
    throw new ApiError(400, "INVALID_REQUEST", `${what} must be a uuid.`);
  }
  return id.toLowerCase();
}

/**
 * Parses raw input against a shared contract schema at the transport-free
 * boundary and converts a schema failure into a controlled 400, so a caller
 * that bypasses the routes — a future owner-scoped agent tool — can never
 * turn invalid text into an internal error.
 */
function parseInput<S extends z.ZodType>(schema: S, raw: unknown): z.output<S> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new ApiError(
      400,
      "VALIDATION_ERROR",
      firstZodIssueMessage(parsed.error.issues, "input"),
    );
  }
  return parsed.data;
}

/** The sparse default every unobserved skill logically holds. */
function synthesizedRow(skillId: string): MasteryRow {
  return {
    skillId,
    state: "unknown",
    provenance: null,
    supportingObservationId: null,
    revision: 0,
    lastDemonstratedAt: null,
    updatedAt: null,
  };
}

function projectionOf(row: MasteryRow): MasteryProjection {
  return {
    skillId: row.skillId,
    state: row.state,
    provenance: row.provenance,
    supportingObservationId: row.supportingObservationId,
    revision: row.revision,
    lastDemonstratedAt: row.lastDemonstratedAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * A declaration's optional note becomes the observation's rationale, with
 * the contract-valid empty string normalized to no note: the migration
 * accepts a NULL rationale for declarations but not a zero-length one.
 */
function noteRationale(note: string | undefined): string | null {
  return note !== undefined && note.length > 0 ? note : null;
}

function estimateOf(row: MasteryRow): MasteryEstimate {
  if (row.revision === 0) return defaultEstimate();
  return { state: row.state, provenance: row.provenance };
}

// ---------------------------------------------------------------------------
// Shared admission path
// ---------------------------------------------------------------------------

interface AdmissionContext {
  skillId: string;
  provenance: MasteryProvenance;
  sourceKind: "agent_inference" | "learner_declaration" | "tutor_question";
  sourceRunId: string | null;
  assessmentRunId: string | null;
  outcome: string | null;
  autonomy: string | null;
  proposedEstimate: string | null;
  contraryTarget: string | null;
  rationale: string | null;
  observation: PolicyObservation;
  expectedRevision?: number | undefined;
  opKey: string | null;
}

/**
 * Resolves an owned skill and the authoritative source of one proposal
 * inside the caller's transaction. Every cited run must belong to the owner
 * and have reached its successful terminal state; a demonstrated
 * observation additionally requires the committed learner-authored question
 * of the cited tutor turn — and that question must carry non-empty learner
 * text: P1.2-D2 legitimately persists handwritten-only turns (empty text
 * with ink/image/transcription attachments), and attachments are never
 * independently demonstrated performance in this increment, so the question
 * row's existence alone proves nothing. A turn with both text and
 * attachments is admitted on its text. Nothing here trusts client labels,
 * excerpts or fabricated metadata.
 */
async function resolveAdmission(
  tx: DbExecutor,
  ownerId: string,
  admission: AdmissionContext,
): Promise<void> {
  const skill = await findSkill(tx, ownerId, admission.skillId);
  if (!skill) {
    throw new ApiError(404, "NOT_FOUND", "Skill not found.");
  }
  const requireSucceededRun = async (
    runId: string,
    what: string,
    code: string,
  ) => {
    const status = await findRunStatus(tx, ownerId, runId);
    if (status === null) {
      throw new ApiError(404, "NOT_FOUND", `${what} not found.`);
    }
    if (status !== "succeeded") {
      throw new ApiError(
        422,
        code,
        `${what} has not reached its successful terminal state (${status}).`,
      );
    }
  };
  if (admission.sourceRunId !== null) {
    await requireSucceededRun(
      admission.sourceRunId,
      "Source run",
      "SOURCE_NOT_COMMITTED",
    );
    if (admission.sourceKind === "tutor_question") {
      const question = await findTutorQuestion(
        tx,
        ownerId,
        admission.sourceRunId,
      );
      if (question === null) {
        throw new ApiError(
          422,
          "SOURCE_NOT_COMMITTED",
          "The cited tutor turn has no committed learner-authored question.",
        );
      }
      // The admissible demonstrated evidence is the learner's submitted
      // text, resolved from the authoritative row — never the existence of
      // the row, and never the turn's attachments. A handwritten-only turn
      // (empty question text, attachments only) cannot demonstrate mastery
      // in this increment.
      if (question.text.trim().length === 0) {
        throw new ApiError(
          422,
          "SOURCE_NOT_TEXTUAL",
          "The cited tutor turn carries no learner-authored question text; ink, image and transcription attachments are not qualified demonstrated evidence in this increment.",
        );
      }
    }
  }
  if (admission.assessmentRunId !== null) {
    await requireSucceededRun(
      admission.assessmentRunId,
      "Assessment run",
      "ASSESSMENT_RUN_NOT_SUCCEEDED",
    );
  }
}

/**
 * Applies one proposal inside the caller's transaction: authoritative
 * source resolution, semantic source deduplication, optimistic revision
 * check, the deterministic policy, the ledger append and the synchronous
 * projection update. Runs inside the owner's mutation advisory lock, so
 * the sequence assignment and the projection write are serial per skill.
 * The returned result (observation + post-transaction projection) is what
 * the idempotency log records and what a replay returns verbatim.
 */
async function applyObservation(
  tx: DbExecutor,
  ownerId: string,
  admission: AdmissionContext,
): Promise<Record<string, unknown>> {
  await resolveAdmission(tx, ownerId, admission);

  // Semantic duplication: the same committed source about the same skill
  // must not enter the ledger twice, whatever idempotency key was minted.
  // A repeated source with a conflicting interpretation is a controlled
  // conflict; immutable evidence is never silently replaced.
  if (admission.sourceRunId !== null) {
    const existing = await findExistingSourceObservation(
      tx,
      ownerId,
      admission.skillId,
      admission.sourceKind,
      admission.sourceRunId,
    );
    if (existing !== null) {
      throw new ApiError(
        409,
        "DUPLICATE_OBSERVATION",
        "This committed source already produced an observation for the skill.",
      );
    }
  }

  // The estimate is read inside the lock: an inferred or demonstrated
  // proposal written against an outdated snapshot is revalidated against
  // the current authoritative state here (the policy sees what is true
  // now, not what the caller assumed), and a stale expected revision is a
  // controlled conflict. A materially contrary proposal always carries an
  // expectedRevision (the demonstrated input contract requires it), so this
  // check is the fence that keeps a delayed assessment from overwriting a
  // newer explicit learner correction — even when the current state would
  // still semantically permit the downgrade.
  const currentRow = await findMastery(tx, ownerId, admission.skillId);
  if (currentRow === null) {
    // resolveAdmission proved the skill exists one statement earlier.
    throw new ApiError(
      500,
      "PROJECTION_DRIFT",
      "The skill disappeared inside the admission transaction.",
    );
  }
  const current = estimateOf(currentRow);
  if (
    admission.expectedRevision !== undefined &&
    admission.expectedRevision !== currentRow.revision
  ) {
    throw new ApiError(
      409,
      "STALE_REVISION",
      `Expected revision ${admission.expectedRevision} but the skill is at revision ${currentRow.revision}.`,
    );
  }

  const decision = evaluateObservation(current, admission.observation);
  if (decision.disposition === "reject") {
    throw new ApiError(
      422,
      "POLICY_REJECTED",
      `The observation is inadmissible under mastery policy ${MASTERY_POLICY_VERSION}: ${decision.reason}.`,
    );
  }

  const seq = await nextObservationSeq(tx, ownerId, admission.skillId);
  const toState: MasteryState = decision.change
    ? decision.next.state
    : current.state;
  const toProvenance: MasteryProvenance | null = decision.change
    ? decision.next.provenance
    : current.provenance;
  const supporting = decision.change
    ? null // filled from the inserted row below
    : currentRow.supportingObservationId;
  const observation = await insertObservation(tx, {
    ownerId,
    skillId: admission.skillId,
    seq,
    opKey: admission.opKey,
    provenance: admission.provenance,
    sourceKind: admission.sourceKind,
    sourceRunId: admission.sourceRunId,
    assessmentRunId: admission.assessmentRunId,
    outcome: admission.outcome,
    autonomy: admission.autonomy,
    proposedEstimate: admission.proposedEstimate,
    contraryTarget: admission.contraryTarget,
    rationale: admission.rationale,
    policyVersion: MASTERY_POLICY_VERSION,
    fromState: current.state,
    fromProvenance: current.provenance,
    toState,
    toProvenance,
    reason: decision.reason,
  });

  await upsertMastery(tx, {
    ownerId,
    skillId: admission.skillId,
    state: toState,
    provenance: toProvenance,
    supportingObservationId: decision.change ? observation.id : supporting,
    revision: seq,
  });

  // Read the projection back inside the same transaction so the recorded
  // result carries the full authoritative view, ledger-derived last
  // demonstration date included.
  const masteryRow = await findMastery(tx, ownerId, admission.skillId);
  return {
    observation,
    mastery: projectionOf(masteryRow ?? synthesizedRow(admission.skillId)),
  };
}

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

/**
 * Records an agent inference about a skill (trusted internal operation).
 * An inference may establish an estimate for an unknown skill or revise an
 * existing inferred estimate; it is admitted as history against declared
 * or demonstrated estimates but never overwrites them. The stable
 * idempotency key is mandatory: an agent-originated mutation must not
 * depend on the caller remembering to mint one (P2.0-A §11.8), and a
 * run-less inference has no committed source to deduplicate on.
 */
/** The apply body of one inferred-estimate admission, shared by both paths. */
async function applyInferred(
  tx: DbExecutor,
  ownerId: string,
  input: z.output<typeof masteryInferredInputSchema>,
): Promise<Record<string, unknown>> {
  return applyObservation(tx, ownerId, {
    skillId: input.skillId,
    provenance: "inferred",
    sourceKind: "agent_inference",
    sourceRunId: input.runId ?? null,
    assessmentRunId: null,
    outcome: null,
    autonomy: null,
    proposedEstimate: input.estimate,
    contraryTarget: null,
    rationale: input.rationale,
    observation: { kind: "inference", estimate: input.estimate },
    expectedRevision: input.expectedRevision,
    opKey: input.idempotencyKey,
  });
}

export async function recordInferredEstimate(
  repo: MasteryRepo,
  principal: Principal,
  raw: unknown,
): Promise<MasteryMutationResult> {
  const input = parseInput(masteryInferredInputSchema, raw);
  const result = await runMutation(
    repo,
    principal,
    "mastery.inference",
    input,
    input.idempotencyKey,
    (tx) => applyInferred(tx, principal.id, input),
  );
  return finalizeMutation(result);
}

/**
 * P2.0-D3: transaction-aware variant for publication inside the worker's
 * fenced success transaction. The input must already be parsed; its
 * `idempotencyKey` is the server-derived operation identity (never a
 * model-generated key). Runs the full mutation protocol (account lock,
 * owner advisory lock, claim-or-replay, settle) inside the caller's
 * transaction.
 */
export async function recordInferredEstimateTx(
  tx: DbExecutor,
  principal: Principal,
  input: z.output<typeof masteryInferredInputSchema>,
): Promise<Record<string, unknown>> {
  return runMutationTx(
    tx,
    principal,
    "mastery.inference",
    input,
    input.idempotencyKey,
    (tx2) => applyInferred(tx2, principal.id, input),
  );
}

/**
 * Records an explicit learner declaration (transport-free; the HTTP
 * surface reaches the same path through `correctSkillMastery`). The server
 * assigns declared provenance; the declaration itself is the source, so a
 * bare conversational agreement can never be recorded through it — only an
 * explicit assertion of a state is.
 */
export async function recordLearnerDeclaration(
  repo: MasteryRepo,
  principal: Principal,
  raw: unknown,
): Promise<MasteryMutationResult> {
  const input = parseInput(masteryDeclarationInputSchema, raw);
  const result = await runMutation(
    repo,
    principal,
    "mastery.declaration",
    input,
    input.idempotencyKey,
    (tx) =>
      applyObservation(tx, principal.id, {
        skillId: input.skillId,
        provenance: "declared",
        sourceKind: "learner_declaration",
        sourceRunId: null,
        assessmentRunId: null,
        outcome: null,
        autonomy: null,
        proposedEstimate: input.estimate,
        contraryTarget: null,
        rationale: noteRationale(input.note),
        observation: { kind: "declaration", estimate: input.estimate },
        expectedRevision: input.expectedRevision,
        opKey: input.idempotencyKey ?? null,
      }),
  );
  return finalizeMutation(result);
}

/**
 * Records a demonstrated observation: an assessed learner performance
 * against a committed, learner-authored tutor question (trusted internal
 * operation, never exposed over public HTTP). Source ownership, run state
 * and learner authorship are resolved from authoritative storage, and the
 * admitted textual evidence is the question's non-empty learner text — a
 * handwritten-only turn is not qualified demonstrated evidence in this
 * increment. A materially contrary claim must carry the expectedRevision
 * it was computed against, so a stale assessment cannot overwrite a newer
 * learner correction. The stable idempotency key is mandatory
 * (P2.0-A §11.8).
 */
/** The apply body of one demonstrated-observation admission, shared by both paths. */
async function applyDemonstrated(
  tx: DbExecutor,
  ownerId: string,
  input: z.output<typeof masteryDemonstratedInputSchema>,
): Promise<Record<string, unknown>> {
  return applyObservation(tx, ownerId, {
    skillId: input.skillId,
    provenance: "demonstrated",
    sourceKind: "tutor_question",
    sourceRunId: input.source.runId,
    assessmentRunId: input.assessmentRunId ?? null,
    outcome: input.outcome,
    autonomy: input.autonomy,
    proposedEstimate: null,
    contraryTarget: input.contrary?.targetState ?? null,
    rationale: input.rationale,
    observation: {
      kind: "demonstration",
      outcome: input.outcome,
      autonomy: input.autonomy,
      contraryTarget: input.contrary?.targetState ?? null,
    },
    expectedRevision: input.expectedRevision,
    opKey: input.idempotencyKey,
  });
}

export async function recordDemonstratedObservation(
  repo: MasteryRepo,
  principal: Principal,
  raw: unknown,
): Promise<MasteryMutationResult> {
  const input = parseInput(masteryDemonstratedInputSchema, raw);
  const result = await runMutation(
    repo,
    principal,
    "mastery.demonstration",
    input,
    input.idempotencyKey,
    (tx) => applyDemonstrated(tx, principal.id, input),
  );
  return finalizeMutation(result);
}

/**
 * P2.0-D3: transaction-aware variant for publication inside the worker's
 * fenced success transaction. The input must already be parsed; its
 * `idempotencyKey` is the server-derived operation identity. The source run
 * must already have reached its successful terminal state inside this
 * transaction — for a current-run source that is exactly the fenced success
 * write that precedes publication in the same transaction.
 */
export async function recordDemonstratedObservationTx(
  tx: DbExecutor,
  principal: Principal,
  input: z.output<typeof masteryDemonstratedInputSchema>,
): Promise<Record<string, unknown>> {
  return runMutationTx(
    tx,
    principal,
    "mastery.demonstration",
    input,
    input.idempotencyKey,
    (tx2) => applyDemonstrated(tx2, principal.id, input),
  );
}

/**
 * The explicit learner correction over HTTP: identical to a declaration,
 * but `expectedRevision` is required, so a stale client action cannot
 * silently overwrite a more recent correction.
 */
export async function correctSkillMastery(
  repo: MasteryRepo,
  principal: Principal,
  skillId: string,
  raw: unknown,
): Promise<MasteryMutationResult> {
  const id = requireUuid(skillId, "Skill id");
  const input = parseInput(masteryCorrectionInputSchema, raw);
  const result = await runMutation(
    repo,
    principal,
    "mastery.correction",
    { skillId: id, ...input },
    input.idempotencyKey,
    (tx) =>
      applyObservation(tx, principal.id, {
        skillId: id,
        provenance: "declared",
        sourceKind: "learner_declaration",
        sourceRunId: null,
        assessmentRunId: null,
        outcome: null,
        autonomy: null,
        proposedEstimate: input.estimate,
        contraryTarget: null,
        rationale: noteRationale(input.note),
        observation: { kind: "declaration", estimate: input.estimate },
        expectedRevision: input.expectedRevision,
        opKey: input.idempotencyKey ?? null,
      }),
  );
  return finalizeMutation(result);
}

/**
 * Finalizes one mutation: the apply stage (and therefore the idempotency
 * log) carries the observation and the full post-transaction projection, so
 * a replay returns exactly the original recorded result and never
 * reapplies a stale transition against newer state.
 */
function finalizeMutation(
  result: Record<string, unknown> & { replayed?: boolean },
): MasteryMutationResult {
  return masteryMutationResultSchema.parse({
    mastery: result["mastery"],
    observation: result["observation"] ?? null,
    replayed: result["replayed"] === true,
  });
}

// ---------------------------------------------------------------------------
// Retrieval
// ---------------------------------------------------------------------------

/** The current mastery estimate of one owned skill (sparse unknown default). */
export async function getSkillMastery(
  repo: MasteryRepo,
  principal: Principal,
  skillId: string,
): Promise<MasteryProjection> {
  const id = requireUuid(skillId, "Skill id");
  return withPrincipal(
    repo.db,
    principal,
    async (tx) => {
      const skill = await findSkill(tx, principal.id, id);
      if (!skill) {
        throw new ApiError(404, "NOT_FOUND", "Skill not found.");
      }
      const row = await findMastery(tx, principal.id, id);
      return projectionOf(row ?? synthesizedRow(id));
    },
    { accessMode: "read only" },
  );
}

/**
 * One bounded batch mastery lookup for the future Atlas: one statement, no
 * N+1 queries; only owned, existing skills are returned.
 */
export async function getSkillMasteryBatch(
  repo: MasteryRepo,
  principal: Principal,
  skillIds: readonly string[],
): Promise<MasteryBatchResult> {
  const ids = [...new Set(skillIds.map((id) => requireUuid(id, "Skill id")))];
  if (ids.length > MAX_MASTERY_BATCH_SIZE) {
    throw new ApiError(
      400,
      "INVALID_REQUEST",
      `A batch mastery lookup names at most ${MAX_MASTERY_BATCH_SIZE} skills.`,
    );
  }
  return withPrincipal(
    repo.db,
    principal,
    async (tx) => {
      const rows = await findMasteryBatch(tx, principal.id, ids);
      return masteryBatchResultSchema.parse({
        entries: rows.map((row) => ({ mastery: projectionOf(row) })),
      });
    },
    { accessMode: "read only" },
  );
}

/**
 * One page of a skill's bounded, inspectable observation history, newest
 * first. The cursor is a server artifact over the per-skill sequence and
 * is fully validated before any SQL runs.
 */
export async function listSkillObservations(
  repo: MasteryRepo,
  principal: Principal,
  skillId: string,
  query: { after?: string | null; limit?: number },
): Promise<MasteryObservationPage> {
  const id = requireUuid(skillId, "Skill id");
  const limit = query.limit === undefined ? DEFAULT_HISTORY_LIMIT : query.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_MASTERY_PAGE_SIZE) {
    throw new ApiError(
      400,
      "INVALID_REQUEST",
      `Limit must be an integer between 1 and ${MAX_MASTERY_PAGE_SIZE}.`,
    );
  }
  const after = query.after === undefined ? null : query.after;
  let cursor = null as ReturnType<typeof decodeHistoryCursor>;
  if (after !== null && after !== "") {
    cursor = decodeHistoryCursor(after);
    if (cursor === null) {
      throw new ApiError(
        400,
        "INVALID_REQUEST",
        "Pagination cursor is invalid.",
      );
    }
  }
  return withPrincipal(
    repo.db,
    principal,
    async (tx) => {
      const skill = await findSkill(tx, principal.id, id);
      if (!skill) {
        throw new ApiError(404, "NOT_FOUND", "Skill not found.");
      }
      const page = await listObservationPage(tx, principal.id, id, {
        before: cursor,
        limit,
      });
      return masteryObservationPageSchema.parse({
        observations: page.observations,
        nextAfter: page.nextAfter,
      });
    },
    { accessMode: "read only" },
  );
}

// ---------------------------------------------------------------------------
// Deterministic reconstruction and verification
// ---------------------------------------------------------------------------

/** The replayed projection shape: what the ledger alone implies. */
export interface ReplayedMastery {
  estimate: MasteryEstimate;
  supportingObservationId: string | null;
  revision: number;
  lastDemonstratedAt: string | null;
}

/**
 * Reconstructs one skill's estimate by replaying its admitted observations
 * in canonical sequence order through the versioned policy, starting from
 * the default unknown estimate. An observation stored under an unsupported
 * policy version, or one the policy now rejects, is reported explicitly —
 * it is never silently skipped. No background projector exists; this is
 * the pure verification path used by qualification tests and audits.
 */
export function reconstructMastery(
  observations: readonly MasteryObservation[],
): ReplayedMastery {
  let estimate = defaultEstimate();
  let supporting: string | null = null;
  let revision = 0;
  let lastDemonstratedAt: string | null = null;
  for (const stored of observations) {
    if (stored.policyVersion !== MASTERY_POLICY_VERSION) {
      throw new ApiError(
        500,
        "UNSUPPORTED_POLICY_VERSION",
        `Observation ${stored.id} was recorded under policy ${stored.policyVersion}, which this server does not implement.`,
      );
    }
    const decision = evaluateObservation(estimate, policyObservationOf(stored));
    if (decision.disposition === "reject") {
      throw new ApiError(
        500,
        "PROJECTION_DRIFT",
        `Stored observation ${stored.id} is inadmissible under policy ${MASTERY_POLICY_VERSION}; the ledger is inconsistent with the policy.`,
      );
    }
    if (decision.change) {
      estimate = decision.next;
      supporting = stored.id;
    }
    revision = stored.seq;
    if (
      stored.provenance === "demonstrated" &&
      stored.outcome === "correct" &&
      stored.autonomy === "independent" &&
      (lastDemonstratedAt === null || stored.createdAt > lastDemonstratedAt)
    ) {
      lastDemonstratedAt = stored.createdAt;
    }
  }
  return {
    estimate,
    supportingObservationId: supporting,
    revision,
    lastDemonstratedAt,
  };
}

/** Maps one stored observation back to its policy shape. */
function policyObservationOf(stored: MasteryObservation): PolicyObservation {
  switch (stored.provenance) {
    case "inferred":
      return {
        kind: "inference",
        estimate: stored.proposedEstimate as Exclude<MasteryState, "unknown">,
      };
    case "declared":
      return {
        kind: "declaration",
        estimate: stored.proposedEstimate as MasteryState,
      };
    case "demonstrated":
      return {
        kind: "demonstration",
        outcome: stored.outcome!,
        autonomy: stored.autonomy!,
        contraryTarget: stored.contraryTarget,
      };
  }
}

/**
 * Verifies that the persisted projection equals the deterministic replay of
 * the observation ledger — the audit invariant of P2.0-B. The ledger and the
 * projection are read inside one REPEATABLE READ transaction, so both come
 * from a single consistent snapshot: a mastery mutation that commits
 * between the two reads can never be misreported as projection drift. The
 * isolation is scoped to this audit transaction only — the database
 * default stays READ COMMITTED, no lock is taken beyond the reads, and RLS
 * still sees the transaction-local principal. Exposed as a transport-free
 * service operation only; there is no public rebuild endpoint, and the
 * projection is updated synchronously in every admission transaction.
 */
export async function verifySkillMasteryProjection(
  repo: MasteryRepo,
  principal: Principal,
  skillId: string,
): Promise<MasteryProjectionMatch> {
  const id = requireUuid(skillId, "Skill id");
  return withPrincipal(
    repo.db,
    principal,
    async (tx) => {
      const skill = await findSkill(tx, principal.id, id);
      if (!skill) {
        throw new ApiError(404, "NOT_FOUND", "Skill not found.");
      }
      const observations = await loadObservations(tx, principal.id, id);
      const replayed = reconstructMastery(observations);
      const persisted = projectionOf(
        (await findMastery(tx, principal.id, id)) ?? synthesizedRow(id),
      );
      const reconstructed = {
        state: replayed.estimate.state,
        provenance: replayed.estimate.provenance,
        supportingObservationId: replayed.supportingObservationId,
        revision: replayed.revision,
        lastDemonstratedAt: replayed.lastDemonstratedAt,
      };
      const matches =
        persisted.state === reconstructed.state &&
        persisted.provenance === reconstructed.provenance &&
        persisted.supportingObservationId ===
          reconstructed.supportingObservationId &&
        persisted.revision === reconstructed.revision &&
        (persisted.lastDemonstratedAt ?? null) ===
          (reconstructed.lastDemonstratedAt ?? null);
      return masteryProjectionMatchSchema.parse({
        skillId: id,
        matches,
        reconstructed,
        persisted: {
          state: persisted.state,
          provenance: persisted.provenance,
          supportingObservationId: persisted.supportingObservationId,
          revision: persisted.revision,
          lastDemonstratedAt: persisted.lastDemonstratedAt,
        },
      });
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
