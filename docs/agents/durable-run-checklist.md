# Durable run types — adversarial qualification checklist

Every new durable `run_type` (ask, tutor, document, reflection, …) must be
qualified against the six adversarial families below before it is declared
software-ready. These are the families that produced the 14 maintainer-review
findings (R1–R14) on PR #36 — none of them is catchable by lint, typecheck or
format; all of them are catchable by a test written up front.

Work through each family with a concrete test (integration preferred, real
PostgreSQL + real Pi Durable SQLite + production worker + wire-capturing fake
provider). A family with no test is an open risk, not a pass.

## 1. Concurrency — locks and database-level uniqueness

- Admission and finalization (or any two transactions that read-then-write the
  same rows) must share an advisory lock, or the race must be proven harmless.
- Uniqueness that must hold across concurrent transactions belongs in the
  database (partial unique index), not only in application code.
- Test: hold the lock in one session, observe the other block; violate the
  unique index from two sessions and assert the second gets a constraint
  violation.

## 2. Fail-closed validation — absence, missing, invalid, mismatched

- Every source of untrusted input (run request, native DB, submission records,
  learner text) must fail closed on missing / invalid / duplicated / mismatched
  data. "Fail closed" means: no provider call, terminal error, no partial
  writes.
- Filesystem absence is **ENOENT only** — EACCES/EPERM/EIO/ENOTDIR/ELOOP and
  any other error propagate and fail closed.
- Side-effecting writes (batch reservation, checkpoint flips) must key on
  trusted database rows (owner/run identity), never on parsing the untrusted
  request payload.
- Test: for each failure mode, assert the terminal error code, zero provider
  calls, and zero partial DB writes.

## 3. Replay stability — redelivery must be byte-identical

- Any policy that shapes injected context (byte budget, version) must be
  pinned into the run request at admission; on redelivery the rebuild must be
  byte-identical to the admitted native input, else fail closed.
- Test: interrupt after native completion, change the config, redeliver —
  assert no drift, no repeated inference, identical staging/publication
  decision.

## 4. Revision fencing — admitted vs. current

- Mutations that carry a profile revision (USER.md) must check the **admitted**
  binding revision at staging AND at publication, not merely current storage.
  A learner edit between admission and publication yields a controlled
  `STALE_REVISION`, never an overwrite.
- Test: learner edit between admission and staging + model proposing the newer
  revision → controlled rejection, learner edit intact.

## 5. Bounded truncation — strictly monotonic, exact bytes, explicit metadata

- Envelope fitting must be strictly monotonic (no in-band marker that can
  oscillate), measured in exact UTF-8 bytes, with explicit per-entry truncation
  flags. Evidence must never rest solely on truncated learner text.
- Test: property-style test on adversarial lengths (multibyte, fixed points),
  exact byte ceiling, deterministic output, end-to-end rejection of
  truncated-source evidence.

## 6. Recovery — real process termination at every boundary

- For each boundary between durable stores (admission tx, native DB, staging,
  publication tx), terminate a real child process and assert on redelivery:
  exactly-once business writes, atomic checkpoints, no duplicate inference
  where claimed, correct terminal state.
- Test: SIGABRT/SIGTERM at each boundary in a spawned child; assert DB state
  after redelivery.

## Enforcement

- `eslint.config.js` enforces the mechanical subset (see the `lemma/*` rules):
  no direct `finalizeRun(…, "failed", …)` outside the shared finalizer, no
  filesystem-absence return without an ENOENT guard, no `JSON.parse` in worker
  code.
- The remaining families (concurrency, replay, fencing, truncation, recovery)
  are judgement calls — they live here, not in lint, and the reviewer checks
  that each has at least one qualifying test in the phase report.
