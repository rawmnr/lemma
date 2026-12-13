import {
  REFLECTION_DEFAULTS,
  REFLECTION_MAX_ACTIVE_PER_OWNER,
} from "@lemma/contracts";

/**
 * P2.0-D4 deterministic reflection trigger policy. All limits are ordinary
 * server-side configuration with the spec defaults; there is no LLM-based
 * trigger classification anywhere in this path.
 */
export interface ReflectionPolicyConfig {
  /** New committed interactions that trigger a reflection. */
  triggerInteractions: number;
  /** Inactivity trigger: pending committed interactions needed … */
  inactivityMinInteractions: number;
  /** … after at least this much inactivity (seconds). */
  inactivitySeconds: number;
  /** Maximum source interactions per batch. */
  maxBatchSources: number;
  /** Minimum cooldown between automatic reflections (seconds). */
  cooldownSeconds: number;
  /** Maximum automatic reflections per rolling 24 hours. */
  dailyCap: number;
  /** Maximum bytes of injected source context per reflection. */
  maxSourceContextBytes: number;
  /** Maximum explicit retries per failed batch. */
  maxRetriesPerBatch: number;
}

export const DEFAULT_REFLECTION_POLICY: ReflectionPolicyConfig = {
  triggerInteractions: REFLECTION_DEFAULTS.triggerInteractions,
  inactivityMinInteractions: REFLECTION_DEFAULTS.inactivityMinInteractions,
  inactivitySeconds: REFLECTION_DEFAULTS.inactivitySeconds,
  maxBatchSources: REFLECTION_DEFAULTS.maxBatchSources,
  cooldownSeconds: REFLECTION_DEFAULTS.cooldownSeconds,
  dailyCap: REFLECTION_DEFAULTS.dailyCap,
  maxSourceContextBytes: REFLECTION_DEFAULTS.maxSourceContextBytes,
  maxRetriesPerBatch: REFLECTION_DEFAULTS.maxRetriesPerBatch,
};

/** Maximum simultaneously active reflection runs per learner (spec-fixed). */
export const MAX_ACTIVE_REFLECTIONS_PER_OWNER = REFLECTION_MAX_ACTIVE_PER_OWNER;

/**
 * Pure trigger evaluation for one learner, given the number of pending
 * (committed, not yet processed) contextual interactions and the time of the
 * learner's last committed interaction. Deterministic: same inputs, same
 * verdict.
 *
 * - count >= triggerInteractions  → trigger (batch of up to maxBatchSources)
 * - count >= inactivityMinInteractions AND inactivity >= inactivitySeconds
 *   → trigger
 * - otherwise → no trigger
 */
export function evaluateReflectionTrigger(input: {
  pendingCount: number;
  /** Timestamp of the learner's last committed eligible interaction. */
  lastActivityAt: Date | null;
  now: Date;
  policy: ReflectionPolicyConfig;
}): boolean {
  const { pendingCount, lastActivityAt, now, policy } = input;
  if (pendingCount <= 0) return false;
  if (pendingCount >= policy.triggerInteractions) return true;
  if (pendingCount < policy.inactivityMinInteractions) return false;
  if (lastActivityAt === null) return false;
  const inactivitySeconds = (now.getTime() - lastActivityAt.getTime()) / 1_000;
  return inactivitySeconds >= policy.inactivitySeconds;
}
