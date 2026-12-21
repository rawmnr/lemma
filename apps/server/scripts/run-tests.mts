// Test runner wrapper for @lemma/server: runs vitest (human + JSON output),
// then applies the DB-skip guard — a run that silently skipped the
// PostgreSQL integration suites because TEST_DATABASE_URL is unset exits 1
// with a message naming the fix. Extra CLI args are passed through to
// vitest (used by test:unit).
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync, rmSync } from "node:fs";

import { guardVerdict } from "../src/testing/db-skip-guard.js";

const require = createRequire(import.meta.url);
const serverRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const vitestMjs = join(
  dirname(require.resolve("vitest/package.json")),
  "vitest.mjs",
);
const outFile = join(
  serverRoot,
  "node_modules",
  ".cache",
  "vitest-results.json",
);

// pnpm preserves the option separator when forwarding script arguments.
const forwardedArgs = process.argv.slice(2);
if (forwardedArgs[0] === "--") forwardedArgs.shift();

const args = [
  vitestMjs,
  "run",
  "--reporter=default",
  "--reporter=json",
  `--outputFile=${outFile}`,
  ...forwardedArgs,
];

const res = spawnSync(process.execPath, args, {
  cwd: serverRoot,
  stdio: "inherit",
  env: process.env,
});

const exitCode = res.status ?? (res.error ? 1 : 0);
let skipped = 0;
try {
  const report = JSON.parse(readFileSync(outFile, "utf8"));
  skipped =
    report.numPendingTests ??
    (report.testResults ?? []).reduce(
      (n: number, f: { assertionResults?: { status?: string }[] }) =>
        n +
        (f.assertionResults ?? []).filter((a) => a.status === "skipped").length,
      0,
    );
} catch {
  // No JSON output (vitest itself failed): its exit code already decides.
}

const verdict = guardVerdict(
  skipped,
  Boolean(process.env["TEST_DATABASE_URL"]),
);
const failed = exitCode !== 0 || verdict.fail;
if (failed) {
  if (existsSync(outFile)) {
    console.error(`\nVitest JSON report retained at ${outFile}\n`);
  }
} else {
  rmSync(outFile, { force: true });
}

if (verdict.fail) {
  console.error(`\n${verdict.message}\n`);
  process.exit(1);
}
process.exit(exitCode);
