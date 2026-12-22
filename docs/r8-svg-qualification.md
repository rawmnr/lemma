# R8 — Integrated learner answer and SVG qualification

**Maintainer decision:** `GO_FOR_MERGE` for software qualification. Model factual reliability and diagram accuracy are tracked separately in [#131](https://github.com/rawmnr/lemma/issues/131). The results do not qualify physical BOOX hardware or guarantee model accuracy.

## Qualified tree and merge ledger

The R8 candidate was `22ceb8d5f3b55eaa2d66daf210b21f77b5688dcb`, created from #129 by merging #130. The product integration on `main`, [`46b8ea4512d7675e724d4d71aab8f51440bc9961`](https://github.com/rawmnr/lemma/commit/46b8ea4512d7675e724d4d71aab8f51440bc9961), contains all four exact heads as ancestors and has the **same full Git tree** (`d33fdaf5def9fe3eb651864c43a455634d89d598`). Original `main` (`a1a5052966b66b7d43ac14da03048b26f56fbebd`) was already an ancestor of the candidate, so no unrelated changes needed reconciliation. See the [integration's Platform CI](https://github.com/rawmnr/lemma/actions/runs/51163036151).

| Scope | Qualified PR head | Exact-head CI | Main merge |
| --- | --- | --- | --- |
| [#92](https://github.com/rawmnr/lemma/pull/92) — SVG rendering | `f11aa1e7a3b2ab0fa8eb3ae7cb4197906c85bfff` | [51088703205](https://github.com/rawmnr/lemma/actions/runs/51088703205), 3/3 | `939ac2e5fce10cde63289dd126f06b81994319a2` |
| [#128](https://github.com/rawmnr/lemma/pull/128) — learner answer budgets | `a706b097fde49e48439f0855a1a8de815ebee353` | [51120952426](https://github.com/rawmnr/lemma/actions/runs/51120952426), 3/3 | `eafe3d27813c8ba8500b7e23599f8dd3f34562ad` |
| [#129](https://github.com/rawmnr/lemma/pull/129) — generation integrity | `ba5406c6aec5407252f96d117ff896ca7db97f59` | [51149136875](https://github.com/rawmnr/lemma/actions/runs/51149136875), 3/3 | `28593f3952319f6f6152ef104c9c293a5dff1286` |
| [#130](https://github.com/rawmnr/lemma/pull/130) — answer rendering integrity | `d35febe4980cb718121bb2a80f4e1f9b662a6d6e` | [51152544565](https://github.com/rawmnr/lemma/actions/runs/51152544565), 3/3 | `46b8ea4512d7675e724d4d71aab8f51440bc9961` |

## Software qualification

- Pinned Node 24.23.0 and pnpm 12.26.0: frozen install, EOL, typecheck, lint and formatting passed. Unit checks passed: 258 server, 505 web and 206 contracts. The initial parallel Windows server unit run hit five test timeouts and a SQLite cleanup lock; the serial run passed all server unit cases without a code change.
- PostgreSQL 18.6: 470 tests passed on Windows, with one POSIX EACCES case skipped by design and verified separately on Linux. All 16 learner-answer integration cases passed, including the outbound token budget, lower configured limits, fail-closed truncation, metering on failed generation, and long-answer persistence and continuation. [#127](https://github.com/rawmnr/lemma/issues/127) remains independent; passing R8 is not a finding that those pre-existing failures are fixed.
- 55 targeted Playwright tests passed against an isolated integrated stack. Deterministic fixtures separately covered unsafe SVG, invalid and incomplete SVG, accessible math, and reload/copy behavior; they did not use OpenRouter.
- On the personal Docker Desktop deployment, app and worker used the qualified image and the served JS digest matched the image. PostgreSQL, existing volumes, provider config, accounts and data were preserved. A non-campaign smoke test succeeded before the baseline. This merge did not redeploy the personal instance.

## LIVE campaign

Fourteen unchanged French prompts, each submitted once via the Agent UI in a fresh conversation. No answer injection, provider mocks, resubmissions, or queue retries. The route was OpenRouter / `mistralai/mistral-5-flash` (reported revision `mistralai/mistral-5-flash-20261217`, upstream Mistral). Provider timeout: **120,000 ms**. Effective learner output budget: **16,384 tokens**, verified by deployed route resolution and deterministic provider-wire tests. The model’s configured output ceiling was 262,144; no lower limit applied.

- **14/14** runs committed complete answers, with terminal `stop` in OpenRouter, native provider metadata and Pi. No infrastructure failures, provider failures or incomplete successes in R8. The largest terminal generation used 10,085 output tokens.
- **12/12** proposed SVGs sanitized and decoded: five of five explicitly diagram-oriented prompts, five of five open explanation prompts generated diagrams spontaneously, and four of four controls produced no SVG.
- **$0.034920665 USD** measured for the 54 linked learner generations (40 tool-call generations and 14 terminal generations). Pi and OpenRouter’s generation metadata agree. The total excludes the separate smoke/follow-up and any untracked auxiliary title generations. Median submit-to-terminal observation: **30.20 s**; max **83.06 s**.

| Scenario | Decoded SVGs | Observation |
| --- | ---: | --- |
| Venturi | 1 | Correct qualitative flow; lower-pressure label crosses the pipe outline. |
| Cassegrain telescope | 1 | Correct two reflections and rear focus; primary reflection vertices are slightly off the drawn mirror. |
| Converging lens | 1 | Three correct principal rays converge at the inverted image. |
| Charging RC circuit | 1 | Correct series topology, polarities and conventional current after switch closure. |
| Pythagoras | 2 | Correct squares on the three sides and valid rearrangement proof. |
| Seasons | 1 | Correct relative axial tilt at both solstices. |
| Blood circulation | 1 | Correct pulmonary/systemic directions; solid/dashed cues survive grayscale. |
| French Revolution | 1 | Chronological overview; the Thermidor label compresses successive events. |
| Germinal | 2 | Complete answer, but prose misstates Bonnemort’s relationship; the creditor edge is ambiguous. |
| Binary search tree | 1 | Valid ordering and highlighted search path. |
| Japan’s capital | 0 | Tokyo. |
| Derivative of x² | 0 | Correct 2x with accessible math. |
| Anaphora | 0 | Correct rhetorical definition and linguistic distinction. |
| Fall of Constantinople | 0 | Correct: 29 May 1453. |

Compared with the initial campaign, the follow-up, and R6, decoded-diagram coverage rose from 4/10, 6/10 and 3/10 to **10/10**. R6 sent 4,096 learner output tokens, had two deployment failures before the provider, and persisted five `length`-terminated answers as successes. R8 saw no LIVE truncation; failure handling is qualified by the deterministic cases, not by a LIVE truncation observation. The single attempt per prompt is not a reliability estimate.

## Browser and model-quality limits

Chromium: desktop 1440×1000 and BOOX comparison 992×1225, with selected checks at 676×962. No duplicate visual KaTeX across 152 math observations; accessible MathML remained. Diagrams fit the answer and viewport. Sixteen selected desktop reload/copy cases and eight repeated at 992×1225 passed. Three historical truncated SVGs showed a placeholder without copying raw markup; persisted history was unchanged. The follow-up to the longest diagram answer remained visible after reload in the same conversation.

Rendering and semantic validity are separate gates. Bonnemort is Toussaint Maheu’s father, not La Maheude’s ([Zola, part I, chapter 1](https://fr.wikisource.org/wiki/Germinal/Partie_I/Chapitre_1)). The Cassegrain image is a useful schematic, not a precise reflection construction. These and other model-quality observations belong to #131. No physical e-ink latency, firmware or BOOX device behavior was measured. Raw personal-instance captures/transcripts are not included in the repository.

Related contracts: [ADR 0009 — SVG diagrams](adr/0009-svg-diagrams.md) and [R7-A generation integrity](r7-a-generation-integrity.md).
