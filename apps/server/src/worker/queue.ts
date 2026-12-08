/** pg-boss queue policy for diagnostic jobs (shared by publisher and worker). */
export const DIAGNOSTIC_QUEUE = "diagnostic";
export const DIAGNOSTIC_DLQ = "diagnostic-dlq";
export const DIAGNOSTIC_RETRY_LIMIT = 2;
/** pg-boss retries only after this worker heartbeat expires, not provider failures. */
export const DIAGNOSTIC_HEARTBEAT_SECONDS = 30;
export const DIAGNOSTIC_RETRY_DELAY_SECONDS = 5;

export const DIAGNOSTIC_QUEUE_POLICY = {
  retryLimit: DIAGNOSTIC_RETRY_LIMIT,
  retryBackoff: true,
  retryDelay: DIAGNOSTIC_RETRY_DELAY_SECONDS,
  deadLetter: DIAGNOSTIC_DLQ,
} as const;

/** pg-boss 12 clamps expireInSeconds to 1..1209600 (14 days). */
const EXPIRE_MIN_SECONDS = 1;
const EXPIRE_MAX_SECONDS = 1_209_600;

/**
 * Per-job send options: the queue policy plus the persisted active-job expiry
 * (pg-boss stores it as expire_seconds on the job row, so the deadline is
 * durable and the maintenance clock bounds crashed attempts even with no
 * worker up). The same bound is mirrored on the run row as deadline_at.
 */
export function diagnosticSendOptions(maxRunSeconds: number): {
  retryLimit: number;
  retryBackoff: boolean;
  retryDelay: number;
  deadLetter: string;
  expireInSeconds: number;
  heartbeatSeconds: number;
} {
  const expireInSeconds = Math.min(
    Math.max(Math.trunc(maxRunSeconds), EXPIRE_MIN_SECONDS),
    EXPIRE_MAX_SECONDS,
  );
  return {
    ...DIAGNOSTIC_QUEUE_POLICY,
    expireInSeconds,
    heartbeatSeconds: DIAGNOSTIC_HEARTBEAT_SECONDS,
  };
}
