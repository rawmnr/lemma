/**
 * Scheduling helper for post-font layout measurement.
 *
 * Measurement normally runs on the next animation frame after fonts settle,
 * but e-ink WebViews may never issue a BeginFrame (no vsync), which would
 * stall pagination forever. The frame is therefore raced against a short
 * fallback timer; whichever fires first wins and the other is cancelled.
 */
export interface Scheduler {
  fontsReady(): Promise<void>;
  requestFrame(cb: () => void): number;
  cancelFrame(handle: number): void;
  setTimeout(cb: () => void, ms: number): number;
  clearTimeout(handle: number): void;
}

export const defaultScheduler: Scheduler = {
  fontsReady: () => document.fonts.ready.then(() => undefined),
  requestFrame: (cb) => requestAnimationFrame(cb),
  cancelFrame: (handle) => cancelAnimationFrame(handle),
  setTimeout: (cb, ms) => window.setTimeout(cb, ms),
  clearTimeout: (handle) => window.clearTimeout(handle),
};

/**
 * Runs [measure] once, after fonts are ready: on the next animation frame when
 * one is issued, otherwise after [frameTimeoutMs]. Returns a cancel function.
 */
export function scheduleMeasurement(
  measure: () => void,
  scheduler: Scheduler = defaultScheduler,
  frameTimeoutMs = 250,
): () => void {
  let cancelled = false;
  let measured = false;
  let frame = 0;
  let timer = 0;
  const run = () => {
    if (cancelled || measured) return;
    measured = true;
    measure();
  };
  void scheduler.fontsReady().then(() => {
    if (cancelled) return;
    frame = scheduler.requestFrame(run);
    timer = scheduler.setTimeout(run, frameTimeoutMs);
  });
  return () => {
    cancelled = true;
    scheduler.cancelFrame(frame);
    scheduler.clearTimeout(timer);
  };
}
