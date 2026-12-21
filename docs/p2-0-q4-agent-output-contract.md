# P2.0-Q4-B — Learner-facing agent output contract

**Status: IMPLEMENTED — automated qualification passed; LIVE validation BLOCKED; exact-head Platform CI is tracked on the PR.**

## Scope and root cause

Issue #75 reported that the final assistant `text` block began with `Staged. Next, I'll answer…`, so the reasoning appeared in the learner-facing Agent answer. The audit confirmed that `diagnosticAnswer` already excludes dedicated `thinking` blocks; the defect was the model writing reasoning into the final text block, not an extraction bug.

The #75 fix changes instruction composition only. It does not change the renderer, schemas, provider routing, Android code, or durable-run identity/recovery logic. No regex filtering, heuristic truncation, or provider-specific text cleanup was added. The follow-up retro guardrails change CI/test tooling and documentation, not runtime behavior.

## Contract changes

- `INVARIANT_AGENT_INSTRUCTIONS` now states that final assistant text is displayed directly to the learner and must contain only the answer. It prohibits internal planning, staging commentary, self-instructions, meta-commentary, apartés, and internal reasoning traces. Internal reasoning belongs in dedicated thinking blocks when the provider supports them.
- Legitimate pedagogical explanations, mathematical derivations, worked examples, and Socratic questioning remain permitted. The margin-tutor skill permits at most one Socratic question when it serves understanding instead of imposing an unconditional follow-up-question ban.
- Learner-facing text skills now name the AnswerRenderer-supported subset from PR #77: paragraphs, ATX headings, flat ordered/unordered lists, inline and fenced code, bold/italic, inline math (`$...$`), and display math (`$$...$$` or `\[...\]`). HTML, scripts, images, links, diagram syntax including Mermaid, and markup outside that subset are prohibited.
- The same reasoning-separation rule is present in learning-companion, margin-tutor, conversational-onboarding, and workspace-reflection skills. Document-author retains its schema-defined JSON contract and now also prohibits reasoning/meta-commentary and diagram syntax; its JSON fields remain the only place for pedagogical content.
- `instructionContractSha256` continues to cover the composition version, exact invariant text, and exact task-skill text. Composition and admitted-run identity are unchanged.

## Compatibility consequences

Changing the invariant and skill text changes the instruction fingerprint for personalized `contextual_ask` (including onboarding and learning intents), `document_generation`, and `reflection` bindings. Existing bindings without a durably completed native submission are not silently rebound: pre-first-submission validation fails closed with `INSTRUCTION_CONTRACT_MISMATCH` before a provider call or new native submission. Bindings with a durably completed native submission remain exempt from revalidation and recover by request id with their admitted context and answer. Legacy pre-D1 runs without a `personalContext` property continue to use their bare task skill, whose text now carries the corresponding rule. No binding version or schema migration was introduced. See ADR 0007.

## Automated evidence

The #75 reproduction used a synthetic assistant message with a separate thinking block and one final text block beginning `Staged. Next, I'll answer…`. It confirmed that the thinking block is excluded while the final text block remains learner-facing; this is an extraction-boundary reproduction, not a claim of live model compliance.

An initial combined dot-reporter integration invocation was stopped because it did not produce actionable failure details. It is not counted as evidence. The completed per-file runs below are the qualification evidence; PostgreSQL was an isolated disposable test container with real Pi Durable 1.8.0 and the production worker handlers, and the provider was a deterministic fake HTTP endpoint.

| Check | Result |
| --- | --- |
| `pnpm --filter @lemma/server test:unit` | 23 files, 240 tests passed |
| Pi, Pi context probes, and instruction-contract tests | 3 files, 35 tests passed |
| `src/ask/tutor.integration.test.ts` | 19 tests passed |
| `src/onboarding/onboarding.integration.test.ts` | 28 tests passed |
| `src/memory/personal-context.integration.test.ts` | 48 tests passed, including C7/C8 fingerprint mismatch and recorded-submission recovery |
| `src/reflection/reflection.integration.test.ts` | 47 tests passed; 1 existing Windows-only test skipped |
| `src/DocumentView.test.tsx` (AnswerRenderer regression) | 75 tests passed |
| Typecheck, ESLint, Prettier check, and LF-only check | Passed |

The unit tests cover the rule in the invariant and every registered task skill, the document-author JSON rule, composition, fingerprint sensitivity to invariant changes, thinking-block exclusion, the synthetic #75 reproduction, and an SSE response with a provider `reasoning` delta. Existing C7/C8 integration coverage verifies fail-closed mismatch behavior and recovery of durably completed submissions.

## Shift-left guardrails

- A `windows-toolchain` Platform CI job runs the root `pnpm typecheck` and `pnpm test:unit` scripts with the pinned Node and pnpm versions.
- `apps/server/scripts/run-tests.mts` strips pnpm's leading `--` when forwarding arguments and retains the JSON report on failed or guarded runs. The documented command `pnpm --filter @lemma/server test -- <file> --maxWorkers=1` was verified to run only the named file.
- The pre-commit hook maps staged `skills/**/SKILL.md` files to the instruction-contract suite. Contract tests enumerate the exported task-skill registries instead of maintaining a separate manual list.
- `CODING_STANDARDS.md` separates mechanical contract checks from reviewer judgement about contradictory pedagogy and tests that would enshrine known-corrupt output.

## LIVE validation and limitations

**LIVE: BLOCKED.** No authorized live provider session was available to this task, and preserved instances or their credentials were not reused. Therefore no Qwen3.8 STEM/non-STEM turns or manual browser retest were performed, and no physical-device validation was performed. Fake-provider and synthetic-message results must not be reported as live-provider or guaranteed compliance.

Prompt instructions reduce the likelihood of reasoning leakage but cannot guarantee provider behavior. A future authorized live-provider evaluation must distinguish observed compliance from the contract's intent. Exact-head Platform CI and the final SHA/merge-readiness result are recorded on the PR; this increment has not been merged.
