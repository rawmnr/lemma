/**
 * P1.3-A speech-to-text admission control. Small fixed in-memory limits (no
 * new configuration): at most a few concurrent transcriptions per owner and
 * instance-wide, plus a rolling per-owner submission rate, all acquired
 * BEFORE any audio is buffered or any provider call is dispatched. Slots are
 * released on every path (success, validation failure, timeout, abort) via
 * `release` in a `finally`. In-memory is correct here: transcription is a
 * single bounded HTTP call, not a durable job — there is no queue to
 * reconcile after a restart.
 */

export interface SttAdmissionLimits {
  /** Max concurrent transcriptions per owner. */
  maxInflightPerOwner: number;
  /** Max concurrent transcriptions instance-wide. */
  maxInflightGlobal: number;
  /** Max submissions per owner per rolling window. */
  maxSubmissionsPerWindow: number;
  windowMs: number;
}

export const DEFAULT_STT_ADMISSION_LIMITS: SttAdmissionLimits = {
  maxInflightPerOwner: 2,
  maxInflightGlobal: 8,
  maxSubmissionsPerWindow: 10,
  windowMs: 60_000,
};

export type AdmissionDecision =
  { ok: true } | { ok: false; reason: "inflight" | "rate" };

export class SttAdmission {
  private inflightGlobal = 0;
  private readonly inflightByOwner = new Map<string, number>();
  private readonly submissionsByOwner = new Map<string, number[]>();

  constructor(
    private readonly limits: SttAdmissionLimits = DEFAULT_STT_ADMISSION_LIMITS,
  ) {}

  /** Current in-flight count (test/inspection seam). */
  inflight(): number {
    return this.inflightGlobal;
  }

  tryAcquire(ownerId: string, now = Date.now()): AdmissionDecision {
    if (this.inflightGlobal >= this.limits.maxInflightGlobal) {
      return { ok: false, reason: "inflight" };
    }
    const perOwner = this.inflightByOwner.get(ownerId) ?? 0;
    if (perOwner >= this.limits.maxInflightPerOwner) {
      return { ok: false, reason: "inflight" };
    }
    const window = (this.submissionsByOwner.get(ownerId) ?? []).filter(
      (at) => now - at < this.limits.windowMs,
    );
    if (window.length >= this.limits.maxSubmissionsPerWindow) {
      this.submissionsByOwner.set(ownerId, window);
      return { ok: false, reason: "rate" };
    }
    window.push(now);
    this.submissionsByOwner.set(ownerId, window);
    this.inflightGlobal += 1;
    this.inflightByOwner.set(ownerId, perOwner + 1);
    return { ok: true };
  }

  /** Releases one in-flight slot; safe to call exactly once per acquire. */
  release(ownerId: string): void {
    this.inflightGlobal = Math.max(0, this.inflightGlobal - 1);
    const perOwner = this.inflightByOwner.get(ownerId) ?? 0;
    if (perOwner <= 1) this.inflightByOwner.delete(ownerId);
    else this.inflightByOwner.set(ownerId, perOwner - 1);
  }
}
