import { z } from "zod";
import { tutorConversationSchema } from "./ask.js";

const uuid = z.uuid();

/**
 * P2.0-E conversational onboarding state (version 1).
 *
 * Onboarding is an optional, interruptible conversation — never a
 * questionnaire. Its progress is tracked by ONE explicit per-owner state row
 * so a returning learner is never forced through it again and completion is
 * never inferred merely from USER.md being non-empty:
 *
 * - `not_started`: no onboarding conversation exists yet (the sparse default;
 *   no row is stored until the learner starts, skips or completes).
 * - `active`: an onboarding conversation exists and may be resumed at any
 *   time (also after a restart); `conversationId` names it.
 * - `completed`: the learner explicitly finished onboarding.
 * - `skipped`: the learner explicitly chose to start learning immediately.
 *
 * The state row is owned by the session principal only; it carries no
 * personal content — just the status, the resume pointer and timestamps.
 */
export const onboardingStatusSchema = z.enum([
  "not_started",
  "active",
  "completed",
  "skipped",
]);
export type OnboardingStatus = z.infer<typeof onboardingStatusSchema>;

export const onboardingStateSchema = z
  .strictObject({
    status: onboardingStatusSchema,
    conversationId: uuid.nullable(),
    updatedAt: z.iso.datetime(),
  })
  .strict();
export type OnboardingState = z.infer<typeof onboardingStateSchema>;

/** Response of `POST /api/onboarding/start`: the state plus its conversation. */
export const onboardingStartResultSchema = z
  .strictObject({
    state: onboardingStateSchema,
    conversation: tutorConversationSchema,
  })
  .strict();
export type OnboardingStartResult = z.infer<typeof onboardingStartResultSchema>;
