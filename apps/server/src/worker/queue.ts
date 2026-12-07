/** pg-boss queue policy for diagnostic jobs (shared by publisher and worker). */
export const DIAGNOSTIC_QUEUE = "diagnostic";
export const DIAGNOSTIC_DLQ = "diagnostic-dlq";
export const DIAGNOSTIC_RETRY_LIMIT = 2;
export const DIAGNOSTIC_RETRY_DELAY_SECONDS = 5;

export const DIAGNOSTIC_QUEUE_POLICY = {
  retryLimit: DIAGNOSTIC_RETRY_LIMIT,
  retryBackoff: true,
  retryDelay: DIAGNOSTIC_RETRY_DELAY_SECONDS,
  deadLetter: DIAGNOSTIC_DLQ,
} as const;
