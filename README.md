# LEMMA

**Personal Agentic Learning**

*Knowledge, built one insight at a time.*

LEMMA is a self-hosted, e-ink-first learning environment where AI agents help you read, think, practice and build lasting knowledge. Designed around the BOOX Go 10.3 and its pen, it brings personalized learning documents, contextual handwritten questions and evidence-based skill progression into a single persistent workspace.

> **Project status:** Pre-alpha — product specification and hardware qualification. No working application or supported-device claim yet.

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

## Target architecture

```mermaid
flowchart TD
    B["BOOX Android client<br/>WebView + pen adapter"] --> A["Learning service<br/>HTTPS / REST"]
    W["Web client"] --> A
    X["External agents<br/>MCP / API (planned)"] --> A
    A --> S["Learning state<br/>SQLite + document / ink files"]
    A --> R["Agent runtime adapter<br/>Pi (candidate)"]
    R --> P["Model providers<br/>API / supported OAuth / local"]
    R --> K["Pedagogical skills"]
```

This is the target architecture, not an implemented system. The first experiment is a small standalone Android application; the backend and runtime are not prerequisites for hardware qualification.

## Roadmap

| Phase | Goal | Exit condition |
| --- | --- | --- |
| P0 — Hardware qualification | Prove pen input, low-latency ink, page rendering and semantic anchoring on the actual BOOX Go 10.3. | Measured results and a documented client architecture decision. |
| P1 — Agentic reader | Publish, read, annotate and ask about a document. | One complete real reading session, including persisted ink and contextual answer. |
| P2 — Learning core | Topics, learner profile, diagnostic placement, Socratic tutoring and mastery evidence. | A learning session resumes with accurate, persisted skill state. |
| Later | Spaced review, proactive content, knowledge graph, external agent ecosystem. | Prioritized only after the core experience is useful. |

See [the roadmap](docs/roadmap.md) for phase gates and non-goals.

## Repository

- [Product vision](docs/product.md)
- [MVP specification, future features and proposed self-hosted stack](docs/mvp-spec.md) (post-P0 design proposal)
- [Architecture and contracts](docs/architecture.md)
- [Roadmap](docs/roadmap.md)
- [P0 hardware qualification](docs/p0-hardware.md)
- [Agent development instructions](AGENTS.md)
- [Android client](apps/android/README.md)
- [Web client](apps/web/README.md)
- [Learning service](apps/server/README.md)
- [Shared contracts](packages/contracts/README.md)
- [Pedagogical skills](skills/README.md)

## Development

The repository is being bootstrapped. Start with the [P0 hardware qualification protocol](docs/p0-hardware.md). Installation, deployment and build commands will be documented when a working prototype exists.

## Inspiration

- [Kainote](https://github.com/geeknarrator/kainote) — agent-delivered reading and handwritten margin questions.
- [Jane Street Socratic Tutor](https://github.com/janestreet/agent_skills/blob/main/socratic-tutor/SKILL.md) — diagnostic placement, structured tutoring and demonstrated mastery.
- [Pi](https://pi.dev/) — candidate extensible agent runtime.
- [Onyx Android SDK examples](https://github.com/onyx-intl/OnyxAndroidDemo) — candidate pen and e-ink integration.

LEMMA is an independent project. It is not affiliated with these projects or with BOOX. Licensing for LEMMA has not yet been selected.
