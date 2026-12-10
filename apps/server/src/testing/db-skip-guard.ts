/**
 * Guard against the recurring "green claim on skipped DB tests" mistake:
 * the PostgreSQL integration suites gate on TEST_DATABASE_URL with
 * describe.skipIf, so a local run without the variable used to exit 0 with
 * ~95 silently skipped tests — and reports read "tests passed".
 *
 * scripts/run-tests.mts applies this verdict after every vitest run: when
 * TEST_DATABASE_URL is unset and any test was skipped, the run fails with a
 * message naming the fix. CI sets TEST_DATABASE_URL and is unaffected.
 */

export interface GuardVerdict {
  fail: boolean;
  message: string;
}

export function guardVerdict(skipped: number, hasDbUrl: boolean): GuardVerdict {
  if (hasDbUrl || skipped === 0) return { fail: false, message: "" };
  return {
    fail: true,
    message:
      `DB-SKIP-GUARD: ${skipped} test(s) were SKIPPED because TEST_DATABASE_URL is not set (the PostgreSQL integration suites gate on it) — this run does NOT prove DB-backed behavior and must not be reported as green. ` +
      `Fix: export TEST_DATABASE_URL (format in .github/workflows/platform.yml) and rerun, or run unit tests only: pnpm --filter @lemma/server test:unit. Intentional skips must use test.todo, never it.skip.`,
  };
}
