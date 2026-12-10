# Architecture and boundaries

**Status:** `P0_SOFTWARE_READY` · `P0_HARDWARE_CONDITIONAL` · `P1_1_A_SOFTWARE_QUALIFIED` · `P1_1_B_IN_PROGRESS`. The [conditional P1.0 transition](adr/0001-conditional-p1-0-transition.md) remains in force. P1.1-A has software qualification; real-provider validation remains pending. P1.1-B authorizes the browser reader only. Neither phase completes global P0 or qualifies production Android.

## Modules

- **apps/android:** standalone Hardware Lab today; a future Kotlin/WebView client can use SQLite for local cache and pending operations.
- **apps/web:** React/TypeScript/Vite, local accounts, administration, diagnostic runs, and the private lesson library.
- **apps/server:** Node.js/TypeScript/Hono modular monolith, deployed as an app and separate worker from the same image.
- **packages/contracts:** browser-safe cross-boundary schemas, independent of server storage and credentials.
- **skills:** portable instructions for later pedagogical workflows.

PostgreSQL is authoritative for server state and durable jobs. Use reviewed versioned migrations, separate migration and application roles, workspace ownership and PostgreSQL RLS. Deploy with Docker Compose on a Linux VM, including Proxmox; no separate graph store, queue server or production frontend service.

## Document pipeline

P1.1-A generates a versioned semantic AST with title, summary, and validated blocks. The server assigns stable block IDs. PostgreSQL stores private drafts and immutable published revisions. The trusted renderer emits semantic HTML from text nodes; the browser reader renders KaTeX with trust disabled. Model output never supplies executable HTML, scripts, remote active content, or code.

## Annotation contract (conceptual)

An annotation stores document ID, revision ID, layout ID, page ID, semantic block anchors, normalized coordinates, and vector strokes with pressure/time when available. Derived crops and transcriptions are optional. Preserve original strokes; never silently relocate spatial ink after a layout change. Keep the original layout addressable when re-anchoring is ambiguous.

For P0, each page is keyed by immutable document revision, layout and page identity. A page contains immutable vector stroke history, a derived visible-ink set, unanswered stroke IDs, and independent answer records that retain their semantic block and original stroke IDs. Erasing changes visibility and unanswered state; it does not rewrite historical strokes or answered records. Explicit Clear is the only operation that clears the whole page aggregate.

A question carries selected block text, an optional image crop, the learner's explicit request and relevant conversation context. The response is a separate thread object, not a destructive edit of the published document.

## Learner state (P2)

See the [P2 Learning Core specification](p2-learning-core.md). Domain (topic), concept and atomic skill form a progressively mapped personal graph; only skill mastery is stored as a current projection with distinct provenance and separate evidence history. PostgreSQL owns state and constraints, including owner isolation, acyclic advisory prerequisites and stable IDs. A single convincing independent observation can support acquisition; no mandatory two-check policy or numeric confidence. Permanent domain workspaces reuse native conversations, not a separate pedagogical session lifecycle. USER.md and SOUL.md are qualitative per-owner context under invariant rules. Global owner-scoped typed tools, deterministic graph algorithms, semantic Pi interpretation and service-side validation form the boundary. Internal MCP is a candidate adapter; no unrestricted SQL writes or external MCP exposure in P2.

## Agent execution

P1.0 uses Pi Durable's native SQLite storage for diagnostic transcripts, model checkpoints and tool results. The worker keeps provider routing, credentials, the pinned fetch policy, cancellation, budgets and PostgreSQL finalization. PostgreSQL owns runs, learner access and usage. pg-boss owns admission, dispatch and worker-loss recovery. SQLite state is per run and is not authoritative domain data; provider inference can repeat after a crash.

The SQLite storage and P1.1 adoption gate are recorded in [ADR 0006](adr/0006-pi-durable-diagnostic-runtime.md). The low-level Pi choice and mandatory caller-owned fetch policy are recorded in [ADR 0003](adr/0003-pi-ai-transport.md) and [the Pi qualification](p1-0-pi.md).

After P1.0, document publication, annotation context and replies can be added as explicit, authorized tools. MCP, assessment and mastery updates are not part of this increment.

## Connectivity and security

Target deployment: HTTPS over a private tailnet or equivalent reverse proxy, with same-origin web and API. Do not expose PostgreSQL or the worker publicly. Enforce per-account authorization regardless of network location; administrators manage the instance, not private learner content. Keep authentication secrets and learner material out of Git. Future remote submission of handwritten crops requires explicit consent.

Prefer idempotent annotation/question submission, durable local pending work and clear retry status. The server is authoritative for synchronized domain state. The P0 prototype must work without any server.

P0 local persistence snapshots the page aggregate on the UI thread, then queues immutable snapshots to one process-owned sequential worker. Serialization and disk reads/writes run off-main. Newer per-page revisions supersede queued snapshots; an in-flight older revision completes before the latest queued revision. A page restores its latest pending or newly durable snapshot while the process remains alive; activity-generation checks reject stale restore callbacks. The UI distinguishes pending, saving, saved and failed; failure retains the snapshot for explicit retry. Activity pause/destruction enqueue state but do not wait for disk I/O. Abrupt process death can lose any snapshot not yet durably completed; no background-memory queue survives process death. Durable completion means explicit file sync plus verified AtomicFile replacement, not a guarantee against directory-metadata loss on sudden power failure.

## Open decisions

- Production Android: supported ONYX firmware range, measured pen latency and panel refresh, native eraser behavior, and redistribution clearance.
- Future work: physical BOOX reader qualification, offline document caching, and document/ink export formats.

Resolve these when evidence and phase scope require it.
