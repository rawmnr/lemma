// Fails if any tracked text file in the working tree contains CRLF.
// The repo is LF-only (.gitattributes `* text=auto eol=lf`, prettier
// endOfLine: "lf"). A CRLF working-tree file means local git config is
// fighting .gitattributes and `pnpm format:check` will fail on dozens of
// files at once — the recurring accident this check exists to catch.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const BINARY =
  /\.(png|jpe?g|gif|ico|webp|apk|jar|keystore|woff2?|ttf|otf|zip|db|sqlite|pdf)$/i;

const files = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" })
  .split("\0")
  .filter((f) => f.length > 0 && existsSync(f));

const offenders = [];
for (const file of files) {
  if (BINARY.test(file)) continue;
  const buf = readFileSync(file);
  if (buf.includes(0x0d)) offenders.push(file);
}

if (offenders.length > 0) {
  console.error(
    `CRLF line endings found in ${offenders.length} tracked file(s):\n` +
      offenders.map((f) => `  ${f}`).join("\n") +
      "\n\nThis repo is LF-only (.gitattributes: * text=auto eol=lf; .prettierrc.json: endOfLine lf)." +
      "\nFix your local git config, then restore the files, e.g.:" +
      "\n  git config core.autocrlf false" +
      "\n  git rm --cached -r . && git reset --hard" +
      "\nDo NOT run repo-wide prettier --write to 'fix' this; it must stay a no-op.",
  );
  process.exit(1);
}
console.log(`check-eol: ${files.length} tracked files are LF-only.`);
