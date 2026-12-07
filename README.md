# LEMMA

**Personal Agentic Learning**

*Knowledge, built one insight at a time.*

LEMMA is a self-hosted, e-ink-first learning environment where AI agents help you read, think, practice and build lasting knowledge. Designed around the BOOX Go 10.3 and its pen, it brings personalized learning documents, contextual handwritten questions and evidence-based skill progression into a single persistent workspace.

> **Project status:** Pre-alpha. `P0_SOFTWARE_READY` · `P0_HARDWARE_CONDITIONAL` · `P1_0_IN_PROGRESS`. The [conditional decision](docs/adr/0001-conditional-p1-0-transition.md) authorizes platform work, not a supported-device claim or ONYX redistribution.

The current increment is the minimal server/web foundation and one bounded educational diagnostic task. The production Android reader, document generation, document library and learning engine are not implemented.

## Why LEMMA?

Learning should not mean starting a new chatbot conversation every day. LEMMA aims to remember what you know, surface what you need to revisit, and create the right material for your next learning session.

- **Read:** receive tailored lessons, papers and explanations from agents.
- **Think:** annotate a document, circle an equation or write a question in the margin.
- **Ask:** get contextual answers without leaving the reading experience.
- **Practice:** work through problems with a Socratic tutor.
- **Progress:** maintain a skill map grounded in demonstrated understanding, not just completed readings.

The long-term goal is a personal learning environment that grows with its user across scientific, technical and other domains.

## Design principles

| Principle | Implication |
| --- | --- |
| E-ink first | Stable pages, high contrast, minimal redraw and no unnecessary animation. |
| Pen first | Natural handwriting and annotation without requiring a keyboard. |
| Mastery first | Separate self-assessment from demonstrated competence. |
| Agent native | Agents use explicit tools to publish material and propose learning-state changes. |
| Self-hosted and portable | User-controlled storage, open formats, replaceable model providers. |
| Small vertical slices | Prove the real experience before adding infrastructure. |

## Architecture

```mermaid
flowchart TD
    W["Web client"] --> A["LEMMA app: HTTPS / REST"]
    B["BOOX client (later)"] --> A
    A --> D[("PostgreSQL: domain and jobs")]
    D <--> J["Worker: restricted Pi adapter"]
    J --> P["Configured model provider"]
```

PostgreSQL is the authoritative server database. SQLite remains available for future Android-local storage. The standalone Android Hardware Lab has no server dependency.

## Roadmap

| Phase | Goal | Exit condition |
| --- | --- | --- |
| P0 — Hardware qualification | Qualify the standalone Hardware Lab on BOOX Go 10.3. | Software ready; physical evidence conditional and still required for production Android. |
| P1.0 — Platform foundation | Deploy a multi-user instance and persist bounded diagnostic runs. | Demonstrate isolation, durable execution, backup/restore and approved provider execution. |
| P1.1–P1.3 — Agentic reader | Publish, read, annotate and ask about a document. | One complete real reading session, including persisted ink and contextual answer. |
| P2 — Learning core | Learner model, Socratic tutoring and mastery evidence. | A learning session resumes with accurate, persisted skill state. |
| Later | Spaced review, proactive content and external agent ecosystem. | Prioritized only after the core experience is useful. |

See [the roadmap](docs/roadmap.md) for phase gates and non-goals.

## Repository

- [Product vision](docs/product.md)
- [MVP specification and self-hosted stack](docs/mvp-spec.md)
- [Architecture and contracts](docs/architecture.md)
- [Roadmap](docs/roadmap.md)
- [P0 hardware qualification](docs/p0-hardware.md)
- [Agent development instructions](AGENTS.md)
- [Android client](apps/android/README.md)
- [Web client](apps/web/README.md)
- [Learning service](apps/server/README.md)
- [Shared contracts](packages/contracts/README.md)
- [Pedagogical skills](skills/README.md)

Use Node.js 24.23.0 and pnpm 12.26.0 (`corepack enable`), then:

```sh
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm test
```

`pnpm dev` starts the Hono API and Vite client; `pnpm dev:worker` starts the durable worker in a second terminal. Apply PostgreSQL migrations with `pnpm db:migrate` and initialize pg-boss with `pnpm db:migrate:jobs`. See the [self-hosted deployment guide](deploy/README.md) for secret files, Compose, first-admin bootstrap, HTTPS, upgrade and tested backup/restore procedures.

The Docker Compose setup uses PostgreSQL 18.6, serves the built web app from the API origin, and exposes only the app on loopback. `pnpm test:e2e` runs essential Playwright browser workflows against a running Compose stack; it uses a deterministic fake provider, not a real LLM.

For the standalone Android prototype, see the [Hardware Lab build commands](apps/android/README.md#build-and-verification) and [physical qualification protocol](docs/p0-hardware.md).
## Inspiration

- [Kainote](https://github.com/geeknarrator/kainote) — agent-delivered reading and handwritten margin questions.
- [Jane Street Socratic Tutor](https://github.com/janestreet/agent_skills/blob/main/socratic-tutor/SKILL.md) — diagnostic placement, structured tutoring and demonstrated mastery.
- [Pi](https://pi.dev/) — candidate extensible agent runtime.
- [Onyx Android SDK examples](https://github.com/onyx-intl/OnyxAndroidDemo) — candidate pen and e-ink integration.

LEMMA is an independent project. It is not affiliated with these projects or with BOOX. Licensing for LEMMA has not yet been selected.
