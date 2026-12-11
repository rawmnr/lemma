import { describe, expect, it } from "vitest";

import { Fence } from "./fence";

describe("Fence", () => {
  it("only the newest operation token is live", () => {
    const fence = new Fence();
    const a = fence.begin();
    expect(fence.isLive(a)).toBe(true);
    const b = fence.begin();
    expect(fence.isLive(a)).toBe(false);
    expect(fence.isLive(b)).toBe(true);
  });

  it("replays the past stale-callback bug (PR #14: a delayed error for capture A must not clear capture B)", () => {
    // The pre-fix shape: one shared mutable capture state, and a late
    // callback mutates whatever is current — no ownership check.
    function naiveCaptureState() {
      return {
        current: null as null | { id: string; settled: boolean },
        start(id: string) {
          this.current = { id, settled: false };
        },
        // A delayed MediaRecorder error listener for an OLD capture calls this.
        failLate() {
          if (this.current) this.current.settled = true; // corrupts B
        },
      };
    }
    // The fenced shape: completions carry their operation token and are
    // dropped unless the fence still marks it live.
    function fencedCaptureState() {
      const fence = new Fence();
      return {
        current: null as null | { id: string; settled: boolean },
        start() {
          const token = fence.begin();
          this.current = { id: token, settled: false };
          return token;
        },
        failIfLive(token: string) {
          if (this.current && fence.isLive(token)) this.current.settled = true;
        },
      };
    }

    // Replay: capture A starts, is cancelled, capture B starts, then A's
    // delayed error arrives.
    const naive = naiveCaptureState();
    naive.start("A");
    naive.start("B"); // A cancelled
    naive.failLate(); // the past bug: settles B
    expect(naive.current?.settled).toBe(true); // documents the corruption

    const fenced = fencedCaptureState();
    const tokenA = fenced.start();
    const tokenB = fenced.start(); // invalidates A
    fenced.failIfLive(tokenA); // stale: must be a no-op
    expect(fenced.current?.id).toBe(tokenB);
    expect(fenced.current?.settled).toBe(false);
    fenced.failIfLive(tokenB); // current op: applies
    expect(fenced.current?.settled).toBe(true);
  });
});
