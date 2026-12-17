import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  onboardingStartResultSchema,
  onboardingStateSchema,
  tutorConversationSchema,
  type OnboardingStartResult,
  type OnboardingState,
  type OnboardingStatus,
  type TutorConversation,
} from "@lemma/contracts";
import type { AppDb } from "../db/pool.js";
import { withPrincipal, type Principal } from "../db/principal.js";
import { ApiError } from "../http/errors.js";
import { lockRunAdmissionTx } from "../runs/runs-service.js";
import {
  INCONSISTENT_EXISTS,
  pgErrorCode,
  toConversation,
} from "../ask/ask-service.js";

export interface OnboardingRepo {
  db: AppDb;
}

function toIso(value: unknown): string {
  return (
    value instanceof Date ? value : new Date(String(value))
  ).toISOString();
}

function stateOf(row: {
  status: string;
  conversation_id: unknown;
  updated_at: unknown;
}): OnboardingState {
  return onboardingStateSchema.parse({
    status: row.status,
    conversationId:
      row.conversation_id == null ? null : String(row.conversation_id),
    updatedAt: toIso(row.updated_at),
  });
}

/**
 * The current onboarding state of the owner. The sparse default is
 * `not_started` with no stored row — completion is never inferred from memory
 * content, only this explicit state (plus the resumable conversation pointer)
 * records progress.
 */
export async function getOnboardingState(
  repo: OnboardingRepo,
  principal: Principal,
): Promise<OnboardingState> {
  return withPrincipal(
    repo.db,
    principal,
    async (tx) => {
      const rows = await tx.execute(sql`
      SELECT status, conversation_id, updated_at
      FROM app.onboarding_state
      WHERE owner_id = ${principal.id}
      LIMIT 1
    `);
      const row = rows.rows[0] as
        | { status: string; conversation_id: unknown; updated_at: unknown }
        | undefined;
      if (row) return stateOf(row);
      const now = await tx.execute(sql`SELECT now() AS updated_at`);
      return onboardingStateSchema.parse({
        status: "not_started",
        conversationId: null,
        updatedAt: toIso((now.rows[0] as { updated_at: unknown }).updated_at),
      });
    },
    { accessMode: "read only" },
  );
}

/**
 * Starts (or resumes) the conversational onboarding: one global
 * conversation with intent 'onboarding', pointed at by the state row. The
 * admission advisory lock serializes concurrent starts, so a double submit
 * can never create two onboarding conversations. Starting from
 * 'completed'/'skipped' is the explicit VOLUNTARY return — returning
 * learners are never forced through onboarding, but may reopen it
 * deliberately; it begins a fresh conversation and leaves any earlier one
 * (and its history) intact.
 */
export async function startOnboarding(
  repo: OnboardingRepo,
  principal: Principal,
): Promise<OnboardingStartResult> {
  return withPrincipal(repo.db, principal, async (tx) => {
    await lockRunAdmissionTx(tx, principal.id);
    // Upsert first so the row lock serializes concurrent starts.
    await tx.execute(sql`
      INSERT INTO app.onboarding_state (owner_id, status, updated_at)
      VALUES (${principal.id}, 'active', now())
      ON CONFLICT (owner_id) DO UPDATE SET updated_at = now()
    `);
    const rows = await tx.execute(sql`
      SELECT status, conversation_id, updated_at
      FROM app.onboarding_state
      WHERE owner_id = ${principal.id}
      FOR UPDATE
    `);
    const row = rows.rows[0] as
      | { status: string; conversation_id: unknown; updated_at: unknown }
      | undefined;
    if (!row) {
      throw new ApiError(500, "INTERNAL_ERROR", "Onboarding state missing.");
    }
    // Resume: an active state pointing at a live onboarding conversation. The
    // reported state is the REAL one — a conversation whose durable session
    // could not be verified is returned as `inconsistent` (never fabricated
    // active); it stays readable for its history and admits no new turns, so
    // the deliberate recovery is `restartOnboarding` below.
    if (row.status === "active" && row.conversation_id != null) {
      const conv = await tx.execute(sql`
        SELECT id, kind, intent, document_id, revision_id, block_id,
               title, subject_kind, subject_domain_id,
               subject_concept_id, subject_skill_id,
               ${INCONSISTENT_EXISTS} AS inconsistent, created_at, updated_at
        FROM app.tutor_conversations
        WHERE id = ${String(row.conversation_id)}
          AND owner_id = ${principal.id}
          AND kind = 'global'
          AND intent = 'onboarding'
        LIMIT 1
      `);
      const convRow = conv.rows[0];
      if (convRow) {
        const conversation = toConversation(convRow);
        return onboardingStartResultSchema.parse({
          state: stateOf(row),
          conversation,
        });
      }
      // The pointer dangled (conversation removed): fall through and create a
      // fresh conversation below.
    }
    const id = randomUUID();
    const inserted = await tx.execute(sql`
      INSERT INTO app.tutor_conversations (id, owner_id, kind, intent)
      VALUES (${id}, ${principal.id}, 'global', 'onboarding')
      RETURNING id, kind, intent, document_id, revision_id, block_id,
                title, subject_kind, subject_domain_id,
                subject_concept_id, subject_skill_id,
                false AS inconsistent, created_at, updated_at
    `);
    const conversation = toConversation(inserted.rows[0]!);
    await tx.execute(sql`
      UPDATE app.onboarding_state
      SET status = 'active', conversation_id = ${id}, updated_at = now()
      WHERE owner_id = ${principal.id}
    `);
    const updated = await tx.execute(sql`
      SELECT status, conversation_id, updated_at
      FROM app.onboarding_state
      WHERE owner_id = ${principal.id}
      LIMIT 1
    `);
    return onboardingStartResultSchema.parse({
      state: stateOf(
        updated.rows[0] as {
          status: string;
          conversation_id: unknown;
          updated_at: unknown;
        },
      ),
      conversation,
    });
  });
}

/**
 * One explicit state transition. `skip` is allowed from 'not_started' and
 * 'active' (the learner can always start learning immediately);
 * `complete` requires an active onboarding. Repeating the same transition
 * is idempotent; crossing from a terminal state ('completed'/'skipped') is a
 * 409 conflict. The conversation pointer is kept for inspection.
 */
async function transitionOnboarding(
  repo: OnboardingRepo,
  principal: Principal,
  to: Extract<OnboardingStatus, "completed" | "skipped">,
): Promise<OnboardingState> {
  return withPrincipal(repo.db, principal, async (tx) => {
    await lockRunAdmissionTx(tx, principal.id);
    const rows = await tx.execute(sql`
      SELECT status, conversation_id, updated_at
      FROM app.onboarding_state
      WHERE owner_id = ${principal.id}
      FOR UPDATE
    `);
    const row = rows.rows[0] as
      | { status: string; conversation_id: unknown; updated_at: unknown }
      | undefined;
    if (!row) {
      if (to === "skipped") {
        await tx.execute(sql`
          INSERT INTO app.onboarding_state (owner_id, status, updated_at)
          VALUES (${principal.id}, 'skipped', now())
        `);
        const inserted = await tx.execute(sql`
          SELECT status, conversation_id, updated_at
          FROM app.onboarding_state
          WHERE owner_id = ${principal.id}
          LIMIT 1
        `);
        return stateOf(
          inserted.rows[0] as {
            status: string;
            conversation_id: unknown;
            updated_at: unknown;
          },
        );
      }
      throw new ApiError(
        409,
        "ONBOARDING_NOT_ACTIVE",
        "Onboarding has not been started; there is nothing to complete.",
      );
    }
    const status = row.status as OnboardingStatus;
    if (status === to) return stateOf(row);
    if (status === "completed" || status === "skipped") {
      throw new ApiError(
        409,
        "ONBOARDING_STATE_CONFLICT",
        `Onboarding is already ${status}.`,
      );
    }
    if (to === "completed" && status !== "active") {
      throw new ApiError(
        409,
        "ONBOARDING_NOT_ACTIVE",
        "Onboarding has not been started; there is nothing to complete.",
      );
    }
    await tx.execute(sql`
      UPDATE app.onboarding_state
      SET status = ${to}, updated_at = now()
      WHERE owner_id = ${principal.id}
    `);
    const updated = await tx.execute(sql`
      SELECT status, conversation_id, updated_at
      FROM app.onboarding_state
      WHERE owner_id = ${principal.id}
      LIMIT 1
    `);
    return stateOf(
      updated.rows[0] as {
        status: string;
        conversation_id: unknown;
        updated_at: unknown;
      },
    );
  });
}

/** The learner explicitly finished onboarding (from 'active' only). */
export function completeOnboarding(
  repo: OnboardingRepo,
  principal: Principal,
): Promise<OnboardingState> {
  return transitionOnboarding(repo, principal, "completed");
}

/** The learner explicitly skipped onboarding to start learning now. */
export function skipOnboarding(
  repo: OnboardingRepo,
  principal: Principal,
): Promise<OnboardingState> {
  return transitionOnboarding(repo, principal, "skipped");
}

/**
 * Deliberate recovery: starts a FRESH onboarding conversation and repoints
 * the active state at it. The previous conversation is preserved untouched
 * (its committed history stays readable; an inconsistent one keeps its real
 * state). Allowed only from 'active'; repeating it creates another fresh
 * conversation — an explicit learner action, never an implicit duplicate.
 */
export async function restartOnboarding(
  repo: OnboardingRepo,
  principal: Principal,
): Promise<OnboardingStartResult> {
  return withPrincipal(repo.db, principal, async (tx) => {
    await lockRunAdmissionTx(tx, principal.id);
    const rows = await tx.execute(sql`
      SELECT status, conversation_id, updated_at
      FROM app.onboarding_state
      WHERE owner_id = ${principal.id}
      FOR UPDATE
    `);
    const row = rows.rows[0] as
      | { status: string; conversation_id: unknown; updated_at: unknown }
      | undefined;
    if (!row || row.status !== "active") {
      throw new ApiError(
        409,
        "ONBOARDING_NOT_ACTIVE",
        "Onboarding is not active; use start to begin it.",
      );
    }
    const id = randomUUID();
    const inserted = await tx.execute(sql`
      INSERT INTO app.tutor_conversations (id, owner_id, kind, intent)
      VALUES (${id}, ${principal.id}, 'global', 'onboarding')
      RETURNING id, kind, intent, document_id, revision_id, block_id,
                title, subject_kind, subject_domain_id,
                subject_concept_id, subject_skill_id,
                false AS inconsistent, created_at, updated_at
    `);
    await tx.execute(sql`
      UPDATE app.onboarding_state
      SET conversation_id = ${id}, updated_at = now()
      WHERE owner_id = ${principal.id}
    `);
    const updated = await tx.execute(sql`
      SELECT status, conversation_id, updated_at
      FROM app.onboarding_state
      WHERE owner_id = ${principal.id}
      LIMIT 1
    `);
    return onboardingStartResultSchema.parse({
      state: stateOf(
        updated.rows[0] as {
          status: string;
          conversation_id: unknown;
          updated_at: unknown;
        },
      ),
      conversation: toConversation(inserted.rows[0]!),
    });
  });
}

/**
 * Starts a global learning conversation (no onboarding involved). P2.0-F: an
 * optional typed Atlas subject attaches the conversation to one of the
 * learner's graph entities; the composite owner FKs reject unknown or
 * foreign entity ids at the database.
 */
export async function startLearningConversation(
  repo: OnboardingRepo,
  principal: Principal,
  subject?: { kind: "domain" | "concept" | "skill"; id: string } | null,
): Promise<TutorConversation> {
  return withPrincipal(repo.db, principal, async (tx) => {
    const id = randomUUID();
    const subjectKind = subject?.kind ?? null;
    const subjectId = subject?.id ?? null;
    try {
      const inserted = await tx.execute(sql`
        INSERT INTO app.tutor_conversations
          (id, owner_id, kind, intent,
           subject_kind, subject_domain_id, subject_concept_id, subject_skill_id)
        VALUES (${id}, ${principal.id}, 'global', 'learning',
                ${subjectKind},
                ${subjectKind === "domain" ? subjectId : null},
                ${subjectKind === "concept" ? subjectId : null},
                ${subjectKind === "skill" ? subjectId : null})
        RETURNING id, kind, intent, document_id, revision_id, block_id,
                  title, subject_kind, subject_domain_id,
                  subject_concept_id, subject_skill_id,
                  false AS inconsistent, created_at, updated_at
      `);
      return tutorConversationSchema.parse(toConversation(inserted.rows[0]!));
    } catch (err) {
      if (pgErrorCode(err) === "23503") {
        throw new ApiError(
          404,
          "ENTITY_NOT_FOUND",
          "The subject entity does not exist for this owner.",
        );
      }
      if (pgErrorCode(err) === "23514") {
        throw new ApiError(
          400,
          "INVALID_SUBJECT",
          "The subject does not match the conversation kind.",
        );
      }
      throw err;
    }
  });
}
