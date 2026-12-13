import { sql } from "drizzle-orm";
import {
  masteryObservationSchema,
  MAX_MASTERY_CURSOR_LENGTH,
  type MasteryObservation,
  type MasteryProvenance,
  type MasterySourceKind,
  type MasteryState,
} from "@lemma/contracts";
import type { AppDb } from "../db/pool.js";
import type { DbExecutor } from "../db/principal.js";

/**
 * Persistence and queries for the evidence and mastery engine. Every
 * function runs inside a caller-provided transaction (`withPrincipal`) and
 * is owner-scoped by construction; the migration's FORCE RLS re-checks
 * ownership at the row level.
 *
 * Invariants live in the reviewed migration 0014: the append-only ledger
 * (no runtime UPDATE or DELETE), the sparse projection keyed by
 * (owner_id, skill_id), the composite ownership foreign keys, the
 * source-level deduplication index and the provenance/source coupling
 * CHECKs. This module only reads and writes through them; all policy
 * decisions live in policy.ts and all admission rules in the service.
 */

export interface MasteryRepo {
  db: AppDb;
}

export type ObservationRow = Record<string, unknown>;

function toIso(value: unknown): string {
  return (
    value instanceof Date ? value : new Date(String(value))
  ).toISOString();
}

/** Columns of one observation row, in the ledger's storage order. */
const OBSERVATION_COLUMNS = sql`
  id, skill_id, seq, provenance, source_kind, source_run_id, assessment_run_id,
  outcome, autonomy, proposed_estimate, contrary_target, rationale,
  policy_version, from_state, from_provenance, to_state, to_provenance,
  reason, created_at
`;

export function mapObservation(row: ObservationRow): MasteryObservation {
  return masteryObservationSchema.parse({
    id: String(row["id"]),
    skillId: String(row["skill_id"]),
    seq: Number(row["seq"]),
    provenance: String(row["provenance"]),
    source: {
      kind: String(row["source_kind"]),
      runId:
        row["source_run_id"] === null ? null : String(row["source_run_id"]),
      assessmentRunId:
        row["assessment_run_id"] === null
          ? null
          : String(row["assessment_run_id"]),
    },
    outcome: row["outcome"] === null ? null : String(row["outcome"]),
    autonomy: row["autonomy"] === null ? null : String(row["autonomy"]),
    proposedEstimate:
      row["proposed_estimate"] === null
        ? null
        : String(row["proposed_estimate"]),
    contraryTarget:
      row["contrary_target"] === null ? null : String(row["contrary_target"]),
    rationale: row["rationale"] === null ? null : String(row["rationale"]),
    policyVersion: String(row["policy_version"]),
    fromState: String(row["from_state"]),
    fromProvenance:
      row["from_provenance"] === null ? null : String(row["from_provenance"]),
    toState: String(row["to_state"]),
    toProvenance:
      row["to_provenance"] === null ? null : String(row["to_provenance"]),
    reason: String(row["reason"]),
    createdAt: toIso(row["created_at"]),
  });
}

/** A projection row, with the derived last-demonstration date. */
export interface MasteryRow {
  skillId: string;
  state: MasteryState;
  provenance: MasteryProvenance | null;
  supportingObservationId: string | null;
  revision: number;
  lastDemonstratedAt: string | null;
  updatedAt: string | null;
}

export function mapMastery(row: ObservationRow): MasteryRow {
  // The projection query LEFT JOINs the sparse mastery row: a skill with
  // no observations has every m.* column NULL and is the logical unknown
  // default (revision 0, no provenance, no supporting observation).
  if (row["state"] === null || row["state"] === undefined) {
    return {
      skillId: String(row["id"]),
      state: "unknown",
      provenance: null,
      supportingObservationId: null,
      revision: 0,
      lastDemonstratedAt: null,
      updatedAt: null,
    };
  }
  return {
    skillId: String(row["id"]),
    state: String(row["state"]) as MasteryState,
    provenance:
      row["provenance"] === null
        ? null
        : (String(row["provenance"]) as MasteryProvenance),
    supportingObservationId:
      row["supporting_observation_id"] === null
        ? null
        : String(row["supporting_observation_id"]),
    revision: Number(row["revision"]),
    lastDemonstratedAt:
      row["last_demonstrated_at"] === null ||
      row["last_demonstrated_at"] === undefined
        ? null
        : toIso(row["last_demonstrated_at"]),
    updatedAt:
      row["updated_at"] === null || row["updated_at"] === undefined
        ? null
        : toIso(row["updated_at"]),
  };
}

/**
 * One skill's projection with its ledger-derived last demonstration date.
 * The LEFT JOINs keep it one statement: the skill row, the sparse mastery
 * row and the latest correct, independent, demonstrated observation.
 */
const PROJECTION_QUERY = sql`
  SELECT s.id, m.state, m.provenance, m.supporting_observation_id,
         m.revision, m.updated_at,
         (SELECT MAX(o.created_at) FROM app.skill_observations o
          WHERE o.owner_id = s.owner_id AND o.skill_id = s.id
            AND o.provenance = 'demonstrated'
            AND o.outcome = 'correct'
            AND o.autonomy = 'independent') AS last_demonstrated_at
  FROM app.graph_skills s
  LEFT JOIN app.skill_mastery m
    ON (m.skill_id, m.owner_id) = (s.id, s.owner_id)
`;

export async function findMastery(
  tx: DbExecutor,
  ownerId: string,
  skillId: string,
): Promise<MasteryRow | null> {
  const result = await tx.execute(sql`
    SELECT * FROM (
      ${PROJECTION_QUERY}
      WHERE s.owner_id = ${ownerId} AND s.id = ${skillId}
    ) q
  `);
  return result.rows[0] === undefined ? null : mapMastery(result.rows[0]!);
}

export async function findMasteryBatch(
  tx: DbExecutor,
  ownerId: string,
  skillIds: readonly string[],
): Promise<MasteryRow[]> {
  if (skillIds.length === 0) return [];
  const result = await tx.execute(sql`
    SELECT * FROM (
      ${PROJECTION_QUERY}
      WHERE s.owner_id = ${ownerId} AND s.id = ANY(${sql.param([...skillIds])}::uuid[])
    ) q
  `);
  return result.rows.map(mapMastery);
}

/** The next per-skill observation sequence, assigned inside the owner's
 *  mutation advisory lock (every mastery writer serializes on it). */
export async function nextObservationSeq(
  tx: DbExecutor,
  ownerId: string,
  skillId: string,
): Promise<number> {
  const result = await tx.execute(sql`
    SELECT COALESCE(MAX(seq), 0) + 1 AS next
    FROM app.skill_observations
    WHERE owner_id = ${ownerId} AND skill_id = ${skillId}
  `);
  return Number(result.rows[0]!["next"]);
}

export interface InsertObservationInput {
  ownerId: string;
  skillId: string;
  seq: number;
  opKey: string | null;
  provenance: MasteryProvenance;
  sourceKind: MasterySourceKind;
  sourceRunId: string | null;
  assessmentRunId: string | null;
  outcome: string | null;
  autonomy: string | null;
  proposedEstimate: string | null;
  contraryTarget: string | null;
  rationale: string | null;
  policyVersion: string;
  fromState: MasteryState;
  fromProvenance: MasteryProvenance | null;
  toState: MasteryState;
  toProvenance: MasteryProvenance | null;
  reason: string;
}

export async function insertObservation(
  tx: DbExecutor,
  input: InsertObservationInput,
): Promise<MasteryObservation> {
  const result = await tx.execute(sql`
    INSERT INTO app.skill_observations
      (owner_id, skill_id, seq, op_key, provenance, source_kind, source_run_id,
       assessment_run_id, outcome, autonomy, proposed_estimate, contrary_target,
       rationale, policy_version, from_state, from_provenance, to_state,
       to_provenance, reason)
    VALUES (${input.ownerId}, ${input.skillId}, ${input.seq}, ${input.opKey},
            ${input.provenance}, ${input.sourceKind}, ${input.sourceRunId},
            ${input.assessmentRunId}, ${input.outcome}, ${input.autonomy},
            ${input.proposedEstimate}, ${input.contraryTarget},
            ${input.rationale}, ${input.policyVersion}, ${input.fromState},
            ${input.fromProvenance}, ${input.toState}, ${input.toProvenance},
            ${input.reason})
    RETURNING ${OBSERVATION_COLUMNS}
  `);
  return mapObservation(result.rows[0]!);
}

export interface UpsertMasteryInput {
  ownerId: string;
  skillId: string;
  state: MasteryState;
  provenance: MasteryProvenance | null;
  supportingObservationId: string | null;
  revision: number;
}

/**
 * Writes the projection synchronously inside the admission transaction:
 * the revision always advances to the admitted observation's sequence,
 * while the estimate fields change only when the policy changed the
 * estimate (the supporting observation then names this observation).
 */
export async function upsertMastery(
  tx: DbExecutor,
  input: UpsertMasteryInput,
): Promise<string> {
  const result = await tx.execute(sql`
    INSERT INTO app.skill_mastery
      (owner_id, skill_id, state, provenance, supporting_observation_id, revision)
    VALUES (${input.ownerId}, ${input.skillId}, ${input.state},
            ${input.provenance}, ${input.supportingObservationId}, ${input.revision})
    ON CONFLICT (owner_id, skill_id) DO UPDATE SET
      state = EXCLUDED.state,
      provenance = EXCLUDED.provenance,
      supporting_observation_id = EXCLUDED.supporting_observation_id,
      revision = EXCLUDED.revision,
      updated_at = now()
    RETURNING updated_at
  `);
  return toIso(result.rows[0]!["updated_at"]);
}

// ---------------------------------------------------------------------------
// Observation history (newest first, keyset pagination over the sequence)
// ---------------------------------------------------------------------------

export interface HistoryCursor {
  seq: number;
}

export function encodeHistoryCursor(cursor: HistoryCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

/**
 * Decodes one incoming history cursor before any SQL runs: bounded size,
 * decodable shape, positive sequence within int4 range. Any deviation
 * returns null so the caller rejects with a controlled 400.
 */
export function decodeHistoryCursor(after: string): HistoryCursor | null {
  if (after.length === 0 || after.length > MAX_MASTERY_CURSOR_LENGTH) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(after, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const value = parsed as Record<string, unknown>;
  if (typeof value["seq"] !== "number" || !Number.isInteger(value["seq"])) {
    return null;
  }
  if (value["seq"] < 1 || value["seq"] > 2_147_483_647) return null;
  return { seq: value["seq"] };
}

export async function listObservationPage(
  tx: DbExecutor,
  ownerId: string,
  skillId: string,
  query: { before: HistoryCursor | null; limit: number },
): Promise<{ observations: MasteryObservation[]; nextAfter: string | null }> {
  const beforeSeq = query.before === null ? null : query.before.seq;
  const result = await tx.execute(sql`
    SELECT ${OBSERVATION_COLUMNS} FROM app.skill_observations
    WHERE owner_id = ${ownerId} AND skill_id = ${skillId}
      AND (${beforeSeq}::int IS NULL OR seq < ${beforeSeq}::int)
    ORDER BY seq DESC
    LIMIT ${query.limit + 1}
  `);
  const rows = result.rows;
  const page = rows.slice(0, query.limit);
  const nextAfter =
    rows.length > query.limit && page.length > 0
      ? encodeHistoryCursor({ seq: Number(page[page.length - 1]!["seq"]) })
      : null;
  return { observations: page.map(mapObservation), nextAfter };
}

/** Every admitted observation of one skill, in canonical sequence order. */
export async function loadObservations(
  tx: DbExecutor,
  ownerId: string,
  skillId: string,
): Promise<MasteryObservation[]> {
  const result = await tx.execute(sql`
    SELECT ${OBSERVATION_COLUMNS} FROM app.skill_observations
    WHERE owner_id = ${ownerId} AND skill_id = ${skillId}
    ORDER BY seq ASC
  `);
  return result.rows.map(mapObservation);
}

// ---------------------------------------------------------------------------
// Source resolution (authoritative storage only; never client labels)
// ---------------------------------------------------------------------------

/** The status of one owned agent run, or null when it does not exist. */
export async function findRunStatus(
  tx: DbExecutor,
  ownerId: string,
  runId: string,
): Promise<string | null> {
  const result = await tx.execute(sql`
    SELECT status FROM app.agent_runs
    WHERE owner_id = ${ownerId} AND id = ${runId}
    LIMIT 1
  `);
  const row = result.rows[0];
  return row === undefined ? null : String(row["status"]);
}

/**
 * The committed learner-authored question of one tutor turn, resolved from
 * authoritative storage by the run's (id, owner) identity and the
 * deterministic role rule (one 'question' message per run, guaranteed by
 * the tutor_messages partial unique index). An agent-authored answer can
 * never resolve here.
 */
export async function findTutorQuestion(
  tx: DbExecutor,
  ownerId: string,
  runId: string,
): Promise<{ messageId: string; text: string } | null> {
  const result = await tx.execute(sql`
    SELECT id, text FROM app.tutor_messages
    WHERE owner_id = ${ownerId} AND run_id = ${runId} AND role = 'question'
    LIMIT 1
  `);
  const row = result.rows[0];
  if (row !== undefined) {
    return { messageId: String(row["id"]), text: String(row["text"]) };
  }
  // P2.0-D4: a standalone contextual Ask commits the same learner-authored
  // question text in app.ask_interactions (same Ask pipeline, same
  // succeeded-run gate). It is an equally admissible committed textual
  // learner source; the run id identifies it uniquely.
  const ask = await tx.execute(sql`
    SELECT run_id, question FROM app.ask_interactions
    WHERE owner_id = ${ownerId} AND run_id = ${runId}
    LIMIT 1
  `);
  const askRow = ask.rows[0];
  return askRow === undefined
    ? null
    : { messageId: String(askRow["run_id"]), text: String(askRow["question"]) };
}

/**
 * Source-level deduplication pre-check: the same committed source about the
 * same skill must not produce two observations of the same kind, whatever
 * idempotency key the caller minted. Runs inside the owner's mutation
 * advisory lock, so it is authoritative for the admitting transaction; the
 * partial unique index is the database backstop.
 */
export async function findExistingSourceObservation(
  tx: DbExecutor,
  ownerId: string,
  skillId: string,
  sourceKind: MasterySourceKind,
  sourceRunId: string,
): Promise<MasteryObservation | null> {
  const result = await tx.execute(sql`
    SELECT ${OBSERVATION_COLUMNS} FROM app.skill_observations
    WHERE owner_id = ${ownerId} AND skill_id = ${skillId}
      AND source_kind = ${sourceKind} AND source_run_id = ${sourceRunId}
    LIMIT 1
  `);
  return result.rows[0] === undefined ? null : mapObservation(result.rows[0]!);
}
