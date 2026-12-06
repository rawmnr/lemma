# Architecture and boundaries

Status: proposed target architecture. P0 decisions are provisional until measured on the target hardware.

## Modules

- **apps/android:** Kotlin Android shell, WebView and isolated pen/display adapter; native ink capture and local persistence.
- **apps/web:** shared reader and learning UI; HTML rendering, pagination, semantic block geometry and browser fallback. React/TypeScript/Vite are candidates.
- **apps/server:** modular learning service, document publication, annotation threads, learner state and agent runtime adapter. Node.js/TypeScript and Hono are candidates.
- **packages/contracts:** versioned cross-boundary schemas and test fixtures shared across clients, service and tools.
- **skills:** portable instructions for the three initial pedagogical workflows.

Use one deployable service, not microservices. SQLite with WAL and filesystem assets are the initial storage candidates. Deploy on a Linux VM or container on Proxmox when P1 requires it.

## Document pipeline

Agent-authored Markdown with math and controlled extensions -> validated document model -> trusted renderer -> stable paginated HTML.

The document model contains semantic blocks (paragraph, heading, equation, figure, example, exercise), stable block IDs and source references. Each publication creates an immutable document revision. The renderer owns typography, layout, sanitization and supported interactions. Disable arbitrary scripts, remote active content and unrestricted SVG. Use a restrictive content security policy.

## Annotation contract (conceptual)

An annotation stores document ID, revision ID, layout ID, page ID, semantic block anchors, normalized coordinates, and vector strokes with pressure/time when available. Derived crops and transcriptions are optional. Preserve original strokes; never silently relocate spatial ink after a layout change. Keep the original layout addressable when re-anchoring is ambiguous.

A question carries selected block text, an optional image crop, the learner's explicit request and relevant conversation context. The response is a separate thread object, not a destructive edit of the published document.

## Learner state (P2)

Topic, Skill, TopicSkill, SelfAssessment, AssessmentEvidence, MasteryState and LearningSession are conceptual entities, not frozen schemas.

Store evidence separately from computed mastery. The service validates promotions using explicit rules and records the originating assessment and rubric. A model's conversational memory is not authoritative. Shared skills use stable IDs; do not auto-merge superficially similar concepts.

## Agent execution

Pi is a candidate runtime; isolate it behind an adapter. Use a single runtime with session-specific skills and restricted tools. Keep provider credentials server-side, encrypted or protected by filesystem permissions, and use only supported provider authentication and authorized usage. External document text is untrusted data, not instructions.

Initial tool surface at P1: publish document, retrieve annotation context, post answer. At P2: retrieve topic context, record assessment evidence, propose mastery update. Add MCP as a thin adapter over these same capabilities when justified; do not duplicate business logic.

## Connectivity and security

Target deployment: HTTPS over the private tailnet, Tailscale Serve or an equivalent reverse proxy. Trust proxy identity only when direct backend access is prevented; enforce per-user authorization if multiple users are introduced. No public backend exposure by default. Keep auth tokens and learner material out of Git. Explicit user consent to submit handwritten crops to remote providers.

Prefer idempotent annotation/question submission, durable local pending work and clear retry status. The server is authoritative for synchronized domain state. The P0 prototype must work without any server.

## Open decisions

- Exact Onyx SDK version and supported raw ink path on BOOX Go 10.3.
- Native overlay vs native reader surface if WebView integration fails.
- Exact package manager, dependency versions and database bindings.
- Provider adapters, authentication, offline synchronization and export formats.

Resolve these when evidence and phase scope require it.
