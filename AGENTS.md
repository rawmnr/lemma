# LEMMA — Development instructions

## Mission

Build an e-ink-first, pen-first personal learning environment. Optimize for an excellent real learning session on the BOOX Go 10.3, not feature count.

Before changing behavior, read [roadmap](docs/roadmap.md) and the specification for the explicitly authorized increment. Read product vision or architecture when the task crosses those contracts; read prior phase reports and ADRs only for dependencies the change touches. The roadmap is the history index; phase reports hold evidence.

## Phase and scope

The authorized increment is the one explicitly named in the current maintainer task, checked against [roadmap](docs/roadmap.md). Do not infer authorization from a historical status or implement later increments. Use the relevant phase report and ADRs for detailed contracts; keep progress and qualification statuses in those source documents, not in this always-loaded file.

## Engineering rules

- Prefer root-cause fixes, small verifiable changes and explicit module boundaries.
- Keep Android/Onyx specifics behind a narrow adapter; do not assume SDK compatibility.
- Keep domain state independent of agent transcripts and model providers.
- Never let model output execute arbitrary HTML, JavaScript or shell commands.
- Preserve immutable document revisions, stable block identifiers and original ink.
- Record measurement methodology, device/firmware, failure modes and reproducible steps. Never claim device validation from an emulator or mock.
- Add tests for deterministic behavior; label mocks and distinguish automated checks from real hardware checks.
- No root, bootloader unlock, firmware replacement or unsupported device changes without explicit approval.
- Never commit credentials, provider auth files, personal documents or handwritten learner data.
- Prefer the minimum dependencies needed for the current phase; pin verified versions when introduced.
- The repo is LF-only (`.gitattributes` `eol=lf`, prettier `endOfLine: lf`, CI runs `pnpm check:eol`). Never commit CRLF and never "fix" formatting with a repo-wide `prettier --write` from a CRLF worktree; set `core.autocrlf false` and re-checkout instead.
- Update documentation when decisions change. Do not mark a phase complete until its exit gate is met.
- **Rendering constraints**: This repo uses custom parsers for markdown/math rendering. Do not add markdown parsing libraries (react-markdown, remark, etc.). When adding rendering behavior for a new surface, create a separate component — do not modify shared reader renderers. See [CODING_STANDARDS.md](CODING_STANDARDS.md).

## Working method

1. Check the task-authorized increment, repository state and relevant contracts.
2. Define a narrow observable acceptance test.
3. Implement one vertical slice; verify after the final edit.
4. Report actual commands/results, risks and the next decision.

A roadmap item alone is not authorization.

## Local toolchain

CI pins Node 24.23.0 and pnpm 12.26.0; check `package.json` and `.github/workflows/platform.yml` for current versions and scripts. In this Windows workspace, the shell tool runs Bash: use POSIX syntax there, and invoke PowerShell explicitly for PowerShell syntax. Check `node --version` and `corepack pnpm --version` before long runs. If the Windows `corepack` shim fails under Bash, use the pinned native pnpm executable for direct workspace commands (for example, build contracts and run `pnpm -r typecheck`) or invoke the pinned Node and pnpm executables from PowerShell. For DB-backed integration files, use `pnpm --filter @lemma/server test -- <file> --maxWorkers=1` so the default+JSON reporters and DB-skip guard remain active; do not use direct `vitest --reporter=dot` for recovery suites.

## Agent skills

### Issue tracker

Issues are tracked in GitHub Issues for `rawmnr/lemma`. See `docs/agents/issue-tracker.md`.

### Triage labels

Triage uses the five default Matt Pocock skill labels. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout: root `GLOSSARY.md` and `docs/adr/`. See `docs/agents/domain.md`.

### Durable run types

Every new durable `run_type` must be qualified against the six adversarial families (concurrency, fail-closed, replay, fencing, truncation, recovery) in `docs/agents/durable-run-checklist.md` before it is declared software-ready.

### Pre-commit hook

Install once per clone with `git config core.hooksPath scripts/hooks`. The hook runs EOL, prettier, eslint, and affected unit tests on staged files. Test files correspond to staged TS/TSX source files; staged `skills/**/SKILL.md` files also trigger the instruction-contract suite. Full typecheck and full test suite stay in CI.
