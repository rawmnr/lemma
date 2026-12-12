# P2.0-D2-B — Native Pi read tools

## Readiness

**`P2_0_D2_B_SOFTWARE_QUALIFICATION_PENDING` — not software-ready.** The native extension and read-only integration are implemented and have focused real-PostgreSQL/native-Pi evidence. The mandatory D2-specific process-termination recovery matrix and full repository/CI gates are not yet qualified. They remain blockers; D1 tool-free crash tests and clean re-open replay tests are not substitutes.

Branch: `p2/native-read-tools`. PR and final HEAD: pending. No merge is authorized.

## Architecture

PostgreSQL remains authoritative for admission, ownership, business data, run lifecycle, and final publication. Pi Durable 1.8.0 owns model execution, native tool calling, the SQLite transcript, and durable tool checkpoints. The registered `lemma_workspace_read` extension delegates to `createAgentReadHandlers(context)`; it adds no read SQL, alternate authorization layer, retrieval planner, MCP, or custom model loop.

The extension exposes all twelve D2-A operations with strict schemas derived from their Zod input contracts, the existing operation descriptions, full structured `AgentReadResponse` JSON results, and the 32,768-byte per-result limit. Handler inputs and outputs are Zod-validated. Tool results are native Pi tool messages. The model decides whether and how to read.

| Capability                                               | Qualification evidence                                                                                                                                                                                                                                                                                                             |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Provider schema adaptation and all twelve tools          | Native Pi + SQLite + fake-provider test; real PostgreSQL Fourier fixture calls all twelve actual handlers through the native model/tool loop.                                                                                                                                                                                      |
| Zero-, single-, sequential-, and parallel-call behavior  | Pinned Pi probe covers zero-tool legacy interaction, parallel calls, subsequent sequential rounds, and invalid input; the real PG test executes twelve parallel native calls.                                                                                                                                                      |
| Persistent tutor activation and terminal-answer identity | A tool-free D1 binding-v2 turn continues in the same Pi SQLite conversation after a new D2-B binding-v3 turn enables the extension. Two consecutive D2-B tool-enabled turns follow; the second is a multimodal image follow-up. Returned answers are checked against terminal responses, not intermediate assistant/tool messages. |
| Standalone Ask and document generation                   | Both execute with the real handler set and active PG run fences. Document generation makes a native read call and returns one schema-valid draft with exactly one block.                                                                                                                                                           |
| Completed native answer/result replay                    | Real PG native run is closed and reopened from its SQLite file; the recorded submission is returned without another provider request or handler SQL. Separate Pi probe checks durable tool-result replay. This was a clean re-open, not process termination.                                                                       |
| Diagnostics and STT                                      | D1/route regressions and source boundaries keep the extension limited to personalized contextual Ask, tutor, and document runs. The full regression gate is still pending.                                                                                                                                                         |

## Admitted capability contract

New personalized admissions use binding v3, which adds the deterministic, content-free `workspaceReadSha256`. It fingerprints the capability semantics version, names, descriptions, strict input/output schemas, result compatibility, replay policy, result limit, and execution-budget policy. Binding v2 remains tool-free; pre-D1 runs remain unbound and tool-free. No run-request migration was added.

Before a new native submission, the worker verifies both the admitted instruction fingerprint and capability fingerprint, checks the routed model's tool support, and only then opens Pi Durable. A recorded submission is recovered without configuration reconciliation or capability substitution. An incompatible pending submission fails closed. The PostgreSQL migration `0016_workspace_read_budget.sql` persists content-free call identities, operation names, and result-byte counts under owner RLS/FORCE RLS.

Rollback must stop admissions and drain or cancel active v3 runs before deploying a binary that does not understand binding v3. Preserve matching PostgreSQL and Pi SQLite backups. Do not reinterpret v3 as v2 or allow an older binary to resume those conversations.

## Authorization, privacy, and budgets

The worker constructs the trusted owner principal, existing D2-A repositories, and a run-scoped control from the claimed run ID, pg-boss job ID, and attempt. The model cannot supply identity or credentials. Authorization is checked before handler execution, before accounting results, and again before a result is exposed. Each control transaction locks/checks account disablement, cancellation, deadline, run/job/attempt identity, and the admitted capability hash. The existing D2-A handlers and PostgreSQL ownership/RLS remain authoritative.

The durable aggregate limits are 16 logical calls, 128 KiB cumulative serialized results, and eight tool-response rounds (native `maxTurns` 9, allowing a bounded final response). Invalid calls and handler failures consume a logical call; parallel reservations serialize on a run-scoped PostgreSQL advisory lock. Stable Pi task identities make reservations/results restart-persistent; completed results do not consume additional logical calls. Read-only operations can execute again after an interrupted, unrecorded result and may observe newer committed data. There is no exactly-once inference or cross-operation repeatable-read guarantee.

No raw arguments/results are copied into PostgreSQL run/job metadata, the budget table, or application observability. Authorized provider requests and native SQLite tool history do contain learner data. Backups must preserve the matching PostgreSQL and SQLite/WAL stores. Future deletion, export, and retention must cover both stores. Account disablement is checked at each control transaction; no cross-transaction revocation/snapshot guarantee is claimed.

## Native and PostgreSQL qualification results

The real-PostgreSQL integration fixture seeded Mathematics and Optics, Fourier concepts/skills, inferred and demonstrated mastery/evidence, a document, and a committed tutoring conversation. A wire-capturing fake provider invoked all twelve operations through native Pi and received twelve structured successful tool results. The same fixture exercised native document generation, two consecutive tool-enabled tutoring turns with a multimodal follow-up, and standalone Ask. The test compares graph, mastery, evidence, memory, and document business-state counts before/after the read calls; no read capability changes those domains. The fixture also reopens the completed native session and verifies no second provider call or handler query.

Observed one-run measurements (one local fake-provider sample, not percentiles): native twelve-tool loop elapsed **1,747.82 ms**; serialized tool schema **13,996 bytes**; outgoing message context after the twelve results **26,528 bytes**; serialized tool results **22,853 bytes**; SQLite main database + WAL + SHM **1,450,056 bytes** while open. Provider-reported usage was **1,200 input + 70 output = 1,270 tokens** across two fake-provider rounds; no price was available. These values include local PostgreSQL and process overhead and are not real-provider latency estimates.

Pi `Harness.usage()` aggregated both fake-provider rounds in that probe. The worker currently publishes `DiagnosticOutcome` usage from the terminal assistant message (`diagnosticAnswer`), not the aggregate harness usage across tool-calling rounds. Therefore persisted per-run provider token/cost metadata can undercount tool-enabled inference. This behavior is measured/inspected, not claimed as aggregate accounting.

Real PostgreSQL runs passed: `memory.integration.test.ts` **37/37**, including budget races/limits, Fourier catalogue, D1 tool-free conversation continuation into D2-B, document generation, and backup restore; `personal-context.integration.test.ts` **32/32**, including D1 admission and actual tool-free process-kill recovery boundaries. Native schema/extension probes passed **4 tests** across three files. Lint, format, LF check, server typecheck, and workspace build passed. Local Node was 24.13.0; the repo requires `>=24.23.0`.

On local Node 24.13.0, the serialized server regression completed **483/484 tests**. The unrelated lifecycle test `advances disabled-owner reconciliation past over 25 settled runs` exceeded its default 5-second timeout by 6 ms. The local Playwright run completed **28/35**, with five failures and two later tests not run. Those local results are superseded by final CI on the repository-pinned Node 24.23.0.

## Recovery qualification boundary

| Required boundary                                          | Evidence/status                                                                                                                               |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Configuration committed, submission absent                 | D1 tool-free R1 exists. D2 capability-configuration recovery was not process-kill qualified.                                                  |
| Native submission placed                                   | D1 tool-free R2/R6 process-kill tests exist. D2 tool-enabled submission recovery was not process-kill qualified.                              |
| Tool execution interrupted before durable result           | **Not qualified for D2-B.**                                                                                                                   |
| Tool result durable, next inference interrupted            | Clean re-open/replay is tested; **actual nonterminal process termination is not qualified.**                                                  |
| Native final answer durable, PostgreSQL publication absent | D1 tool-free R3a exists. D2 tool-enabled publication recovery was not qualified.                                                              |
| PostgreSQL publication terminal                            | Existing D1/lifecycle fences are covered; the D2 tool-enabled worker publication/recovery boundary was not separately process-kill qualified. |

These are mandatory qualification gaps. In particular, the D2-specific interrupted tool-execution and recorded-result recovery semantics have not been established by killing a real worker process at those points. No terminal-redelivery or tool-free D1 test is presented as proof of those boundaries.

## Independent review

The independent standards review found a full-history Pi submission scan on every tutoring turn. The worker now looks up the submission by stable root conversation ID and admitted run ID. The comment review found duplicate reconciliation narration; both copies were removed. The D2 process-termination gaps remain open and are not represented as code fixes.

## Remaining gates and D3 handoff

Final CI passed on commit `51ab3da22460e703a7557857b6680f441a2aeb09`: 132 contract tests, 119 web tests, 484 server tests, and all 35 Playwright tests. Both Platform CI jobs passed, including the 10k graph/mastery scale tests and clean-database backup/restore. The workflow run is [Platform CI #48973811258](https://github.com/rawmnr/lemma/actions/runs/48973811258). A browser regression found that the CI fake model did not declare native tool support; `platform.spec.ts` now registers it with `tools: true`, and the rerun passed.

The earlier local Node 24.13.0 run had one server lifecycle timeout and five Playwright failures. The 10k graph/mastery scale and backup/restore tests also passed locally. Review findings are remediated. Real-provider qualification remains pending; no device validation was performed or is claimed. Provider usage metadata currently has the undercount described above. Cancellation, disabled-account, stale-attempt, malicious-argument, and two-owner protections have focused/source and D1/D2-A evidence, but are not yet all exercised end-to-end through a process-killed D2 worker.

**D3 is not started and is not authorized by this increment.** Do not add mutations, mastery/evidence writes, memory enrichment, reflection, onboarding, embeddings/RAG, MCP, subagents, or orchestration as part of D2-B.
