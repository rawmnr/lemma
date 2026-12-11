/**
 * Operation fencing for async boundaries (WebView bridge envelopes, recorder
 * completions, panel fetches). This repo's most repeated bug class (PRs
 * #3/#5/#8/#10/#11/#12/#14/#15/#16): a late callback from operation A mutated
 * operation B's state because completion was checked against mutable shared
 * state instead of an operation identity.
 *
 * A Fence hands out a fresh token per operation; only the newest token is
 * live. Async completions carry their token and are dropped unless
 * `isLive(token)` holds at the moment they run, so a stale completion can never
 * touch the current operation's state.
 */
export class Fence {
  private epoch = 0;

  /** Starts a new operation and returns its token; all older tokens go stale. */
  begin(): string {
    this.epoch += 1;
    return `op-${this.epoch}`;
  }

  /** True only for the token of the most recently begun operation. */
  isLive(token: string): boolean {
    return token === `op-${this.epoch}`;
  }
}
