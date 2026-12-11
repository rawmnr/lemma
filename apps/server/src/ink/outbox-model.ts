/**
 * Formal model of the durable ink-sync outbox state machine, used to replay
 * the past lost-ACK stranding bug (commit 9c60075, PR #16 review: "Coordinator
 * returns in-flight ops with missing/malformed acks to pending instead of
 * stranding them" — before the fix, an in-flight op whose ACK was lost stayed
 * stranded forever after a restart and was never replayed).
 *
 * The model is deliberately tiny and exhaustive: `explore` BFS-enumerates
 * every event interleaving up to a depth bound and reports invariant
 * violations. `buggySemantics` reproduces the pre-fix behavior so the test
 * can prove the checker actually catches the historical bug; `fixedSemantics`
 * is the shipped behavior the invariant is checked against.
 */

export type OpState = "pending" | "inflight" | "acked" | "rejected";

export interface ModelState {
  ops: Record<string, OpState>;
  /** Single-flight per account: only one op may be in flight per drain. */
  inflight: string | null;
}

export type ModelEvent =
  | { kind: "send"; op: string }
  | { kind: "ack"; op: string; outcome: "applied" | "rejected" }
  | { kind: "ackLost"; op: string }
  | { kind: "crash" };

export interface Semantics {
  /** Where an op goes when its ACK was lost (missing/malformed ack). */
  ackLost: (s: ModelState, op: string) => ModelState;
  /** What a crash/restart does to in-flight ops. */
  crash: (s: ModelState) => ModelState;
  send: (s: ModelState, op: string) => ModelState;
  ack: (
    s: ModelState,
    op: string,
    outcome: "applied" | "rejected",
  ) => ModelState;
}

function withOp(
  s: ModelState,
  op: string,
  state: OpState,
  inflight: string | null,
): ModelState {
  return { ops: { ...s.ops, [op]: state }, inflight };
}

const baseSend = (s: ModelState, op: string): ModelState => {
  if (s.ops[op] === "acked" || s.ops[op] === "rejected") return s;
  if (s.inflight !== null) return s; // single-flight: one drain at a time
  return withOp(s, op, "inflight", op);
};

const baseAck = (
  s: ModelState,
  op: string,
  outcome: "applied" | "rejected",
): ModelState => {
  if (s.ops[op] !== "inflight" || s.inflight !== op) return s;
  return withOp(s, op, outcome === "applied" ? "acked" : "rejected", null);
};

/**
 * Pre-fix semantics (the past bug): a lost/malformed ACK leaves the op in
 * flight, and a crash strands it there — it is never re-emitted.
 */
export const buggySemantics: Semantics = {
  send: baseSend,
  ack: baseAck,
  ackLost: (s, op) => withOp(s, op, "inflight", op), // stranded in flight
  crash: (s) => s, // in-flight op stays in flight forever
};

/**
 * Shipped semantics: a lost/malformed ACK returns the op to pending, and a
 * crash/restart maps in-flight ops back to pending so they are replayed
 * verbatim before any new send.
 */
export const fixedSemantics: Semantics = {
  send: baseSend,
  ack: baseAck,
  ackLost: (s, op) => (s.inflight === op ? withOp(s, op, "pending", null) : s),
  crash: (s) => {
    const ops = { ...s.ops };
    for (const [op, state] of Object.entries(ops)) {
      if (state === "inflight") ops[op] = "pending";
    }
    return { ops, inflight: null };
  },
};

export function applyEvent(
  sem: Semantics,
  s: ModelState,
  ev: ModelEvent,
): ModelState {
  switch (ev.kind) {
    case "send":
      return sem.send(s, ev.op);
    case "ack":
      return sem.ack(s, ev.op, ev.outcome);
    case "ackLost":
      return sem.ackLost(s, ev.op);
    case "crash":
      return sem.crash(s);
  }
}

/** Invariant: no op may be in flight across a crash — it must be re-emitted. */
export function strandedInflight(s: ModelState): string[] {
  return Object.entries(s.ops)
    .filter(([, st]) => st === "inflight")
    .map(([op]) => op);
}

export interface Violation {
  trace: ModelEvent[];
  state: ModelState;
  stranded: string[];
}

const OPS = ["op-1", "op-2"];

function eventsFor(s: ModelState): ModelEvent[] {
  const evs: ModelEvent[] = [{ kind: "crash" }];
  for (const op of OPS) {
    evs.push({ kind: "send", op });
    if (s.ops[op] === "inflight") {
      evs.push({ kind: "ack", op, outcome: "applied" });
      evs.push({ kind: "ack", op, outcome: "rejected" });
      evs.push({ kind: "ackLost", op });
    }
  }
  return evs;
}

function key(s: ModelState): string {
  return JSON.stringify([s.ops, s.inflight]);
}

/**
 * Exhaustively explores event interleavings up to `maxDepth` and returns every
 * reachable state in which an op is stranded in flight (the past bug's
 * signature) — including the trace that reaches it.
 */
export function explore(sem: Semantics, maxDepth = 6): Violation[] {
  const seen = new Set<string>();
  const violations: Violation[] = [];
  const queue: { state: ModelState; trace: ModelEvent[] }[] = [
    {
      state: { ops: { "op-1": "pending", "op-2": "pending" }, inflight: null },
      trace: [],
    },
  ];
  while (queue.length > 0) {
    const { state, trace } = queue.shift()!;
    const k = key(state);
    if (seen.has(k)) continue;
    seen.add(k);
    if (trace.length >= maxDepth) continue;
    for (const ev of eventsFor(state)) {
      const next = applyEvent(sem, state, ev);
      const nextTrace = [...trace, ev];
      // The past bug's signature: a crash/restart that leaves an op in
      // flight — it is never re-emitted, never acked.
      if (ev.kind === "crash") {
        const stranded = strandedInflight(next);
        if (stranded.length > 0)
          violations.push({ trace: nextTrace, state: next, stranded });
      }
      queue.push({ state: next, trace: nextTrace });
    }
  }
  return violations;
}
