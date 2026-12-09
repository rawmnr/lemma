import { describe, expect, it, vi } from "vitest";
import { scheduleMeasurement, type Scheduler } from "./measureSchedule";

function fakeScheduler(frames: (() => void)[]) {
  const timers: {
    cb: () => void;
    ms: number;
    handle: number;
    cleared: boolean;
  }[] = [];
  let nextHandle = 1;
  const scheduler: Scheduler = {
    fontsReady: () => Promise.resolve(),
    requestFrame: (cb) => {
      frames.push(cb);
      return nextHandle++;
    },
    cancelFrame: () => {},
    setTimeout: (cb, ms) => {
      const t = { cb, ms, handle: nextHandle++, cleared: false };
      timers.push(t);
      return t.handle;
    },
    clearTimeout: (handle) => {
      const t = timers.find((x) => x.handle === handle);
      if (t) t.cleared = true;
    },
  };
  return { scheduler, timers };
}

describe("scheduleMeasurement", () => {
  it("measures on the next animation frame when one fires", async () => {
    const frames: (() => void)[] = [];
    const { scheduler } = fakeScheduler(frames);
    const measure = vi.fn();
    scheduleMeasurement(measure, scheduler);
    await Promise.resolve();
    expect(frames).toHaveLength(1);
    frames[0]!();
    expect(measure).toHaveBeenCalledTimes(1);
  });

  it("falls back to the timer when requestAnimationFrame never fires (e-ink WebView)", async () => {
    const frames: (() => void)[] = [];
    const { scheduler, timers } = fakeScheduler(frames);
    const measure = vi.fn();
    scheduleMeasurement(measure, scheduler, 250);
    await Promise.resolve();
    expect(frames).toHaveLength(1); // frame requested but never delivered
    expect(measure).not.toHaveBeenCalled();
    const timer = timers[0]!;
    expect(timer.ms).toBe(250);
    expect(timer.cleared).toBe(false);
    timer.cb(); // fallback timer fires
    expect(measure).toHaveBeenCalledTimes(1);
  });

  it("measures only once when both frame and timer fire", async () => {
    const frames: (() => void)[] = [];
    const { scheduler, timers } = fakeScheduler(frames);
    const measure = vi.fn();
    scheduleMeasurement(measure, scheduler);
    await Promise.resolve();
    frames[0]!();
    timers[0]!.cb();
    expect(measure).toHaveBeenCalledTimes(1);
  });

  it("does not measure after cancellation", async () => {
    const frames: (() => void)[] = [];
    const { scheduler, timers } = fakeScheduler(frames);
    const measure = vi.fn();
    const cancel = scheduleMeasurement(measure, scheduler);
    await Promise.resolve();
    cancel();
    frames[0]?.();
    timers[0]?.cb();
    expect(measure).not.toHaveBeenCalled();
  });
});
